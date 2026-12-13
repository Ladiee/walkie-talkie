/**
 * clock-sync.js
 * Relogio de alta resolucao + estimativa de deslocamento (offset) cliente->servidor
 * por ping/pong no estilo NTP. Carregar ANTES de walkie-talkie.js e metrics.js.
 *
 *   __clock.now()      ms em epoch, sub-milissegundo, monotonico (nao salta com ajuste de NTP)
 *   __clock.offset     (relogio do servidor) - (relogio do cliente), em ms
 *   __clock.rtt        RTT da melhor amostra, em ms
 *   __clock.sync(ws)   dispara a rajada de pings
 *   __clock.onPong(d)  chamar ao receber { type: 'pong' }
 *   __clock.freeze()   congela o offset (usar ANTES de aplicar netem; ver nota)
 *
 * Calculo (t0 cliente envia, t1 servidor recebe, t2 servidor responde, t3 cliente recebe):
 *   offset = ((t1 - t0) + (t2 - t3)) / 2
 *   rtt    = (t3 - t0) - (t2 - t1)
 * Usa-se a amostra de MENOR RTT: e a menos afetada por filas e a que mais se
 * aproxima da hipotese de caminho simetrico.
 *
 * NOTA: o erro do offset e (atraso_subida - atraso_descida) / 2. Se o netem
 * for aplicado so na saida do servidor, o offset medido SOB o cenario fica
 * enviesado. Calibre no cenario de referencia (sem netem) e congele.
 */
(function (g) {
    'use strict';

    const origin = (typeof performance !== 'undefined' && performance.timeOrigin) || Date.now();

    const clock = {
        now: () => origin + performance.now(),
        offset: 0,
        rtt: null,
        synced: false,
        frozen: false,
        samples: [],
        _seq: 0,

        sync(ws, n = 20, gapMs = 50) {
            if (this.frozen) return;
            this.samples = [];
            let i = 0;
            const tick = () => {
                if (this.frozen || i >= n || !ws || ws.readyState !== 1 /* OPEN */) return;
                ws.send(JSON.stringify({ type: 'ping', id: ++this._seq, t0: this.now() }));
                i++;
                setTimeout(tick, gapMs);
            };
            tick();
        },

        onPong(d) {
            const t3 = this.now();
            if (this.frozen || !d) return;
            const { t0, t1, t2 } = d;
            if (typeof t0 !== 'number' || typeof t1 !== 'number' || typeof t2 !== 'number') return;

            const rtt = (t3 - t0) - (t2 - t1);
            const off = ((t1 - t0) + (t2 - t3)) / 2;
            this.samples.push({ rtt, off, at: t3 });

            let best = this.samples[0];
            for (const s of this.samples) if (s.rtt < best.rtt) best = s;
            this.offset = best.off;
            this.rtt = best.rtt;
            this.synced = true;
        },

        freeze() { this.frozen = true; },
        unfreeze() { this.frozen = false; },
        set(offset, rtt = null) { this.offset = offset; this.rtt = rtt; this.synced = true; },
    };

    g.__clock = clock;
})(typeof window !== 'undefined' ? window : globalThis);