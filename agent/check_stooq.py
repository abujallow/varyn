"""Validate one authorized Stooq request and the AAPL fallback without persisting data."""
import getpass
import json
import os
import sys

from market_validation import fetch_stooq_history, validate_price_sources


def main() -> int:
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        print("Run in an interactive terminal so Stooq credentials can be entered without echo.")
        return 2
    key = getpass.getpass("Stooq API key (hidden): ").strip()
    if not key:
        return 2
    os.environ["STOOQ_API_KEY"] = key
    try:
        quote = fetch_stooq_history("AAPL")
    finally:
        os.environ.pop("STOOQ_API_KEY", None)
    result = validate_price_sources(
        "AAPL",
        {"success": False, "error": "simulated HTTP 429"},
        refresh_frequency_seconds=900,
        force_stooq_refresh=True,
        stooq_loader=lambda _: quote,
        persist=False,
    )
    summary = {
        "found": result["found"],
        "source": result["data_source"],
        "price_date": result.get("price_date"),
        "fetched_at": result["sampled_at"],
        "stale": result["stale"],
        "stooq_error": quote.get("error"),
    }
    print(json.dumps(summary, indent=2))
    return 0 if result["found"] and not result["stale"] else 1


if __name__ == "__main__":
    sys.exit(main())
