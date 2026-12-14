"""Read-only verification of the single Varyn durable-memory record in Upstash."""
import getpass
import os
import json
import re
import sys
from datetime import datetime
from time import sleep
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

KEY = "varyn:long_term_memory"
HOST_PATTERN = r"https://[a-z0-9-]+\.upstash\.io"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def verify(url, token, *, metadata_only=False):
    opener = build_opener(NoRedirect())

    def command(*args):
        request = Request(url, data=json.dumps(args).encode(), headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
        })
        with opener.open(request, timeout=10) as response:
            payload = json.load(response)
        if not isinstance(payload, dict) or "error" in payload or "result" not in payload:
            raise ValueError
        return payload["result"]

    if command("PING") != "PONG":
        raise ValueError
    key_type = command("TYPE", KEY)
    summary = {"connectivity": "PONG", "key_present": key_type != "none", "key_type": key_type}
    if metadata_only or key_type != "string":
        return summary
    raw = json.loads(command("GET", KEY))
    if isinstance(raw, list):
        raw = {"version": 1, "facts": raw, "legacy_shape": True}
    facts = raw.get("facts") if isinstance(raw, dict) else None
    if not isinstance(facts, list):
        return {**summary, "schema": "invalid"}
    valid = [fact for fact in facts if isinstance(fact, dict)
             and all(isinstance(fact.get(field), str) and fact[field].strip()
                     for field in ("id", "statement"))]
    dates = []
    for fact in valid:
        try:
            dates.append(datetime.fromisoformat(str(fact.get("created_at"))).date())
        except ValueError:
            pass
    duplicates = len(valid) - len({fact["id"].strip() for fact in valid})
    schema_ok = raw.get("version") == 1 and len(valid) == len(facts) and not duplicates
    return {**summary, "schema": "valid" if schema_ok else "unexpected", "fact_count": len(facts),
            "valid_facts": len(valid), "duplicate_ids": duplicates, "dated_facts": len(dates),
            "oldest_created": str(min(dates)) if dates else None,
            "newest_created": str(max(dates)) if dates else None}


def run_health_check():
    url = os.environ.get("VARYN_UPSTASH_HEALTH_URL", "").strip().rstrip("/")
    token = os.environ.get("VARYN_UPSTASH_HEALTH_READ_TOKEN", "").strip()
    if not re.fullmatch(HOST_PATTERN, url, re.I) or not token:
        print("Upstash health check configuration is missing or invalid.")
        return 2

    for attempt in range(2):
        try:
            result = verify(url, token, metadata_only=True)
            if result["key_type"] != "string":
                print("Upstash responded but the durable key is absent or has the wrong type.")
                return 1
            print("Upstash responded. The durable key has the expected type.")
            return 0
        except HTTPError as exc:
            if attempt or not 500 <= exc.code <= 599:
                print(f"Upstash health check failed with HTTP {exc.code}.")
                return 1
        except (URLError, TimeoutError):
            if attempt:
                print("Upstash health check could not connect.")
                return 1
        except (OSError, ValueError, TypeError):
            print("Upstash returned an invalid health response.")
            return 1
        sleep(5)
    return 1


def main():
    if sys.argv[1:] == ["--health"]:
        return run_health_check()
    if sys.argv[1:]:
        print("Usage: verify_varyn_restore.py [--health]")
        return 2
    if not sys.stdin.isatty():
        print("Run in an interactive terminal so credentials can be entered without echo.")
        return 2
    url = getpass.getpass("Restored Upstash REST URL (hidden): ").strip().rstrip("/")
    if not re.fullmatch(HOST_PATTERN, url, re.I):
        print("Expected an HTTPS Upstash REST URL from the restored database's REST API tab.")
        return 2
    token = getpass.getpass("Restored Upstash read-only REST token (hidden): ").strip()
    if not token:
        return 2
    try:
        summary = verify(url, token)
    except HTTPError as exc:
        print(json.dumps({"http_status": exc.code, "verification": "failed"}))
        return 1
    except (URLError, OSError, ValueError, TypeError):
        print(json.dumps({"verification": "failed", "reason": "connection, permission, or invalid data"}))
        return 1
    print(json.dumps(summary, indent=2))
    return 0 if summary.get("schema") == "valid" else 1


if __name__ == "__main__":
    sys.exit(main())
