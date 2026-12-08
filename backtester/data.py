"""가격 데이터 로딩: Yahoo Finance, CSV, 샘플(합성) 데이터.

모든 로더는 같은 형태의 DataFrame을 돌려준다:
    index  : DatetimeIndex (이름 "Date", 시간대 없음, 오름차순, 중복 없음)
    columns: Open, High, Low, Close, Volume (float)
"""

from __future__ import annotations

from typing import IO, Union

import numpy as np
import pandas as pd

OHLC = ["Open", "High", "Low", "Close"]
COLUMNS = OHLC + ["Volume"]

_ALIASES = {
    "open": "Open",
    "high": "High",
    "low": "Low",
    "close": "Close",
    "adj close": "Adj Close",
    "adj_close": "Adj Close",
    "adjclose": "Adj Close",
    "volume": "Volume",
    "vol": "Volume",
    "date": "Date",
    "datetime": "Date",
    "timestamp": "Date",
    "time": "Date",
}


def normalize_ohlcv(df: pd.DataFrame, adjust: bool = True) -> pd.DataFrame:
    """컬럼 이름/인덱스를 표준 형태로 맞춘다.

    adjust=True 이고 'Adj Close' 컬럼이 있으면 Open/High/Low/Close 를
    Adj Close / Close 비율로 보정해 배당·액면분할을 반영한다.
    """
    df = df.copy()
    if isinstance(df.columns, pd.MultiIndex):
        df.columns = df.columns.get_level_values(0)
    df = df.rename(columns=lambda c: _ALIASES.get(str(c).strip().lower(), str(c).strip()))

    if "Date" in df.columns:
        df = df.set_index("Date")
    df.index = pd.to_datetime(df.index)
    if getattr(df.index, "tz", None) is not None:
        df.index = df.index.tz_localize(None)

    if "Close" not in df.columns and "Adj Close" in df.columns:
        df["Close"] = df["Adj Close"]
    if "Open" not in df.columns and "Close" in df.columns:
        # 종가만 있는 데이터도 돌릴 수 있게 한다 (시가 = 종가로 간주).
        df["Open"] = df["Close"]
    for col in ("High", "Low"):
        if col not in df.columns and "Close" in df.columns:
            df[col] = df[["Open", "Close"]].max(axis=1) if col == "High" else df[["Open", "Close"]].min(axis=1)

    missing = [c for c in OHLC if c not in df.columns]
    if missing:
        raise ValueError(f"필수 컬럼이 없습니다: {', '.join(missing)}")
    if "Volume" not in df.columns:
        df["Volume"] = 0.0

    numeric_cols = COLUMNS + (["Adj Close"] if "Adj Close" in df.columns else [])
    df[numeric_cols] = df[numeric_cols].apply(pd.to_numeric, errors="coerce")

    if adjust and "Adj Close" in df.columns:
        ratio = (df["Adj Close"] / df["Close"]).replace([np.inf, -np.inf], np.nan)
        ratio = ratio.fillna(1.0)
        for col in OHLC:
            df[col] = df[col] * ratio

    df = df[COLUMNS].sort_index()
    df = df[~df.index.duplicated(keep="last")]
    df = df.dropna(subset=OHLC)
    df = df[(df[OHLC] > 0).all(axis=1)]
    df["Volume"] = df["Volume"].fillna(0.0)
    df.index.name = "Date"
    if df.empty:
        raise ValueError("유효한 가격 데이터가 없습니다.")
    return df.astype(float)


def load_yfinance(ticker: str, start=None, end=None, interval: str = "1d") -> pd.DataFrame:
    """Yahoo Finance 에서 수정주가(배당·분할 반영) OHLCV 를 받아온다."""
    try:
        import yfinance as yf
    except ImportError as exc:  # pragma: no cover
        raise ImportError("yfinance 가 설치되어 있지 않습니다: pip install yfinance") from exc

    ticker = ticker.strip().upper()
    if not ticker:
        raise ValueError("티커를 입력하세요.")
    raw = yf.Ticker(ticker).history(start=start, end=end, interval=interval, auto_adjust=True)
    if raw is None or raw.empty:
        raise ValueError(f"'{ticker}' 데이터를 가져오지 못했습니다. 티커와 기간, 네트워크를 확인하세요.")
    return normalize_ohlcv(raw, adjust=False)


def load_csv(source: Union[str, IO], adjust: bool = True) -> pd.DataFrame:
    """CSV 파일(경로 또는 업로드된 파일 객체)에서 OHLCV 를 읽는다.

    날짜 컬럼(Date/Datetime/Timestamp) 과 Open/High/Low/Close 가 필요하다.
    Volume, Adj Close 는 선택.
    """
    raw = pd.read_csv(source)
    lowered = {str(c).strip().lower() for c in raw.columns}
    if not lowered & {"date", "datetime", "timestamp", "time"}:
        # 날짜 컬럼 이름이 다르면 첫 번째 컬럼을 날짜로 본다.
        raw = raw.set_index(raw.columns[0])
    return normalize_ohlcv(raw, adjust=adjust)


def generate_sample_data(
    n_days: int = 2000,
    start: str = "2017-01-02",
    seed: int = 7,
    annual_drift: float = 0.08,
    annual_vol: float = 0.25,
    start_price: float = 100.0,
) -> pd.DataFrame:
    """기하 브라운 운동으로 만든 가상의 일봉 데이터 (오프라인 테스트/데모용).

    실제 종목이 아니므로 결과를 투자 판단에 쓰면 안 된다.
    """
    rng = np.random.default_rng(seed)
    dates = pd.bdate_range(start=start, periods=n_days)
    dt = 1 / 252
    # 변동성 국면을 섞어 추세/횡보 구간이 생기게 한다.
    regime = np.repeat(rng.choice([0.6, 1.0, 1.6], size=n_days // 60 + 1), 60)[:n_days]
    vol = annual_vol * regime
    log_ret = (annual_drift - 0.5 * vol**2) * dt + vol * np.sqrt(dt) * rng.standard_normal(n_days)
    close = start_price * np.exp(np.cumsum(log_ret))
    prev_close = np.concatenate([[start_price], close[:-1]])
    open_ = prev_close * np.exp(rng.normal(0, vol * np.sqrt(dt) * 0.3))
    span = np.abs(rng.normal(0, vol * np.sqrt(dt) * 0.6, size=n_days))
    high = np.maximum(open_, close) * (1 + span)
    low = np.minimum(open_, close) * (1 - span)
    volume = rng.integers(1_000_000, 5_000_000, size=n_days).astype(float)
    df = pd.DataFrame(
        {"Open": open_, "High": high, "Low": low, "Close": close, "Volume": volume},
        index=pd.DatetimeIndex(dates, name="Date"),
    )
    return df


def periods_per_year(index: pd.DatetimeIndex) -> float:
    """데이터 간격으로 연환산 계수를 추정한다 (일봉 252, 주봉 52, 월봉 12)."""
    if len(index) < 3:
        return 252.0
    median_days = pd.Series(index).diff().dt.total_seconds().median() / 86400
    if median_days <= 1.5:
        return 252.0
    if median_days <= 8:
        return 52.0
    if median_days <= 40:
        return 12.0
    return 4.0
