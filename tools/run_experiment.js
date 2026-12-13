/**
 * Automatiza o experimento: 2 clientes (remetente e receptor), cenários de netem,
 * N repetições por cenário, exportação do CSV do receptor.
 *
 * Preparo (uma vez):   npm i playwright && npx playwright install chromium
 * Uso:                 sudo -v && REF=/caminho/ref.wav node tools/run-experiment.js
 *
 * Requer: servidor em ws://127.0.0.1:8080, interface em http://127.0.0.1:3000,
 * MetricsLogger ligado (METRICS_LOG_ENABLED=true) e `sudo ./tools/netem.sh prep` já executado.
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const URL = process.env.URL || 'http://127.0.0.1:3000/';
const CHANNEL = process.env.CHANNEL || '7';
const REF = process.env.REF || 'examples/audio/welcome/channel1-welcome.wav';                       // WAV de referência (mono, 16 kHz ou 48 kHz)
const REPS = +(process.env.REPS || 10);            // transmissões por cenário
const TALK_MS = +(process.env.TALK_MS || 8000);    // duração de cada fala
const GAP_MS = +(process.env.GAP_MS || 6000);      // pausa entre falas
const OUT = process.env.OUT || 'out';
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
  { id: 'C4-r512',     netem: 'delay 1ms', rate: 512 },
  { id: 'C5-mobile',   netem: 'delay 100ms 30ms loss 3%', rate: 1500 },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sudoNetem = (...args) => execFileSync('sudo', ['-n', NETEM, ...args], { stdio: 'inherit' });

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
  console.log(`[${name}] offset=${info.offset.toFixed(3)} ms  rtt=${info.rtt.toFixed(3)} ms (congelado)`);
  return page;
}

(async () => {
  if (!REF || !fs.existsSync(REF)) throw new Error('Defina REF=/caminho/ref.wav');
  fs.mkdirSync(OUT, { recursive: true });
  const runId = new Date().toISOString().replace(/[:.]/g, '-');

  sudoNetem('clear');                               // garante C0 limpo na sincronização

  const browser = await chromium.launch({
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${REF}`,
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  const receiver = await openClient(browser, 'Receptor');
  const sender = await openClient(browser, 'Remetente');
  await sleep(1000);

  try {
    for (const sc of SCENARIOS) {
      console.log(`\n=== ${sc.id} ===`);
      if (sc.netem) sudoNetem('apply', sc.netem, ...(sc.rate ? [String(sc.rate)] : []));
      else sudoNetem('clear');
      await sleep(1000);

      for (const p of [sender, receiver]) {
        await p.waitForFunction(() => walkieTalkie.isConnected && walkieTalkie.ws.readyState === 1, null, { timeout: 30000 });
      }

      await sender.evaluate(([s, r]) => walkieTalkie.ws.send(JSON.stringify({ type: 'metrics_tag', scenario: s, run_id: r })), [sc.id, runId]);
      await receiver.evaluate(() => __metrics.reset());

      const btn = sender.locator('#ptt-button');
      for (let i = 1; i <= REPS; i++) {
        await btn.dispatchEvent('mousedown');
        await sleep(TALK_MS);
        await btn.dispatchEvent('mouseup');
        console.log(`  fala ${i}/${REPS}`);
        await sleep(GAP_MS);
      }
      await sleep(1500);                            // deixa o que está em fila chegar

      const csv = await receiver.evaluate(() => { __metrics.flush(); return __metrics.csv(); });
      const file = path.join(OUT, `${runId}_${sc.id}_client.csv`);
      fs.writeFileSync(file, csv);
      console.log(`  -> ${file} (${csv.split('\n').length - 1} blocos)`);
    }
  } finally {
    sudoNetem('clear');
    await browser.close();
  }
})().catch((e) => { console.error(e); try { sudoNetem('clear'); } catch (_) {} process.exit(1); });