from datetime import datetime, timezone
from unittest.mock import patch

import pandas as pd
import pytest
import requests

from market_providers import Provider, ProviderUnavailable
from market_validation import fetch_stooq_history, validate_price_sources
from sp500_cache import merge_quote_batch
from tools.market import fetch_market_context


def test_provider_backoff_respects_retry_after_and_does_not_call_provider():
    provider = Provider("sample")
    response = requests.Response()
    response.status_code = 429
    response.headers["Retry-After"] = "180"

    def limited():
        raise requests.HTTPError(response=response)

    with patch("market_providers.monotonic", return_value=100):
        with pytest.raises(requests.HTTPError):
            provider.request(limited)
    with patch("market_providers.monotonic", return_value=279):
        with pytest.raises(ProviderUnavailable, match="cooling down"):
            provider.request(lambda: pytest.fail("provider must not be called"))
    with patch("market_providers.monotonic", return_value=280):
        assert provider.request(lambda: "ok") == "ok"


def test_partial_index_batch_retains_previous_price_and_admits_valid_quote():
    snapshot = {"symbols": {"OLD": {"price": 100, "price_date": "2026-12-11"}}}
    result = merge_quote_batch(snapshot, {
        "symbols": {"AAPL": {"price": 200, "price_date": "2026-12-14"}},
        "errors": ["OLD", "UNSEEN"],
    }, {})
    assert result["symbols"]["AAPL"]["price"] == 200
    assert result["symbols"]["OLD"]["price_date"] == "2026-12-11"
    assert result["symbols"]["OLD"]["stale"]
    assert result["symbols"]["UNSEEN"]["price_date"] is None


def test_missing_constituent_cache_does_not_block_yahoo_or_fetch_metadata():
    ticker = pd.DataFrame({"Close": [195, 200]}, index=pd.to_datetime(["2026-12-10", "2026-12-11"]))
    with patch("tools.market.cached_market_context", return_value={"found": False}), patch(
        "tools.market.latest_source_payload", return_value=None
    ), patch("yfinance.Ticker") as adapter, patch(
        "market_validation.cached_stooq_payload", return_value=None
    ), patch.dict("os.environ", {"STOOQ_API_KEY": ""}), patch(
        "market_validation.record_market_pull", return_value={"record_id": "fixture"}
    ):
        adapter.return_value.history.return_value = ticker
        result = fetch_market_context("AAPL")
    assert result["found"] and result["price_date"] == "2026-12-11"
    adapter.return_value.get_info.assert_not_called()


def test_keyed_stooq_csv_fallback_preserves_source_and_price_date():
    response = requests.Response()
    response.status_code = 200
    response._content = b"Date,Open,High,Low,Close,Volume\n2026-12-11,195,201,195,200,1000\n"
    response.encoding = "utf-8"
    with patch.dict("os.environ", {"STOOQ_API_KEY": "test-only-key"}), patch(
        "requests.Session.get", return_value=response
    ) as request:
        payload = fetch_stooq_history("AAPL")
    request.assert_called_once()
    assert request.call_args.kwargs["params"]["apikey"] == "test-only-key"
    assert request.call_args.kwargs["timeout"] == 5
    result = validate_price_sources(
        "AAPL", {"success": False, "error": "429"}, refresh_frequency_seconds=300,
        stooq_loader=lambda _: payload, force_stooq_refresh=True, persist=False,
    )
    assert result["data_source"] == "stooq"
    assert result["price_date"] == "2026-12-11"
    assert datetime.fromisoformat(result["sampled_at"]).tzinfo == timezone.utc


def test_stooq_does_not_expose_key_in_provider_error():
    with patch.dict("os.environ", {"STOOQ_API_KEY": "test-only-key"}), patch(
        "requests.Session.get", side_effect=requests.HTTPError("URL?apikey=test-only-key")
    ):
        assert fetch_stooq_history("AAPL")["error"] == "HTTPError"

def test_daily_bar_excludes_open_us_session():
    from market_validation import completed_us_daily_bars

    bars = [{"date": "2026-12-11"}, {"date": "2026-12-14"}]
    during = datetime(2026, 12, 14, 20, 59, tzinfo=timezone.utc)
    after = datetime(2026, 12, 14, 21, 1, tzinfo=timezone.utc)
    assert completed_us_daily_bars(bars, during) == bars[:1]
    assert completed_us_daily_bars(bars, after) == bars


def test_watchlist_outage_preserves_the_last_quote_without_refreshing_it():
    from heartbeat import evaluate_snapshot

    before = datetime(2026, 12, 11, 22, tzinfo=timezone.utc).isoformat()
    state = {
        "last_snapshot_at": before,
        "last_values": {"AAPL": {"price": 200, "price_date": "2026-12-11"}},
    }
    config = {"watchlist": ["AAPL"], "market_stress_symbols": [], "thresholds": {}}
    evaluate_snapshot(state, config, {"symbols": {}, "errors": ["AAPL unavailable"]})
    assert state["last_values"]["AAPL"] == {
        "price": 200, "price_date": "2026-12-11", "sampled_at": before, "stale": True,
    }

def test_provider_backoff_honors_http_date():
    provider = Provider("sample")
    response = requests.Response()
    response.status_code = 429
    response.headers["Retry-After"] = "Mon, 14 Dec 2026 20:10:00 GMT"
    with patch("market_providers.datetime") as clock, patch("market_providers.monotonic", return_value=100):
        clock.now.return_value = datetime(2026, 12, 14, 20, 0, tzinfo=timezone.utc)
        with pytest.raises(requests.HTTPError):
            provider.request(lambda: response.raise_for_status())
    with patch("market_providers.monotonic", return_value=699):
        assert provider.cooling_down()
    with patch("market_providers.monotonic", return_value=700):
        assert provider.request(lambda: "fresh") == "fresh"


def test_successful_batch_replaces_stale_quote():
    snapshot = {"symbols": {"AAPL": {"price": 190, "price_date": "2026-12-10", "stale": True}}}
    quote = {"price": 200, "price_date": "2026-12-11", "sampled_at": "2026-12-14T19:00:00+00:00", "stale": False}
    result = merge_quote_batch(snapshot, {"symbols": {"AAPL": quote}}, {})
    assert result["symbols"]["AAPL"] == {"symbol": "AAPL", "name": None, **quote}
