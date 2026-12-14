"""Coordinate calls to the existing daily-price providers in one agent process."""
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from threading import Lock
from time import monotonic


class ProviderUnavailable(RuntimeError):
    """The provider is busy, cooling down, or returned no data."""


class Provider:
    def __init__(self, name):
        self.name = name
        self._lock = Lock()
        self._failures = 0
        self._retry_at = 0.0

    def cooling_down(self):
        return monotonic() < self._retry_at

    def request(self, load, *, empty=None):
        if not self._lock.acquire(blocking=False):
            raise ProviderUnavailable(f"{self.name} request in progress")
        try:
            if self.cooling_down():
                raise ProviderUnavailable(f"{self.name} cooling down after a provider failure")
            try:
                result = load()
                if empty is not None and empty(result):
                    raise ProviderUnavailable(f"{self.name} returned no batch data")
            except Exception as exc:
                # A later normal refresh retries. No immediate retry or sleeping in a request.
                response = getattr(exc, "response", None)
                status = getattr(response, "status_code", None)
                error = str(exc).lower()
                if (isinstance(exc, ProviderUnavailable) or status in (401, 403, 404, 429, 500, 502, 503, 504)
                        or any(token in error for token in ("rate limit", "too many requests", "429", "timeout", "timed out"))):
                    self._failures = min(self._failures + 1, 5)
                    delay = 60 * (2 ** (self._failures - 1))
                    retry_after = getattr(response, "headers", {}).get("Retry-After", "")
                    if retry_after.isdecimal():
                        delay = max(delay, int(retry_after))
                    elif retry_after:
                        try:
                            retry_at = parsedate_to_datetime(retry_after)
                            delay = max(delay, (retry_at - datetime.now(timezone.utc)).total_seconds())
                        except (ValueError, TypeError, OverflowError):
                            pass
                    self._retry_at = monotonic() + delay
                raise
            self._failures = 0
            return result
        finally:
            self._lock.release()


YAHOO = Provider("Yahoo Finance")
STOOQ = Provider("Stooq")


def download_yahoo(symbols, period):
    import yfinance as yf

    return YAHOO.request(
        lambda: yf.download(
            tickers=symbols, period=period, interval="1d", group_by="ticker",
            auto_adjust=False, progress=False, threads=False, timeout=5,
        ),
        empty=lambda frame: not frame.dropna(how="all").shape[0],
    )
