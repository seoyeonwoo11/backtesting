"""백테스트 웹 대시보드.

실행:  streamlit run app.py
"""

from __future__ import annotations

import datetime as dt
import math

import numpy as np
import pandas as pd
import plotly.graph_objects as go
import streamlit as st
from plotly.subplots import make_subplots

from backtester import (
    METRIC_INFO,
    STRATEGIES,
    BacktestConfig,
    format_metric,
    generate_sample_data,
    grid_search,
    load_csv,
    load_yfinance,
    period_returns,
    run_backtest,
)
from backtester.metrics import drawdown_series
from backtester.optimize import frange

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

st.set_page_config(page_title="백테스트 대시보드", layout="wide")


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


# --- 데이터 -----------------------------------------------------------------


@st.cache_data(ttl=3600, show_spinner="Yahoo Finance 에서 데이터를 받는 중...")
def cached_yfinance(ticker: str, start: dt.date, end: dt.date, interval: str) -> pd.DataFrame:
    # yfinance 의 end 는 해당 날짜를 포함하지 않으므로 하루 더한다.
    return load_yfinance(ticker, start=start, end=end + dt.timedelta(days=1), interval=interval)


@st.cache_data
def cached_csv(content: bytes) -> pd.DataFrame:
    import io

    return load_csv(io.BytesIO(content))


@st.cache_data
def cached_sample() -> pd.DataFrame:
    return generate_sample_data(seed=11)


def sidebar_data():
    st.sidebar.header("1. 데이터")
    source = st.sidebar.radio("데이터 출처", ["Yahoo Finance", "CSV 업로드", "샘플 데이터"], horizontal=False)
    label = ""
    df = None
    if source == "Yahoo Finance":
        ticker = st.sidebar.text_input("티커", value="AAPL", help="예: AAPL, MSFT, SPY, QQQ, TSLA")
        interval = st.sidebar.selectbox("봉 간격", ["1d", "1wk", "1mo"], format_func={"1d": "일봉", "1wk": "주봉", "1mo": "월봉"}.get)
        start = st.sidebar.date_input("시작일", value=dt.date(2015, 1, 1), min_value=dt.date(1970, 1, 1))
        end = st.sidebar.date_input("종료일", value=dt.date.today())
        label = ticker.strip().upper()
        try:
            df = cached_yfinance(label, start, end, interval)
        except Exception as exc:  # 네트워크·티커 오류를 화면에 보여준다
            st.error(f"데이터를 불러오지 못했습니다: {exc}")
            st.info("네트워크가 막혀 있다면 'CSV 업로드' 또는 '샘플 데이터'를 써 보세요.")
            st.stop()
    else:
        if source == "CSV 업로드":
            file = st.sidebar.file_uploader("OHLCV CSV", type=["csv"], help="Date, Open, High, Low, Close(, Volume, Adj Close) 컬럼")
            if file is None:
                st.info("왼쪽에서 CSV 파일을 올려 주세요. 필요한 컬럼: Date, Open, High, Low, Close (Volume, Adj Close 는 선택)")
                st.stop()
            try:
                df = cached_csv(file.getvalue())
            except Exception as exc:
                st.error(f"CSV 를 읽지 못했습니다: {exc}")
                st.stop()
            label = file.name.rsplit(".", 1)[0]
        else:
            df = cached_sample()
            label = "샘플 데이터 (가상)"
        lo, hi = df.index[0].date(), df.index[-1].date()
        start = st.sidebar.date_input("시작일", value=lo, min_value=lo, max_value=hi)
        end = st.sidebar.date_input("종료일", value=hi, min_value=lo, max_value=hi)
        df = df.loc[pd.Timestamp(start) : pd.Timestamp(end)]
    if len(df) < 30:
        st.error("선택한 기간의 데이터가 너무 적습니다 (30봉 이상 필요).")
        st.stop()
    return df, label


def param_key(strategy_name: str, key: str) -> str:
    return f"param::{strategy_name}::{key}"


def sidebar_strategy():
    st.sidebar.header("2. 전략")
    name = st.sidebar.selectbox("전략", list(STRATEGIES))
    cls = STRATEGIES[name]
    st.sidebar.caption(cls.description)
    values = {}
    for key, spec in cls.params.items():
        wkey = param_key(name, key)
        if wkey not in st.session_state:
            st.session_state[wkey] = spec.default if spec.is_int else float(spec.default)
        if spec.is_int:
            values[key] = st.sidebar.number_input(
                spec.label, min_value=spec.min, max_value=spec.max, step=spec.step, key=wkey, help=spec.help or None
            )
        else:
            values[key] = st.sidebar.number_input(
                spec.label,
                min_value=float(spec.min),
                max_value=float(spec.max),
                step=float(spec.step),
                key=wkey,
                format="%.2f",
                help=spec.help or None,
            )
    return name, cls, values


