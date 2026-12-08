# 백테스트 대시보드 (미국 주식)

미국 주식 한 종목에 기술적 매매 전략을 적용해 과거 성과를 검증하는 웹 대시보드입니다.

## 실행

```bash
pip install -r requirements.txt
streamlit run app.py
```

브라우저에서 `http://localhost:8501` 이 열립니다.

## 웹에 올려서 쓰기 (Streamlit Community Cloud, 무료)

1. https://share.streamlit.io 에 GitHub 계정으로 로그인합니다.
2. **Create app** → **Deploy a public app from GitHub**를 고릅니다.
3. Repository에 `seoyeonwoo11/backtesting`, Branch에 `claude/serene-babbage-4lwqxd`, Main file path에 `app.py`를 넣습니다.
4. **Deploy**를 누르면 몇 분 뒤 `https://<이름>.streamlit.app` 주소가 생깁니다.

이 브랜치에 push하면 사이트도 자동으로 다시 배포됩니다.

## 기능

- **데이터**: Yahoo Finance(수정주가, 일/주/월봉), CSV 업로드, 오프라인용 샘플 데이터
- **전략**: 이동평균 교차(SMA/EMA), MACD 교차, RSI 역추세, 볼린저 밴드 역추세, 돈치안 채널 돌파, 매수 후 보유
- **매매 설정**: 초기 자본, 수수료(비율·건당), 슬리피지, 투입 비율, 손절/익절, 공매도, 소수점 주식, 무위험 수익률
- **결과**: 주요 지표(매수 후 보유 대비), 자산 곡선과 낙폭, 가격 차트의 매수/매도 시점과 지표, 월별 수익률 히트맵, 거래 내역(CSV 다운로드)
- **파라미터 최적화**: 파라미터 1~2개를 그리드로 탐색하고, 히트맵으로 보여 주며, 가장 좋은 조합을 바로 적용

## 체결 규칙

- t 봉 종가에서 나온 신호는 **t+1 봉 시가**에 체결합니다. 따라서 미래 데이터를 참조하지 않습니다.
- 매수는 `시가 × (1 + 슬리피지)`, 매도는 `시가 × (1 − 슬리피지)` 가격에 체결합니다. 수수료는 `체결금액 × 수수료율 + 건당 수수료`입니다.
- 손절/익절은 봉 안의 고가와 저가로 판정합니다. 갭으로 시가가 이미 그 가격을 넘었으면 시가에 체결합니다. 같은 봉에서 둘 다 닿으면 손절로 처리합니다.
- 손절/익절로 청산한 뒤에는 신호가 한 번 바뀌기 전까지 같은 방향으로 다시 진입하지 않습니다.
- 마지막 날까지 보유 중인 포지션은 마지막 종가로 평가하고 '보유 중'으로 표시합니다. 이 포지션은 승률과 손익비 계산에서 빠집니다.
- 지표는 선택한 시작일부터 계산합니다. 그래서 처음 몇 봉(예: SMA 60이면 60봉)은 신호가 없습니다.

## 구조

```
app.py                  Streamlit 대시보드
backtester/
  data.py               데이터 로딩·정규화 (Yahoo, CSV, 샘플)
  indicators.py         SMA, EMA, RSI, 볼린저, MACD, 돈치안, ATR
  strategies.py         전략 정의와 레지스트리
  engine.py             백테스트 엔진 (체결, 손절/익절, 거래 기록)
  metrics.py            성과 지표, 월별 수익률
  optimize.py           파라미터 그리드 탐색
  charts.py             Plotly 차트
tests/                  pytest 테스트
```

## 새 전략 추가

`backtester/strategies.py`에 클래스를 추가하고 `STRATEGY_CLASSES`에 등록하면 대시보드에 바로 나타납니다. 파라미터 입력칸과 최적화 화면은 `params` 정의를 바탕으로 자동으로 만들어집니다.

```python
class PriceAboveSma(Strategy):
    name = "가격 > 이동평균"
    description = "종가가 N일 이동평균 위에 있으면 보유합니다."
    params = {"period": Param(200, 5, 400, 1, "이동평균 기간")}

    def generate_signals(self, df, allow_short=False):
        ma = ta.sma(df["Close"], self.period)
        return (df["Close"] > ma).astype(float)   # +1 매수 / 0 현금 / -1 숏

    def indicators(self, df):
        return [IndicatorLine(f"SMA {self.period}", ta.sma(df["Close"], self.period))]
```

## 코드에서 직접 사용

```python
from backtester import BacktestConfig, STRATEGIES, load_yfinance, run_backtest
from backtester.strategies import SmaCross

df = load_yfinance("SPY", start="2010-01-01")
result = run_backtest(df, SmaCross(fast=50, slow=200), BacktestConfig(commission=0.0005, stop_loss=0.1))
print(result.metrics)
print(result.trades.tail())
```

## 테스트

```bash
python -m pytest
```

## 주의

- 과거 성과가 미래 수익을 보장하지 않습니다. 같은 기간에서 최적화한 파라미터는 과최적화되기 쉬우므로, 다른 기간에서도 결과가 유지되는지 확인하세요.
- Yahoo Finance 데이터는 비공식 API로 받아옵니다. 데이터가 빠지거나 오류가 있을 수 있습니다.
- 배당은 수정주가에 반영되지만 세금, 공매도 대차 비용, 증거금은 반영하지 않습니다.
