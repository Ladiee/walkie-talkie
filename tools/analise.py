#!/usr/bin/env python3
"""
analise.py - le os CSVs do experimento e gera figuras e tabelas para o artigo.
 
Entradas (pasta --in, padrao 'out'):
    <runId>_<cenario>[__j<modo>]_client.csv    (__metrics.csv() no receptor)
    <runId>_<cenario>[__j<modo>]_playout.csv   (__playout.csv() no receptor)
  Sem sufixo __j<modo> o arquivo e tratado como modo '0' (sem buffer).
  Um prefixo de 8 hex + '-' (colocado por uploads) e ignorado.
 
Saidas (pasta --out, padrao 'resultados'):
    figs/*.png e *.pdf
    tabelas/*.csv e *.tex   (booktabs)
 
Uso:
    python3 analise.py --in out --out resultados [--run <runId>] [--frame-ms 85.333]
"""
import argparse
import re
import sys
from pathlib import Path
 
import numpy as np
import pandas as pd
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
 
FRAME_MS = 4096 / 48000 * 1000          # janela de captura
ORDER = ['C0', 'C1-d50', 'C1-d100', 'C1-d200', 'C2-j10', 'C2-j30', 'C2-j50',
         'C3-l1', 'C3-l3', 'C3-l5', 'C4-r2000', 'C4-r1200', 'C4-r512', 'C5-mobile']
MODE_ORDER = ['0', '40', '80', '120', 'adaptive']
MODE_LABEL = {'0': 'sem buffer', '40': '40 ms', '80': '80 ms', '120': '120 ms', 'adaptive': 'adaptativo'}
 
COLS18 = ['transmissionId', 'clientId', 'channel', 'screenName', 'synthetic', 'i', 'seq',
          'senderTs', 'arrivalEpoch', 'delayMs', 'upMs', 'downMs', 'e2eMs', 'mouthMs',
          'interarrivalMs', 'jitter', 'bytes', 'outOfOrder']
COLS14 = ['transmissionId', 'clientId', 'channel', 'screenName', 'synthetic', 'i', 'seq',
          'senderTs', 'arrivalEpoch', 'delayMs', 'interarrivalMs', 'jitter', 'bytes', 'outOfOrder']
 
NAME_RE = re.compile(
    r'^(?:[0-9a-f]{8}-)?(?P<run>\d{4}-\d\d-\d\dT[\d-]+Z)_(?P<sc>.+?)(?:__j(?P<mode>[^_]+))?_(?P<kind>client|playout)\.csv$')
 
plt.rcParams.update({
    'figure.dpi': 120, 'savefig.dpi': 200, 'font.size': 10, 'axes.grid': True,
    'grid.alpha': 0.3, 'axes.spines.top': False, 'axes.spines.right': False,
    'figure.constrained_layout.use': True,
})
 
 
# ----------------------------------------------------------------- leitura
def read_client(path):
    """Le o CSV tolerando cabecalho com menos colunas que as linhas."""
    raw = pd.read_csv(path, header=None, skiprows=1, dtype=str, keep_default_na=False)
    n = raw.shape[1]
    names = COLS18 if n == 18 else COLS14 if n == 14 else None
    if names is None:
        raise ValueError(f'{path.name}: {n} colunas (esperado 14 ou 18)')
    raw.columns = names
    for c in names:
        if c not in ('transmissionId', 'clientId', 'channel', 'screenName'):
            raw[c] = pd.to_numeric(raw[c], errors='coerce')
    for c in ('upMs', 'downMs', 'e2eMs', 'mouthMs'):
        if c not in raw:
            raw[c] = np.nan
    return raw
 
 
def load(indir, run=None):
    clients, playouts = [], []
    for p in sorted(Path(indir).glob('*.csv')):
        m = NAME_RE.match(p.name)
        if not m or (run and m['run'] != run):
            continue
        sc, mode, kind = m['sc'], m['mode'] or '0', m['kind']
        try:
            df = read_client(p) if kind == 'client' else pd.read_csv(p)
        except Exception as e:                      # arquivo vazio/corrompido
            print(f'  ! ignorando {p.name}: {e}', file=sys.stderr)
            continue
        if df.empty:
            continue
        df['scenario'], df['mode'], df['run'] = sc, mode, m['run']
        (clients if kind == 'client' else playouts).append(df)
    C = pd.concat(clients, ignore_index=True) if clients else pd.DataFrame()
    P = pd.concat(playouts, ignore_index=True) if playouts else pd.DataFrame()
    return C, P
 
 
