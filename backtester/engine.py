"""단일 종목 백테스트 엔진.

체결 규칙
- t 봉 종가에서 만든 신호는 t+1 봉 시가에 체결한다 (미래 참조 방지).
- 손절/익절은 봉 안에서 고가·저가로 판정하고, 시가가 이미 그 가격을 넘어
  갭이 생기면 시가에 체결한다. 같은 봉에서 둘 다 닿으면 보수적으로 손절로 본다.
- 손절/익절로 청산한 뒤에는 신호가 한 번 바뀌기 전까지 같은 방향으로 재진입하지 않는다.
- 매수는 (1 + 슬리피지), 매도는 (1 - 슬리피지) 가격에 체결한다.
- 수수료 = 체결금액 × 수수료율 + 건당 고정 수수료.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional

import numpy as np
import pandas as pd

from .data import periods_per_year
from .metrics import compute_metrics
from .strategies import Strategy


@dataclass
class BacktestConfig:
    initial_capital: float = 10_000.0
    commission: float = 0.0  # 체결금액 대비 비율 (0.001 = 0.1%)
    commission_fixed: float = 0.0  # 건당 고정 수수료 ($)
    slippage: float = 0.0005  # 체결가 불리 비율 (0.0005 = 5bp)
    position_size: float = 1.0  # 진입 시 자산 대비 투입 비율 (0~1)
    allow_short: bool = False
    fractional_shares: bool = False
    stop_loss: Optional[float] = None  # 진입가 대비 비율 (0.1 = 10%)
    take_profit: Optional[float] = None
    risk_free_rate: float = 0.0  # 연율 (샤프/소르티노 계산용)

    def __post_init__(self):
        if self.initial_capital <= 0:
            raise ValueError("초기 자본은 0보다 커야 합니다.")
        if not 0 < self.position_size <= 1:
            raise ValueError("투입 비율은 0 초과 1 이하여야 합니다.")
        if self.commission < 0 or self.commission_fixed < 0 or self.slippage < 0:
            raise ValueError("수수료와 슬리피지는 음수일 수 없습니다.")
        if self.stop_loss is not None and self.stop_loss <= 0:
            self.stop_loss = None
        if self.take_profit is not None and self.take_profit <= 0:
            self.take_profit = None


@dataclass
class BacktestResult:
    strategy: Strategy
    config: BacktestConfig
    data: pd.DataFrame
    signals: pd.Series  # 전략이 낸 목표 포지션 (t 봉 종가 기준)
    equity: pd.DataFrame  # equity, cash, position, shares, close
    trades: pd.DataFrame  # 왕복 거래 내역
    fills: pd.DataFrame  # 개별 체결 내역 (차트 표시용)
    benchmark: pd.Series  # 매수 후 보유 자산 곡선
    metrics: Dict[str, float] = field(default_factory=dict)
    benchmark_metrics: Dict[str, float] = field(default_factory=dict)


TRADE_COLUMNS = [
    "direction",
    "entry_date",
    "entry_price",
    "exit_date",
    "exit_price",
    "shares",
    "pnl",
    "return_pct",
    "bars_held",
    "exit_reason",
    "is_open",
]


def run_backtest(df: pd.DataFrame, strategy: Strategy, config: Optional[BacktestConfig] = None) -> BacktestResult:
    config = config or BacktestConfig()
    if len(df) < 2:
        raise ValueError("백테스트하려면 최소 2개 봉이 필요합니다.")

    signals = strategy.generate_signals(df, allow_short=config.allow_short).reindex(df.index).fillna(0.0)
    signals = np.sign(signals)
    if not config.allow_short:
        signals = signals.clip(lower=0)

    # t 봉 신호 -> t+1 봉 목표 포지션
    target = signals.shift(1).fillna(0.0).to_numpy()
    o = df["Open"].to_numpy(dtype=float)
    h = df["High"].to_numpy(dtype=float)
    l = df["Low"].to_numpy(dtype=float)
    c = df["Close"].to_numpy(dtype=float)
    dates = df.index
    n = len(df)

    slip, comm, fixed = config.slippage, config.commission, config.commission_fixed
    sl, tp = config.stop_loss, config.take_profit

    cash = float(config.initial_capital)
    shares = 0.0
    direction = 0  # +1 롱, -1 숏, 0 없음
    entry_price = entry_fee = 0.0
    entry_idx = -1
    blocked = 0  # 손절/익절 후 재진입 금지 방향

    equity = np.empty(n)
    cash_arr = np.empty(n)
    pos_arr = np.empty(n)
    shares_arr = np.empty(n)
    trades: List[dict] = []
    fills: List[dict] = []

    def fee(notional: float) -> float:
        return notional * comm + fixed

    def open_position(i: int, side: int, raw_price: float) -> None:
        nonlocal cash, shares, direction, entry_price, entry_fee, entry_idx
        price = raw_price * (1 + slip) if side > 0 else raw_price * (1 - slip)
        budget = cash * config.position_size - fixed
        if budget <= 0:
            return
        qty = budget / (price * (1 + comm))
        if not config.fractional_shares:
            qty = math.floor(qty)
        if qty <= 0:
            return
        f = fee(qty * price)
        if side > 0:
            cash -= qty * price + f
            shares = qty
        else:
            cash += qty * price - f
            shares = -qty
        direction, entry_price, entry_fee, entry_idx = side, price, f, i
        fills.append({"date": dates[i], "price": price, "side": "buy" if side > 0 else "sell", "action": "진입", "shares": qty})

    def close_position(i: int, raw_price: float, reason: str) -> None:
        nonlocal cash, shares, direction, entry_idx
        qty = abs(shares)
        price = raw_price * (1 - slip) if direction > 0 else raw_price * (1 + slip)
        f = fee(qty * price)
        if direction > 0:
            cash += qty * price - f
            gross = (price - entry_price) * qty
        else:
            cash -= qty * price + f
            gross = (entry_price - price) * qty
        pnl = gross - entry_fee - f
        trades.append(
            {
                "direction": "롱" if direction > 0 else "숏",
                "entry_date": dates[entry_idx],
                "entry_price": entry_price,
                "exit_date": dates[i],
                "exit_price": price,
                "shares": qty,
                "pnl": pnl,
                "return_pct": pnl / (entry_price * qty),
                "bars_held": i - entry_idx,
                "exit_reason": reason,
                "is_open": False,
            }
        )
        fills.append({"date": dates[i], "price": price, "side": "sell" if direction > 0 else "buy", "action": reason, "shares": qty})
        shares, direction, entry_idx = 0.0, 0, -1

    for i in range(n):
        # 1) 전 봉 신호를 이번 봉 시가에 체결
        desired = int(target[i])
        if blocked and desired != blocked:
            blocked = 0
        if blocked:
            desired = 0
        if desired != direction:
            if direction != 0:
                close_position(i, o[i], "신호")
            if desired != 0:
                open_position(i, desired, o[i])

        # 2) 봉 안에서 손절/익절 판정
        if direction != 0 and (sl or tp):
            ref = entry_price
            exit_px, reason = None, None
            if direction > 0:
                if sl and l[i] <= ref * (1 - sl):
                    exit_px, reason = min(o[i], ref * (1 - sl)), "손절"
                elif tp and h[i] >= ref * (1 + tp):
                    exit_px, reason = max(o[i], ref * (1 + tp)), "익절"
            else:
                if sl and h[i] >= ref * (1 + sl):
                    exit_px, reason = max(o[i], ref * (1 + sl)), "손절"
                elif tp and l[i] <= ref * (1 - tp):
                    exit_px, reason = min(o[i], ref * (1 - tp)), "익절"
            if exit_px is not None:
                blocked = direction
                close_position(i, exit_px, reason)

        # 3) 종가로 평가
        equity[i] = cash + shares * c[i]
        cash_arr[i] = cash
        pos_arr[i] = direction
        shares_arr[i] = shares

    # 끝까지 보유 중인 포지션은 마지막 종가 기준으로 평가해 '보유 중' 거래로 남긴다.
    if direction != 0:
        qty = abs(shares)
        last = c[-1]
        gross = (last - entry_price) * qty if direction > 0 else (entry_price - last) * qty
        pnl = gross - entry_fee
        trades.append(
            {
                "direction": "롱" if direction > 0 else "숏",
                "entry_date": dates[entry_idx],
                "entry_price": entry_price,
                "exit_date": dates[-1],
                "exit_price": last,
                "shares": qty,
                "pnl": pnl,
                "return_pct": pnl / (entry_price * qty),
                "bars_held": n - 1 - entry_idx,
                "exit_reason": "보유 중",
                "is_open": True,
            }
        )

    equity_df = pd.DataFrame(
        {"equity": equity, "cash": cash_arr, "position": pos_arr, "shares": shares_arr, "close": c},
        index=dates,
    )
    trades_df = pd.DataFrame(trades, columns=TRADE_COLUMNS)
    fills_df = pd.DataFrame(fills, columns=["date", "price", "side", "action", "shares"])
    benchmark = config.initial_capital * df["Close"] / df["Close"].iloc[0]
    benchmark.name = "benchmark"

    ppy = periods_per_year(df.index)
    metrics = compute_metrics(equity_df["equity"], trades_df, equity_df["position"], ppy, config.risk_free_rate)
    bench_metrics = compute_metrics(benchmark, None, pd.Series(1.0, index=df.index), ppy, config.risk_free_rate)

    return BacktestResult(
        strategy=strategy,
        config=config,
        data=df,
        signals=signals,
        equity=equity_df,
        trades=trades_df,
        fills=fills_df,
        benchmark=benchmark,
        metrics=metrics,
        benchmark_metrics=bench_metrics,
    )
