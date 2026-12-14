#!/usr/bin/env python3
"""
figuras_artigo.py - figuras e tabelas de destaque para o artigo, a partir dos CSVs
de resumo gerados pelo analise.py (resultados/tabelas/).

Uso:  python3 figuras_artigo.py --dir resultados [--out resultados/artigo]

Le:   tabelas/resumo_rede.csv, resumo_buffer.csv, boca_ouvido.csv
Gera: artigo/tradeoff_destaque.{png,pdf}   atraso x perda efetiva (6 cenarios)
      artigo/perda_destaque.{png,pdf}      perda efetiva por modo (cenarios sustentaveis)
      artigo/tab_rede.tex                  metricas de rede, sem buffer
      artigo/tab_buffer.tex                perda efetiva (%) e atraso boca-ouvido (ms) por modo
"""
import argparse
from pathlib import Path

import numpy as np
import pandas as pd
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

MODES = ['0', '40', '80', '120', 'adaptive']
LABEL = {'0': 'sem buffer', '40': '40 ms', '80': '80 ms', '120': '120 ms', 'adaptive': 'adaptativo'}
HEAD = {'0': 'Sem', '40': '40', '80': '80', '120': '120', 'adaptive': 'Adapt.'}
MARK = {'0': 'X', '40': 'o', '80': 's', '120': 'D', 'adaptive': '*'}
COLOR = {'0': '#7f7f7f', '40': '#1f77b4', '80': '#2ca02c', '120': '#ff7f0e', 'adaptive': '#d62728'}

# cenarios que cabem na rede disponivel (demanda ~1,04 Mb/s) e seus rotulos
SUSTAIN = ['C0', 'C1-d50', 'C1-d100', 'C1-d200', 'C2-j10', 'C2-j30', 'C2-j50',
           'C3-l1', 'C3-l3', 'C3-l5', 'C4-r2000', 'C4-r1200']
OVERLOAD = ['C4-r512', 'C5-mobile']           # demanda > banda: fila cresce sem limite
HIGHLIGHT = ['C0', 'C1-d100', 'C2-j30', 'C3-l3', 'C3-l5', 'C4-r1200']
NAME = {'C0': 'C0 (referência)', 'C1-d100': 'C1-d100 (100 ms/sentido)', 'C2-j30': 'C2-j30 (50±30 ms)',
        'C3-l3': 'C3-l3 (3% perda)', 'C3-l5': 'C3-l5 (5% perda)', 'C4-r1200': 'C4-r1200 (1,2 Mb/s)'}
DAGGER = {'C2-j50': r'$^{\dagger}$', 'C4-r512': r'$^{\ddagger}$', 'C5-mobile': r'$^{\ddagger}$'}

plt.rcParams.update({'savefig.dpi': 200, 'font.size': 9, 'axes.grid': True, 'grid.alpha': .3,
                     'axes.spines.top': False, 'axes.spines.right': False, 'figure.constrained_layout.use': True})


def tex_sc(s):
    return s.replace('_', r'\_') + DAGGER.get(s, '')


def save(fig, out, name):
    fig.savefig(out / f'{name}.png'); fig.savefig(out / f'{name}.pdf'); plt.close(fig)
    print('  fig', name)


def fig_tradeoff(M, out):
    fig, axs = plt.subplots(2, 3, figsize=(9, 5.4))
    for ax, sc in zip(axs.ravel(), HIGHLIGHT):
        for m in MODES:
            r = M[(M.scenario == sc) & (M['mode'] == m)]
            if r.empty:
                continue
            ax.scatter(r['m2e_med'], r['perda_efetiva_pct'], marker=MARK[m], s=70 if m == 'adaptive' else 45,
                       color=COLOR[m], label=LABEL[m], zorder=3)
        ax.axvline(150, ls='--', lw=1, color='gray')
        ax.set_title(NAME[sc], fontsize=9)
        ax.set_xlabel('Atraso boca-ouvido médio (ms)')
        ax.set_ylabel('Perda efetiva (%)')
        top = max(1.0, M[M.scenario == sc]['perda_efetiva_pct'].max())
        ax.set_ylim(-0.05 * top, 1.1 * top)
    h, l = axs[0, 0].get_legend_handles_labels()
    fig.legend(h, l, loc='outside lower center', ncol=5, fontsize=8)
    fig.suptitle('Troca atraso × degradação por modo de buffer (tracejado: 150 ms, ITU-T G.114)', fontsize=10)
    save(fig, out, 'tradeoff_destaque')


def fig_bars(M, out):
    sc = SUSTAIN
    w = 0.16
    fig, ax = plt.subplots(figsize=(9, 3.6))
    for k, m in enumerate(MODES):
        v = [M[(M.scenario == s) & (M['mode'] == m)]['perda_efetiva_pct'].mean() for s in sc]
        ax.bar(np.arange(len(sc)) + (k - 2) * w, v, w, color=COLOR[m], label=LABEL[m])
    ax.set_xticks(range(len(sc)), [s + ('†' if s in ('C2-j50',) else '') for s in sc], rotation=40, ha='right')
    ax.set_ylabel('Perda efetiva (%)')
    ax.set_title('Perda efetiva por modo de buffer (cenários sustentáveis)')
    h, l = ax.get_legend_handles_labels()
    fig.legend(h, l, loc='outside lower center', ncol=5, fontsize=8)
    save(fig, out, 'perda_destaque')


