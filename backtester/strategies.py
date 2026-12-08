"""매매 전략.

전략은 각 봉의 '종가 기준 목표 포지션' 을 만든다:
    +1 = 매수(롱), 0 = 현금, -1 = 매도(숏)
엔진은 t 봉의 신호를 t+1 봉 시가에 체결하므로 전략 코드에서 미래 참조를
신경 쓸 필요는 없지만, 지표 계산에는 t 시점까지의 데이터만 써야 한다.

새 전략을 추가하려면 Strategy 를 상속하고 name / description / params 를
정의한 뒤 generate_signals 를 구현하고 STRATEGIES 에 등록하면
대시보드에 자동으로 나타난다.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import ClassVar, Dict, List, Optional, Sequence, Type, Union

import numpy as np
import pandas as pd

from . import indicators as ta

Number = Union[int, float]


@dataclass(frozen=True)
class Param:
    """전략 파라미터 정의 (대시보드 입력 위젯도 이 정보로 만든다)."""

    default: Number
    min: Number
    max: Number
    step: Number
    label: str
    help: str = ""

    @property
    def is_int(self) -> bool:
        return all(isinstance(v, int) for v in (self.default, self.min, self.max, self.step))


@dataclass
class IndicatorLine:
    """차트에 그릴 지표 선."""

    name: str
    values: pd.Series
    overlay: bool = True  # True: 가격 차트 위, False: 아래 보조 차트
    levels: Sequence[float] = field(default_factory=tuple)  # 보조 차트 기준선 (예: RSI 30/70)


class Strategy:
    key: ClassVar[str] = "base"  # 명령줄/워크플로에서 쓰는 짧은 이름
    name: ClassVar[str] = "Base"
    description: ClassVar[str] = ""
    params: ClassVar[Dict[str, Param]] = {}

    def __init__(self, **kwargs):
        unknown = set(kwargs) - set(self.params)
        if unknown:
            raise ValueError(f"알 수 없는 파라미터: {', '.join(sorted(unknown))}")
        self.values: Dict[str, Number] = {}
        for key, spec in self.params.items():
            value = kwargs.get(key, spec.default)
            self.values[key] = int(round(value)) if spec.is_int else float(value)
        self.validate()

    def __getattr__(self, item):
        values = self.__dict__.get("values", {})
        if item in values:
            return values[item]
        raise AttributeError(item)

    def __repr__(self) -> str:
        args = ", ".join(f"{k}={v}" for k, v in self.values.items())
        return f"{type(self).__name__}({args})"

    def validate(self) -> None:
        """파라미터 조합이 유효하지 않으면 ValueError."""

    def generate_signals(self, df: pd.DataFrame, allow_short: bool = False) -> pd.Series:
        raise NotImplementedError

    def indicators(self, df: pd.DataFrame) -> List[IndicatorLine]:
        return []


def positions_from_rules(
    long_entry: pd.Series,
    long_exit: pd.Series,
    short_entry: Optional[pd.Series] = None,
    short_exit: Optional[pd.Series] = None,
) -> pd.Series:
    """진입/청산 조건(불리언)으로 상태를 유지하는 포지션 시계열을 만든다.

    같은 봉에서는 청산을 먼저 처리하고, 포지션이 없을 때만 새로 진입한다
    (청산과 반대 방향 진입이 같은 봉에 오면 바로 뒤집는다).
    """
    index = long_entry.index
    le = long_entry.fillna(False).to_numpy(dtype=bool)
    lx = long_exit.fillna(False).to_numpy(dtype=bool)
    if short_entry is None:
        se = np.zeros(len(index), dtype=bool)
        sx = np.zeros(len(index), dtype=bool)
    else:
        se = short_entry.fillna(False).to_numpy(dtype=bool)
        sx = (short_exit if short_exit is not None else long_entry).fillna(False).to_numpy(dtype=bool)

    out = np.zeros(len(index), dtype=float)
    pos = 0
    for i in range(len(index)):
        if pos == 1 and lx[i]:
            pos = 0
        elif pos == -1 and sx[i]:
            pos = 0
        if pos == 0:
            if le[i]:
                pos = 1
            elif se[i]:
                pos = -1
        out[i] = pos
    return pd.Series(out, index=index)


def _trend(fast: pd.Series, slow: pd.Series, allow_short: bool) -> pd.Series:
    """fast > slow 이면 +1, 아니면 (숏 허용 시) -1. 지표가 준비되기 전에는 0."""
    ready = fast.notna() & slow.notna()
    pos = np.where(fast > slow, 1.0, -1.0 if allow_short else 0.0)
    return pd.Series(np.where(ready, pos, 0.0), index=fast.index)


# ---------------------------------------------------------------------------
# 전략 구현
# ---------------------------------------------------------------------------


class BuyAndHold(Strategy):
    key = "buyhold"
    name = "매수 후 보유 (Buy & Hold)"
    description = "첫 거래일에 사서 끝까지 보유합니다. 다른 전략의 비교 기준으로 씁니다."
    params: ClassVar[Dict[str, Param]] = {}

    def generate_signals(self, df, allow_short=False):
        return pd.Series(1.0, index=df.index)


class SmaCross(Strategy):
    key = "sma"
    name = "이동평균 교차 (SMA Cross)"
    description = "단기 이동평균이 장기 이동평균 위에 있으면 매수, 아래로 내려가면 매도합니다 (골든/데드 크로스)."
    params = {
        "fast": Param(20, 2, 200, 1, "단기 기간"),
        "slow": Param(60, 5, 400, 1, "장기 기간"),
    }

    def validate(self):
        if self.fast >= self.slow:
            raise ValueError("단기 기간은 장기 기간보다 짧아야 합니다.")

    def generate_signals(self, df, allow_short=False):
        return _trend(ta.sma(df["Close"], self.fast), ta.sma(df["Close"], self.slow), allow_short)

    def indicators(self, df):
        return [
            IndicatorLine(f"SMA {self.fast}", ta.sma(df["Close"], self.fast)),
            IndicatorLine(f"SMA {self.slow}", ta.sma(df["Close"], self.slow)),
        ]


class EmaCross(Strategy):
    key = "ema"
    name = "지수이동평균 교차 (EMA Cross)"
    description = "SMA 교차와 같지만 최근 가격에 가중치를 더 주는 지수이동평균을 씁니다."
    params = {
        "fast": Param(12, 2, 200, 1, "단기 기간"),
        "slow": Param(26, 5, 400, 1, "장기 기간"),
    }

    def validate(self):
        if self.fast >= self.slow:
            raise ValueError("단기 기간은 장기 기간보다 짧아야 합니다.")

    def generate_signals(self, df, allow_short=False):
        return _trend(ta.ema(df["Close"], self.fast), ta.ema(df["Close"], self.slow), allow_short)

    def indicators(self, df):
        return [
            IndicatorLine(f"EMA {self.fast}", ta.ema(df["Close"], self.fast)),
            IndicatorLine(f"EMA {self.slow}", ta.ema(df["Close"], self.slow)),
        ]


class MacdCross(Strategy):
    key = "macd"
    name = "MACD 교차"
    description = "MACD 선이 시그널 선 위에 있으면 매수, 아래로 내려가면 매도합니다."
    params = {
        "fast": Param(12, 2, 100, 1, "단기 EMA"),
        "slow": Param(26, 5, 200, 1, "장기 EMA"),
        "signal": Param(9, 2, 50, 1, "시그널 기간"),
    }

    def validate(self):
        if self.fast >= self.slow:
            raise ValueError("단기 EMA 는 장기 EMA 보다 짧아야 합니다.")

    def generate_signals(self, df, allow_short=False):
        line, signal, _ = ta.macd(df["Close"], self.fast, self.slow, self.signal)
        return _trend(line, signal, allow_short)

    def indicators(self, df):
        line, signal, _ = ta.macd(df["Close"], self.fast, self.slow, self.signal)
        return [
            IndicatorLine("MACD", line, overlay=False, levels=(0,)),
            IndicatorLine("Signal", signal, overlay=False),
        ]


class RsiReversion(Strategy):
    key = "rsi"
    name = "RSI 역추세"
    description = "RSI 가 과매도 기준 아래로 내려가면 매수하고, 과매수 기준 위로 올라가면 청산합니다. 숏 허용 시 반대로도 진입합니다."
    params = {
        "period": Param(14, 2, 100, 1, "RSI 기간"),
        "lower": Param(30, 1, 50, 1, "과매도 기준 (매수)"),
        "upper": Param(70, 50, 99, 1, "과매수 기준 (청산)"),
    }

    def validate(self):
        if self.lower >= self.upper:
            raise ValueError("과매도 기준은 과매수 기준보다 낮아야 합니다.")

    def generate_signals(self, df, allow_short=False):
        r = ta.rsi(df["Close"], self.period)
        oversold, overbought = r < self.lower, r > self.upper
        if allow_short:
            return positions_from_rules(oversold, overbought, overbought, oversold)
        return positions_from_rules(oversold, overbought)

    def indicators(self, df):
        return [IndicatorLine(f"RSI {self.period}", ta.rsi(df["Close"], self.period), overlay=False, levels=(self.lower, self.upper))]


class BollingerReversion(Strategy):
    key = "bollinger"
    name = "볼린저 밴드 역추세"
    description = "종가가 하단 밴드 아래로 내려가면 매수하고, 중심선(이동평균)으로 돌아오면 청산합니다."
    params = {
        "period": Param(20, 5, 200, 1, "기간"),
        "num_std": Param(2.0, 0.5, 4.0, 0.1, "표준편차 배수"),
    }

    def generate_signals(self, df, allow_short=False):
        close = df["Close"]
        mid, upper, lower = ta.bollinger_bands(close, self.period, self.num_std)
        long_entry, long_exit = close < lower, close >= mid
        if allow_short:
            return positions_from_rules(long_entry, long_exit, close > upper, close <= mid)
        return positions_from_rules(long_entry, long_exit)

    def indicators(self, df):
        mid, upper, lower = ta.bollinger_bands(df["Close"], self.period, self.num_std)
        return [
            IndicatorLine("상단 밴드", upper),
            IndicatorLine("중심선", mid),
            IndicatorLine("하단 밴드", lower),
        ]


class DonchianBreakout(Strategy):
    key = "donchian"
    name = "돈치안 채널 돌파 (터틀)"
    description = "종가가 직전 N일 최고가를 넘으면 매수하고, 직전 M일 최저가 아래로 내려가면 청산합니다."
    params = {
        "entry": Param(20, 5, 200, 1, "진입 채널 (N일)"),
        "exit": Param(10, 2, 200, 1, "청산 채널 (M일)"),
    }

    def validate(self):
        if self.exit > self.entry:
            raise ValueError("청산 채널은 진입 채널보다 길 수 없습니다.")

    def _channels(self, df):
        entry_hi, entry_lo = ta.donchian(df["High"], df["Low"], self.entry)
        exit_hi, exit_lo = ta.donchian(df["High"], df["Low"], self.exit)
        # 현재 봉을 제외한 '직전' 채널과 비교해야 돌파가 성립한다.
        return entry_hi.shift(1), entry_lo.shift(1), exit_hi.shift(1), exit_lo.shift(1)

    def generate_signals(self, df, allow_short=False):
        close = df["Close"]
        entry_hi, entry_lo, exit_hi, exit_lo = self._channels(df)
        long_entry, long_exit = close > entry_hi, close < exit_lo
        if allow_short:
            return positions_from_rules(long_entry, long_exit, close < entry_lo, close > exit_hi)
        return positions_from_rules(long_entry, long_exit)

    def indicators(self, df):
        entry_hi, _, _, exit_lo = self._channels(df)
        return [
            IndicatorLine(f"{self.entry}일 최고가", entry_hi),
            IndicatorLine(f"{self.exit}일 최저가", exit_lo),
        ]


STRATEGY_CLASSES: List[Type[Strategy]] = [
    SmaCross,
    EmaCross,
    MacdCross,
    RsiReversion,
    BollingerReversion,
    DonchianBreakout,
    BuyAndHold,
]
STRATEGIES: Dict[str, Type[Strategy]] = {cls.name: cls for cls in STRATEGY_CLASSES}
STRATEGIES_BY_KEY: Dict[str, Type[Strategy]] = {cls.key: cls for cls in STRATEGY_CLASSES}