def sc_key(s):
    return ORDER.index(s) if s in ORDER else len(ORDER)
 
 
def sc_sorted(names):
    return sorted(set(names), key=lambda s: (sc_key(s), s))
 
 
def mode_sorted(names):
    return sorted(set(names), key=lambda m: MODE_ORDER.index(m) if m in MODE_ORDER else 99)
 
 
# ------------------------------------------------------------ metricas client
def delay_series(C):
    """Atraso e2e (bocas->orelha da rede): e2eMs se existir, senao delayMs."""
    e2e = C['e2eMs'].where(C['e2eMs'].notna(), C['delayMs'])
    return e2e
 
 
def per_tx(C):
    """Metricas por transmissao: perda por buracos de seq, taxa recebida."""
    rows = []
    for (sc, mode, tx), g in C[C['synthetic'] != 1].groupby(['scenario', 'mode', 'transmissionId']):
        g = g.dropna(subset=['seq'])
        if g.empty:
            continue
        exp = int(g['seq'].max()) + 1
        got = g['seq'].nunique()
        span = (g['arrivalEpoch'].max() - g['arrivalEpoch'].min()) / 1000
        kbps = g['bytes'].sum() * 8 / span / 1000 if span > 0 else np.nan
        rows.append(dict(scenario=sc, mode=mode, tx=tx, expected=exp, received=got,
                         lost=exp - got, loss_pct=100 * (exp - got) / exp,
                         ooo=int(g['outOfOrder'].fillna(0).sum()),
                         jitter_ms=g['jitter'].iloc[-1], kbps=kbps))
    return pd.DataFrame(rows)
 
 
def summarize_client(C, T):
    C = C[C['synthetic'] != 1].copy()
    C['d'] = delay_series(C)
    out = []
    for (sc, mode), g in C.groupby(['scenario', 'mode']):
        d = g['d'].dropna()
        ia = g['interarrivalMs'].dropna()
        t = T[(T.scenario == sc) & (T['mode'] == mode)]
        out.append(dict(
            scenario=sc, mode=mode, falas=len(t), blocos=len(g),
            atraso_med=d.mean(), atraso_p50=d.median(), atraso_p95=d.quantile(.95),
            atraso_max=d.max(), atraso_dp=d.std(),
            jitter_rfc=t['jitter_ms'].mean(),
            interarr_dp=ia.std(),
            perda_pct=100 * t['lost'].sum() / max(t['expected'].sum(), 1),
            ooo=int(t['ooo'].sum()),
            kbps=t['kbps'].mean()))
    S = pd.DataFrame(out)
    S['_k'] = S['scenario'].map(sc_key)
    return S.sort_values(['_k', 'scenario', 'mode']).drop(columns='_k').reset_index(drop=True)
 
 
# ------------------------------------------------------------ metricas playout
def summarize_playout(P):
    out = []
    for (sc, mode), g in P.groupby(['scenario', 'mode']):
        n = len(g)
        a = g['action'].value_counts()
        under, drop, ooo, over = (int(a.get(k, 0)) for k in ('underrun', 'drop', 'ooo', 'overlap'))
        played = g[~g['action'].isin(['drop', 'ooo'])]
        out.append(dict(
            scenario=sc, mode=mode, blocos=n, underruns=under, descartes=drop, ooo=ooo,
            sobreposicoes=over, lacuna_ms=g['gapMs'].sum(),
            perda_efetiva_pct=100 * (under + drop + ooo + over) / n if n else np.nan,
            playout_med=played['playoutMs'].mean(), playout_p95=played['playoutMs'].quantile(.95)))
    S = pd.DataFrame(out)
    S['_k'] = S['scenario'].map(sc_key)
    S['_m'] = S['mode'].map(lambda m: MODE_ORDER.index(m) if m in MODE_ORDER else 99)
    return S.sort_values(['_k', 'scenario', '_m']).drop(columns=['_k', '_m']).reset_index(drop=True)
 
 
def mouth_to_ear(C, P, frame_ms):
    """Atraso boca-ouvido = e2e (rede) + janela de captura + espera no buffer."""
    c = C[C['synthetic'] != 1].copy()
    c['net'] = delay_series(c)
    c = c[['scenario', 'mode', 'clientId', 'channel', 'seq', 'net']].copy()
    p = P[P['action'].isin(['play', 'underrun', 'overlap'])][
        ['scenario', 'mode', 'clientId', 'channel', 'seq', 'playoutMs']].copy()
    for df in (c, p):
        df['channel'] = df['channel'].astype(str)
    m = c.merge(p, on=['scenario', 'mode', 'clientId', 'channel', 'seq'], how='inner')
    m['m2e'] = m['net'] + frame_ms + m['playoutMs']
    return m
 
 
