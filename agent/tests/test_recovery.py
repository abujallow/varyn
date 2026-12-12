from types import SimpleNamespace
from unittest.mock import patch
import pytest
from telemetry import read_temperature
from tools.files import safe_session_id
from security import security_required

@pytest.mark.parametrize("temperature", [-273.1, float("nan"), float("inf"), 151])
def test_invalid_sensor_temperature_is_unavailable(temperature):
    with patch("telemetry.psutil.sensors_temperatures", create=True, return_value={"cpu": [SimpleNamespace(current=temperature)]}):
        assert read_temperature() is None

def test_valid_sensor_temperature():
    with patch("telemetry.psutil.sensors_temperatures", create=True, return_value={"cpu": [SimpleNamespace(current=48.2)]}):
        assert read_temperature() == 48.2

@pytest.mark.parametrize("session", [".", ".."])
def test_upload_session_cannot_escape_directory(session):
    assert safe_session_id(session) not in {".", ".."}

def test_railway_requires_proxy_auth(monkeypatch):
    monkeypatch.delenv("RENDER", raising=False)
    monkeypatch.delenv("VARYN_SECURITY_REQUIRED", raising=False)
    monkeypatch.setenv("RAILWAY_ENVIRONMENT_ID", "test-environment")
    assert security_required()


def test_watchlist_snapshot_expires_without_new_scan():
    from datetime import datetime, timedelta, timezone
    from unittest.mock import MagicMock
    from heartbeat import HeartbeatService
    service = HeartbeatService.__new__(HeartbeatService)
    import threading
    service._lock = threading.RLock()
    service.safety = MagicMock(proactive_paused=lambda: False)
    service._future = None
    service._future_kind = None
    config = {"watchlist": ["TEST"], "sp500": {"enabled": False}, "sec_edgar": {}, "fred": {},
              "enabled": True, "interval_seconds": 300, "quiet_hours": {}}
    state = {"history": [], "notices": [], "last_values": {"TEST": {"price": 10}},
             "last_snapshot_at": (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()}
    with patch.object(service, "_load_config", return_value=config), patch.object(service, "_read_state", return_value=state), \
         patch("heartbeat.build_ticker_window", return_value={"symbols": [], "constituent_count": 0}), \
         patch("heartbeat.sec_status", return_value={}), patch("heartbeat.fred_status", return_value={}), \
         patch("heartbeat.source_health_status", return_value={}):
        result = service.status()
    assert result["market_snapshot"]["symbols"][0]["stale"] is True




def test_demo_never_reads_durable_facts_and_owner_can_continue_during_outage():
    from unittest.mock import MagicMock
    from agent_core import owner_memory_context
    from main import chat_memory_summary

    store = MagicMock()
    store.relevant_facts.return_value = [{"statement": "synthetic owner fact"}]
    assert owner_memory_context(store, "preferences", "demo") == []
    store.relevant_facts.assert_not_called()
    assert owner_memory_context(store, "preferences", "owner") == store.relevant_facts.return_value
    store.relevant_facts.side_effect = RuntimeError("storage unavailable")
    assert owner_memory_context(store, "preferences", "owner") == []
    store.list_facts.side_effect = RuntimeError("storage unavailable")
    with patch("main.long_term_memory", store), patch("main.memory.session_summary", return_value={"preferences": {"example": "private"}}):
        demo_summary = chat_memory_summary("test", "demo")
        assert "durable_fact_count" not in demo_summary
        assert "preferences" not in demo_summary
        store.list_facts.assert_not_called()
        assert chat_memory_summary("test", "owner")["durable_status"] == "unavailable"
