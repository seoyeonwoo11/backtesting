"""성과 지표 계산."""

from __future__ import annotations

import math
from typing import Dict, Optional

import numpy as np
import pandas as pd

# 지표 키 -> (한글 이름, 표시 형식). 형식: pct=퍼센트, ratio=소수, int=정수, days=일수, money=금액
METRIC_INFO = {
    "final_equity": ("최종 자산", "money"),
    "total_return": ("총 수익률", "pct"),
    "cagr": ("연평균 수익률 (CAGR)", "pct"),
    "volatility": ("연 변동성", "pct"),
    "sharpe": ("샤프 지수", "ratio"),
    "sortino": ("소르티노 지수", "ratio"),
    "max_drawdown": ("최대 낙폭 (MDD)", "pct"),
    "max_drawdown_days": ("최장 낙폭 기간", "days"),
    "calmar": ("칼마 지수", "ratio"),
    "exposure": ("시장 노출 비율", "pct"),
    "num_trades": ("거래 횟수", "int"),
    "win_rate": ("승률", "pct"),
    "avg_win": ("평균 수익 거래", "pct"),
    "avg_loss": ("평균 손실 거래", "pct"),
    "profit_factor": ("손익비 (Profit Factor)", "ratio"),
    "avg_bars_held": ("평균 보유 기간 (봉)", "ratio"),
}


def drawdown_series(equity: pd.Series) -> pd.Series:
    return equity / equity.cummax() - 1


def _max_drawdown_days(equity: pd.Series) -> float:
    """고점을 회복하지 못한 가장 긴 기간 (달력 일수)."""
    peak = equity.cummax()
    underwater = equity < peak
    if not underwater.any():
        return 0.0
    longest = 0
    start = None
    for date, under in underwater.items():
        if under and start is None:
            start = date
        elif not under and start is not None:
            longest = max(longest, (date - start).days)
            start = None
    if start is not None:
        longest = max(longest, (equity.index[-1] - start).days)
    return float(longest)


def compute_metrics(
    equity: pd.Series,
    trades: Optional[pd.DataFrame],
    position: pd.Series,
    periods_per_year: float = 252.0,
    risk_free_rate: float = 0.0,
) -> Dict[str, float]:
    nan = float("nan")
    equity = equity.astype(float)
    start, end = equity.iloc[0], equity.iloc[-1]
    total_return = end / start - 1
    years = (equity.index[-1] - equity.index[0]).days / 365.25
    cagr = (end / start) ** (1 / years) - 1 if years > 0 and end > 0 else nan

    rets = equity.pct_change().dropna()
    std = rets.std(ddof=1) if len(rets) > 1 else nan
    vol = std * math.sqrt(periods_per_year) if std == std else nan
    excess = rets - risk_free_rate / periods_per_year
    sharpe = excess.mean() / std * math.sqrt(periods_per_year) if std and std == std and std > 0 else nan
    downside = np.sqrt(np.mean(np.minimum(excess.to_numpy(), 0) ** 2)) if len(excess) else nan
    sortino = excess.mean() / downside * math.sqrt(periods_per_year) if downside and downside > 0 else nan

    dd = drawdown_series(equity)
    mdd = float(dd.min())
    calmar = cagr / abs(mdd) if mdd < 0 and cagr == cagr else nan

    m = {
        "final_equity": float(end),
        "total_return": float(total_return),
        "cagr": float(cagr),
        "volatility": float(vol),
        "sharpe": float(sharpe),
        "sortino": float(sortino),
        "max_drawdown": mdd,
        "max_drawdown_days": _max_drawdown_days(equity),
        "calmar": float(calmar),
        "exposure": float((position != 0).mean()),
    }

    if trades is None:
        m.update({"num_trades": nan, "win_rate": nan, "avg_win": nan, "avg_loss": nan, "profit_factor": nan, "avg_bars_held": nan})
        return m

    closed = trades[~trades["is_open"].astype(bool)] if len(trades) else trades
    wins = closed[closed["pnl"] > 0]
    losses = closed[closed["pnl"] <= 0]
    gross_win, gross_loss = wins["pnl"].sum(), -losses["pnl"].sum()
    m.update(
        {
            "num_trades": float(len(closed)),
            "win_rate": len(wins) / len(closed) if len(closed) else nan,
            "avg_win": float(wins["return_pct"].mean()) if len(wins) else nan,
            "avg_loss": float(losses["return_pct"].mean()) if len(losses) else nan,
            "profit_factor": float(gross_win / gross_loss) if gross_loss > 0 else (float("inf") if gross_win > 0 else nan),
            "avg_bars_held": float(closed["bars_held"].mean()) if len(closed) else nan,
        }
    )
    return m


def format_metric(key: str, value: float) -> str:
    kind = METRIC_INFO.get(key, ("", "ratio"))[1]
    if value is None or (isinstance(value, float) and math.isnan(value)):
        return "-"
    if isinstance(value, float) and math.isinf(value):
        return "∞"
    if kind == "pct":
        return f"{value * 100:,.2f}%"
    if kind == "money":
        return f"${value:,.0f}"
    if kind == "int":
        return f"{value:,.0f}"
    if kind == "days":
        return f"{value:,.0f}일"
    return f"{value:,.2f}"


def period_returns(equity: pd.Series) -> pd.DataFrame:
    """연도 × 월 수익률 표 (마지막 열 '연간')."""
    monthly = equity.resample("ME").last().pct_change()
    # 첫 달은 시작 자산 대비로 계산한다.
    first_month_end = equity.resample("ME").last().iloc[0]
    monthly.iloc[0] = first_month_end / equity.iloc[0] - 1
    table = monthly.to_frame("ret")
    table["year"] = table.index.year
    table["month"] = table.index.month
    pivot = table.pivot(index="year", columns="month", values="ret").reindex(columns=range(1, 13))
    yearly = equity.resample("YE").last()
    yearly_ret = yearly.pct_change()
    yearly_ret.iloc[0] = yearly.iloc[0] / equity.iloc[0] - 1
    pivot["연간"] = yearly_ret.to_numpy()
    pivot.index.name = "연도"
    return pivot
