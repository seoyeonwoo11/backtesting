"""파라미터 그리드 탐색."""

from __future__ import annotations

import itertools
from typing import Callable, Dict, Optional, Sequence, Type

import numpy as np
import pandas as pd

from .engine import BacktestConfig, run_backtest
from .strategies import Strategy


def frange(start: float, stop: float, step: float) -> list:
    """stop 을 포함하는 등간격 값 목록."""
    if step <= 0:
        raise ValueError("간격은 0보다 커야 합니다.")
    count = int(np.floor((stop - start) / step + 1e-9)) + 1
    return [round(start + i * step, 10) for i in range(max(count, 0))]


def grid_search(
    df: pd.DataFrame,
    strategy_cls: Type[Strategy],
    grid: Dict[str, Sequence],
    config: Optional[BacktestConfig] = None,
    fixed_params: Optional[Dict] = None,
    progress: Optional[Callable[[float], None]] = None,
) -> pd.DataFrame:
    """grid 의 모든 조합으로 백테스트해 지표 표를 돌려준다.

    유효하지 않은 조합(예: 단기 >= 장기)은 건너뛴다.
    """
    config = config or BacktestConfig()
    fixed_params = dict(fixed_params or {})
    keys = list(grid)
    combos = list(itertools.product(*(grid[k] for k in keys)))
    rows = []
    for n, values in enumerate(combos, 1):
        params = {**fixed_params, **dict(zip(keys, values))}
        try:
            strategy = strategy_cls(**params)
        except ValueError:
            continue
        result = run_backtest(df, strategy, config)
        rows.append({**{k: strategy.values[k] for k in keys}, **result.metrics})
        if progress:
            progress(n / len(combos))
    return pd.DataFrame(rows)
