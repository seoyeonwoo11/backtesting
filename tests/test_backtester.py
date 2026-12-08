import math

import numpy as np
import pandas as pd
import pytest

from backtester import BacktestConfig, STRATEGIES, generate_sample_data, grid_search, run_backtest
from backtester.data import load_csv, normalize_ohlcv, periods_per_year
from backtester.indicators import bollinger_bands, rsi, sma
from backtester.metrics import compute_metrics, period_returns
from backtester.strategies import BuyAndHold, SmaCross, Strategy, positions_from_rules

NO_COST = dict(commission=0.0, commission_fixed=0.0, slippage=0.0, fractional_shares=True)


def make_df(opens, closes=None, highs=None, lows=None):
    opens = np.asarray(opens, dtype=float)
    closes = opens if closes is None else np.asarray(closes, dtype=float)
    highs = np.maximum(opens, closes) if highs is None else np.asarray(highs, dtype=float)
    lows = np.minimum(opens, closes) if lows is None else np.asarray(lows, dtype=float)
    idx = pd.bdate_range("2020-01-01", periods=len(opens), name="Date")
    return pd.DataFrame({"Open": opens, "High": highs, "Low": lows, "Close": closes, "Volume": 0.0}, index=idx)


class FixedSignals(Strategy):
    name = "fixed"

    def __init__(self, signals):
        super().__init__()
        self._signals = np.asarray(signals, dtype=float)

    def generate_signals(self, df, allow_short=False):
        return pd.Series(self._signals, index=df.index)


# ---------------------------------------------------------------- indicators


def test_sma_and_rsi_basic():
    s = pd.Series(np.arange(1, 21, dtype=float))
    assert sma(s, 5).iloc[4] == pytest.approx(3.0)
    assert sma(s, 5).iloc[:4].isna().all()
    r = rsi(s, 14)
    assert r.iloc[-1] == pytest.approx(100.0)  # 계속 오르기만 하면 RSI 100
    r_down = rsi(pd.Series(np.arange(20, 0, -1, dtype=float)), 14)
    assert r_down.iloc[-1] == pytest.approx(0.0)


def test_bollinger_ordering():
    df = generate_sample_data(300)
    mid, up, lo = bollinger_bands(df["Close"], 20, 2)
    valid = mid.notna()
    assert (up[valid] >= mid[valid]).all() and (mid[valid] >= lo[valid]).all()


# ------------------------------------------------------------------- engine


def test_signal_executes_next_open():
    df = make_df(opens=[10, 11, 12, 13, 14], closes=[10.5, 11.5, 12.5, 13.5, 14.5])
    res = run_backtest(df, FixedSignals([1, 1, 0, 0, 0]), BacktestConfig(initial_capital=1000, **NO_COST))
    trade = res.trades.iloc[0]
    # 0번 봉 신호 -> 1번 봉 시가(11) 매수, 2번 봉 신호 0 -> 3번 봉 시가(13) 매도
    assert trade.entry_date == df.index[1] and trade.entry_price == 11
    assert trade.exit_date == df.index[3] and trade.exit_price == 13
    assert res.equity["equity"].iloc[-1] == pytest.approx(1000 * 13 / 11)
    assert list(res.equity["position"]) == [0, 1, 1, 0, 0]


def test_buy_and_hold_without_costs_tracks_price():
    df = generate_sample_data(500)
    res = run_backtest(df, BuyAndHold(), BacktestConfig(**NO_COST))
    expected = 10_000 * df["Close"].iloc[-1] / df["Open"].iloc[1]
    assert res.equity["equity"].iloc[-1] == pytest.approx(expected)
    assert res.trades.iloc[0].is_open


def test_costs_reduce_returns_and_are_accounted():
    df = make_df(opens=[100, 100, 100, 100], closes=[100, 100, 100, 100])
    cfg = BacktestConfig(initial_capital=1000, commission=0.01, slippage=0.0, fractional_shares=True)
    res = run_backtest(df, FixedSignals([1, 0, 0, 0]), cfg)
    # 매수: 1000/(100*1.01) 주, 수수료 1% 왕복
    qty = 1000 / 101
    expected_cash = 1000 - qty * 100 * 1.01 + qty * 100 * 0.99
    assert res.equity["equity"].iloc[-1] == pytest.approx(expected_cash)
    assert res.trades.iloc[0].pnl == pytest.approx(expected_cash - 1000)


def test_whole_shares_leave_cash():
    df = make_df(opens=[30, 30, 30], closes=[30, 30, 30])
    res = run_backtest(df, FixedSignals([1, 1, 1]), BacktestConfig(initial_capital=100, slippage=0.0))
    assert res.equity["shares"].iloc[-1] == 3
    assert res.equity["cash"].iloc[-1] == pytest.approx(10)


def test_short_profit_when_price_falls():
    df = make_df(opens=[100, 100, 90, 80], closes=[100, 95, 85, 80])
    cfg = BacktestConfig(initial_capital=1000, allow_short=True, **NO_COST)
    res = run_backtest(df, FixedSignals([-1, -1, -1, -1]), cfg)
    assert res.equity["equity"].iloc[-1] == pytest.approx(1000 + 10 * 20)
    # 숏 미허용이면 아무 거래도 없다
    res_long_only = run_backtest(df, FixedSignals([-1, -1, -1, -1]), BacktestConfig(initial_capital=1000, **NO_COST))
    assert res_long_only.trades.empty


