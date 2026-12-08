"""리플레이 가상매매(web/js/replay.js) 검증.

(a) 미래 캔들이 새지 않는지, (b) 수수료·슬리피지 반영 손익이 손 계산과 맞는지,
그리고 체결이 규칙 전략과 같은 계좌 코드(BT.createAccount)를 쓰는지 확인한다.
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="node 가 없음")


def run_js(body: str) -> dict:
    script = (
        f"require({json.dumps(str(ROOT / 'web/js/backtest.js'))});\n"
        f"require({json.dumps(str(ROOT / 'web/js/replay.js'))});\n"
        "const out = (() => {\n" + body + "\n})();\n"
        "process.stdout.write(JSON.stringify(out, (k, v) => (typeof v === 'number' && !isFinite(v) ? String(v) : v)));"
    )
    proc = subprocess.run([NODE, "-e", script], capture_output=True, text=True, check=True)
    return json.loads(proc.stdout)


FLAT = """
function flat(closes) {
  const t = closes.map((_, i) => Date.UTC(2020, 0, 1) + i * 86400000);
  return { t, open: closes.slice(), high: closes.map((c) => c * 1.01), low: closes.map((c) => c * 0.99), close: closes.slice(), volume: closes.map(() => 0) };
}
"""


def test_fee_and_slippage_match_hand_calculation():
    out = run_js(
        FLAT
        + """
const d = flat([100, 100, 100, 100, 105, 110, 110]);
const s = new BT.ReplaySession({ data: d, label: 'X', strategy: BT.strategyByKey('buyhold'), params: {},
  config: { initialCapital: 10000, commission: 0.001, commissionFixed: 1, slippage: 0.001 }, startIndex: 3 });
const buy = s.buy(1);
const afterBuy = s.status();
s.next(); s.next();
const sell = s.sell(1);
const res = s.finish();
return { buy, afterBuy, sell, status: s.status(), metrics: res.mine.metrics, trades: res.mine.trades };
"""
    )
    # 매수: 100 × 1.001 = 100.1, 수량 = floor((10000 − 1) / (100.1 × 1.001)) = 99
    assert out["buy"]["price"] == pytest.approx(100.1)
    assert out["buy"]["shares"] == 99
    buy_fee = 99 * 100.1 * 0.001 + 1
    assert out["buy"]["fee"] == pytest.approx(buy_fee)
    assert out["afterBuy"]["cash"] == pytest.approx(10000 - 99 * 100.1 - buy_fee)
    # 매도: 110 × 0.999 = 109.89
    sell_fee = 99 * 109.89 * 0.001 + 1
    pnl = (109.89 - 100.1) * 99 - buy_fee - sell_fee
    assert out["sell"]["price"] == pytest.approx(109.89)
    assert out["sell"]["fee"] == pytest.approx(sell_fee)
    assert out["sell"]["pnl"] == pytest.approx(pnl)
    assert out["status"]["equity"] == pytest.approx(10000 + pnl)
    assert out["metrics"]["total_return"] == pytest.approx(pnl / 10000)
    assert out["metrics"]["num_trades"] == 1
    assert out["metrics"]["win_rate"] == 1


def test_partial_trades_average_cost_and_pnl_consistency():
    out = run_js(
        FLAT
        + """
const d = flat([50, 50, 50, 52, 49, 55, 53, 60, 58, 61]);
const s = new BT.ReplaySession({ data: d, label: 'X', strategy: BT.strategyByKey('sma'), params: { fast: 2, slow: 3 },
  config: { initialCapital: 10000, commission: 0.002, commissionFixed: 0.5, slippage: 0.0005 }, startIndex: 3 });
const checks = [];
const check = () => {
  const st = s.status();
  const realized = s.acc.trades.reduce((p, x) => p + x.pnl, 0);
  checks.push({ equity: st.equity, sum: 10000 + realized + st.unrealized });
};
s.buy(0.5); check(); s.next();
s.buy(0.5); check();
const avg = s.status().avgPrice;
s.next(); s.sell(0.25); check(); s.next();
s.sell(1); check(); s.next();
s.buy(0.25); check(); s.next(); s.next();
const res = s.finish();
return { checks, avg, fills: s.acc.fills, res };
"""
    )
    for c in out["checks"]:
        assert c["equity"] == pytest.approx(c["sum"]), c  # 총자산 = 원금 + 실현손익 + 평가손익
    f = out["fills"]
    expected_avg = (f[0]["price"] * f[0]["shares"] + f[1]["price"] * f[1]["shares"]) / (f[0]["shares"] + f[1]["shares"])
    assert out["avg"] == pytest.approx(expected_avg)
    assert f[2]["shares"] == int((f[0]["shares"] + f[1]["shares"]) * 0.25)  # 보유 수량의 25%, 정수 주식
    res = out["res"]
    assert len(res["mine"]["equity"]) == len(res["t"]) == len(res["rule"]["equity"]) == len(res["hold"]["equity"])
    assert res["mine"]["trades"][-1]["isOpen"] is True  # 끝까지 들고 있던 25%
    assert res["hold"]["equity"][0] == pytest.approx(10000)


def test_view_never_contains_future_candles():
    out = run_js(
        """
