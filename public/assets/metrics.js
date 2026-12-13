/**
 * metrics.js
 * Métricas de recepção de áudio para o WalkieTalkie.
 *
 * Ciclo de vida da transmissão:
 *   push_to_talk_start  → abre transmissão (por clientId + channel)
 *   audio_data          → registra bloco na transmissão aberta
 *   push_to_talk_end    → fecha transmissão
 *
 * Fallback: audio_data sem transmissão aberta (ex.: welcome, bot, CLI)
 * abre uma transmissão sintética, fechada por silêncio (silenceMs).
 *
 * Métricas por bloco:
 *   - atraso (delay): arrivalEpoch - timestamp do remetente
 *   - jitter: RFC 3550
 *   - intervalo entre chegadas (interarrival)
 *   - lacunas na reprodução (seq faltantes)
 *   - bytes recebidos
 *
 * Expõe window.__metrics para automação.
 */
(function (global) {
    'use strict';

    const nowEpoch = () => (global.__clock ? global.__clock.now() : Date.now());

    // ---------------------------------------------------------------
    // Classe principal
    // ---------------------------------------------------------------
    class AudioMetrics {
        constructor(options = {}) {
            this.enabled = options.enabled !== false;

            // Tempo de silêncio para fechar transmissões sintéticas
            // (aquelas abertas sem push_to_talk_start/end)
            this.silenceMs = options.silenceMs || 1500;

            // Limite de transmissões mantidas em memória
            this.maxTransmissions = options.maxTransmissions || 10000;

            // Mapa de transmissões abertas: chave = clientId|channel
            this.open = new Map();

            // Todas as transmissões (abertas + fechadas)
            this.transmissions = [];

            // Timers de silêncio por chave
            this._silenceTimers = new Map();

            // Contador global de blocos/bytes (inclui órfãos)
            this.totals = {
                transmissions: 0,
                blocks: 0,
                bytes: 0,
                gaps: 0,
                outOfOrder: 0,
                duplicates: 0,
                lostBlocks: 0
            };

            this.startedAt = nowEpoch();
        }

        // ---------- ciclo de vida ----------

        /**
         * Abre uma transmissão a partir de push_to_talk_start.
         * @param {object} meta { clientId, channel, screenName, synthetic? }
         */
        startTransmission(meta = {}) {
            if (!this.enabled) return null;
            const key = this._key(meta);
            if (!key) return null;

            // Se já existe uma aberta para a mesma chave, fecha antes
            if (this.open.has(key)) {
                this.endTransmission(meta);
            }

            const t = {
                id: 'tx_' + nowEpoch() + '_' + Math.random().toString(36).slice(2, 8),
                key,
                clientId: meta.clientId || 'unknown',
                channel: meta.channel != null ? String(meta.channel) : null,
                screenName: meta.screenName || null,
                synthetic: !!meta.synthetic,   // aberta sem PTT start
                startedAt: nowEpoch(),
                endedAt: null,

                blocks: [],
                seqsSeen: new Set(),
                firstSeq: null,
                lastSeq: null,
                highestSeq: null,
                outOfOrder: 0,
                duplicates: 0,
                gaps: 0,
                lostBlocks: 0,
                bytes: 0,

                // RFC 3550
                jitter: 0,
                jitterSamples: 0,
                lastArrivalEpoch: null,
                lastSenderTs: null,

                // interarrival
                interarrivals: []
            };

            this.open.set(key, t);
            this.transmissions.push(t);
            this.totals.transmissions += 1;
            this._trim();

            return t;
        }

        /**
         * Fecha a transmissão aberta correspondente.
         * @param {object} meta { clientId, channel }
         */
        endTransmission(meta = {}) {
            if (!this.enabled) return null;
            const key = this._key(meta);
            if (!key) return null;

            const t = this.open.get(key);
            if (!t) return null;

            t.endedAt = nowEpoch();

            // Lacunas finais: posições de seq que nunca chegaram
            if (t.seqsSeen.size > 0 && t.highestSeq != null && t.firstSeq != null) {
                const span = t.highestSeq - t.firstSeq + 1;
                const finalLost = Math.max(0, span - t.seqsSeen.size);
                if (finalLost > t.lostBlocks) {
                    this.totals.lostBlocks += (finalLost - t.lostBlocks);
                    this.totals.gaps += (finalLost - t.lostBlocks);
                    t.lostBlocks = finalLost;
                    t.gaps = finalLost;
                }
            }

            this.open.delete(key);
            this._clearSilence(key);
            return t;
        }

        /**
         * Registra um bloco de áudio recebido.
         * @param {object} block { seq, timestamp, bytes, clientId, channel, screenName }
         */
        record(block) {
            if (!this.enabled || !block) return;

            const meta = {
                clientId: block.clientId,
                channel: block.channel,
                screenName: block.screenName
            };
            const key = this._key(meta);

            // Sem chave (nem clientId nem channel) → contabiliza só no total
            if (!key) {
                this.totals.blocks += 1;
                this.totals.bytes += block.bytes || 0;
                return;
            }

            let t = this.open.get(key);

            // Fallback: bloco sem PTT start (welcome, bot, CLI…)
            if (!t) {
                t = this.startTransmission(Object.assign({}, meta, { synthetic: true }));
                if (!t) return;
                this._scheduleSilence(key); // fecha se não vier mais nada
            }

            const arrivalEpoch = nowEpoch();
            const seq = typeof block.seq === 'number' ? block.seq : null;

            // ---------- atraso ----------
            let delayMs = null;
            if (typeof block.timestamp === 'number') {
                delayMs = arrivalEpoch - block.timestamp;
            }

             // ---------- atraso por trecho (usa o offset do servidor) ----------
            const clk = global.__clock;
            let downMs = null, e2eMs = null, mouthMs = null;
            if (clk && clk.synced && typeof block.srvTs === 'number') {
                downMs = (arrivalEpoch + clk.offset) - block.srvTs;
                if (typeof block.upMs === 'number') {
                    e2eMs = block.upMs + downMs;
                    if (block.sampleRate && block.bytes) {
                        // + janela de captura: o 1º sample do bloco é frameMs mais velho que o timestamp
                        mouthMs = e2eMs + (block.bytes / 2 / block.sampleRate * 1000);
                    }
                }
            }

            // ---------- interarrival ----------
            let interarrivalMs = null;
            if (t.lastArrivalEpoch != null) {
                interarrivalMs = arrivalEpoch - t.lastArrivalEpoch;
                t.interarrivals.push(interarrivalMs);
            }

            // ---------- jitter RFC 3550 ----------
            // D = (R_i - R_{i-1}) - (S_i - S_{i-1})
            // J = J + (|D| - J) / 16
            if (t.lastSenderTs != null
                && typeof block.timestamp === 'number'
                && interarrivalMs != null) {
                const dArrival = interarrivalMs;
                const dSender = block.timestamp - t.lastSenderTs;
                const D = dArrival - dSender;
                t.jitter = t.jitter + (Math.abs(D) - t.jitter) / 16;
                t.jitterSamples += 1;
            }

            // ---------- seq / lacunas ----------
            let outOfOrder = false;
            if (seq != null) {
                if (t.firstSeq == null) t.firstSeq = seq;
                if (t.highestSeq == null) t.highestSeq = seq;

                if (t.seqsSeen.has(seq)) {
                    t.duplicates += 1;
                    this.totals.duplicates += 1;
                } else {
                    if (seq < t.highestSeq) {
                        t.outOfOrder += 1;
                        this.totals.outOfOrder += 1;
                        outOfOrder = true;
                    } else if (seq > t.highestSeq + 1) {
                        const lost = seq - t.highestSeq - 1;
                        t.gaps += lost;
                        t.lostBlocks += lost;
                        this.totals.gaps += lost;
                        this.totals.lostBlocks += lost;
                    }
                    if (seq > t.highestSeq) t.highestSeq = seq;
                }
                t.seqsSeen.add(seq);
                t.lastSeq = seq;
            }

            // ---------- bytes ----------
            const bytes = block.bytes || 0;
            t.bytes += bytes;
            this.totals.bytes += bytes;
            this.totals.blocks += 1;

            // ---------- registro individual ----------
            t.blocks.push({
                i: t.blocks.length,
                seq,
                senderTs: typeof block.timestamp === 'number' ? block.timestamp : null,
                arrivalEpoch,
                delayMs,
                downMs,
                e2eMs,
                mouthMs,
                upMs: typeof block.upMs === 'number' ? block.upMs : null,
                interarrivalMs,
                jitter: t.jitter,
                bytes,
                outOfOrder
            });

            t.lastArrivalEpoch = arrivalEpoch;
            if (typeof block.timestamp === 'number') {
                t.lastSenderTs = block.timestamp;
            }

            // Transmissão sintética: renova o timer de silêncio
            if (t.synthetic) this._scheduleSilence(key);
        }

        // ---------- helpers internos ----------

        _key(meta) {
            if (!meta) return null;
            const cid = meta.clientId || null;
            const ch = meta.channel != null ? String(meta.channel) : null;
            if (!cid && !ch) return null;
            return (cid || 'unknown') + '|' + (ch || '?');
        }

        _scheduleSilence(key) {
            this._clearSilence(key);
            const timer = setTimeout(() => {
                this._silenceTimers.delete(key);
                if (this.open.has(key)) this.endTransmissionKey(key);
            }, this.silenceMs);
            this._silenceTimers.set(key, timer);
        }

        _clearSilence(key) {
            const t = this._silenceTimers.get(key);
            if (t) {
                clearTimeout(t);
                this._silenceTimers.delete(key);
            }
        }

        endTransmissionKey(key) {
            const t = this.open.get(key);
            if (!t) return null;
            return this.endTransmission({ clientId: t.clientId, channel: t.channel });
        }

        _trim() {
            if (this.transmissions.length <= this.maxTransmissions) return;
            const drop = this.transmissions.length - this.maxTransmissions;
            this.transmissions.splice(0, drop);
        }

        // ---------- exportação ----------

        summary() {
            return this.transmissions.map((t) => {
                const delays = t.blocks.map((b) => b.delayMs).filter((v) => v != null);
                const inter = t.interarrivals;
                return {
                    id: t.id,
                    clientId: t.clientId,
                    channel: t.channel,
                    screenName: t.screenName,
                    synthetic: t.synthetic,
                    startedAt: t.startedAt,
                    endedAt: t.endedAt,
                    durationMs: t.endedAt ? (t.endedAt - t.startedAt) : null,
                    blocks: t.blocks.length,
                    bytes: t.bytes,
                    firstSeq: t.firstSeq,
                    lastSeq: t.lastSeq,
                    highestSeq: t.highestSeq,
                    gaps: t.gaps,
                    lostBlocks: t.lostBlocks,
                    outOfOrder: t.outOfOrder,
                    duplicates: t.duplicates,
                    jitter: t.jitter,
                    jitterSamples: t.jitterSamples,
                    delayMs: delays.length ? {
                        min: Math.min(...delays),
                        max: Math.max(...delays),
                        avg: delays.reduce((a, b) => a + b, 0) / delays.length
                    } : null,
                    interarrivalMs: inter.length ? {
                        min: Math.min(...inter),
                        max: Math.max(...inter),
                        avg: inter.reduce((a, b) => a + b, 0) / inter.length
                    } : null
                };
            });
        }

        rows() {
            const out = [];
            for (const t of this.transmissions) {
                for (const b of t.blocks) {
                    out.push({
                        transmissionId: t.id,
                        clientId: t.clientId,
                        channel: t.channel,
                        screenName: t.screenName,
                        synthetic: t.synthetic ? 1 : 0,
                        i: b.i,
                        seq: b.seq,
                        senderTs: b.senderTs,
                        arrivalEpoch: b.arrivalEpoch,
                        delayMs: b.delayMs,
                        upMs: b.upMs,
                        downMs: b.downMs,
                        e2eMs: b.e2eMs,
                        mouthMs: b.mouthMs,
                        interarrivalMs: b.interarrivalMs,
                        jitter: b.jitter,
                        bytes: b.bytes,
                        outOfOrder: b.outOfOrder ? 1 : 0
                    });
                }
            }
            return out;
        }

        toCSV() {
            const header = [
                'transmissionId', 'clientId', 'channel', 'screenName', 'synthetic',
                'i', 'seq', 'senderTs', 'arrivalEpoch', 'delayMs',
                'upMs', 'downMs', 'e2eMs', 'mouthMs',
                'interarrivalMs', 'jitter', 'bytes', 'outOfOrder'
            ];
            const lines = [header.join(',')];
            for (const r of this.rows()) {
                lines.push([
                    r.transmissionId,
                    r.clientId,
                    r.channel,
                    r.screenName == null ? '' : r.screenName,
                    r.synthetic,
                    r.i,
                    r.seq == null ? '' : r.seq,
                    r.senderTs == null ? '' : r.senderTs,
                    r.arrivalEpoch,
                    r.delayMs == null ? '' : r.delayMs,
                    r.upMs ?? '',
                    r.downMs ?? '',
                    r.e2eMs ??  '',
                    r.mouthMs ?? '',
                    r.interarrivalMs == null ? '' : r.interarrivalMs,
                    r.jitter,
                    r.bytes,
                    r.outOfOrder
                ].join(','));
            }
            return lines.join('\n');
        }

        toJSON() {
            return {
                meta: {
                    startedAt: this.startedAt,
                    exportedAt: nowEpoch(),
                    openTransmissions: this.open.size
                },
                totals: this.totals,
                transmissions: this.summary(),
                blocks: this.rows()
            };
        }

        /**
         * Dispara download no navegador.
         * Nome do método preservado ('download'), porém os helpers globais
         * são 'exportCSV'/'exportJSON'/'export' para evitar recursão.
         */
        download(format = 'csv', filenameBase = 'audio-metrics') {
            const ts = new Date().toISOString().replace(/[:.]/g, '-');
            let blob, name;
            if (format === 'json') {
                blob = new Blob([JSON.stringify(this.toJSON(), null, 2)], { type: 'application/json' });
                name = `${filenameBase}-${ts}.json`;
            } else {
                blob = new Blob([this.toCSV()], { type: 'text/csv' });
                name = `${filenameBase}-${ts}.csv`;
            }
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }

        reset() {
            for (const timer of this._silenceTimers.values()) clearTimeout(timer);
            this._silenceTimers.clear();
            this.open.clear();
            this.transmissions = [];
            this.totals = {
                transmissions: 0,
                blocks: 0,
                bytes: 0,
                gaps: 0,
                outOfOrder: 0,
                duplicates: 0,
                lostBlocks: 0
            };
            this.startedAt = nowEpoch();
        }

        /**
         * Fecha todas as transmissões abertas (útil antes de exportar).
         * @returns {number} quantidade fechada
         */
        flush() {
            let n = 0;
            for (const t of Array.from(this.open.values())) {
                this.endTransmission({ clientId: t.clientId, channel: t.channel });
                n += 1;
            }
            return n;
        }
    }

    // ---------------------------------------------------------------
    // Instância global + helpers
    // ---------------------------------------------------------------
    const instance = new AudioMetrics();

    global.__metrics = instance;
    global.__metrics.AudioMetrics = AudioMetrics;

    // Helpers com nomes distintos dos métodos da classe (evita recursão)
    global.__metrics.dump = () => console.table(instance.summary());
    global.__metrics.csv = () => instance.toCSV();
    global.__metrics.json = () => instance.toJSON();
    global.__metrics.exportCSV = () => instance.download('csv');
    global.__metrics.exportJSON = () => instance.download('json');
    global.__metrics.export = (fmt = 'csv') => instance.download(fmt);

    // ---------------------------------------------------------------
    // Integração com WalkieTalkie
    // ---------------------------------------------------------------
    function hookWalkieTalkie(wt) {
        if (!wt || wt.__metricsHooked) return wt;
        wt.__metricsHooked = true;

        const orig = wt.handleWebSocketMessage.bind(wt);

        wt.handleWebSocketMessage = function (data) {
            if (data && typeof data === 'object') {
                try {
                    switch (data.type) {
                        case 'push_to_talk_start':
                            instance.startTransmission({
                                clientId: data.clientId,
                                channel: data.channel,
                                screenName: data.screen_name
                            });
                            break;

                        case 'push_to_talk_end':
                            instance.endTransmission({
                                clientId: data.clientId,
                                channel: data.channel
                            });
                            break;

                        case 'audio_data': {
                            // bytes decodificados (base64 -> binário)
                            let bytes = 0;
                            if (typeof data.data === 'string') {
                                const padding = (data.data.match(/=+$/) || [''])[0].length;
                                bytes = Math.floor((data.data.length * 3) / 4) - padding;
                            }
                            instance.record({
                                seq: typeof data.seq === 'number' ? data.seq : undefined,
                                timestamp: typeof data.timestamp === 'number' ? data.timestamp : undefined,
                                bytes,
                                srvTs: typeof data.srv_ts === 'number' ? data.srv_ts : undefined,
                                upMs: typeof data.up_ms === 'number' ? data.up_ms : undefined,
                                sampleRate: data.sampleRate,
                                clientId: data.clientId,
                                channel: data.channel,
                                screenName: data.screen_name
                            });
                            break;
                        }
                    }
                } catch (e) {
                    if (global.console) console.warn('[metrics] hook failed', e);
                }
            }
            return orig(data);
        };

        return wt;
    }

    // Aplica hook se instância já existir
    if (global.walkieTalkie) hookWalkieTalkie(global.walkieTalkie);

    // Envolve a classe para hookar instâncias futuras
    const _origWT = global.WalkieTalkie;
    if (typeof _origWT === 'function' && !_origWT.__metricsWrapped) {
        const Wrapped = function (...args) {
            const inst = new _origWT(...args);
            hookWalkieTalkie(inst);
            return inst;
        };
        Wrapped.prototype = _origWT.prototype;
        Wrapped.__metricsWrapped = true;
        global.WalkieTalkie = Wrapped;
    }

    global.__metrics.hook = hookWalkieTalkie;

})(typeof window !== 'undefined' ? window : globalThis);