def sidebar_config() -> BacktestConfig:
    st.sidebar.header("3. 매매 설정")
    capital = st.sidebar.number_input("초기 자본 ($)", min_value=100.0, value=10_000.0, step=1_000.0, format="%.0f")
    c1, c2 = st.sidebar.columns(2)
    commission = c1.number_input("수수료 (%)", min_value=0.0, max_value=5.0, value=0.0, step=0.01, format="%.3f")
    fixed = c2.number_input("건당 수수료 ($)", min_value=0.0, value=0.0, step=0.5)
    slippage = st.sidebar.number_input("슬리피지 (bp, 0.01%)", min_value=0.0, max_value=500.0, value=5.0, step=1.0)
    size = st.sidebar.slider("투입 비율 (%)", min_value=5, max_value=100, value=100, step=5)
    c1, c2 = st.sidebar.columns(2)
    sl = c1.number_input("손절 (%)", min_value=0.0, max_value=99.0, value=0.0, step=1.0, help="0 이면 사용 안 함")
    tp = c2.number_input("익절 (%)", min_value=0.0, max_value=1000.0, value=0.0, step=1.0, help="0 이면 사용 안 함")
    allow_short = st.sidebar.checkbox("공매도(숏) 허용", value=False)
    fractional = st.sidebar.checkbox("소수점 주식 허용", value=False)
    rf = st.sidebar.number_input("무위험 수익률 (연 %)", min_value=0.0, max_value=20.0, value=0.0, step=0.25, help="샤프·소르티노 계산에 사용")
    return BacktestConfig(
        initial_capital=capital,
        commission=commission / 100,
        commission_fixed=fixed,
        slippage=slippage / 10_000,
        position_size=size / 100,
        allow_short=allow_short,
        fractional_shares=fractional,
        stop_loss=sl / 100 or None,
        take_profit=tp / 100 or None,
        risk_free_rate=rf / 100,
    )


# --- 차트 -------------------------------------------------------------------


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


# --- 화면 -------------------------------------------------------------------

KPI_KEYS = ["total_return", "cagr", "max_drawdown", "sharpe", "num_trades", "win_rate"]
COMPARE_KEYS = [
    "final_equity", "total_return", "cagr", "volatility", "sharpe", "sortino", "max_drawdown",
    "max_drawdown_days", "calmar", "exposure", "num_trades", "win_rate", "avg_win", "avg_loss",
    "profit_factor", "avg_bars_held",
]


def render_results(result, label: str):
    m, b = result.metrics, result.benchmark_metrics
    cols = st.columns(len(KPI_KEYS))
    for col, key in zip(cols, KPI_KEYS):
        delta = None
        if key in ("total_return", "cagr", "max_drawdown", "sharpe") and not math.isnan(b[key]) and not math.isnan(m[key]):
            diff = m[key] - b[key]
            delta = f"{diff * 100:+.1f}%p vs 보유" if METRIC_INFO[key][1] == "pct" else f"{diff:+.2f} vs 보유"
        col.metric(METRIC_INFO[key][0], format_metric(key, m[key]), delta=delta)

    st.subheader("자산 곡선과 낙폭")
    log_scale = st.toggle("로그 스케일", value=False)
    st.plotly_chart(equity_chart(result, log_scale), use_container_width=True)

    left, right = st.columns([3, 2])
    with left:
        st.subheader(f"가격과 매매 시점 — {label}")
        candles = st.toggle("캔들 차트", value=len(result.data) <= 400)
        st.plotly_chart(price_chart(result, candles), use_container_width=True)
    with right:
        st.subheader("성과 비교")
        rows = [
            {"지표": METRIC_INFO[k][0], "전략": format_metric(k, m[k]), "매수 후 보유": format_metric(k, b[k])}
            for k in COMPARE_KEYS
        ]
        st.dataframe(pd.DataFrame(rows), hide_index=True, use_container_width=True, height=600)

    st.subheader("월별 수익률 (%)")
    table = period_returns(result.equity["equity"])
    st.plotly_chart(monthly_heatmap(table), use_container_width=True)
    with st.expander("표로 보기"):
        st.dataframe((table * 100).round(2), use_container_width=True)

    st.subheader("거래 내역")
    trades = result.trades.copy()
    if trades.empty:
        st.info("이 기간에는 거래가 없었습니다.")
        return
    trades["return_pct"] = trades["return_pct"] * 100
    trades = trades.rename(
        columns={
            "direction": "방향", "entry_date": "진입일", "entry_price": "진입가", "exit_date": "청산일",
            "exit_price": "청산가", "shares": "수량", "pnl": "손익 ($)", "return_pct": "수익률 (%)",
            "bars_held": "보유 봉", "exit_reason": "청산 사유",
        }
    ).drop(columns=["is_open"])
    st.dataframe(
        trades,
        hide_index=True,
        use_container_width=True,
        column_config={
            "진입일": st.column_config.DateColumn(format="YYYY-MM-DD"),
            "청산일": st.column_config.DateColumn(format="YYYY-MM-DD"),
            "진입가": st.column_config.NumberColumn(format="$%.2f"),
            "청산가": st.column_config.NumberColumn(format="$%.2f"),
            "수량": st.column_config.NumberColumn(format="%.2f"),
            "손익 ($)": st.column_config.NumberColumn(format="$%.2f"),
            "수익률 (%)": st.column_config.NumberColumn(format="%.2f%%"),
        },
    )
    st.download_button(
        "거래 내역 CSV 다운로드", trades.to_csv(index=False).encode("utf-8-sig"), file_name=f"trades_{label}.csv", mime="text/csv"
    )


