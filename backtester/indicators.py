"""기술적 지표. 모두 t 시점까지의 데이터만 사용한다 (미래 참조 없음)."""

from __future__ import annotations

import pandas as pd


def sma(series: pd.Series, period: int) -> pd.Series:
    return series.rolling(period, min_periods=period).mean()


def ema(series: pd.Series, period: int) -> pd.Series:
    return series.ewm(span=period, adjust=False, min_periods=period).mean()


def rsi(series: pd.Series, period: int = 14) -> pd.Series:
    """Wilder 방식 RSI (0~100)."""
    delta = series.diff()
    gain = delta.clip(lower=0)
    loss = -delta.clip(upper=0)
    avg_gain = gain.ewm(alpha=1 / period, adjust=False, min_periods=period).mean()
    avg_loss = loss.ewm(alpha=1 / period, adjust=False, min_periods=period).mean()
    rs = avg_gain / avg_loss
    out = 100 - 100 / (1 + rs)
    # 손실이 전혀 없으면 RSI = 100
    out = out.where(avg_loss != 0, 100.0)
    return out.where(avg_gain.notna())


def bollinger_bands(series: pd.Series, period: int = 20, num_std: float = 2.0):
    """(중심선, 상단, 하단)"""
    mid = sma(series, period)
    std = series.rolling(period, min_periods=period).std(ddof=0)
    return mid, mid + num_std * std, mid - num_std * std


def macd(series: pd.Series, fast: int = 12, slow: int = 26, signal: int = 9):
    """(MACD 선, 시그널 선, 히스토그램)"""
    macd_line = ema(series, fast) - ema(series, slow)
    signal_line = macd_line.ewm(span=signal, adjust=False, min_periods=signal).mean()
    return macd_line, signal_line, macd_line - signal_line


def donchian(high: pd.Series, low: pd.Series, period: int):
    """(상단 = 최근 N봉 최고가, 하단 = 최근 N봉 최저가). 현재 봉 포함."""
    return (
        high.rolling(period, min_periods=period).max(),
        low.rolling(period, min_periods=period).min(),
    )


def atr(high: pd.Series, low: pd.Series, close: pd.Series, period: int = 14) -> pd.Series:
    prev_close = close.shift(1)
    tr = pd.concat([high - low, (high - prev_close).abs(), (low - prev_close).abs()], axis=1).max(axis=1)
    return tr.ewm(alpha=1 / period, adjust=False, min_periods=period).mean()


def crossed_above(a: pd.Series, b) -> pd.Series:
    """a 가 b 를 이번 봉에 상향 돌파했는지."""
    b_prev = b.shift(1) if isinstance(b, pd.Series) else b
    return (a > b) & (a.shift(1) <= b_prev)


def crossed_below(a: pd.Series, b) -> pd.Series:
    b_prev = b.shift(1) if isinstance(b, pd.Series) else b
    return (a < b) & (a.shift(1) >= b_prev)


__all__ = [
    "sma",
    "ema",
    "rsi",
    "bollinger_bands",
    "macd",
    "donchian",
    "atr",
    "crossed_above",
    "crossed_below",
]
