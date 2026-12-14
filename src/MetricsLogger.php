<?php
/**
 * Log de metricas no servidor (para experimentos de VoIP/tempo real).
 *
 * Gera tres CSVs (append), prefixo = METRICS_LOG_PATH (padrao: data/server-metrics):
 *   <prefixo>-blocks.csv : uma linha por bloco de audio recebido
 *   <prefixo>-tx.csv     : uma linha por transmissao (resumo no push_to_talk_end)
 *   <prefixo>-sys.csv    : amostras de sistema (atraso do laco de eventos, memoria)
 *
 * Variaveis de ambiente:
 *   METRICS_LOG_ENABLED=true   liga o log (padrao: desligado)
 *   METRICS_LOG_PATH=...       prefixo dos arquivos
 *   METRICS_RUN_ID=...         id da rodada (padrao: data/hora de inicio)
 *   METRICS_SCENARIO=...       rotulo do cenario (ex.: C3-loss3); pode ser trocado
 *                              em tempo de execucao com a mensagem metrics_tag
 *
 * Desenho: nada e escrito em disco no caminho quente do audio. As linhas ficam
 * em memoria e sao descarregadas em lotes (FLUSH_EVERY) e no fim de cada
 * transmissao. Duracoes usam hrtime() (monotonico); instantes usam microtime().
 */

namespace WalkieTalkie;

class MetricsLogger
{
    public bool $enabled;

    private string $runId;
    private string $scenario;
    private string $prefix;
    private array $fh = [];
    private array $buf = ['blocks' => [], 'tx' => [], 'sys' => []];
    private array $tx = [];            // estado por transmissao: "resourceId|canal"
    private float $lastSampleMs;
    private const FLUSH_EVERY = 100;

    private const HEADERS = [
        'blocks' => [
            'run_id', 'scenario', 't_srv_in_ms', 'channel', 'sender_rid', 'client_id',
            'seq', 'client_ts', 'up_raw_ms', 'up_ms', 'interarrival_ms', 'jitter_up_ms',
            'frame_bytes', 'audio_bytes', 'sample_rate', 'frame_ms',
            'n_receivers', 'proc_ms', 'lost_before', 'ooo',
        ],
        'tx' => [
            'run_id', 'scenario', 'channel', 'sender_rid', 'client_id', 'screen_name',
            't_start_ms', 't_end_ms', 'wall_ms', 'blocks', 'frame_bytes_sum', 'audio_ms',
            'bitrate_kbps', 'first_seq', 'last_seq', 'lost', 'ooo', 'jitter_up_ms',
            'up_avg_ms', 'up_p50_ms', 'up_p95_ms', 'up_max_ms',
            'proc_avg_ms', 'proc_max_ms', 'receivers_max', 'clk_off_ms', 'clk_rtt_ms',
        ],
        'sys' => ['run_id', 'scenario', 't_ms', 'loop_lag_ms', 'mem_mb', 'clients', 'active_tx'],
    ];

    public function __construct(?string $prefix = null)
    {
        $this->enabled = filter_var($_ENV['METRICS_LOG_ENABLED'] ?? 'false', FILTER_VALIDATE_BOOLEAN);
        $this->runId = $_ENV['METRICS_RUN_ID'] ?? date('Ymd_His');
        $this->scenario = $_ENV['METRICS_SCENARIO'] ?? 'unset';
        $this->prefix = $prefix ?? ($_ENV['METRICS_LOG_PATH'] ?? (__DIR__ . '/../data/server-metrics'));
        $this->lastSampleMs = hrtime(true) / 1e6;

        if ($this->enabled) {
            echo "Metrics log: ON (run {$this->runId}, scenario {$this->scenario}, prefix {$this->prefix})\n";
        }
    }

    public function __destruct()
    {
        $this->flush();
    }

    /** Troca rotulo de cenario/rodada sem reiniciar o servidor (harness de testes). */
    public function tag(?string $scenario, ?string $runId = null): void
    {
        $this->flush();
        if ($scenario !== null && $scenario !== '') {
            $this->scenario = preg_replace('/[^A-Za-z0-9_.\-]/', '_', $scenario);
        }
        if ($runId !== null && $runId !== '') {
            $this->runId = preg_replace('/[^A-Za-z0-9_.\-]/', '_', $runId);
        }
    }

    /** Chamar na PRIMEIRA linha de onMessage, antes do json_decode. */
    public function begin(): array
    {
        return ['ms' => microtime(true) * 1000, 'h' => hrtime(true)];
    }

    // ------------------------------------------------------------------
    // Ciclo da transmissao
    // ------------------------------------------------------------------

    public function pttStart(int $rid, string $channel, ?string $clientId, ?string $screenName, array $data, array $t): void
    {
        if (!$this->enabled) return;
        $this->tx[$rid . '|' . $channel] = $this->newTx($rid, $channel, $clientId, $screenName, $data, $t['ms']);
    }

