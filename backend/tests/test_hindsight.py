"""Hindsight weather replay — pure helpers, mocked Open-Meteo, predict_from_rows refactor."""

from datetime import date

import numpy as np
import pytest

from app.services import hindsight_service as hs
from app.services import ml_forecast_service as mls
from app.services.feature_service import FEATURE_COLS


@pytest.fixture(autouse=True)
def _clear_flag(monkeypatch):
    monkeypatch.delenv("MULTI_POINT_WIND_AREAS", raising=False)


class FakeResp:
    def __init__(self, hourly):
        self._hourly = hourly

    def raise_for_status(self):
        pass

    def json(self):
        return {"hourly": self._hourly}


def _mock_httpx(monkeypatch, make_hourly):
    """Patch httpx.get; make_hourly(url, params) -> hourly dict. Returns the call log."""
    calls = []

    def fake_get(url, params=None, timeout=None):
        calls.append((url, params))
        return FakeResp(make_hourly(url, params))

    monkeypatch.setattr(hs.httpx, "get", fake_get)
    return calls


def _hourly(times, suffix="", **vals):
    out = {"time": times}
    for var in ("temperature_2m", "shortwave_radiation", "wind_speed_10m", "wind_speed_100m"):
        out[var + suffix] = vals.get(var, [1.0] * len(times))
    return out


# --- substitute_features ---------------------------------------------------


def _row(h, **kw):
    return {
        "date": "2026-03-01",
        "hour": h,
        "wind_speed_10m_fc": 1.0,
        "wind_speed_100m_fc": 2.0,
        "temp_forecast": 3.0,
        "radiation_forecast": 4.0,
        **kw,
    }


def test_substitute_does_not_mutate_and_only_listed_features():
    rows = [_row(0), _row(1)]
    observed = {
        (date(2026, 3, 1), 0): {
            "wind_speed_10m_fc": 10.0,
            "wind_speed_100m_fc": 20.0,
            "temp_forecast": 30.0,
            "radiation_forecast": 40.0,
        }
    }
    out = hs.substitute_features(rows, observed, hs.FEATURE_GROUPS["wind"])
    assert rows == [_row(0), _row(1)]
    assert out[0]["wind_speed_10m_fc"] == 10.0 and out[0]["wind_speed_100m_fc"] == 20.0
    assert out[0]["temp_forecast"] == 3.0 and out[0]["radiation_forecast"] == 4.0
    assert out[1] == _row(1)  # no observed entry for hour 1
    assert out[0] is not rows[0]


def test_substitute_skips_none_observed():
    observed = {(date(2026, 3, 1), 0): {"temp_forecast": None, "radiation_forecast": 9.0}}
    out = hs.substitute_features([_row(0)], observed, hs.FEATURE_GROUPS["all"])
    assert out[0]["temp_forecast"] == 3.0
    assert out[0]["radiation_forecast"] == 9.0


# --- fetch_observed_weather -------------------------------------------------


def test_fetch_archive_single_point_converts_to_stockholm(monkeypatch):
    times = ["2026-01-15T22:00", "2026-01-15T23:00"]  # CET: 23:00 / 00:00 next day
    calls = _mock_httpx(
        monkeypatch,
        lambda url, p: _hourly(times, temperature_2m=[1.5, 2.5], wind_speed_10m=[5.0, 6.0]),
    )
    obs = hs.fetch_observed_weather("SE3", date(2026, 1, 15), date(2026, 1, 16), "archive")
    assert len(calls) == 1
    url, params = calls[0]
    assert url == hs.ARCHIVE_URL
    assert params["timezone"] == "UTC"
    assert "wind_speed_unit" not in params
    assert obs[(date(2026, 1, 15), 23)]["temp_forecast"] == 1.5
    assert obs[(date(2026, 1, 16), 0)]["wind_speed_10m_fc"] == 6.0
    assert set(obs[(date(2026, 1, 16), 0)]) == set(hs.FEATURE_GROUPS["all"])