# --------------------------------------------------------------------- saida
def save_fig(fig, figdir, name):
    fig.savefig(figdir / f'{name}.png')
    fig.savefig(figdir / f'{name}.pdf')
    plt.close(fig)
    print(f'  fig  {name}')
 
 
def tex_escape(s):
    return str(s).replace('\\', r'\textbackslash{}').replace('_', r'\_').replace('%', r'\%').replace('&', r'\&')
 
 
def save_table(df, tabdir, name, caption, label, fmt=None, colnames=None):
    df.to_csv(tabdir / f'{name}.csv', index=False, float_format='%.3f')
    fmt = fmt or {}
    colnames = colnames or {}
    cols = list(df.columns)
    lines = [r'\begin{table}[htbp]', r'\centering', r'\small',
             rf'\caption{{{caption}}}', rf'\label{{{label}}}',
             r'\begin{tabular}{' + 'l' * sum(df[c].dtype == object for c in cols)
             + 'r' * sum(df[c].dtype != object for c in cols) + '}', r'\toprule',
             ' & '.join(tex_escape(colnames.get(c, c)) for c in cols) + r' \\', r'\midrule']
    prev = None
    for _, r in df.iterrows():
        cells = []
        for c in cols:
            v = r[c]
            if isinstance(v, float) and np.isnan(v):
                cells.append('--')
            elif isinstance(v, (float, np.floating)):
                cells.append(fmt.get(c, '{:.1f}').format(v))
            else:
                cells.append(tex_escape(v))
        # separador entre cenarios
        if prev is not None and 'scenario' in cols and r['scenario'] != prev:
            lines.append(r'\midrule')
        prev = r['scenario'] if 'scenario' in cols else None
        lines.append(' & '.join(cells) + r' \\')
    lines += [r'\bottomrule', r'\end{tabular}', r'\end{table}']
    (tabdir / f'{name}.tex').write_text('\n'.join(lines) + '\n', encoding='utf-8')
    print(f'  tab  {name}')
 
 
# -------------------------------------------------------------------- figuras
def fig_delay_box(C, figdir, mode='0'):
    g = C[(C['mode'] == mode) & (C['synthetic'] != 1)].copy()
    g['d'] = delay_series(g)
    sc = sc_sorted(g['scenario'])
    data = [g[g.scenario == s]['d'].dropna().values for s in sc]
    if not any(len(d) for d in data):
        return
    fig, ax = plt.subplots(figsize=(max(6, 0.7 * len(sc) + 2), 4))
    ax.boxplot(data, showfliers=False, whis=(5, 95), patch_artist=True,
               boxprops=dict(facecolor='#9ecae1'), medianprops=dict(color='k'))
    ax.set_xticks(range(1, len(sc) + 1), sc, rotation=45, ha='right')
    ax.set_ylabel('Atraso de rede por bloco (ms)')
    ax.set_title('Atraso fim a fim por cenário (caixa: quartis; barras: P5–P95)')
    save_fig(fig, figdir, 'atraso_por_cenario')
 
 
def fig_delay_cdf(C, figdir, mode='0'):
    g = C[(C['mode'] == mode) & (C['synthetic'] != 1)].copy()
    g['d'] = delay_series(g)
    sc = sc_sorted(g['scenario'])
    if not sc:
        return
    fig, ax = plt.subplots(figsize=(6.5, 4))
    cmap = plt.get_cmap('tab20')
    for i, s in enumerate(sc):
        d = np.sort(g[g.scenario == s]['d'].dropna().values)
        if len(d):
            ax.plot(d, np.arange(1, len(d) + 1) / len(d), label=s, color=cmap(i % 20), lw=1.4)
    ax.set_xscale('log')
    ax.set_xlabel('Atraso de rede (ms, escala log)')
    ax.set_ylabel('Fração dos blocos (CDF)')
    ax.legend(ncol=2, fontsize=7)
    ax.set_title('Distribuição acumulada do atraso')
    save_fig(fig, figdir, 'atraso_cdf')
 
 
