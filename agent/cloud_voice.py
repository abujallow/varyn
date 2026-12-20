import re
import secrets
import threading
import time
import requests
from collections import deque
from dataclasses import dataclass

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from config import OPENROUTER_API_KEY
from security import request_role

router = APIRouter()

MODELS = ("fish-audio/s3-pro:free", "fish-audio/s2.1-pro-free:free")
VOICES = {
    "hannah": "9a9cf47702da476aa4629e2506d4a857",
    "adrian": "bf322df2096a46f18c579d0baa36f41d",
}
MODEL_FAILURES = {404, 502, 503, 504}
MAX_TURNS = 128
TURN_SECONDS = 180
TURN_ATTEMPTS = 8
MINUTE_ATTEMPTS = 8
DAY_ATTEMPTS = 120
MAX_AUDIO_BYTES = 512_000

_lock = threading.Lock()
_inflight = threading.BoundedSemaphore(2)
_attempts = deque()
_turns = {}
_cooldown_until = 0.0


@dataclass
class VoiceTurn:
    session: str
    role: str
    profile: str
    expires: float
    attempts: int = 0


class SpeechRequest(BaseModel):
    session_id: str
    turn: str = Field(min_length=32, max_length=64)
    text: str = Field(min_length=1, max_length=360)


def issue_voice_turn(session: str, role: str, profile: str | None) -> str | None:
    if profile not in VOICES or not OPENROUTER_API_KEY:
        return None
    now = time.time()
    with _lock:
        for token, turn in list(_turns.items()):
            if turn.expires <= now:
                del _turns[token]
        if len(_turns) >= MAX_TURNS:
            return None
        token = secrets.token_urlsafe(24)
        _turns[token] = VoiceTurn(session, role, profile, now + TURN_SECONDS)
        return token


def reserve_attempt(token: str, session: str, role: str) -> str:
    now = time.time()
    today = int(now // 86_400) * 86_400
    with _lock:
        turn = _turns.get(token)
        if not turn or turn.session != session or turn.role != role or turn.expires <= now:
            raise HTTPException(403, "A current voice-enabled chat turn is required.")
        while _attempts and _attempts[0] < min(today, now - 60):
            _attempts.popleft()
        if (
            now < _cooldown_until
            or turn.attempts >= TURN_ATTEMPTS
            or sum(at >= today for at in _attempts) >= DAY_ATTEMPTS
            or sum(now - at < 60 for at in _attempts) >= MINUTE_ATTEMPTS
        ):
            raise HTTPException(429, "Cloud Voice is busy. Text chat is still available.")
        turn.attempts += 1
        _attempts.append(now)
        return turn.profile


def fetch_speech(model: str, profile: str, text: str, deadline: float) -> bytes:
    body = {
        "model": model,
        "voice": VOICES[profile],
        "input": text,
        "response_format": "mp3",
        "provider": {
            "only": ["fish-audio"],
            "allow_fallbacks": False,
            "max_price": {"prompt": 0, "completion": 0, "request": 0},
        },
    }
    with requests.post(
        "https://openrouter.ai/api/v1/audio/speech",
        json=body,
        headers={"Authorization": f"Bearer {OPENROUTER_API_KEY}"},
        timeout=(2.5, 2.5),
        allow_redirects=False,
        stream=True,
    ) as upstream:
        upstream.raise_for_status()
        if upstream.status_code != 200 or upstream.headers.get("Content-Type", "").split(";")[0] != "audio/mpeg":
            raise ValueError("Unexpected audio format")
        chunks = bytearray()
        for chunk in upstream.iter_content(8192):
            if time.monotonic() >= deadline or len(chunks) + len(chunk) > MAX_AUDIO_BYTES:
                break
            chunks.extend(chunk)
        else:
            if chunks:
                return bytes(chunks)
    raise ValueError("Incomplete or oversized audio")


@router.post("/voice")
def speech(payload: SpeechRequest, request: Request):
    global _cooldown_until

    if not getattr(request.state, "proxy_authenticated", False) or not OPENROUTER_API_KEY:
        raise HTTPException(503, "Cloud Voice is unavailable.")
    # Fish supports inline style instructions. Keep ordinary text, without their delimiters.
    text = re.sub(r"[<>\[\]]", "", payload.text).strip()
    if not text:
        raise HTTPException(400, "No speech text provided.")
    if not _inflight.acquire(blocking=False):
        raise HTTPException(429, "Cloud Voice is busy. Text chat is still available.")

    try:
        deadline = time.monotonic() + 9
        for model in MODELS:
            profile = reserve_attempt(payload.turn, payload.session_id, request_role(request))
            try:
                audio = fetch_speech(model, profile, text, deadline)
                return Response(audio, media_type="audio/mpeg", headers={"Cache-Control": "private, no-store"})
            except requests.HTTPError as error:
                status = error.response.status_code
                if status == 429:
                    retry = error.response.headers.get("Retry-After", "")
                    delay = min(900, max(60, int(retry))) if retry.isdecimal() and len(retry) < 8 else 60
                    with _lock:
                        _cooldown_until = max(_cooldown_until, time.time() + delay)
                    raise HTTPException(429, "Cloud Voice is busy. Text chat is still available.") from None
                if status not in MODEL_FAILURES or time.monotonic() >= deadline:
                    break
            except (requests.RequestException, OSError, ValueError):
                # A non-HTTP failure may leave work running upstream. Avoid duplicate synthesis.
                break
    finally:
        _inflight.release()
    raise HTTPException(503, "Cloud Voice is unavailable. Text chat is still available.")
