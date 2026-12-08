"""웹페이지의 JavaScript 엔진(web/js/backtest.js)이 Python 엔진과 같은 결과를 내는지 확인한다."""

import json
import math
import shutil
import subprocess
from pathlib import Path

import pytest

from backtester import STRATEGIES, BacktestConfig, generate_sample_data, run_backtest

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")

CONFIGS = [
    {},
    {"commission": 0.001, "commission_fixed": 1.0, "slippage": 0.001, "position_size": 0.5},
    {"allow_short": True, "stop_loss": 0.07, "take_profit": 0.15, "fractional_shares": True, "risk_free_rate": 0.02},
]

JS_KEYS = {
    "initial_capital": "initialCapital",
    "commission": "commission",
    "commission_fixed": "commissionFixed",
    "slippage": "slippage",
    "position_size": "positionSize",
    "allow_short": "allowShort",
    "fractional_shares": "fractionalShares",
    "stop_loss": "stopLoss",
    "take_profit": "takeProfit",
    "risk_free_rate": "riskFreeRate",
}

RUNNER = r"""
const fs = require('fs');
require(process.argv[2]);
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const d = BT.fromCompactJSON(input.data);
const out = input.cases.map((c) => {
  const s = BT.strategyByKey(c.key);
  const r = BT.runBacktest(d, s, BT.resolveParams(s, {}), c.config);
  return { equity: r.equity, trades: r.trades.length, metrics: r.metrics, monthly: BT.periodReturns(d.t, r.equity).rows };
});
process.stdout.write(JSON.stringify(out, (k, v) => (typeof v === 'number' && !isFinite(v) ? String(v) : v)));
"""


@pytest.mark.skipif(NODE is None, reason="node 가 없음")
def test_js_engine_matches_python(tmp_path):
    df = generate_sample_data(1200, seed=3)
    data = {
        "d": [d.strftime("%Y-%m-%d") for d in df.index],
        "o": df["Open"].tolist(),
        "h": df["High"].tolist(),
        "l": df["Low"].tolist(),
        "c": df["Close"].tolist(),
        "v": df["Volume"].tolist(),
    }
    cases, expected = [], []
    for cls in STRATEGIES.values():
        for cfg in CONFIGS:
            cases.append({"key": cls.key, "config": {JS_KEYS[k]: v for k, v in cfg.items()}})
            expected.append(run_backtest(df, cls(), BacktestConfig(**cfg)))

    runner = tmp_path / "runner.js"
    runner.write_text(RUNNER)
    proc = subprocess.run(
        [NODE, str(runner), str(ROOT / "web" / "js" / "backtest.js")],
        input=json.dumps({"data": data, "cases": cases}),
        capture_output=True,
        text=True,
        check=True,
    )
    results = json.loads(proc.stdout)

    from backtester.metrics import period_returns

    for case, py, js in zip(cases, expected, results):
        label = f"{case['key']} {case['config']}"
        assert js["trades"] == len(py.trades), label
        assert js["equity"] == pytest.approx(py.equity["equity"].tolist(), rel=1e-9), label
        for key, value in py.metrics.items():
            js_value = js["metrics"][key]
            js_value = float(js_value)  # NaN/Infinity 는 문자열로 넘어온다
            if math.isnan(value):
                assert math.isnan(js_value), f"{label} {key}"
            else:
                assert js_value == pytest.approx(value, rel=1e-9, abs=1e-12), f"{label} {key}"
        monthly = period_returns(py.equity["equity"]).to_numpy().ravel().tolist()
        js_monthly = [float(v) for row in js["monthly"] for v in row]
        assert js_monthly == pytest.approx(monthly, rel=1e-9, nan_ok=True), label
