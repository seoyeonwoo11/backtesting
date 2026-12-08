# 백테스트 웹페이지 (미국 주식)

미국 주식·ETF 한 종목에 기술적 매매 전략을 적용해 과거 성과를 검증하는 웹페이지입니다.
HTML/CSS/JavaScript 로만 만들었고, 계산은 모두 브라우저 안에서 합니다. 서버가 필요 없습니다.

## 구성

```
web/                      ← 웹페이지 (GitHub Pages 에 그대로 올라감)
  index.html
  css/style.css
  js/backtest.js          백테스트 엔진: 지표, 전략, 체결, 성과 지표
  js/charts.js            차트 (외부 라이브러리 없이 canvas 로 그림)
  js/app.js               화면 제어
  tickers.txt             사이트에 올릴 종목 목록
  data/                   주가 데이터 (GitHub Actions 가 만듦, 저장소에는 없음)
scripts/fetch_data.py     Yahoo Finance 에서 주가를 받아 web/data/ 에 저장
.github/workflows/
  pages.yml               데이터 받기 → GitHub Pages 배포 (push 할 때 + 평일 매일)
  tests.yml               테스트 자동 실행
backtester/               같은 엔진의 Python 버전 (검증·연구용)
tests/                    테스트 (JS 엔진과 Python 엔진이 같은 결과를 내는지도 확인)
```

## 왜 데이터를 GitHub Actions 가 받나요?

브라우저는 보안 규칙(CORS) 때문에 웹페이지가 다른 사이트(Yahoo Finance)의 데이터를 직접 읽지 못하게 막습니다.
그래서 GitHub Actions 가 서버에서 주가를 받아 `web/data/*.json` 으로 저장하고, 웹페이지와 함께 GitHub Pages 에 올립니다.
웹페이지는 같은 사이트에 있는 이 파일만 읽습니다.

## 웹에 올리기 (GitHub Pages)

1. 저장소 **Settings → Pages → Build and deployment → Source** 를 **GitHub Actions** 로 바꿉니다.
2. **Actions** 탭 → **Deploy web page** → **Run workflow** 를 누릅니다. 이후에는 `web/` 을 고쳐 push 할 때와 평일 장 마감 후 자동으로 다시 배포됩니다.
3. 몇 분 뒤 `https://<GitHub 아이디>.github.io/backtesting/` 에서 열립니다. (주소는 Actions 실행 결과와 Settings → Pages 에도 나옵니다.)

종목을 추가하려면 `web/tickers.txt` 에 티커를 한 줄 넣고 push 하면 됩니다.

## 내 컴퓨터에서 열기

데이터 없이 `web/index.html` 을 더블클릭해도 열립니다. 이때는 **샘플 데이터**와 **CSV 파일 올리기**만 쓸 수 있습니다.
미국 주식 목록까지 쓰려면 데이터를 받고 간단한 서버로 엽니다:

```bash
pip install -r requirements.txt
python scripts/fetch_data.py
python -m http.server 8000 -d web
```

브라우저에서 `http://localhost:8000` 을 엽니다.

## 기능

- **데이터**: 미국 주식 목록(수정주가), CSV 파일 올리기, 샘플(가상) 데이터, 기간 선택(1·3·5·10년·전체)
- **전략**: 이동평균 교차(SMA/EMA), MACD 교차, RSI 역추세, 볼린저 밴드 역추세, 돈치안 채널 돌파, 매수 후 보유
- **매매 설정**: 초기 자본, 수수료(비율·건당), 슬리피지, 투입 비율, 손절/익절, 공매도, 소수점 주식, 무위험 수익률
- **결과**: 주요 지표(매수 후 보유 대비), 자산 곡선과 낙폭, 가격 차트의 매수/매도 시점과 지표, 성과 비교표, 월별 수익률 히트맵, 거래 내역(CSV 다운로드)
- **파라미터 최적화**: 파라미터 1~2개를 그리드로 탐색해 히트맵으로 보여 주고, 가장 좋은 조합을 바로 적용
- 입력을 바꾸면 바로 다시 계산합니다. 다크 모드와 모바일 화면을 지원합니다.

## 체결 규칙

- t 봉 종가에서 나온 신호는 **t+1 봉 시가**에 체결합니다 (미래 데이터를 쓰지 않음).
- 매수는 `시가 × (1 + 슬리피지)`, 매도는 `시가 × (1 − 슬리피지)` 가격에 체결합니다. 수수료는 `체결금액 × 수수료율 + 건당 수수료`입니다.
- 손절/익절은 봉 안의 고가·저가로 판정합니다. 갭으로 시가가 이미 그 가격을 넘었으면 시가에 체결하고, 같은 봉에서 둘 다 닿으면 손절로 처리합니다.
- 손절/익절로 청산한 뒤에는 신호가 한 번 바뀌기 전까지 같은 방향으로 다시 진입하지 않습니다.
- 마지막 날까지 보유 중인 포지션은 마지막 종가로 평가하고 '보유 중'으로 표시합니다 (승률·손익비 계산에서는 빠짐).
- 지표는 선택한 시작일부터 계산하므로 처음 몇 봉(예: SMA 60이면 60봉)은 신호가 없습니다.

## 새 전략 추가

`web/js/backtest.js` 의 `STRATEGIES` 배열에 하나를 추가하면 화면(입력칸, 최적화 포함)에 자동으로 나타납니다.

```js
{
  key: 'above-sma',
  name: '가격 > 이동평균',
  description: '종가가 N일 이동평균 위에 있으면 보유합니다.',
  params: { period: P(200, 5, 400, 1, '이동평균 기간') },
  validate: () => null,
  signals: (d, p) => { const ma = sma(d.close, p.period); return d.close.map((c, i) => (c > ma[i] ? 1 : 0)); },
  indicators: (d, p) => [{ name: `SMA ${p.period}`, values: sma(d.close, p.period), overlay: true }],
},
```

신호는 `+1` 매수, `0` 현금, `-1` 숏입니다. Python 버전(`backtester/strategies.py`)에도 같은 전략을 넣으면 `tests/test_js_parity.py` 가 두 엔진의 결과를 비교합니다.

## 테스트

```bash
python -m pytest
```

Node.js 가 설치되어 있으면 JS 엔진과 Python 엔진의 결과(자산 곡선, 거래 수, 지표, 월별 수익률)가 같은지도 확인합니다.

## 주의

- 과거 성과가 미래 수익을 보장하지 않습니다. 같은 기간에서 최적화한 파라미터는 과최적화되기 쉬우니 다른 기간에서도 확인하세요.
- Yahoo Finance 데이터는 비공식 경로로 받습니다. 빠지거나 틀린 값이 있을 수 있습니다.
- 배당은 수정주가에 반영되지만 세금, 공매도 대차 비용, 증거금은 반영하지 않습니다.
