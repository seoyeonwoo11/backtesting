"""Plotly 차트 (대시보드와 HTML 리포트가 함께 쓴다)."""

from __future__ import annotations

import numpy as np
import pandas as pd
import plotly.graph_objects as go
from plotly.subplots import make_subplots

from .metrics import drawdown_series

# --- 색상 (역할별) ----------------------------------------------------------
INK = "#191919"
INK_2 = "#666666"
GRID = "#e7e7e7"
AXIS = "#c2c2c2"
STRATEGY_C = "#257de0"  # 전략
BENCH_C = "#f47230"  # 매수 후 보유
PRICE_C = "#666666"
OVERLAY_C = ["#00b894", "#f2a600", "#ee7fac", "#6a4ce2"]
BUY_C = "#008a17"
SELL_C = "#ec4647"
DIVERGING = [[0.0, "#dc3c3d"], [0.5, "#efefef"], [1.0, "#2370cd"]]
SEQUENTIAL = [[0.0, "#cce3fd"], [0.5, "#338ced"], [1.0, "#0e3d7e"]]
FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif'

def style_fig(fig: go.Figure, height: int) -> go.Figure:
    fig.update_layout(
        height=height,
        margin=dict(l=10, r=10, t=30, b=10),
        font=dict(family=FONT, color=INK_2, size=12),
        plot_bgcolor="#ffffff",
        paper_bgcolor="#ffffff",
        hovermode="x unified",
        legend=dict(orientation="h", yanchor="bottom", y=1.0, xanchor="left", x=0, font=dict(color=INK)),
        hoverlabel=dict(font=dict(family=FONT)),
    )
    fig.update_xaxes(showgrid=False, linecolor=AXIS, tickfont=dict(color=INK_2))
    fig.update_yaxes(gridcolor=GRID, zeroline=False, linecolor=AXIS, tickfont=dict(color=INK_2))
    return fig


def price_chart(result, candles: bool) -> go.Figure:
    df = result.data
    lines = result.strategy.indicators(df)
    overlays = [x for x in lines if x.overlay]
    lowers = [x for x in lines if not x.overlay]
    rows = 2 if lowers else 1
    fig = make_subplots(
        rows=rows, cols=1, shared_xaxes=True, vertical_spacing=0.04, row_heights=[0.72, 0.28] if lowers else [1.0]
    )
    if candles:
        fig.add_trace(
            go.Candlestick(
                x=df.index, open=df["Open"], high=df["High"], low=df["Low"], close=df["Close"], name="가격",
                increasing_line_color=BUY_C, decreasing_line_color=SELL_C, increasing_line_width=1, decreasing_line_width=1,
            ),
            row=1, col=1,
        )
        fig.update_xaxes(rangeslider_visible=False)
    else:
        fig.add_trace(go.Scatter(x=df.index, y=df["Close"], name="종가", line=dict(color=PRICE_C, width=1.5)), row=1, col=1)
    for i, line in enumerate(overlays):
        fig.add_trace(
            go.Scatter(x=line.values.index, y=line.values, name=line.name, line=dict(color=OVERLAY_C[i % len(OVERLAY_C)], width=1.5)),
            row=1, col=1,
        )
    fills = result.fills
    if not fills.empty:
        for side, symbol, color, label in (("buy", "triangle-up", BUY_C, "매수"), ("sell", "triangle-down", SELL_C, "매도")):
            f = fills[fills["side"] == side]
            if f.empty:
                continue
            fig.add_trace(
                go.Scatter(
                    x=f["date"], y=f["price"], mode="markers", name=label,
                    marker=dict(symbol=symbol, size=11, color=color, line=dict(color="#ffffff", width=1.5)),
                    customdata=np.stack([f["action"], f["shares"]], axis=-1),
                    hovertemplate=f"{label} %{{customdata[0]}}<br>$%{{y:,.2f}} × %{{customdata[1]:,.2f}}주<extra></extra>",
                ),
                row=1, col=1,
            )
    for i, line in enumerate(lowers):
        fig.add_trace(
            go.Scatter(x=line.values.index, y=line.values, name=line.name, line=dict(color=OVERLAY_C[i % len(OVERLAY_C)], width=1.5)),
            row=2, col=1,
        )
        for level in line.levels:
            fig.add_hline(y=level, line=dict(color=AXIS, width=1, dash="dot"), row=2, col=1)
    fig.update_yaxes(title_text="가격 ($)", row=1, col=1, title_font=dict(color=INK_2))
    return style_fig(fig, 560 if lowers else 460)


def equity_chart(result, log_scale: bool) -> go.Figure:
    eq = result.equity["equity"]
    bench = result.benchmark
    fig = make_subplots(rows=2, cols=1, shared_xaxes=True, vertical_spacing=0.05, row_heights=[0.68, 0.32])
    fig.add_trace(go.Scatter(x=eq.index, y=eq, name="전략", line=dict(color=STRATEGY_C, width=2), hovertemplate="$%{y:,.0f}"), row=1, col=1)
    fig.add_trace(go.Scatter(x=bench.index, y=bench, name="매수 후 보유", line=dict(color=BENCH_C, width=2), hovertemplate="$%{y:,.0f}"), row=1, col=1)
    dd = drawdown_series(eq) * 100
    dd_b = drawdown_series(bench) * 100
    fig.add_trace(
        go.Scatter(x=dd.index, y=dd, name="전략 낙폭", line=dict(color=STRATEGY_C, width=1.5), fill="tozeroy",
                   fillcolor="rgba(37,125,224,0.15)", hovertemplate="%{y:.1f}%", showlegend=False),
        row=2, col=1,
    )
    fig.add_trace(
        go.Scatter(x=dd_b.index, y=dd_b, name="매수 후 보유 낙폭", line=dict(color=BENCH_C, width=1.5),
                   hovertemplate="%{y:.1f}%", showlegend=False),
        row=2, col=1,
    )
    fig.update_yaxes(title_text="자산 ($)", type="log" if log_scale else "linear", row=1, col=1)
    fig.update_yaxes(title_text="낙폭 (%)", row=2, col=1)
    return style_fig(fig, 520)


def monthly_heatmap(table: pd.DataFrame) -> go.Figure:
    z = table.to_numpy() * 100
    months = [f"{m}월" for m in range(1, 13)] + ["연간"]
    finite = z[np.isfinite(z)]
    bound = max(abs(finite).max(), 1) if finite.size else 1
    text = [[("" if not np.isfinite(v) else f"{v:.1f}") for v in row] for row in z]
    fig = go.Figure(
        go.Heatmap(
            z=z, x=months, y=[str(y) for y in table.index], colorscale=DIVERGING, zmid=0, zmin=-bound, zmax=bound,
            text=text, texttemplate="%{text}", textfont=dict(size=11, color=INK), xgap=2, ygap=2,
            hovertemplate="%{y} %{x}: %{z:.2f}%<extra></extra>", colorbar=dict(title="%", thickness=10),
        )
    )
    fig.update_yaxes(autorange="reversed", type="category")
    fig = style_fig(fig, max(220, 34 * len(table) + 80))
    fig.update_layout(hovermode="closest")
    fig.update_yaxes(gridcolor="rgba(0,0,0,0)")
    return fig
