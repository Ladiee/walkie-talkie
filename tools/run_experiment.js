/**
 * Experimento automatizado: 1 remetente + 1 receptor POR MODO DE BUFFER, em paralelo.
 *
 * Por que assim: o netem é aplicado na interface `lo` (porta 8080), ou seja, vale para
 * TODO o tráfego do servidor. Dois cenários de rede não podem rodar ao mesmo tempo, mas os
 * modos de buffer (0, 40, 80, 120, adaptativo) só mudam o lado do receptor. Logo, um único
 * remetente transmite e os 5 receptores, cada um num modo, recebem a MESMA transmissão
 * pela MESMA rede. Isso encurta o tempo cerca de 5x e ainda dá uma comparação pareada.
 *
 * Exceção: cenários com limite de banda (rate). Os receptores dividiriam o mesmo tbf de
 * descida e cada um receberia 1/5 da banda, o que invalidaria o cenário. Nesses, os
 * modos rodam em sequência e os receptores ociosos saem do canal.
 *
 * Nomes: cada página recebe um screen name próprio (Tx, Rx-0, Rx-40, Rx-120, Rx-adaptive...).
 * O clientId já é único por página (gerado no construtor).
 *
 * Preparo:  npm i playwright && npx playwright install chromium
 *           sudo ./tools/netem.sh prep      (antes de abrir servidor e navegadores)
 * Uso:      sudo -v && REF=/caminho/ref.wav node tools/run_experiment.js
 *
 * Variáveis de ambiente:
 *   URL, CHANNEL, REF, REPS(10), TALK_MS(8000), GAP_MS(2000), RATE_GAP_MS(5000), DRAIN_MS(2000), OUT(out)
 *   MODES=0,40,80,120,adaptive   modos de buffer
 *   ONLY=C0,C3-l1                só estes cenários        SKIP=C5-mobile   pula estes
 *   PAR=0                        desliga o paralelismo (1 receptor, modos em sequência; use como controle)
 *   RESUME=1                     pula cenário/modo cujo CSV já existe em OUT (use RUN=<timestamp>)
 *   RUN=<runId>                  reaproveita o runId de uma rodada interrompida; com ONLY, SOBRESCREVE
 *                                os CSVs desses cenários (use para refazer só C4-r512 e C5-mobile)
 *   DRAIN=each|end|off           cenários de sobrecarga: espera a fila esvaziar após CADA fala (padrão),
 *                                só ao fim da bateria, ou nunca (comportamento antigo, contamina os modos)
 *   IDLE_MS(4000)                sem blocos novos por este tempo = fila vazia
 *   DRAIN_MAX_MS(240000)         limite de espera por drenagem
 *   OVERLOAD_REPS(5)             falas por modo nos cenários de sobrecarga
 *
 * Requer servidor em ws://127.0.0.1:8080, interface em http://127.0.0.1:3000, MetricsLogger
 * ligado e histórico desativado (MESSAGE_HISTORY_MAX_COUNT=0).
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const URL = process.env.URL || 'http://127.0.0.1:3000/';
const CHANNEL = process.env.CHANNEL || '7';
const REF = process.env.REF;
const REPS = +(process.env.REPS || 10);
const TALK_MS = +(process.env.TALK_MS || 8000);
const GAP_MS = +(process.env.GAP_MS || 2000);
const RATE_GAP_MS = +(process.env.RATE_GAP_MS || 5000);   // cenários com tbf precisam esvaziar a fila
const DRAIN_MS = +(process.env.DRAIN_MS || 2000);
const DRAIN = process.env.DRAIN || 'each';
const IDLE_MS = +(process.env.IDLE_MS || 4000);
const DRAIN_MAX_MS = +(process.env.DRAIN_MAX_MS || 240000);
const OVERLOAD_REPS = +(process.env.OVERLOAD_REPS || 5);
const OUT = process.env.OUT || 'out';
const MODES = (process.env.MODES || '0,40,80,120,adaptive').split(',').map((s) => s.trim()).filter(Boolean);
const ONLY = (process.env.ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
const SKIP = (process.env.SKIP || '').split(',').map((s) => s.trim()).filter(Boolean);
const PAR = process.env.PAR !== '0';
const RESUME = process.env.RESUME === '1';
const NETEM = path.join(__dirname, 'netem.sh');

// atrasos em ms valem POR SENTIDO (RTT = 2x)
const SCENARIOS = [
  { id: 'C0',          netem: null },
  { id: 'C1-d50',      netem: 'delay 50ms' },
  { id: 'C1-d100',     netem: 'delay 100ms' },
  { id: 'C1-d200',     netem: 'delay 200ms' },
  { id: 'C2-j10',      netem: 'delay 50ms 10ms' },
  { id: 'C2-j30',      netem: 'delay 50ms 30ms' },
  { id: 'C2-j50',      netem: 'delay 50ms 50ms' },
  { id: 'C3-l1',       netem: 'loss 1%' },
  { id: 'C3-l3',       netem: 'loss 3%' },
  { id: 'C3-l5',       netem: 'loss 5%' },
  { id: 'C4-r2000',    netem: 'delay 1ms', rate: 2000 },
  { id: 'C4-r1200',    netem: 'delay 1ms', rate: 1200 },
  { id: 'C4-r512',     netem: 'delay 1ms', rate: 512, overload: true },
  { id: 'C5-mobile',   netem: 'delay 100ms 30ms loss 3%', rate: 1500, overload: true },
].filter((s) => (!ONLY.length || ONLY.includes(s.id)) && !SKIP.includes(s.id));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sudoNetem = (...args) => execFileSync('sudo', ['-n', NETEM, ...args], { stdio: 'inherit' });
const log = (...a) => console.log(new Date().toLocaleTimeString('pt-BR'), ...a);

// ---------------------------------------------------------------- clientes
async function openClient(browser, name) {
  const ctx = await browser.newContext({ permissions: ['microphone'] });
  await ctx.addInitScript((n) => sessionStorage.setItem('anonymous_screen_name', n), name);
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') console.log(`[${name}]`, m.text()); });
  await page.goto(`${URL}?channel=${CHANNEL}`);
  await page.waitForFunction(() => {
    const b = document.querySelector('#ptt-button');
    return b && !b.disabled && window.__clock && window.__clock.samples.length >= 15;
  }, null, { timeout: 30000 });
  // congela o offset ANTES de qualquer cenário de rede
  const info = await page.evaluate(() => { __clock.freeze(); return { offset: __clock.offset, rtt: __clock.rtt }; });
  log(`[${name}] offset=${info.offset.toFixed(3)} ms  rtt=${info.rtt.toFixed(3)} ms (congelado)`);
  return page;
}

const wsOpen = (page) => page.waitForFunction(
  () => window.walkieTalkie && walkieTalkie.ws && walkieTalkie.ws.readyState === 1, null, { timeout: 30000 });

async function leaveChannel(rx) {
  if (!rx.inChannel) return;
  await rx.page.evaluate(() => walkieTalkie.ws.send(JSON.stringify({ type: 'leave_channel', channel: walkieTalkie.channel })));
  rx.inChannel = false;
}
async function joinChannel(rx) {
  if (rx.inChannel) return;
  await rx.page.evaluate(() => walkieTalkie.joinChannel());
  rx.inChannel = true;
}

// ------------------------------------------------- espera a fila esvaziar
/** Espera até que nenhum receptor ativo receba blocos novos por IDLE_MS (fila vazia). */
async function waitDrained(active, tag) {
  const t0 = Date.now();
  let last = null, since = Date.now();
  while (Date.now() - t0 < DRAIN_MAX_MS) {
    const counts = await Promise.all(active.map((r) => r.page.evaluate(() => __playout.stats.blocks)));
    const key = counts.join(',');
    if (key !== last) { last = key; since = Date.now(); }
    else if (Date.now() - since >= IDLE_MS) { return Date.now() - t0; }
    await sleep(500);
  }
  console.warn(`  ! [${tag}] fila não esvaziou em ${DRAIN_MAX_MS / 1000}s`);
  return null;
}

