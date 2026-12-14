/**
 * playout.js
 * Escalonador de reprodução (buffer de jitter) para o WalkieTalkie.
 *
 * Modos (configure):
 *   0            legado: cada bloco toca ao chegar (source.start()), como o código original.
 *                Não altera o áudio, mas CONTA lacunas e sobreposições para comparação.
 *   40, 80, ...  atraso-alvo fixo em ms: o 1º bloco de cada fala toca após D ms e os
 *                demais são agendados em sequência (source.start(when)), sem sobreposição.
 *   'adaptive'   atraso-alvo recalculado a cada fala a partir de uma estimativa de jitter
 *                (estilo RFC 3550) e aumentado em passos a cada underrun.
 *
 * Definições dos contadores:
 *   underrun   bloco chegou DEPOIS do instante em que deveria tocar (lacuna de áudio).
 *              No modo escalonado, re-bufferiza: o bloco toca em now + alvo.
 *   dropped    bloco descartado porque o buffer estouraria o atraso máximo
 *              (alvo + maxExtraMs). Típico de rajada após travamento do TCP.
 *   ooo        bloco com seq repetida ou anterior (descartado). Em TCP tende a 0.
 *   overlap    (só modo legado) bloco começou antes do fim do anterior.
 *   gapMs      soma das lacunas de áudio (underruns).
 *
 * "Perda efetiva" sugerida: (underruns + dropped + ooo) / blocks.
 *
 * Nota: a reordenação por seq não é implementada, pois o TCP entrega em ordem.
 * Ela passa a ser necessária ao migrar para UDP/WebRTC.
 */