def fig_time_series(C, figdir, mode='0'):
    g = C[(C['mode'] == mode) & (C['synthetic'] != 1)].copy()
    g['d'] = delay_series(g)
    sc = sc_sorted(g['scenario'])
    if not sc:
        return
    n = len(sc)
    fig, axs = plt.subplots(n, 1, figsize=(7, 1.9 * n), sharex=False, squeeze=False)
    for ax, s in zip(axs[:, 0], sc):
        h = g[g.scenario == s].sort_values('arrivalEpoch')
        t = (h['arrivalEpoch'] - h['arrivalEpoch'].min()) / 1000
        ax.plot(t, h['d'], lw=.7)
        ax.set_ylabel('ms')
        ax.set_title(s, fontsize=9, loc='left')
    axs[-1, 0].set_xlabel('Tempo desde o 1º bloco (s)')
    save_fig(fig, figdir, 'atraso_serie_temporal')
 
 
def fig_jitter_loss(T, figdir, mode='0'):
    t = T[T['mode'] == mode]
    if t.empty:
        return
    sc = sc_sorted(t['scenario'])
    j = [t[t.scenario == s]['jitter_ms'].mean() for s in sc]
    l = [t[t.scenario == s]['lost'].sum() / max(t[t.scenario == s]['expected'].sum(), 1) * 100 for s in sc]
    fig, axs = plt.subplots(1, 2, figsize=(max(8, 0.9 * len(sc) + 3), 3.8))
    axs[0].bar(sc, j, color='#fd8d3c')
    axs[0].set_ylabel('Jitter RFC 3550 (ms)')
    axs[0].set_title('Jitter ao fim de cada fala (média)')
    axs[1].bar(sc, l, color='#de2d26')
    axs[1].set_ylabel('Blocos faltando (%)')
    axs[1].set_title('Perda detectada por buracos de seq')
    for ax in axs:
        ax.tick_params(axis='x', rotation=45)
        for lab in ax.get_xticklabels():
            lab.set_ha('right')
    save_fig(fig, figdir, 'jitter_e_perda')
 
 
def fig_bandwidth(T, figdir, mode='0'):
    t = T[T['mode'] == mode]
    if t.empty:
        return
    sc = sc_sorted(t['scenario'])
    v = [t[t.scenario == s]['kbps'].mean() for s in sc]
    fig, ax = plt.subplots(figsize=(max(6, 0.7 * len(sc) + 2), 3.8))
    ax.bar(sc, v, color='#74c476')
    ax.set_ylabel('Taxa recebida (kb/s)')
    ax.set_title('Banda utilizada pelo fluxo de áudio')
    ax.tick_params(axis='x', rotation=45)
    for lab in ax.get_xticklabels():
        lab.set_ha('right')
    save_fig(fig, figdir, 'banda_recebida')
 
 
def fig_buffer_bars(PS, figdir):
    """Perda efetiva e playout medio por modo, um grupo por cenario."""
    if PS.empty:
        return
    sc = sc_sorted(PS['scenario'])
    modes = mode_sorted(PS['mode'])
    w = 0.8 / len(modes)
    cmap = plt.get_cmap('viridis')
    fig, axs = plt.subplots(1, 2, figsize=(max(9, 1.2 * len(sc) + 4), 4))
    for ax, col, yl, ti in (
            (axs[0], 'perda_efetiva_pct', 'Perda efetiva (%)', 'Perda efetiva por modo de buffer'),
            (axs[1], 'playout_med', 'Espera no buffer (ms)', 'Atraso adicionado pelo buffer')):
        for k, m in enumerate(modes):
            vals = [PS[(PS.scenario == s) & (PS['mode'] == m)][col].mean() for s in sc]
            ax.bar(np.arange(len(sc)) + k * w - 0.4 + w / 2, vals, w,
                   label=MODE_LABEL.get(m, m), color=cmap(k / max(len(modes) - 1, 1)))
        ax.set_xticks(range(len(sc)), sc, rotation=45, ha='right')
        ax.set_ylabel(yl)
        ax.set_title(ti)
    axs[0].legend(fontsize=8)
    save_fig(fig, figdir, 'buffer_perda_e_espera')
 
 