def test_stop_loss_and_no_reentry_until_signal_resets():
    df = make_df(
        opens=[100, 100, 98, 95, 95, 96, 97],
        closes=[100, 99, 96, 95, 96, 97, 98],
        lows=[100, 99, 89, 94, 95, 95, 96],
    )
    cfg = BacktestConfig(initial_capital=1000, stop_loss=0.10, **NO_COST)
    res = run_backtest(df, FixedSignals([1, 1, 1, 0, 1, 1, 1]), cfg)
    first = res.trades.iloc[0]
    assert first.exit_reason == "손절" and first.exit_price == pytest.approx(90)
    # 3번 봉 신호가 0이 되며 재무장 -> 4번 봉 신호 1 -> 5번 봉 시가 진입
    second = res.trades.iloc[1]
    assert second.entry_date == df.index[5]


def test_stop_loss_gap_fills_at_open():
    df = make_df(opens=[100, 100, 80], closes=[100, 100, 80], lows=[100, 100, 79])
    cfg = BacktestConfig(initial_capital=1000, stop_loss=0.05, **NO_COST)
    res = run_backtest(df, FixedSignals([1, 1, 1]), cfg)
    assert res.trades.iloc[0].exit_price == pytest.approx(80)


def test_take_profit():
    df = make_df(opens=[100, 100, 105], closes=[100, 104, 112], highs=[100, 104, 115])
    cfg = BacktestConfig(initial_capital=1000, take_profit=0.10, **NO_COST)
    res = run_backtest(df, FixedSignals([1, 1, 1]), cfg)
    assert res.trades.iloc[0].exit_reason == "익절"
    assert res.trades.iloc[0].exit_price == pytest.approx(110)


def test_no_lookahead_signal_change_on_future_data():
    """미래 데이터를 바꿔도 과거 시점의 자산은 변하지 않아야 한다."""
    df = generate_sample_data(400)
    altered = df.copy()
    altered.iloc[300:, :4] *= 1.5
    for cls in STRATEGIES.values():
        a = run_backtest(df, cls(), BacktestConfig())
        b = run_backtest(altered, cls(), BacktestConfig())
        pd.testing.assert_series_equal(a.equity["equity"].iloc[:300], b.equity["equity"].iloc[:300])


@pytest.mark.parametrize("name", list(STRATEGIES))
@pytest.mark.parametrize("allow_short", [False, True])
def test_all_strategies_run(name, allow_short):
    df = generate_sample_data(800)
    res = run_backtest(df, STRATEGIES[name](), BacktestConfig(allow_short=allow_short, stop_loss=0.08))
    assert len(res.equity) == len(df)
    assert res.equity["equity"].notna().all()
    assert set(res.equity["position"].unique()) <= {-1, 0, 1}
    if not allow_short:
        assert (res.equity["position"] >= 0).all()


def test_invalid_params_raise():
    with pytest.raises(ValueError):
        SmaCross(fast=50, slow=20)
    with pytest.raises(ValueError):
        SmaCross(foo=1)


def test_positions_from_rules():
    t, f = True, False
    le = pd.Series([f, t, f, f, f, f])
    lx = pd.Series([f, f, f, t, f, f])
    se = pd.Series([f, f, f, t, f, f])
    sx = pd.Series([f, f, f, f, f, t])
    assert list(positions_from_rules(le, lx)) == [0, 1, 1, 0, 0, 0]
    assert list(positions_from_rules(le, lx, se, sx)) == [0, 1, 1, -1, -1, 0]


# ------------------------------------------------------------------ metrics


def test_metrics_drawdown_and_return():
    idx = pd.bdate_range("2020-01-01", periods=5)
    eq = pd.Series([100, 120, 90, 110, 130], index=idx, dtype=float)
    m = compute_metrics(eq, None, pd.Series(1.0, index=idx))
    assert m["total_return"] == pytest.approx(0.3)
    assert m["max_drawdown"] == pytest.approx(90 / 120 - 1)
    assert m["exposure"] == 1.0


def test_period_returns_compound_to_total():
    df = generate_sample_data(600)
    res = run_backtest(df, SmaCross(), BacktestConfig())
    table = period_returns(res.equity["equity"])
    total = np.prod(1 + table["연간"].to_numpy()) - 1
    assert total == pytest.approx(res.metrics["total_return"])


def test_periods_per_year():
    assert periods_per_year(pd.bdate_range("2020-01-01", periods=10)) == 252
    assert periods_per_year(pd.date_range("2020-01-03", periods=10, freq="W-FRI")) == 52


# --------------------------------------------------------------------- data


def test_load_csv_and_adjust(tmp_path):
    path = tmp_path / "x.csv"
    path.write_text("date,open,high,low,close,adj close,volume\n2020-01-02,10,11,9,10,5,100\n2020-01-01,8,9,7,8,4,100\n")
    df = load_csv(path)
    assert list(df.columns) == ["Open", "High", "Low", "Close", "Volume"]
    assert df.index.is_monotonic_increasing
    assert df["Close"].iloc[-1] == pytest.approx(5)  # 수정주가 반영
    assert df["Open"].iloc[-1] == pytest.approx(5)


def test_normalize_requires_columns():
    with pytest.raises(ValueError):
        normalize_ohlcv(pd.DataFrame({"Volume": [1, 2]}, index=pd.bdate_range("2020-01-01", periods=2)))


def test_grid_search_skips_invalid():
    df = generate_sample_data(400)
    out = grid_search(df, SmaCross, {"fast": [10, 30], "slow": [20, 60]})
    # (30, 20) 조합은 무효
    assert len(out) == 3
    assert {"fast", "slow", "sharpe", "total_return"} <= set(out.columns)
    assert not math.isnan(out["total_return"].iloc[0])
