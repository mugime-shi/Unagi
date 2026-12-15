"""
Hindsight weather replay — how much of the d+1 miss is weather-forecast error?

For each past day the SAME trained model predicts twice: once with the stored
as-issued weather forecast (original) and once with the four forecast features
replaced by observed weather. Read-only (no DB writes).

Usage:
    python -m scripts.hindsight_weather                       # 90 days to today-7, SE3
    python -m scripts.hindsight_weather --area all --source day0 --out /tmp/hs
"""

import argparse
import json
import logging
import sys
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path

from app.db.database import SessionLocal
from app.models.weather_forecast import WeatherForecast
from app.services.evaluation_service import DEFAULT_VOLATILE_THRESHOLD
from app.services.hindsight_service import (
    FEATURE_GROUPS,
    OBSERVED_SOURCES,
    fetch_observed_weather,
    replay_day,
)
from app.services.ml_forecast_service import get_or_train_model
from app.services.price_service import build_forecast, get_prices_for_date, get_prices_for_date_range
from app.utils.timezone import stockholm_day_range_utc

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
    datefmt="%Y-%m-%dT%H:%M:%S",
)
log = logging.getLogger(__name__)

ALL_AREAS = ["SE1", "SE2", "SE3", "SE4"]
VARIANTS = ["original", *FEATURE_GROUPS, "nuclear"]
MIN_HOURS = 20


def _actual_by_hour(db, target: date, area: str) -> dict[int, float]:
    from app.services.backtest_service import _STOCKHOLM

    by_hour: dict[int, list[float]] = defaultdict(list)
    for r in get_prices_for_date(db, target, area):
        if r.price_sek_kwh is not None:
            by_hour[r.timestamp_utc.astimezone(_STOCKHOLM).hour].append(float(r.price_sek_kwh))
    return {h: sum(v) / len(v) for h, v in by_hour.items()}


def _has_stored_forecast(db, target: date, area: str) -> bool:
    """True when real as-issued rows exist (else feature_service silently falls back to actuals)."""
    start, end = stockholm_day_range_utc(target)
    issued = target - timedelta(days=1)
    for a in dict.fromkeys([area, "SE3"]):
        n = (
            db.query(WeatherForecast.id)
            .filter(
                WeatherForecast.area == a,
                WeatherForecast.issued_date == issued,
                WeatherForecast.target_utc >= start,
                WeatherForecast.target_utc < end,
            )
            .count()
        )
        if n:
            return True
    return False


def _mae(pred: list, actual: dict[int, float]) -> float | None:
    errs = [abs(p - actual[h]) for h, p in enumerate(pred) if p is not None and h in actual]
    return sum(errs) / len(errs) if len(errs) >= MIN_HOURS else None


def _baseline_mae(db, target: date, area: str, actual: dict[int, float]) -> float | None:
    hist = get_prices_for_date_range(db, target - timedelta(weeks=8), target - timedelta(days=1), area=area)
    slots = (build_forecast(hist, target) or {}).get("slots") or []
    preds = {s["hour"]: s.get("avg_sek_kwh") for s in slots}
    return _mae([preds.get(h) for h in range(24)], actual)


def run_area(db, area: str, start: date, end: date, source: str, out: Path | None, threshold: float) -> None:
    observed = fetch_observed_weather(area, start - timedelta(days=1), end + timedelta(days=1), source)
    days: list[dict] = []
    skipped = defaultdict(int)

    for i in range((end - start).days + 1):
        target = start + timedelta(days=i)
        actual = _actual_by_hour(db, target, area)
        if len(actual) < MIN_HOURS:
            skipped["no_actuals"] += 1
            continue
        if not _has_stored_forecast(db, target, area):
            skipped["no_forecast"] += 1
            continue
        models = get_or_train_model(db, target, area)
        if models is None:
            skipped["no_model"] += 1
            continue
        res = replay_day(db, models, target, area, observed)
        if res is None:
            skipped["no_features"] += 1
            continue
        maes = {v: _mae(p, actual) for v, p in res["predictions"].items()}
        base = _baseline_mae(db, target, area, actual)
        if any(m is None for m in maes.values()):
            skipped["short_day"] += 1
            continue
        days.append(
            {
                "date": target.isoformat(),
                "regime": None if base is None else ("volatile" if base >= threshold else "calm"),
                "baseline_mae": base,
                "mae": maes,
                "shift": res["shift"],
                "nuclear_rows": res["nuclear_rows"],
                "actual": [actual.get(h) for h in range(24)],
                "predictions": res["predictions"],
            }
        )
        log.info("%s %s: original %.4f → all %.4f", area, target, maes["original"], maes["all"])

    _print_area(area, source, days, skipped, threshold)
    if out is not None:
        out.mkdir(parents=True, exist_ok=True)
        path = out / f"hindsight_{area}_{source}.json"
        path.write_text(json.dumps({"area": area, "source": source, "days": days}, indent=1))
        print(f"  wrote {path}")