def fig_tradeoff(PS, figdir):
    """Atraso x perda efetiva: cada ponto e um modo; um painel por cenario."""
    if PS.empty:
        return
    sc = sc_sorted(PS['scenario'])
    cols = min(4, len(sc))
    rows = int(np.ceil(len(sc) / cols))
    fig, axs = plt.subplots(rows, cols, figsize=(3.2 * cols, 2.8 * rows), squeeze=False)
    cmap = plt.get_cmap('viridis')
    modes = mode_sorted(PS['mode'])
    for ax, s in zip(axs.ravel(), sc):
        for k, m in enumerate(modes):
            r = PS[(PS.scenario == s) & (PS['mode'] == m)]
            if r.empty:
                continue
            ax.scatter(r['playout_med'], r['perda_efetiva_pct'], s=45,
                       color=cmap(k / max(len(modes) - 1, 1)), label=MODE_LABEL.get(m, m), zorder=3)
        ax.set_title(s, fontsize=9)
        ax.set_xlabel('Espera no buffer (ms)', fontsize=8)
        ax.set_ylabel('Perda efetiva (%)', fontsize=8)
    for ax in axs.ravel()[len(sc):]:
        ax.axis('off')
    h, l = axs.ravel()[0].get_legend_handles_labels()
    fig.legend(h, l, loc='lower right', fontsize=8)
    save_fig(fig, figdir, 'tradeoff_atraso_perda')
 
 
def fig_m2e(M, figdir):
    if M.empty:
        return
    sc = sc_sorted(M['scenario'])
    modes = mode_sorted(M['mode'])
    w = 0.8 / len(modes)
    cmap = plt.get_cmap('viridis')
    fig, ax = plt.subplots(figsize=(max(7, 1.1 * len(sc) + 3), 4))
    for k, m in enumerate(modes):
        vals = [M[(M.scenario == s) & (M['mode'] == m)]['m2e'].mean() for s in sc]
        ax.bar(np.arange(len(sc)) + k * w - 0.4 + w / 2, vals, w,
               label=MODE_LABEL.get(m, m), color=cmap(k / max(len(modes) - 1, 1)))
    ax.axhline(150, ls='--', color='gray', lw=1)
    ax.text(len(sc) - 0.5, 153, 'limite recomendado ITU-T G.114 (150 ms)', ha='right', fontsize=8, color='gray')
    ax.set_xticks(range(len(sc)), sc, rotation=45, ha='right')
    ax.set_ylabel('Atraso boca-ouvido médio (ms)')
    ax.set_title('Atraso boca-ouvido = rede + captura + buffer')
    ax.legend(fontsize=8)
    save_fig(fig, figdir, 'boca_ouvido')
 
 
def fig_playout_timeline(P, figdir):
    """Eventos do buffer ao longo da fala (um cenario/modo por linha)."""
    if P.empty:
        return
    keys = [(s, m) for s in sc_sorted(P['scenario']) for m in mode_sorted(P[P.scenario == s]['mode'])]
    keys = keys[:12]
    colors = {'play': '#bdbdbd', 'underrun': '#de2d26', 'overlap': '#fd8d3c', 'drop': '#6a51a3', 'ooo': '#08519c'}
    fig, axs = plt.subplots(len(keys), 1, figsize=(7, 1.1 * len(keys) + 0.8), sharex=False, squeeze=False)
    for ax, (s, m) in zip(axs[:, 0], keys):
        g = P[(P.scenario == s) & (P['mode'] == m)].sort_values('t_ms')
        t = (g['t_ms'] - g['t_ms'].min()) / 1000
        for a, c in colors.items():
            x = t[g['action'] == a]
            ax.vlines(x, 0, 1, color=c, lw=.8, label=a)
        ax.set_yticks([])
        ax.set_ylabel(f'{s}\n{MODE_LABEL.get(m, m)}', rotation=0, ha='right', va='center', fontsize=7)
    axs[-1, 0].set_xlabel('Tempo (s)')
    h, l = [], []
    for a, c in colors.items():
        h.append(plt.Line2D([0], [0], color=c, lw=2)); l.append(a)
    fig.legend(h, l, ncol=5, loc='upper center', fontsize=8)
    save_fig(fig, figdir, 'buffer_linha_do_tempo')
 
 
