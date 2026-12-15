"""
Hindsight weather replay: how much of a d+1 miss is weather-forecast error?

Re-runs the same trained model for a past day with the four weather-forecast
features swapped for observed weather. Because the model is identical in both
runs, the MAE difference isolates input error (no code/model drift). Read-only.
"""

import logging
from collections import defaultdict
from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo

import httpx

from app.services.feature_service import _load_hourly_generation, build_feature_matrix
from app.services.ml_forecast_service import predict_from_rows
from app.services.openmeteo_client import (
    AREA_COORDS,
    AREA_WIND_POINTS,
    OpenMeteoError,
    multi_point_wind_areas,
)

log = logging.getLogger(__name__)

ARCHIVE_URL = "https://archive-api.open-meteo.com/v1/archive"
PREVIOUS_RUNS_URL = "https://previous-runs-api.open-meteo.com/v1/forecast"

# archive = reanalysis (closest to truth); day0 = same-day run of the forecast
# model family the stored forecasts came from (less distribution shift).
OBSERVED_SOURCES = ("archive", "day0")

FEATURE_GROUPS: dict[str, list[str]] = {
    "wind": ["wind_speed_10m_fc", "wind_speed_100m_fc"],
    "temp": ["temp_forecast"],
    "radiation": ["radiation_forecast"],
    "all": ["wind_speed_10m_fc", "wind_speed_100m_fc", "temp_forecast", "radiation_forecast"],
}

_STOCKHOLM = ZoneInfo("Europe/Stockholm")
_VARS = ("temperature_2m", "shortwave_radiation", "wind_speed_10m", "wind_speed_100m")


def _get(url: str, params: dict) -> dict:
    try:
        resp = httpx.get(url, params=params, timeout=60)
        resp.raise_for_status()
    except httpx.HTTPError as exc:
        raise OpenMeteoError(f"Open-Meteo request failed: {exc}") from exc
    return resp.json().get("hourly", {})


def _fetch_point(
    lat: float, lon: float, start: date, end: date, source: str
) -> dict[datetime, dict[str, float | None]]:
    """One HTTP call for the whole range; returns {utc_ts: {variable: value}}."""
    if source == "archive":
        url, suffix = ARCHIVE_URL, ""
    else:
        url, suffix = PREVIOUS_RUNS_URL, "_previous_day0"
    # Wind unit is left at Open-Meteo's default (km/h): the stored forecasts are
    # fetched without wind_speed_unit too, so units already match.
    hourly = _get(
        url,
        {
            "latitude": lat,
            "longitude": lon,
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
            "hourly": ",".join(v + suffix for v in _VARS),
            "timezone": "UTC",
        },
    )
    out: dict[datetime, dict[str, float | None]] = {}
    for i, ts_str in enumerate(hourly.get("time", [])):
        ts = datetime.fromisoformat(ts_str).replace(tzinfo=timezone.utc)
        entry = {}
        for v in _VARS:
            series = hourly.get(v + suffix, [])
            entry[v] = series[i] if i < len(series) else None
        out[ts] = entry
    return out


def fetch_observed_weather(
    area: str, start: date, end: date, source: str = "archive"
) -> dict[tuple[date, int], dict[str, float | None]]:
    """
    Observed hourly weather keyed by Stockholm (local date, hour), valued under
    the feature names. start/end are UTC dates of the request; callers wanting
    full local days should pad by a day.

    October DST fall-back: two UTC hours map to the same local hour; the later
    one overwrites, matching feature_service._load_hourly_forecast.
    Belt areas (MULTI_POINT_WIND_AREAS): wind is the mean over AREA_WIND_POINTS
    and is None unless every point has a value; temp/radiation use the main point.
    """
    if source not in OBSERVED_SOURCES:
        raise ValueError(f"unknown source {source!r}; expected one of {OBSERVED_SOURCES}")

    main = _fetch_point(*AREA_COORDS[area], start, end, source)

    belt: dict[datetime, tuple[float | None, float | None]] | None = None
    if area in multi_point_wind_areas():
        points = AREA_WIND_POINTS[area]
        per_ts: dict[datetime, list[tuple[float | None, float | None]]] = defaultdict(list)
        for lat, lon in points:
            for ts, e in _fetch_point(lat, lon, start, end, source).items():
                per_ts[ts].append((e["wind_speed_10m"], e["wind_speed_100m"]))

        def _avg(values: list[float | None]) -> float | None:
            present = [v for v in values if v is not None]
            return sum(present) / len(present) if len(present) == len(points) else None

        belt = {
            ts: (_avg([p[0] for p in pairs]), _avg([p[1] for p in pairs]))
            for ts, pairs in per_ts.items()
            if len(pairs) == len(points)
        }

    result: dict[tuple[date, int], dict[str, float | None]] = {}
    for ts in sorted(main):
        e = main[ts]
        if belt is None:
            w10, w100 = e["wind_speed_10m"], e["wind_speed_100m"]
        else:
            w10, w100 = belt.get(ts, (None, None))
        local = ts.astimezone(_STOCKHOLM)
        result[(local.date(), local.hour)] = {
            "wind_speed_10m_fc": w10,
            "wind_speed_100m_fc": w100,
            "temp_forecast": e["temperature_2m"],
            "radiation_forecast": e["shortwave_radiation"],
        }
    return result