const d = BT.sampleData(600, 5);
const strategies = BT.STRATEGIES.filter((s) => s.key !== 'buyhold');
const fails = [];
for (const strat of strategies) {
  const params = BT.resolveParams(strat, {});
  const mk = (data) => new BT.ReplaySession({ data, label: 'X', strategy: strat, params, config: {}, startIndex: 300 });
  // 같은 과거, 다른 미래: 미래만 2배로 바꾼 데이터
  const altered = {};
  for (const k of Object.keys(d)) altered[k] = d[k].map((v, i) => (i > 340 && k !== 't' ? v * 2 : v));
  const a = mk(d), b = mk(altered);
  for (let step = 0; step < 40; step++) {
    const va = a.view(), vb = b.view();
    if (va.t.length !== a.cursor + 1) fails.push(['len', strat.key, step]);
    if (JSON.stringify(va) !== JSON.stringify(vb)) fails.push(['view', strat.key, step]);
    const ia = strat.indicators(va, params), ib = strat.indicators(vb, params);
    if (JSON.stringify(ia) !== JSON.stringify(ib)) fails.push(['ind', strat.key, step]);
    if (ia.some((x) => x.values.length !== va.t.length)) fails.push(['indlen', strat.key, step]);
    // 보이는 구간으로만 계산한 지표 = 전체로 계산한 지표의 앞부분 (지표가 미래를 쓰지 않음)
    const full = strat.indicators(d, params);
    ia.forEach((x, k) => {
      const cut = full[k].values.slice(0, va.t.length);
      if (JSON.stringify(x.values) !== JSON.stringify(cut)) fails.push(['causal', strat.key, step, x.name]);
    });
    if (JSON.stringify(a.status()) !== JSON.stringify(b.status())) fails.push(['status', strat.key, step]);
    if (step === 5) { a.buy(0.5); b.buy(0.5); }
    if (step === 20) { a.sell(1); b.sell(1); }
    a.next(); b.next();
  }
}
return { fails };
"""
    )
    assert out["fails"] == []


def test_rule_comparison_uses_same_engine_window():
    out = run_js(
        """
const d = BT.sampleData(500, 9);
const strat = BT.strategyByKey('sma');
const params = BT.resolveParams(strat, {});
const cfg = { commission: 0.001, slippage: 0.001 };
const s = new BT.ReplaySession({ data: d, label: 'X', strategy: strat, params, config: cfg, startIndex: 200 });
for (let k = 0; k < 150; k++) s.next();
const res = s.finish();
// 같은 구간을 직접 runBacktest 로 돌린 결과와 같아야 한다
const upto = {}; for (const k of Object.keys(d)) upto[k] = d[k].slice(0, 351);
const r = BT.runBacktest(upto, strat, params, cfg, { startIndex: 200 });
// startIndex 없이 0부터 돌리면 기존과 같은 결과 (startIndex 기본값 확인)
const a = BT.runBacktest(d, strat, params, cfg), b = BT.runBacktest(d, strat, params, cfg, { startIndex: 0 });
return { same: JSON.stringify(res.rule.equity) === JSON.stringify(r.equity), n: res.t.length,
         ruleLen: res.rule.equity.length, firstEq: res.rule.equity[0], defaultSame: JSON.stringify(a) === JSON.stringify(b),
         noTradeBeforeStart: r.fills.every((f) => f.i >= 1) };
"""
    )
    assert out["same"] and out["defaultSame"] and out["noTradeBeforeStart"]
    assert out["n"] == out["ruleLen"] == 151
    assert out["firstEq"] == pytest.approx(10000)  # 시작 캔들에는 아직 체결 없음 (신호는 다음 캔들 시가)


def test_sell_without_position_and_no_cash_errors():
    out = run_js(
        FLAT
        + """
const d = flat([100, 100, 100, 100, 100]);
const s = new BT.ReplaySession({ data: d, label: 'X', strategy: BT.strategyByKey('buyhold'), params: {}, config: { initialCapital: 50 }, startIndex: 2 });
const errs = [];
try { s.sell(1); } catch (e) { errs.push(e.message); }
try { s.buy(1); } catch (e) { errs.push(e.message); }
return { errs, fills: s.acc.fills.length };
"""
    )
    assert len(out["errs"]) == 2 and out["fills"] == 0


def test_stats_win_rate_and_payoff():
    out = run_js(
        """
const mk = (rets) => ({ mine: { trades: rets.map((r) => ({ pnl: r, returnPct: r / 100, isOpen: false })), metrics: { total_return: 0 } }, rule: null });
return BT.replayStats([mk([10, -5]), mk([20, -10, 0])]);
"""
    )
    assert out["trades"] == 5
    assert out["winRate"] == pytest.approx(2 / 5)
    assert out["avgWin"] == pytest.approx(0.15)
    assert out["avgLoss"] == pytest.approx(-0.05)
    assert out["payoff"] == pytest.approx(3.0)


def test_amount_buy_and_sell_match_hand_calculation():
    out = run_js(
        FLAT
        + """
