"""Yahoo Finance 에서 일봉을 받아 웹페이지용 JSON 으로 저장한다.

    python scripts/fetch_data.py                    # web/tickers.txt 의 종목
    python scripts/fetch_data.py AAPL MSFT          # 지정한 종목만

결과: web/data/<티커>.json, web/data/index.json
GitHub Actions(.github/workflows/pages.yml) 가 배포할 때마다 실행한다.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backtester.data import load_yfinance  # noqa: E402


def read_tickers(path: Path) -> list[tuple[str, str]]:
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        body, _, comment = line.partition("#")
        symbol = body.strip().upper()
        if symbol:
            out.append((symbol, comment.strip()))
    return out


def fetch(symbol: str, start: str, retries: int = 3):
    for attempt in range(1, retries + 1):
        try:
            return load_yfinance(symbol, start=start)
        except Exception as exc:  # 네트워크/일시적 차단
            if attempt == retries:
                raise
            wait = 5 * attempt
            print(f"  {symbol}: {exc} — {wait}초 뒤 다시 시도", file=sys.stderr)
            time.sleep(wait)


def to_compact(df) -> dict:
    r = lambda s: [round(float(v), 4) for v in s]  # noqa: E731
    return {
        "d": [d.strftime("%Y-%m-%d") for d in df.index],
        "o": r(df["Open"]),
        "h": r(df["High"]),
        "l": r(df["Low"]),
        "c": r(df["Close"]),
        "v": [int(v) for v in df["Volume"]],
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("tickers", nargs="*", help="받을 티커 (생략하면 --tickers-file)")
    ap.add_argument("--tickers-file", default=str(ROOT / "web" / "tickers.txt"))
    ap.add_argument("--out", default=str(ROOT / "web" / "data"))
    ap.add_argument("--start", default="2000-01-01")
    args = ap.parse_args()

    items = [(t.upper(), "") for t in args.tickers] or read_tickers(Path(args.tickers_file))
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    index = []
    for symbol, name in items:
        try:
            df = fetch(symbol, args.start)
        except Exception as exc:
            print(f"실패 {symbol}: {exc}", file=sys.stderr)
            continue
        (out / f"{symbol}.json").write_text(json.dumps(to_compact(df), separators=(",", ":")), encoding="utf-8")
        index.append(
            {
                "symbol": symbol,
                "name": name,
                "first": df.index[0].strftime("%Y-%m-%d"),
                "last": df.index[-1].strftime("%Y-%m-%d"),
                "rows": len(df),
            }
        )
        print(f"완료 {symbol}: {len(df)}봉 ({index[-1]['first']} ~ {index[-1]['last']})")
        time.sleep(0.5)

    if not index:
        print("받은 종목이 하나도 없습니다.", file=sys.stderr)
        return 1
    updated = max(item["last"] for item in index)
    (out / "index.json").write_text(
        json.dumps({"updated": updated, "generated": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"), "tickers": index}, ensure_ascii=False, indent=1),
        encoding="utf-8",
    )
    print(f"{len(index)}/{len(items)}개 종목 저장 → {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