def test_fetch_dst_spring_forward(monkeypatch):
    # 2026-03-29: CET→CEST at 01:00 UTC; local 02:00 does not exist
    times = ["2026-03-29T00:00", "2026-03-29T01:00"]
    _mock_httpx(monkeypatch, lambda u, p: _hourly(times, temperature_2m=[1.0, 2.0]))
    obs = hs.fetch_observed_weather("SE3", date(2026, 3, 29), date(2026, 3, 29), "archive")
    assert obs[(date(2026, 3, 29), 1)]["temp_forecast"] == 1.0
    assert obs[(date(2026, 3, 29), 3)]["temp_forecast"] == 2.0
    assert (date(2026, 3, 29), 2) not in obs


def test_fetch_dst_fall_back_later_hour_wins(monkeypatch):
    # 2026-10-25: 00:00 UTC and 01:00 UTC both map to local hour 2 (CEST then CET)
    times = ["2026-10-24T23:00", "2026-10-25T00:00", "2026-10-25T01:00"]
    _mock_httpx(monkeypatch, lambda u, p: _hourly(times, temperature_2m=[1.0, 2.0, 3.0]))
    obs = hs.fetch_observed_weather("SE3", date(2026, 10, 25), date(2026, 10, 25), "archive")
    assert obs[(date(2026, 10, 25), 1)]["temp_forecast"] == 1.0
    assert obs[(date(2026, 10, 25), 2)]["temp_forecast"] == 3.0  # overwrite, like _load_hourly_forecast


def test_fetch_day0_uses_suffix_and_previous_runs_url(monkeypatch):
    times = ["2026-06-01T10:00"]
    calls = _mock_httpx(
        monkeypatch,
        lambda url, p: _hourly(times, suffix="_previous_day0", shortwave_radiation=[321.0]),
    )
    obs = hs.fetch_observed_weather("SE3", date(2026, 6, 1), date(2026, 6, 1), "day0")
    url, params = calls[0]
    assert url == hs.PREVIOUS_RUNS_URL
    assert params["hourly"].split(",") == [
        "temperature_2m_previous_day0",
        "shortwave_radiation_previous_day0",
        "wind_speed_10m_previous_day0",
        "wind_speed_100m_previous_day0",
    ]
    assert obs[(date(2026, 6, 1), 12)]["radiation_forecast"] == 321.0


def _belt_hourly(url, params):
    times = ["2026-06-01T10:00"]
    # main point and belt points are told apart by latitude
    lat = params["latitude"]
    base = {hs.AREA_COORDS["SE1"][0]: 100.0}.get(lat)
    if base is not None:  # main point: wind 100, temp 7
        return _hourly(times, temperature_2m=[7.0], wind_speed_10m=[100.0], wind_speed_100m=[100.0])
    idx = [p[0] for p in hs.AREA_WIND_POINTS["SE1"]].index(lat)
    w = [10.0, 20.0, 30.0][idx]
    return _hourly(times, temperature_2m=[-99.0], wind_speed_10m=[w], wind_speed_100m=[w * 2])


def test_belt_average_when_flag_set(monkeypatch):
    monkeypatch.setenv("MULTI_POINT_WIND_AREAS", "SE1")
    calls = _mock_httpx(monkeypatch, _belt_hourly)
    obs = hs.fetch_observed_weather("SE1", date(2026, 6, 1), date(2026, 6, 1), "archive")
    assert len(calls) == 1 + len(hs.AREA_WIND_POINTS["SE1"])  # one call per point, whole range
    e = obs[(date(2026, 6, 1), 12)]
    assert e["wind_speed_10m_fc"] == pytest.approx(20.0)
    assert e["wind_speed_100m_fc"] == pytest.approx(40.0)
    assert e["temp_forecast"] == 7.0  # temp stays on the main point


def test_single_point_wind_when_flag_unset(monkeypatch):
    calls = _mock_httpx(monkeypatch, _belt_hourly)
    obs = hs.fetch_observed_weather("SE1", date(2026, 6, 1), date(2026, 6, 1), "archive")
    assert len(calls) == 1
    assert obs[(date(2026, 6, 1), 12)]["wind_speed_10m_fc"] == 100.0