def _mean(xs: list[float]) -> float | None:
    return sum(xs) / len(xs) if xs else None


def _print_area(area: str, source: str, days: list[dict], skipped: dict, threshold: float) -> None:
    print()
    print("=" * 78)
    print(f"  HINDSIGHT WEATHER — area={area}, observed={source}, {len(days)} days scored")
    if skipped:
        print("  skipped: " + ", ".join(f"{k}={v}" for k, v in sorted(skipped.items())))
    print("=" * 78)
    if not days:
        print("  no scorable days")
        return

    def f(v, spec=".4f"):
        return format(v, spec) if v is not None else "-"

    print(f"  {'variant':<10} {'MAE all':>9} {'calm':>9} {'volatile':>9} {'Δ% vs orig':>11} {'improved':>9}")
    orig_all = _mean([d["mae"]["original"] for d in days])
    nuc_rows = sum(d["nuclear_rows"] for d in days)
    for v in VARIANTS:
        if v == "nuclear" and nuc_rows == 0:
            print("  nuclear: n/a (no nuclear generation in area)")
            continue
        sel = {
            "all": days,
            "calm": [d for d in days if d["regime"] == "calm"],
            "volatile": [d for d in days if d["regime"] == "volatile"],
        }
        m = {k: _mean([d["mae"][v] for d in ds]) for k, ds in sel.items()}
        delta = (m["all"] - orig_all) / orig_all * 100 if orig_all else None
        improved = sum(d["mae"][v] < d["mae"]["original"] for d in days) / len(days) * 100
        d_str = f(delta, "+.1f") + "%" if delta is not None and v != "original" else "-"
        imp_str = f"{improved:.0f}%" if v != "original" else "-"
        print(f"  {v:<10} {f(m['all']):>9} {f(m['calm']):>9} {f(m['volatile']):>9} {d_str:>11} {imp_str:>9}")
    n_c = sum(d["regime"] == "calm" for d in days)
    n_v = sum(d["regime"] == "volatile" for d in days)
    if nuc_rows:
        print(f"  (nuclear: {nuc_rows} rows substituted)")
    print(f"  (calm {n_c} days, volatile {n_v} days; volatile = baseline daily MAE >= {threshold})")

    print("-" * 78)
    print("  Mean shift (observed - forecast) per feature:")
    for feat in FEATURE_GROUPS["all"]:
        print(f"    {feat:<22} {f(_mean([d['shift'][feat] for d in days if d['shift'][feat] is not None]), '+.3f')}")

    print("-" * 78)
    print("  Top 10 days by MAE reduction (all variant):")
    print(f"    {'date':<12} {'original':>9} {'hindsight':>10} {'reduction':>10}")
    top = sorted(days, key=lambda d: d["mae"]["original"] - d["mae"]["all"], reverse=True)[:10]
    for d in top:
        o, a = d["mae"]["original"], d["mae"]["all"]
        print(f"    {d['date']:<12} {o:>9.4f} {a:>10.4f} {o - a:>+10.4f}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--days", type=int, default=90)
    parser.add_argument("--area", default="SE3", help="SE1-SE4 or all")
    parser.add_argument("--end", default=None, help="last day (default: today-7, archive lags ~5 days)")
    parser.add_argument("--source", choices=OBSERVED_SOURCES, default="archive")
    parser.add_argument("--out", default=None, help="write per-day JSON here")
    parser.add_argument("--threshold", type=float, default=DEFAULT_VOLATILE_THRESHOLD)
    args = parser.parse_args()

    end = date.fromisoformat(args.end) if args.end else date.today() - timedelta(days=7)
    start = end - timedelta(days=args.days - 1)
    areas = ALL_AREAS if args.area == "all" else [args.area]
    out = Path(args.out) if args.out else None

    print("Hindsight weather replay: same model, forecast weather vs observed weather.")
    print("Both predictions use one model, so the gap isolates INPUT error only.")
    print("Do NOT compare these MAEs with production forecast_accuracy (code/model drift).")
    print("`nuclear` uses same-day ACTUAL nuclear output: a hindsight ceiling, not a deployable feature.")
    print(f"Window {start} → {end}, observed source: {source_note(args.source)}")

    db = SessionLocal()
    try:
        for area in areas:
            run_area(db, area, start, end, args.source, out, args.threshold)
    finally:
        db.close()
    return 0


def source_note(source: str) -> str:
    return {
        "archive": "archive (reanalysis)",
        "day0": "day0 (same-day model run)",
    }[source]


if __name__ == "__main__":
    sys.exit(main())