    /**
     * Chamar antes do fan-out. Retorna campos para anexar a mensagem encaminhada
     * (srv_ts, up_ms) mais o estado interno que deve ser devolvido a sent().
     */
    public function arrive(array $t, int $rid, string $channel, array $data, int $frameBytes): ?array
    {
        if (!$this->enabled) return null;

        $key = $rid . '|' . $channel;
        if (!isset($this->tx[$key])) {
            // audio sem push_to_talk_start (CLI, bots): abre transmissao implicita
            $this->tx[$key] = $this->newTx($rid, $channel, $data['clientId'] ?? null, null, $data, $t['ms']);
        }
        $s =& $this->tx[$key];

        $srvIn = $t['ms'];
        $seq = isset($data['seq']) && is_numeric($data['seq']) ? (int)$data['seq'] : null;
        $cts = isset($data['timestamp']) && is_numeric($data['timestamp']) ? (float)$data['timestamp'] : null;
        $off = $s['off'] ?? 0.0;

        // atraso de subida: bruto (inclui offset de relogio) e corrigido
        $upRaw = $cts !== null ? $srvIn - $cts : null;
        $up = $upRaw !== null ? $upRaw - $off : null;

        // interchegada e jitter (RFC 3550) medidos no servidor
        $inter = $s['lastArr'] !== null ? $srvIn - $s['lastArr'] : null;
        if ($s['lastArr'] !== null && $cts !== null && $s['lastCts'] !== null) {
            $d = ($srvIn - $s['lastArr']) - ($cts - $s['lastCts']);
            $s['jitter'] += (abs($d) - $s['jitter']) / 16;
        }

        // sequencia
        $lostBefore = 0;
        $ooo = 0;
        if ($seq !== null) {
            if ($s['firstSeq'] === null) $s['firstSeq'] = $seq;
            if ($s['lastSeq'] !== null) {
                if ($seq > $s['lastSeq'] + 1) {
                    $lostBefore = $seq - $s['lastSeq'] - 1;
                    $s['lost'] += $lostBefore;
                } elseif ($seq <= $s['lastSeq']) {
                    $ooo = 1;
                    $s['ooo']++;
                }
            }
            if ($s['lastSeq'] === null || $seq > $s['lastSeq']) $s['lastSeq'] = $seq;
        }

        // tamanho do audio decodificado (sem decodificar o base64)
        $b64 = (string)($data['data'] ?? '');
        $len = strlen($b64);
        $audioBytes = intdiv($len * 3, 4) - substr_count(substr($b64, -2), '=');
        $sr = (int)($data['sampleRate'] ?? 0);
        $isPcm = ($data['format'] ?? '') === 'pcm16' && $sr > 0;
        $frameMs = $isPcm ? $audioBytes / 2 / $sr * 1000 : null;

        $s['blocks']++;
        $s['frameBytes'] += $frameBytes;
        if ($frameMs !== null) $s['audioMs'] += $frameMs;
        if ($up !== null) $s['up'][] = $up;
        $s['lastArr'] = $srvIn;
        $s['lastCts'] = $cts;

        $row = [
            $this->runId, $this->scenario, $this->f($srvIn), $channel, $rid, $s['clientId'],
            $seq, $cts !== null ? $this->f($cts) : '', $upRaw !== null ? $this->f($upRaw) : '',
            $up !== null ? $this->f($up) : '', $inter !== null ? $this->f($inter) : '',
            $this->f($s['jitter']), $frameBytes, $audioBytes, $sr ?: '',
            $frameMs !== null ? $this->f($frameMs) : '',
            null /* n_receivers */, null /* proc_ms */, $lostBefore, $ooo,
        ];

        return ['srv_ts' => round($srvIn, 3), 'up_ms' => $up !== null ? round($up, 3) : null,
                '_key' => $key, '_row' => $row];
    }

    /** Chamar depois do fan-out. */
    public function sent(?array $info, array $t, int $nReceivers): void
    {
        if (!$this->enabled || $info === null) return;

        $proc = (hrtime(true) - $t['h']) / 1e6;
        $row = $info['_row'];
        $row[16] = $nReceivers;
        $row[17] = $this->f($proc);
        $this->push('blocks', $row);

        if (isset($this->tx[$info['_key']])) {
            $s =& $this->tx[$info['_key']];
            $s['proc'][] = $proc;
            $s['rcvMax'] = max($s['rcvMax'], $nReceivers);
        }
    }

