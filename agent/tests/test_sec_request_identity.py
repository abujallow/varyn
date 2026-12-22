from io import BytesIO
from urllib.error import HTTPError

import pytest

import memo_filing
import sec_edgar


def test_declared_contact_applies_to_both_sec_requests(monkeypatch):
    monkeypatch.setenv("VARYN_SEC_CONTACT_EMAIL", "maintainer@example.com")
    requests = []

    def open_fixture(request, *, timeout):
        requests.append(request)
        return BytesIO(b"{}")

    monkeypatch.setattr(sec_edgar, "urlopen", open_fixture)
    monkeypatch.setattr(sec_edgar, "_LAST_REQUEST_AT", 0)
    config = sec_edgar.load_sec_config()
    assert sec_edgar.request_json("https://data.sec.gov/fixture", config, track_health=False) == {}
    assert sec_edgar.request_sec_bytes("https://www.sec.gov/fixture.htm", config, limit=10) == b"{}"
    assert [r.get_header("User-agent") for r in requests] == ["Varyn Risk Intelligence/0.1 maintainer@example.com"] * 2


def test_invalid_contact_rejected_before_request(monkeypatch):
    monkeypatch.setenv("VARYN_SEC_CONTACT_EMAIL", "maintainer@example.com\r\nX-Test: unsafe")
    with pytest.raises(ValueError, match="single contact email"):
        sec_edgar.request_sec_bytes("https://www.sec.gov/fixture.htm", sec_edgar.load_sec_config(), limit=10)


def test_filing_http_denial_is_explicit_and_returns_no_evidence(monkeypatch):
    recent = {"filingDate":["2026-11-05"], "reportDate":["2026-09-30"],
              "accessionNumber":["0000036270-26-000060"], "form":["10-Q"], "primaryDocument":["mtb.htm"]}
    monkeypatch.setattr(memo_filing,"read_json",lambda *args: {"filings":{"recent":recent}})
    attempts = []

    def deny(url, *args, **kwargs):
        attempts.append(url)
        raise HTTPError(url,403,"Forbidden",{},BytesIO(b"SEC response body"))

    monkeypatch.setattr(memo_filing,"request_sec_bytes",deny)
    assert memo_filing.bank_filing({"cik":"36270","entity_kind":"bank"},"2026-12-22") == (
        True,(),"SEC primary filing request returned HTTP 403.")
    assert len(attempts) == 1