def test_belt_wind_none_when_a_point_missing(monkeypatch):
    monkeypatch.setenv("MULTI_POINT_WIND_AREAS", "SE1")
    last_lat = hs.AREA_WIND_POINTS["SE1"][-1][0]

    def make(url, params):
        h = _belt_hourly(url, params)
        if params["latitude"] == last_lat:
            h["wind_speed_10m"] = [None]
        return h

    _mock_httpx(monkeypatch, make)
    obs = hs.fetch_observed_weather("SE1", date(2026, 6, 1), date(2026, 6, 1), "archive")
    e = obs[(date(2026, 6, 1), 12)]
    assert e["wind_speed_10m_fc"] is None
    assert e["wind_speed_100m_fc"] == pytest.approx(40.0)


def test_unknown_source_rejected():
    with pytest.raises(ValueError):
        hs.fetch_observed_weather("SE3", date(2026, 6, 1), date(2026, 6, 1), "bogus")


# --- predict_from_rows ------------------------------------------------------


class FakeModel:
    def predict(self, X):
        return np.zeros(len(X))


def _fake_rows():
    return [{"hour": h, **{c: 1.0 for c in FEATURE_COLS}} for h in range(24)]


def test_predict_from_rows_matches_predict_with_model(monkeypatch):
    models = {"point": FakeModel(), "low": FakeModel(), "high": FakeModel(), "q_hat": 0.05}
    rows = _fake_rows()
    monkeypatch.setattr(mls, "_build_prediction_features", lambda *a, **k: rows)
    via_wrapper = mls.predict_with_model(models, None, date(2026, 6, 1), "SE3")
    direct = mls.predict_from_rows(models, rows, "SE3")
    assert via_wrapper == direct
    assert len(direct["slots"]) == 24
    assert direct["slots"][0]["avg_sek_kwh"] == 0.0
    assert direct["slots"][0]["high_sek_kwh"] == pytest.approx(0.05)
    # the fake model is not a real tree model: SHAP must fail gracefully, not raise
    assert "explanations" not in direct


def test_predict_from_rows_without_shap_skips_explanations(monkeypatch):
    def boom(*a, **k):
        raise AssertionError("SHAP should not run")

    monkeypatch.setattr(mls, "_compute_shap_explanations", boom)
    res = mls.predict_from_rows({"point": FakeModel()}, _fake_rows(), "SE3", with_shap=False)
    assert "explanations" not in res
    assert res["slots"][3]["low_sek_kwh"] == 0.0  # max(0, -0.10)


def test_predict_with_model_returns_null_response_without_rows(monkeypatch):
    monkeypatch.setattr(mls, "_build_prediction_features", lambda *a, **k: None)
    assert mls.predict_with_model({}, None, date(2026, 6, 1)) is mls._NULL_RESPONSE


# --- substitute_nuclear -----------------------------------------------------


def test_substitute_nuclear_recomputes_total_and_ratios():
    row = {
        "date": "2026-03-01",
        "hour": 5,
        "gen_hydro_mw": 3000.0,
        "gen_wind_mw": 1000.0,
        "gen_nuclear_mw": 4000.0,
        "gen_total_mw": 10000.0,
        "hydro_ratio": 0.3,
        "wind_ratio": 0.1,
        "nuclear_ratio": 0.4,
    }
    orig = dict(row)
    out = hs.substitute_nuclear([row], {(date(2026, 3, 1), 5): {"nuclear": 2000.0}})[0]
    assert row == orig
    assert out["gen_nuclear_mw"] == 2000.0
    assert out["gen_total_mw"] == 8000.0
    assert out["hydro_ratio"] == 0.375
    assert out["wind_ratio"] == 0.125
    assert out["nuclear_ratio"] == 0.25
    assert out["gen_hydro_mw"] == 3000.0 and out["gen_wind_mw"] == 1000.0


def test_substitute_nuclear_unchanged_when_missing():
    row = {"date": "2026-03-01", "hour": 5, "gen_nuclear_mw": 4000.0, "gen_total_mw": 10000.0, "hydro_ratio": 0.3}
    no_total = {"date": "2026-03-01", "hour": 6, "gen_nuclear_mw": None, "gen_total_mw": None}
    gen = {(date(2026, 3, 1), 5): {"hydro": 1.0}, (date(2026, 3, 1), 6): {"nuclear": 500.0}}
    out = hs.substitute_nuclear([row, no_total], gen)
    assert out == [row, no_total]
    assert out[0] is not row