def _row_date(row: dict) -> date:
    """Feature rows carry the local date as an ISO string."""
    d = row["date"]
    return d if isinstance(d, date) else date.fromisoformat(d)


def substitute_features(
    rows: list[dict], observed: dict[tuple[date, int], dict[str, float | None]], features: list[str]
) -> list[dict]:
    """Copies of rows with `features` replaced by observed values (None never substitutes)."""
    out = []
    for r in rows:
        new = dict(r)
        obs = observed.get((_row_date(r), r["hour"]))
        if obs:
            for f in features:
                if obs.get(f) is not None:
                    new[f] = obs[f]
        out.append(new)
    return out


def substitute_nuclear(rows: list[dict], gen_same_day: dict[tuple[date, int], dict[str, float]]) -> list[dict]:
    """
    Copies of rows where nuclear output is the same-day ACTUAL instead of the
    prev-day proxy. Only nuclear moves: other sources keep their prev-day MW, so
    the total and the three ratios are recomputed around the new nuclear value.
    Rows without a same-day nuclear value or a prev-day total stay unchanged.
    Same-day actuals are a hindsight ceiling, not a deployable feature.
    """
    out = []
    for r in rows:
        new = dict(r)
        nuc = (gen_same_day.get((_row_date(r), r["hour"])) or {}).get("nuclear")
        old_total = r.get("gen_total_mw")
        if nuc is not None and old_total:
            total = old_total - (r.get("gen_nuclear_mw") or 0) + nuc
            new["gen_nuclear_mw"] = nuc
            new["gen_total_mw"] = total if total > 0 else None
            for key, mw in (
                ("hydro_ratio", r.get("gen_hydro_mw")),
                ("wind_ratio", r.get("gen_wind_mw")),
                ("nuclear_ratio", nuc),
            ):
                new[key] = round((mw or 0) / total, 4) if total > 0 else None
        out.append(new)
    return out


def _nuclear_changed(before: list[dict], after: list[dict]) -> int:
    return sum(b.get("gen_nuclear_mw") != a.get("gen_nuclear_mw") for b, a in zip(before, after))


def replay_day(db, models: dict, target: date, area: str, observed: dict) -> dict | None:
    """
    Predict `target` with forecast features (original) and with each group
    replaced by observed weather, plus a separate "nuclear" variant (same-day
    actual nuclear output; not part of "all"). Returns None when no feature rows exist.
    """
    rows = build_feature_matrix(db, target, target, area=area, include_target=False)
    if not rows:
        return None

    def _predict(r: list[dict]) -> list[float | None]:
        res = predict_from_rows(models, r, area, with_shap=False)
        by_hour = {s["hour"]: s["avg_sek_kwh"] for s in res["slots"]}
        return [by_hour.get(h) for h in range(24)]

    predictions = {"original": _predict(rows)}
    for name, feats in FEATURE_GROUPS.items():
        predictions[name] = _predict(substitute_features(rows, observed, feats))

    shift: dict[str, float | None] = {}
    for f in FEATURE_GROUPS["all"]:
        diffs = []
        for r in rows:
            obs = (observed.get((_row_date(r), r["hour"])) or {}).get(f)
            if obs is not None and r.get(f) is not None:
                diffs.append(obs - r[f])
        shift[f] = sum(diffs) / len(diffs) if diffs else None

    nuc_rows = substitute_nuclear(rows, _load_hourly_generation(db, target, target, area))
    predictions["nuclear"] = _predict(nuc_rows)

    return {"predictions": predictions, "shift": shift, "nuclear_rows": _nuclear_changed(rows, nuc_rows)}