    public function pttEnd(int $rid, string $channel, array $t): void
    {
        if (!$this->enabled) return;
        $key = $rid . '|' . $channel;
        if (!isset($this->tx[$key])) return;
        $s = $this->tx[$key];
        unset($this->tx[$key]);

        $wall = $t['ms'] - $s['startMs'];
        $bits = $s['frameBytes'] * 8;
        $this->push('tx', [
            $this->runId, $this->scenario, $channel, $rid, $s['clientId'], $s['screen'],
            $this->f($s['startMs']), $this->f($t['ms']), $this->f($wall), $s['blocks'],
            $s['frameBytes'], $this->f($s['audioMs']),
            $wall > 0 ? $this->f($bits / $wall) : '',          // bits/ms = kb/s
            $s['firstSeq'] ?? '', $s['lastSeq'] ?? '', $s['lost'], $s['ooo'], $this->f($s['jitter']),
            $this->avg($s['up']), $this->pct($s['up'], 0.50), $this->pct($s['up'], 0.95), $this->pct($s['up'], 1.0),
            $this->avg($s['proc']), $this->pct($s['proc'], 1.0), $s['rcvMax'],
            $s['off'] !== null ? $this->f($s['off']) : '', $s['rtt'] !== null ? $this->f($s['rtt']) : '',
        ]);
        $this->flush();
    }

    /** Conexao fechada no meio da fala: descarrega o que existe. */
    public function drop(int $rid): void
    {
        foreach (array_keys($this->tx) as $key) {
            if (strpos($key, $rid . '|') === 0) {
                [, $channel] = explode('|', $key, 2);
                $this->pttEnd($rid, $channel, $this->begin());
            }
        }
    }

    // ------------------------------------------------------------------
    // Amostras de sistema (ligar a um timer periodico do laco de eventos)
    // ------------------------------------------------------------------

    /**
     * Ex.: $loop->addPeriodicTimer(1.0, fn() => $mx->sample(1000, count($clients)));
     * loop_lag = tempo real entre chamadas - intervalo esperado. Num servidor de
     * thread unica, valores altos indicam que o laco esta saturado (fan-out, JSON, SQLite).
     */
    public function sample(float $intervalMs, int $clients): void
    {
        if (!$this->enabled) return;
        $h = hrtime(true) / 1e6;
        $lag = ($h - $this->lastSampleMs) - $intervalMs;
        $this->lastSampleMs = $h;
        $this->push('sys', [
            $this->runId, $this->scenario, $this->f(microtime(true) * 1000), $this->f(max(0, $lag)),
            $this->f(memory_get_usage(true) / 1048576), $clients, count($this->tx),
        ]);
    }

    // ------------------------------------------------------------------
    // Internos
    // ------------------------------------------------------------------

    private function newTx(int $rid, string $channel, ?string $clientId, ?string $screen, array $data, float $startMs): array
    {
        return [
            'clientId' => $clientId ?? ('res_' . $rid), 'screen' => $screen ?? '',
            'startMs' => $startMs,
            'off' => isset($data['clk_off']) && is_numeric($data['clk_off']) ? (float)$data['clk_off'] : null,
            'rtt' => isset($data['clk_rtt']) && is_numeric($data['clk_rtt']) ? (float)$data['clk_rtt'] : null,
            'blocks' => 0, 'frameBytes' => 0, 'audioMs' => 0.0,
            'firstSeq' => null, 'lastSeq' => null, 'lost' => 0, 'ooo' => 0,
            'jitter' => 0.0, 'lastArr' => null, 'lastCts' => null,
            'up' => [], 'proc' => [], 'rcvMax' => 0,
        ];
    }

    private function f(float $v): string
    {
        return number_format($v, 3, '.', '');
    }

    private function avg(array $v): string
    {
        return $v ? $this->f(array_sum($v) / count($v)) : '';
    }

    private function pct(array $v, float $p): string
    {
        if (!$v) return '';
        sort($v);
        $i = (int)ceil($p * count($v)) - 1;
        return $this->f($v[max(0, $i)]);
    }

    private function push(string $kind, array $row): void
    {
        $this->buf[$kind][] = $row;
        if (count($this->buf[$kind]) >= self::FLUSH_EVERY) $this->flushKind($kind);
    }

    public function flush(): void
    {
        foreach (array_keys($this->buf) as $kind) $this->flushKind($kind);
    }

    private function flushKind(string $kind): void
    {
        if (!$this->buf[$kind]) return;
        if (!isset($this->fh[$kind])) {
            $path = "{$this->prefix}-{$kind}.csv";
            $new = !file_exists($path) || filesize($path) === 0;
            $h = @fopen($path, 'ab');
            if (!$h) {
                echo "Metrics log: cannot open {$path}, disabling\n";
                $this->enabled = false;
                $this->buf[$kind] = [];
                return;
            }
            if ($new) fputcsv($h, self::HEADERS[$kind], ',', '"', '');
            $this->fh[$kind] = $h;
        }
        foreach ($this->buf[$kind] as $row) fputcsv($this->fh[$kind], $row, ',', '"', '');
        fflush($this->fh[$kind]);
        $this->buf[$kind] = [];
    }
}