const d = flat([100, 100, 100, 100, 100, 120, 120]);
const s = new BT.ReplaySession({ data: d, label: 'X', strategy: BT.strategyByKey('buyhold'), params: {},
  config: { initialCapital: 10000, commission: 0.001, commissionFixed: 1, slippage: 0.001 }, startIndex: 3 });
const buy = s.buyAmount(2500);
const cashAfterBuy = s.status().cash;
s.next(); s.next();
const sell = s.sellAmount(1000);     // 현재가 120 → floor(1000/120) = 8주
const sellAll = s.sellAmount(16 * 120); // 남은 16주 평가액 그대로 → 전량
const errs = [];
for (const fn of [() => s.buyAmount(1e9), () => s.buyAmount(0), () => s.buyAmount('abc'), () => s.sellAmount(50)]) {
  try { fn(); errs.push(null); } catch (e) { errs.push(e.message); }
}
return { buy, cashAfterBuy, sell, sellAll, shares: s.status().shares, errs };
"""
    )
    # 매수 $2,500: 가격 100 × 1.001 = 100.1, 수량 = floor((2500 − 1) / (100.1 × 1.001)) = 24
    assert out["buy"]["shares"] == 24
    spent = 24 * 100.1 + (24 * 100.1 * 0.001 + 1)
    assert spent <= 2500
    assert out["cashAfterBuy"] == pytest.approx(10000 - spent)
    assert out["sell"]["shares"] == 8
    assert out["sell"]["price"] == pytest.approx(120 * 0.999)
    assert out["sellAll"]["shares"] == 16
    assert out["shares"] == 0
    assert "현금" in out["errs"][0]
    assert out["errs"][1] == out["errs"][2] == "매매 금액을 입력하세요."
    assert "보유한 주식이 없습니다" in out["errs"][3]


def test_amount_sell_floor_is_robust_to_float_error():
    # 보유 수량 × (qty / 보유) 가 2.9999… 로 내려가 1주가 깎이는 일이 없어야 한다
    out = run_js(
        FLAT
        + """
const res = [];
for (const held of [3, 7, 49, 97, 1000]) {
  for (const want of [1, 2, 3, Math.floor(held / 3), held - 1]) {
    if (want < 1 || want >= held) continue;
    const d = flat([10, 10, 10, 10, 10]);
    const s = new BT.ReplaySession({ data: d, label: 'X', strategy: BT.strategyByKey('buyhold'), params: {},
      config: { initialCapital: held * 10, commission: 0, commissionFixed: 0, slippage: 0 }, startIndex: 2 });
    s.buy(1);
    const f = s.sellAmount(want * 10);
    res.push([held, want, f.shares]);
  }
}
return res;
"""
    )
    for held, want, got in out:
        assert got == want, (held, want, got)


def test_share_count_buy_and_sell_exact():
    out = run_js(
        FLAT
        + """
const res = [];
for (const [cap, comm, fixed, slip, n] of [[10000, 0.001, 1, 0.001, 37], [10000, 0, 0, 0, 100], [3000, 0.002, 2.5, 0.0005, 29], [10000, 0.001, 1, 0.001, 1]]) {
  const d = flat([100, 100, 100, 100, 100, 100]);
  const s = new BT.ReplaySession({ data: d, label: 'X', strategy: BT.strategyByKey('buyhold'), params: {},
    config: { initialCapital: cap, commission: comm, commissionFixed: fixed, slippage: slip }, startIndex: 2 });
  let buy = null, err = null;
  try { buy = s.buyShares(n); } catch (e) { err = e.message; }
  res.push({ n, got: buy && buy.shares, err, cash: s.status().cash });
}
// 매도 n주, 보유보다 많으면 오류, 정수 아님 오류
const d = flat([100, 100, 100, 100, 100, 100]);
const s = new BT.ReplaySession({ data: d, label: 'X', strategy: BT.strategyByKey('buyhold'), params: {},
  config: { initialCapital: 10000, commission: 0, commissionFixed: 0, slippage: 0 }, startIndex: 2 });
s.buyShares(50);
const errs = [];
for (const fn of [() => s.sellShares(51), () => s.sellShares(2.5), () => s.buyShares(0), () => s.buyShares(1000)]) {
  try { fn(); errs.push(null); } catch (e) { errs.push(e.message); }
}
const part = s.sellShares(7).shares;
const rest = s.sellShares(43).shares;
return { res, errs, part, rest, left: s.status().shares };
"""
    )
    r = out["res"]
    assert r[0]["got"] == 37 and r[1]["got"] == 100 and r[3]["got"] == 1
    # 3000 / (100 × 1.0005 × 1.002) ≈ 29.9 주까지 가능 → 29주
    assert r[2]["got"] == 29 and r[2]["cash"] >= 0
    assert "보유 수량(50주)보다 많습니다" in out["errs"][0]
    assert "정수" in out["errs"][1]
    assert out["errs"][2] == "매매 수량을 입력하세요."
    assert "필요합니다" in out["errs"][3]
    assert out["part"] == 7 and out["rest"] == 43 and out["left"] == 0