(function (g) {
    'use strict';

    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

    class PlayoutScheduler {
        /**
         * @param {object} opts
         *   getContext: () => AudioContext
         *   output:     (AudioBuffer, when|undefined) => any   (agenda/toca o buffer)
         *   nowMs:      () => number                           (padrão: performance.now)
         *   config:     valor inicial de configure()
         */
        constructor(opts = {}) {
            this.getContext = opts.getContext;
            this.output = opts.output;
            this.nowMs = opts.nowMs || (() => performance.now());

            this.minMs = opts.minMs ?? 20;          // limites do modo adaptativo
            this.maxMs = opts.maxMs ?? 250;
            this.stepMs = opts.stepMs ?? 20;        // incremento a cada underrun (adaptativo)
            this.maxExtraMs = opts.maxExtraMs ?? 120; // folga acima do alvo antes de descartar
            this.toleranceMs = opts.toleranceMs ?? 20; // tolerancia (ms) p/ contar lacuna/sobreposicao no modo legado
            this.idleRestartMs = opts.idleRestartMs ?? 3000; // sem seq: nova fala após esta pausa
            this.maxLog = opts.maxLog ?? 200000;

            this.mode = 'fixed';
            this.targetMs = 0;
            this.jitterEst = 0;
            this.streams = new Map();
            this.resetStats();

            if (opts.config !== undefined) this.configure(opts.config);
        }

        /** 0 | 40 | '80' | 'adaptive' */
        configure(cfg) {
            if (cfg === 'adaptive') {
                this.mode = 'adaptive';
                this.targetMs = clamp(60, this.minMs, this.maxMs);
            } else {
                this.mode = 'fixed';
                const n = Number(cfg);
                this.targetMs = Number.isFinite(n) && n > 0 ? n : 0;
            }
            this.streams.clear();   // vale a partir da próxima fala
            return this;
        }

        get legacy() { return this.mode === 'fixed' && this.targetMs === 0; }

        resetStats() {
            this.stats = { blocks: 0, played: 0, underruns: 0, gapMs: 0, dropped: 0, ooo: 0, overlaps: 0, overlapMs: 0 };
            this.log = [];
        }

        reset() { this.resetStats(); this.streams.clear(); this.jitterEst = 0; }

        // Nova fala: no modo adaptativo, recalcula o alvo pelo jitter estimado.
        _startSpurt() {
            if (this.mode === 'adaptive') {
                this.targetMs = clamp(Math.round(4 * this.jitterEst + 20), this.minMs, this.maxMs);
            }
        }

        /**
         * @param {{seq?:number, clientId:string, channel:string, buffer:AudioBuffer}} b
         * @returns {'play'|'underrun'|'drop'|'ooo'|'overlap'}
         */
        push(b) {
            const ctx = this.getContext();
            const nowS = ctx.currentTime;
            const arrMs = this.nowMs();
            const durS = b.buffer.duration;
            const key = (b.clientId || '?') + '|' + (b.channel ?? '?');
            const hasSeq = typeof b.seq === 'number';
            const S = this.stats;
            S.blocks++;

            let st = this.streams.get(key);
            let prevHead = 0;

            if (st) {
                prevHead = st.head;
                const restart = hasSeq ? b.seq === 0 : (arrMs - st.lastArr) > this.idleRestartMs;
                if (restart) {
                    st = null;
                } else if (hasSeq && st.lastSeq !== null && b.seq <= st.lastSeq) {
                    S.ooo++;
                    this._log(arrMs, b, 'ooo', 0, durS, 0);
                    return 'ooo';
                }
            }

            const first = !st;
            if (first) {
                this._startSpurt();
                st = { lastSeq: null, head: prevHead, lastArr: null, lastDurMs: 0, legacyEnd: 0 };
                this.streams.set(key, st);
            } else {
                // estimativa de jitter: desvio entre o espaçamento de chegada e a duração do bloco anterior
                const dev = Math.abs((arrMs - st.lastArr) - st.lastDurMs);
                this.jitterEst += (dev - this.jitterEst) / 16;
            }

            const tolS = this.toleranceMs / 1000;
            let action = 'play';
            let gapMs = 0;
            let when;                       // undefined = imediato (legado)

            if (this.legacy) {
                // Mede no relogio de chegada (performance.now), nao em ctx.currentTime:
                // currentTime avanca em degraus de 128+ amostras (ate ~10,7 ms no Chromium
                // headless) e geraria lacunas/sobreposicoes falsas.
                const tolMs = this.toleranceMs;
                if (!first) {
                    if (arrMs > st.legacyEnd + tolMs) {
                        action = 'underrun';
                        gapMs = arrMs - st.legacyEnd;
                        S.underruns++; S.gapMs += gapMs;
                    } else if (arrMs < st.legacyEnd - tolMs) {
                        action = 'overlap';
                        S.overlaps++; S.overlapMs += st.legacyEnd - arrMs;
                    }
                }
                // se houve lacuna, o novo bloco comeca ao chegar; se sobrepos, enfileira como o original (toca ja)
                st.legacyEnd = arrMs + durS * 1000;
            } else {
                if (first) {
                    when = Math.max(nowS + this.targetMs / 1000, prevHead);
                } else {
                    when = st.head;
                    if (when < nowS) {      // chegou depois do prazo
                        action = 'underrun';
                        gapMs = (nowS - when) * 1000;
                        S.underruns++; S.gapMs += gapMs;
                        if (this.mode === 'adaptive') {
                            this.targetMs = Math.min(this.maxMs, this.targetMs + this.stepMs);
                        }
                        when = nowS + this.targetMs / 1000;   // re-bufferiza
                    }
                }
                // limita o atraso acumulado (descarta o excesso, p.ex. rajada após travamento)
                if ((when - nowS) * 1000 > this.targetMs + this.maxExtraMs) {
                    S.dropped++;
                    st.lastSeq = hasSeq ? b.seq : st.lastSeq;
                    st.lastArr = arrMs; st.lastDurMs = durS * 1000;
                    this._log(arrMs, b, 'drop', (when - nowS) * 1000, durS, 0);
                    return 'drop';
                }
                st.head = when + durS;
            }

            this.output(b.buffer, when);
            S.played++;
            st.lastSeq = hasSeq ? b.seq : st.lastSeq;
            st.lastArr = arrMs;
            st.lastDurMs = durS * 1000;
            this._log(arrMs, b, action, when === undefined ? 0 : (when - nowS) * 1000, durS, gapMs);
            return action;
        }

        _log(arrMs, b, action, playoutMs, durS, gapMs) {
            if (this.log.length >= this.maxLog) return;
            this.log.push({
                t: arrMs, clientId: b.clientId, channel: b.channel,
                seq: typeof b.seq === 'number' ? b.seq : null,
                action, mode: this.mode, targetMs: this.targetMs,
                playoutMs, durMs: durS * 1000, gapMs, jitterEst: this.jitterEst,
            });
        }

        summary() {
            const S = this.stats;
            const played = this.log.filter((r) => r.action !== 'drop' && r.action !== 'ooo');
            const meanPlayout = played.length ? played.reduce((a, r) => a + r.playoutMs, 0) / played.length : null;
            return Object.assign({}, S, {
                mode: this.mode, targetMs: this.targetMs,
                effectiveLoss: S.blocks ? (S.underruns + S.dropped + S.ooo) / S.blocks : 0,
                underrunRate: S.blocks ? S.underruns / S.blocks : 0,
                dropRate: S.blocks ? S.dropped / S.blocks : 0,
                meanPlayoutMs: meanPlayout,
                jitterEstMs: this.jitterEst,
            });
        }

        csv() {
            const h = ['t_ms', 'clientId', 'channel', 'seq', 'action', 'mode', 'targetMs',
                       'playoutMs', 'durMs', 'gapMs', 'jitterEstMs'];
            const f = (v) => (v === null || v === undefined ? '' : (typeof v === 'number' ? +v.toFixed(3) : v));
            const lines = [h.join(',')];
            for (const r of this.log) {
                lines.push([r.t, r.clientId, r.channel, r.seq, r.action, r.mode, r.targetMs,
                            r.playoutMs, r.durMs, r.gapMs, r.jitterEst].map(f).join(','));
            }
            return lines.join('\n');
        }
    }

    g.PlayoutScheduler = PlayoutScheduler;
})(typeof window !== 'undefined' ? window : globalThis);