def table_rede(R, out):
    R = R.set_index('scenario')
    rows = []
    for s in SUSTAIN + OVERLOAD:
        r = R.loc[s]
        rows.append(' & '.join([tex_sc(s), f"{r.atraso_med:,.1f}", f"{r.atraso_p50:,.1f}", f"{r.atraso_p95:,.1f}",
                                f"{r.atraso_max:,.1f}", f"{r.jitter_rfc:.1f}", f"{r.perda_pct:.1f}"]
                               ).replace(',', r'\,').replace('.', '{,}') + r' \\')
        if s in ('C0', 'C1-d200', 'C2-j50', 'C3-l5', 'C4-r1200'):
            rows.append(r'\midrule')
    tex = '\n'.join([
        r'\begin{table}[htbp]', r'\centering', r'\small',
        r'\caption{Métricas de rede por cenário, sem buffer de reprodução (atraso fim a fim por bloco, em ms; '
        r'jitter RFC~3550 ao fim da fala; perda por buracos na sequência). '
        r'$^{\dagger}$Instável (ver Seção~\ref{sec:ameacas}). $^{\ddagger}$Regime de sobrecarga.}',
        r'\label{tab:rede}',
        r'\begin{tabular}{lrrrrrr}', r'\toprule',
        r'Cenário & Média & P50 & P95 & Máx. & Jitter & Perda (\%) \\', r'\midrule',
        *rows, r'\bottomrule', r'\end{tabular}', r'\end{table}', ''])
    (out / 'tab_rede.tex').write_text(tex, encoding='utf-8')
    print('  tab tab_rede')


def table_buffer(PB, M, out):
    d = PB.merge(M[['scenario', 'mode', 'm2e_med']], on=['scenario', 'mode'], how='left').set_index(['scenario', 'mode'])
    rows = []
    for s in SUSTAIN + [x for x in OVERLOAD if (x, '0') in d.index]:
        cells = []
        for m in MODES:
            r = d.loc[(s, m)]
            cells.append(f"{r.perda_efetiva_pct:.1f} & {r.m2e_med:.0f}")
        rows.append((tex_sc(s) + ' & ' + ' & '.join(cells)).replace('.', '{,}') + r' \\')
        if s in ('C0', 'C1-d200', 'C2-j50', 'C3-l5', 'C4-r1200'):
            rows.append(r'\midrule')
    head2 = ' & '.join(r'\multicolumn{2}{c}{' + HEAD[m] + '}' for m in MODES)
    tex = '\n'.join([
        r'\begin{table*}[htbp]', r'\centering', r'\footnotesize',
        r'\caption{Perda efetiva (\%) e atraso boca-ouvido médio (ms) por modo de buffer (40, 80 e 120~ms de '
        r'atraso-alvo; adaptativo). Perda efetiva $=(\text{underruns}+\text{descartes}+\text{fora de ordem}+'
        r'\text{sobreposições})/\text{blocos}$. $^{\dagger}$Instável; $^{\ddagger}$sobrecarga (a perda efetiva conta eventos, não a duração do silêncio).}',
        r'\label{tab:buffer}',
        r'\resizebox{\linewidth}{!}{%',
        r'\begin{tabular}{l' + 'rr' * len(MODES) + '}', r'\toprule',
        r'Cenário & ' + head2 + r' \\',
        '\\cmidrule(lr){2-3}\\cmidrule(lr){4-5}\\cmidrule(lr){6-7}\\cmidrule(lr){8-9}\\cmidrule(lr){10-11}',
        ' & ' + ' & '.join(['perda & atraso'] * len(MODES)) + r' \\', r'\midrule',
        *rows, r'\bottomrule', r'\end{tabular}}', r'\end{table*}', ''])
    (out / 'tab_buffer.tex').write_text(tex, encoding='utf-8')
    print('  tab tab_buffer')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dir', default='resultados')
    ap.add_argument('--out', default=None)
    a = ap.parse_args()
    tab = Path(a.dir) / 'tabelas'
    out = Path(a.out) if a.out else Path(a.dir) / 'artigo'
    out.mkdir(parents=True, exist_ok=True)
    R = pd.read_csv(tab / 'resumo_rede.csv')
    PB = pd.read_csv(tab / 'resumo_buffer.csv', dtype={'mode': str})
    M = pd.read_csv(tab / 'boca_ouvido.csv', dtype={'mode': str})
    M = M.merge(PB[['scenario', 'mode', 'perda_efetiva_pct']], on=['scenario', 'mode'])
    fig_tradeoff(M, out)
    fig_bars(M, out)
    table_rede(R, out)
    table_buffer(PB, M, out)
    print('Pronto:', out.resolve())


if __name__ == '__main__':
    main()