// ---------------------------------------------------------------- um "take"
const files = (runId, scId, mode) => ({
  client: path.join(OUT, `${runId}_${scId}__j${mode}_client.csv`),
  playout: path.join(OUT, `${runId}_${scId}__j${mode}_playout.csv`),
});

/** Uma bateria de REPS falas; `active` são os receptores que ouvem e registram. */
async function runTake(sender, active, sc, tag, runId) {
  await Promise.all([sender, ...active.map((r) => r.page)].map(wsOpen));
  await Promise.all(active.map(joinChannel));
  await sleep(500);

  await Promise.all(active.map((r) => r.page.evaluate((m) => {
    walkieTalkie.getPlayout().configure(m);
    __playout.reset();
    __metrics.reset();
  }, r.mode)));
  await sender.evaluate(([s, r]) => walkieTalkie.ws.send(JSON.stringify({ type: 'metrics_tag', scenario: s, run_id: r })), [tag, runId]);

  const gap = sc.rate ? RATE_GAP_MS : GAP_MS;
  const reps = sc.overload ? OVERLOAD_REPS : REPS;
  const drainEach = sc.overload && DRAIN === 'each';
  const btn = sender.locator('#ptt-button');
  for (let i = 1; i <= reps; i++) {
    await wsOpen(sender);                       // se a conexão caiu, espera a reconexão automática
    await btn.dispatchEvent('mousedown');
    await sleep(TALK_MS);
    await btn.dispatchEvent('mouseup');
    process.stdout.write(`  [${tag}] fala ${i}/${reps}\r`);
    if (drainEach) {
      const ms = await waitDrained(active, tag);          // cada fala parte de fila vazia
      process.stdout.write(`  [${tag}] fala ${i}/${reps} (fila esvaziou em ${ms === null ? '?' : (ms / 1000).toFixed(1)}s)\n`);
    } else await sleep(gap);
  }
  process.stdout.write('\n');
  await sleep(DRAIN_MS);                        // deixa o que está em fila chegar
  if (sc.overload && DRAIN !== 'off') await waitDrained(active, tag);   // não deixa fila para o próximo modo

  await Promise.all(active.map(async (r) => {
    const [client, playout] = await r.page.evaluate(() => {
      __metrics.flush();
      return [__metrics.csv(), __playout.csv()];
    });
    const f = files(runId, sc.id, r.mode);
    fs.writeFileSync(f.client, client);
    fs.writeFileSync(f.playout, playout);
    log(`  -> ${path.basename(f.client)} (${client.split('\n').length - 1} blocos, ${playout.split('\n').length - 1} eventos de playout)`);
  }));
}

