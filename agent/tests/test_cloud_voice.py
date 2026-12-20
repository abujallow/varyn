from types import SimpleNamespace

import pytest
import requests
from fastapi import HTTPException

import cloud_voice as voice


@pytest.fixture(autouse=True)
def isolated_voice(monkeypatch):
    monkeypatch.setattr(voice, "OPENROUTER_API_KEY", "fixture-key")
    monkeypatch.setattr(voice, "_turns", {})
    monkeypatch.setattr(voice, "_attempts", voice.deque())
    monkeypatch.setattr(voice, "_cooldown_until", 0)


def request(role="demo", authenticated=True):
    return SimpleNamespace(state=SimpleNamespace(proxy_authenticated=authenticated, access_role=role))


def payload(token, session="session-a"):
    return voice.SpeechRequest(session_id=session, turn=token, text="Varyn is online.")


def test_turn_is_bound_to_session_role_and_voice(monkeypatch):
    token = voice.issue_voice_turn("session-a", "demo", "adrian")
    monkeypatch.setattr(voice, "fetch_speech", lambda *args: pytest.fail("Unexpected inference"))
    for item, access in ((payload(token, "session-b"), request()), (payload(token), request("owner"))):
        with pytest.raises(HTTPException) as error:
            voice.speech(item, access)
        assert error.value.status_code == 403
    with pytest.raises(HTTPException) as error:
        voice.speech(payload(token), request(authenticated=False))
    assert error.value.status_code == 503
    assert voice.issue_voice_turn("session-a", "demo", "unlisted") is None


def test_free_fallback_preserves_reference_and_disables_redirects(monkeypatch):
    calls = []

    def post(url, **kwargs):
        calls.append(kwargs)
        result = requests.Response()
        result.status_code = 503 if len(calls) == 1 else 200
        result.headers["Content-Type"] = "audio/mpeg"
        result._content = b"mp3"
        result._content_consumed = True
        return result

    monkeypatch.setattr(voice.requests, "post", post)
    token = voice.issue_voice_turn("session-a", "demo", "adrian")
    assert voice.speech(payload(token), request()).body == b"mp3"
    assert [call["json"]["model"] for call in calls] == list(voice.MODELS)
    for call in calls:
        assert not call["allow_redirects"]
        assert call["json"]["voice"] == voice.VOICES["adrian"]
        assert call["json"]["provider"] == {
            "only": ["fish-audio"], "allow_fallbacks": False,
            "max_price": {"prompt": 0, "completion": 0, "request": 0},
        }


def test_shared_quota_stops_both_models_and_pauses_later_turns(monkeypatch):
    calls = []

    def quota(model, *args):
        calls.append(model)
        response = requests.Response()
        response.status_code = 429
        response.headers["Retry-After"] = "120"
        raise requests.HTTPError(response=response)

    monkeypatch.setattr(voice, "fetch_speech", quota)
    for _ in range(2):
        token = voice.issue_voice_turn("session-a", "demo", "hannah")
        with pytest.raises(HTTPException) as error:
            voice.speech(payload(token), request())
        assert error.value.status_code == 429
    assert calls == [voice.MODELS[0]]