OPT_METRICS = ["sharpe", "cagr", "total_return", "calmar", "sortino", "max_drawdown", "profit_factor"]


def apply_params(strategy_name: str, params: dict):
    for key, value in params.items():
        st.session_state[param_key(strategy_name, key)] = value


def render_optimizer(df, name, cls, values, config):
    st.caption(
        "여러 파라미터 조합을 한 번에 백테스트합니다. 같은 기간에서 가장 좋았던 값이 앞으로도 좋다는 보장은 없습니다 "
        "(과최적화). 시작일·종료일을 바꿔 다른 기간에서도 결과가 유지되는지 확인하세요."
    )
    if not cls.params:
        st.info("이 전략에는 조정할 파라미터가 없습니다.")
        return
    keys = st.multiselect(
        "탐색할 파라미터 (최대 2개)", list(cls.params), default=list(cls.params)[:2], max_selections=2,
        format_func=lambda k: cls.params[k].label,
    )
    if not keys:
        return
    grid = {}
    cols = st.columns(len(keys))
    for col, key in zip(cols, keys):
        spec = cls.params[key]
        with col:
            st.markdown(f"**{spec.label}**")
            c1, c2, c3 = st.columns(3)
            if spec.is_int:
                lo_default = max(spec.min, int(spec.default * 0.5))
                hi_default = min(spec.max, max(lo_default + spec.step, int(spec.default * 2)))
                step_default = max(spec.step, (hi_default - lo_default) // 10)
                lo = c1.number_input("최소", spec.min, spec.max, lo_default, spec.step, key=f"opt_lo_{name}_{key}")
                hi = c2.number_input("최대", spec.min, spec.max, hi_default, spec.step, key=f"opt_hi_{name}_{key}")
                step = c3.number_input("간격", 1, spec.max, step_default, 1, key=f"opt_st_{name}_{key}")
                grid[key] = list(range(int(lo), int(hi) + 1, int(step)))
            else:
                lo = c1.number_input("최소", float(spec.min), float(spec.max), float(max(spec.min, spec.default * 0.5)), float(spec.step), key=f"opt_lo_{name}_{key}")
                hi = c2.number_input("최대", float(spec.min), float(spec.max), float(min(spec.max, spec.default * 1.5)), float(spec.step), key=f"opt_hi_{name}_{key}")
                step = c3.number_input("간격", float(spec.step), float(spec.max), float(spec.step) * 2, float(spec.step), key=f"opt_st_{name}_{key}")
                grid[key] = frange(lo, hi, step) if hi >= lo else []
    metric = st.selectbox("정렬 기준 지표", OPT_METRICS, format_func=lambda k: METRIC_INFO[k][0])
    total = int(np.prod([len(v) for v in grid.values()]))
    st.caption(f"조합 수: {total:,}개 (최대 600개)")
    if st.button("최적화 실행", type="primary", disabled=total == 0 or total > 600):
        bar = st.progress(0.0, text="백테스트 중...")
        fixed = {k: v for k, v in values.items() if k not in grid}
        out = grid_search(df, cls, grid, config, fixed_params=fixed, progress=lambda p: bar.progress(p, text=f"백테스트 중... {p:.0%}"))
        bar.empty()
        st.session_state["opt_result"] = {"strategy": name, "keys": keys, "table": out, "fixed": fixed}

    state = st.session_state.get("opt_result")
    if not state or state["strategy"] != name:
        return
    table: pd.DataFrame = state["table"]
    if table.empty:
        st.warning("유효한 조합이 없습니다. 범위를 확인하세요.")
        return
    keys = state["keys"]
    ranked = table.sort_values(metric, ascending=False, na_position="last").reset_index(drop=True)
    best = ranked.iloc[0]
    best_params = {k: (int(best[k]) if cls.params[k].is_int else float(best[k])) for k in keys}
    st.success(
        "최고 조합: " + ", ".join(f"{cls.params[k].label} = {v}" for k, v in best_params.items())
        + f" → {METRIC_INFO[metric][0]} {format_metric(metric, best[metric])}"
    )
    st.button("이 파라미터를 전략에 적용", on_click=apply_params, args=(name, best_params))

    if len(keys) == 2:
        pivot = table.pivot_table(index=keys[0], columns=keys[1], values=metric)
        z = pivot.to_numpy()
        is_pct = METRIC_INFO[metric][1] == "pct"
        fig = go.Figure(
            go.Heatmap(
                z=z * (100 if is_pct else 1), x=[str(c) for c in pivot.columns], y=[str(i) for i in pivot.index],
                colorscale=SEQUENTIAL, xgap=2, ygap=2, colorbar=dict(thickness=10, title="%" if is_pct else ""),
                hovertemplate=f"{cls.params[keys[0]].label} %{{y}} · {cls.params[keys[1]].label} %{{x}}<br>"
                + f"{METRIC_INFO[metric][0]}: %{{z:.2f}}<extra></extra>",
            )
        )
        fig = style_fig(fig, 460)
        fig.update_layout(hovermode="closest")
        fig.update_xaxes(title_text=cls.params[keys[1]].label, type="category")
        fig.update_yaxes(title_text=cls.params[keys[0]].label, type="category", gridcolor="rgba(0,0,0,0)")
        st.plotly_chart(fig, use_container_width=True)
    else:
        line = table.sort_values(keys[0])
        fig = go.Figure(go.Scatter(x=line[keys[0]], y=line[metric], mode="lines+markers", line=dict(color=STRATEGY_C, width=2), marker=dict(size=8), name=METRIC_INFO[metric][0]))
        fig = style_fig(fig, 380)
        fig.update_xaxes(title_text=cls.params[keys[0]].label)
        fig.update_yaxes(title_text=METRIC_INFO[metric][0])
        st.plotly_chart(fig, use_container_width=True)

    show = ranked[keys + ["total_return", "cagr", "max_drawdown", "sharpe", "num_trades", "win_rate"]].head(20).copy()
    for k in ["total_return", "cagr", "max_drawdown", "win_rate"]:
        show[k] = show[k] * 100
    show = show.rename(columns={k: cls.params[k].label for k in keys} | {k: METRIC_INFO[k][0] + (" (%)" if METRIC_INFO[k][1] == "pct" else "") for k in show.columns if k in METRIC_INFO})
    st.markdown("**상위 20개 조합**")
    st.dataframe(show.round(2), hide_index=True, use_container_width=True)


def main():
    st.title("백테스트 대시보드")
    df, label = sidebar_data()
    name, cls, values = sidebar_strategy()
    config = sidebar_config()

    try:
        strategy = cls(**values)
    except ValueError as exc:
        st.error(f"전략 파라미터 오류: {exc}")
        st.stop()

    st.caption(
        f"{label} · {df.index[0]:%Y-%m-%d} ~ {df.index[-1]:%Y-%m-%d} · {len(df):,}봉 · {strategy!r} · "
        "신호는 다음 봉 시가에 체결"
    )
    result = run_backtest(df, strategy, config)

    tab_result, tab_opt, tab_data = st.tabs(["백테스트 결과", "파라미터 최적화", "데이터"])
    with tab_result:
        render_results(result, label)
    with tab_opt:
        render_optimizer(df, name, cls, values, config)
    with tab_data:
        st.dataframe(df, use_container_width=True)
        st.download_button("데이터 CSV 다운로드", df.to_csv().encode("utf-8"), file_name=f"{label}.csv", mime="text/csv")


main()