// ---------------------------------------------------------------------- main
(async () => {
  if (!REF || !fs.existsSync(REF)) throw new Error('Defina REF=/caminho/ref.wav');
  if (!SCENARIOS.length) throw new Error('Nenhum cenário selecionado (ONLY/SKIP)');
  fs.mkdirSync(OUT, { recursive: true });
  const runId = process.env.RUN || new Date().toISOString().replace(/[:.]/g, '-');

  const nPar = SCENARIOS.filter((s) => !s.rate).length, nSeq = SCENARIOS.length - nPar;
  const takeS = REPS * (TALK_MS + GAP_MS) / 1000 + 5;
  const takeSRate = REPS * (TALK_MS + RATE_GAP_MS) / 1000 + 5;
  const est = PAR
    ? (nPar * takeS + nSeq * MODES.length * takeSRate)
    : (SCENARIOS.reduce((a, s) => a + MODES.length * (s.rate ? takeSRate : takeS), 0));
  log(`runId=${runId}  modos=[${MODES}]  paralelo=${PAR}  cenários=${SCENARIOS.length}  estimativa ≈ ${(est / 60).toFixed(0)} min`);

  const cleanup = () => { try { sudoNetem('clear'); } catch (_) {} };
  process.on('SIGINT', () => { cleanup(); process.exit(130); });
  sudoNetem('clear');                           // garante C0 limpo na sincronização

  const browser = await chromium.launch({
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${REF}`,
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  try {
    // abertos em sequência, de propósito: a calibração do relógio roda sem carga concorrente
    const sender = await openClient(browser, 'Tx');
    const nRx = PAR ? MODES.length : 1;
    const rxs = [];
    for (let k = 0; k < nRx; k++) {
      const label = PAR ? MODES[k] : 'seq';
      rxs.push({ mode: PAR ? MODES[k] : null, page: await openClient(browser, `Rx-${label}`), inChannel: true });
    }
    await sleep(1000);

    for (const sc of SCENARIOS) {
      log(`\n=== ${sc.id} ${sc.rate ? `(rate ${sc.rate} kbit: modos em sequência)` : ''} ===`);
      try {
        if (sc.netem) sudoNetem('apply', sc.netem, ...(sc.rate ? [String(sc.rate)] : []));
        else sudoNetem('clear');
        await sleep(1000);

        if (PAR && !sc.rate) {
          // um remetente, todos os modos ao mesmo tempo
          const todo = rxs.filter((r) => !(RESUME && fs.existsSync(files(runId, sc.id, r.mode).client)));
          if (!todo.length) { log('  já feito, pulando'); continue; }
          await Promise.all(rxs.filter((r) => !todo.includes(r)).map(leaveChannel));
          await runTake(sender, todo, sc, sc.id, runId);
        } else {
          // modos em sequência; só o receptor da vez fica no canal
          for (const mode of MODES) {
            if (RESUME && fs.existsSync(files(runId, sc.id, mode).client)) { log(`  j${mode} já feito, pulando`); continue; }
            const rx = PAR ? rxs.find((r) => r.mode === mode) : rxs[0];
            await Promise.all(rxs.filter((r) => r !== rx).map(leaveChannel));
            rx.curMode = mode;
            const act = { mode, page: rx.page, get inChannel() { return rx.inChannel; }, set inChannel(v) { rx.inChannel = v; } };
            await runTake(sender, [act], sc, `${sc.id}__j${mode}`, runId);
          }
          await Promise.all(rxs.map(joinChannel));
        }
      } catch (e) {
        // um cenário que falha (ex.: queda do WebSocket) não derruba a rodada inteira
        console.error(`  ! ${sc.id} falhou: ${e.message}\n    repita com ONLY=${sc.id} RUN=${runId} (RESUME=1 pula o que já existe)`);
        await sleep(5000);                      // tempo para a reconexão automática do cliente
        await Promise.all(rxs.map((r) => { r.inChannel = false; return joinChannel(r).catch(() => {}); }));
      }
    }
  } finally {
    cleanup();
    await browser.close();
  }
  log('fim');
})().catch((e) => { console.error(e); try { sudoNetem('clear'); } catch (_) {} process.exit(1); });