# ----------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--in', dest='indir', default='out')
    ap.add_argument('--out', default='resultados')
    ap.add_argument('--run', default=None, help='filtra por runId (timestamp do nome)')
    ap.add_argument('--frame-ms', type=float, default=FRAME_MS)
    a = ap.parse_args()
 
    C, P = load(a.indir, a.run)
    if C.empty and P.empty:
        sys.exit(f'nenhum CSV reconhecido em {a.indir!r}')
    out = Path(a.out)
    figdir, tabdir = out / 'figs', out / 'tabelas'
    figdir.mkdir(parents=True, exist_ok=True)
    tabdir.mkdir(parents=True, exist_ok=True)
    print(f'{len(C)} linhas client, {len(P)} linhas playout; '
          f'cenarios: {", ".join(sc_sorted(pd.concat([C.get("scenario", pd.Series(dtype=str)), P.get("scenario", pd.Series(dtype=str))])))}')
 
    base_mode = '0' if (not C.empty and (C['mode'] == '0').any()) else (C['mode'].iloc[0] if not C.empty else '0')
 
    if not C.empty:
        T = per_tx(C)
        S = summarize_client(C, T)
        S0 = S[S['mode'] == base_mode].drop(columns='mode')
        save_table(
            S0[['scenario', 'falas', 'blocos', 'atraso_med', 'atraso_p50', 'atraso_p95',
                'atraso_max', 'jitter_rfc', 'perda_pct', 'kbps']],
            tabdir, 'resumo_rede',
            'Resumo das métricas de rede por cenário (sem buffer de reprodução).', 'tab:resumo-rede',
            fmt={'perda_pct': '{:.2f}', 'kbps': '{:.0f}', 'jitter_rfc': '{:.2f}'},
            colnames={'scenario': 'Cenário', 'falas': 'Falas', 'blocos': 'Blocos',
                      'atraso_med': 'Atraso méd. (ms)', 'atraso_p50': 'P50 (ms)', 'atraso_p95': 'P95 (ms)',
                      'atraso_max': 'Máx. (ms)', 'jitter_rfc': 'Jitter (ms)', 'perda_pct': 'Perda (\\%)',
                      'kbps': 'Taxa (kb/s)'})
        S.to_csv(tabdir / 'resumo_rede_todos_modos.csv', index=False, float_format='%.3f')
        fig_delay_box(C, figdir, base_mode)
        fig_delay_cdf(C, figdir, base_mode)
        fig_time_series(C, figdir, base_mode)
        fig_jitter_loss(T, figdir, base_mode)
        fig_bandwidth(T, figdir, base_mode)
 
    if not P.empty:
        PS = summarize_playout(P)
        save_table(
            PS[['scenario', 'mode', 'blocos', 'underruns', 'descartes', 'sobreposicoes',
                'lacuna_ms', 'perda_efetiva_pct', 'playout_med', 'playout_p95']],
            tabdir, 'resumo_buffer',
            'Efeito do buffer de reprodução: contadores de perda efetiva e espera média.', 'tab:resumo-buffer',
            fmt={'perda_efetiva_pct': '{:.1f}', 'lacuna_ms': '{:.0f}'},
            colnames={'scenario': 'Cenário', 'mode': 'Modo', 'blocos': 'Blocos', 'underruns': 'Underruns',
                      'descartes': 'Descartes', 'sobreposicoes': 'Sobrep.', 'lacuna_ms': 'Lacuna (ms)',
                      'perda_efetiva_pct': 'Perda ef. (\\%)', 'playout_med': 'Espera méd. (ms)',
                      'playout_p95': 'Espera P95 (ms)'})
        fig_buffer_bars(PS, figdir)
        fig_tradeoff(PS, figdir)
        fig_playout_timeline(P, figdir)
 
        if not C.empty:
            M = mouth_to_ear(C, P, a.frame_ms)
            if not M.empty:
                MS = (M.groupby(['scenario', 'mode'])['m2e']
                        .agg(m2e_med='mean', m2e_p95=lambda x: x.quantile(.95)).reset_index())
                MS['_k'] = MS['scenario'].map(sc_key)
                MS['_m'] = MS['mode'].map(lambda m: MODE_ORDER.index(m) if m in MODE_ORDER else 99)
                MS = MS.sort_values(['_k', 'scenario', '_m']).drop(columns=['_k', '_m'])
                save_table(MS, tabdir, 'boca_ouvido',
                           'Atraso boca-ouvido (rede + captura + buffer) por cenário e modo.', 'tab:m2e',
                           colnames={'scenario': 'Cenário', 'mode': 'Modo',
                                     'm2e_med': 'Médio (ms)', 'm2e_p95': 'P95 (ms)'})
                fig_m2e(M, figdir)
            else:
                print('  ! nenhum par (clientId, seq) em comum entre client e playout; sem boca-ouvido')
    print(f'\nPronto: {out.resolve()}')
 
 
if __name__ == '__main__':
    main()
 