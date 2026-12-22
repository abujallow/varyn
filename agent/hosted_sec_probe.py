"""One-shot Render validation. This module has no diagnostic HTTP endpoints."""
from base64 import b64decode
from contextlib import asynccontextmanager
from io import BytesIO
import json
import platform
from time import monotonic
from unittest.mock import patch
from urllib.error import HTTPError, URLError

from fastapi import FastAPI
from pypdf import PdfReader

import memo_filing
import risk_memo
import sec_edgar
from market_data_store import utc_now


def log(**info):
    print("SEC_MEMO_PROBE " + json.dumps(info), flush=True)


original_request = sec_edgar.urlopen
original_parser = memo_filing.parse_bank_filing
original_bytes = memo_filing.request_sec_bytes


def observed_request(request, **kwargs):
    from urllib.parse import urlsplit
    url = urlsplit(request.full_url)
    started = monotonic()
    params = dict(host=url.hostname, file=url.path.rsplit("/", 1)[-1],
                  encoding=request.get_header("Accept-encoding"), timeout=kwargs.get("timeout"))
    try:
        response = original_request(request, **kwargs)
    except HTTPError as error:
        payload = error.read(4096).lower()
        classification = next((label for phrase, label in (
            (b"undeclared automated tool", "undeclared_tool"),
            (b"request rate threshold exceeded", "rate_threshold"),
            (b"access denied", "access_denied"),
        ) if phrase in payload), "unclassified")
        log(step="http", status=error.code, content_type=error.headers.get_content_type(),
            restriction=classification,retry_after=error.headers.get("Retry-After"),**params)
        raise
    except URLError as error:
        log(step="transport", error=type(error.reason).__name__, **params)
        raise
    log(step="http", status=response.status, content_type=response.headers.get_content_type(),
        length=response.headers.get("Content-Length"), compressed=response.headers.get("Content-Encoding"),
        duration=round(monotonic()-started,2), **params)
    return response


def observed_bytes(*args, **kwargs):
    try:
        result = original_bytes(*args, **kwargs)
    except Exception as error:
        log(step="read_document",error=type(error).__name__)
        raise
    log(step="read_document",size=len(result))
    return result


def observed_parser(*args, **kwargs):
    try:
        rows = original_parser(*args, **kwargs)
    except Exception as error:
        log(step="parse",error=type(error).__name__,position=getattr(error,"position",None))
        raise
    log(step="parse", rows=len(rows), accession=args[4])
    return rows


def probe():
    log(step="start",python=platform.python_version(),platform=platform.system(),
        selenium=False,contact_is_email="@" in sec_edgar.load_sec_config()["user_agent"])
    cases = (
        ("MTB","0000036270","M&T Bank Corporation","bank",("$167.510B","$6.373B","$13.648B","$1.298B","$775M","$2.257B","3.65%")),
        ("PNC","0000713676","The PNC Financial Services Group, Inc.","bank",("$466.362B","$79.757B","2.94%","instantaneous")),
        ("AAPL","0000320193","Apple Inc.","corporate",("Single public issuer","Official fundamentals","Net income")),
    )
    with patch.object(sec_edgar,"urlopen",observed_request), patch.object(memo_filing,"parse_bank_filing",observed_parser), \
         patch.object(memo_filing,"request_sec_bytes",observed_bytes), patch.object(risk_memo,"get_macro_context",return_value={}), \
         patch.object(risk_memo,"get_complaint_signal",return_value={}), patch.object(risk_memo,"local_memo_copies_enabled",return_value=False):
        for symbol,cik,company,kind,expected in cases:
            fundamentals = {"cik":cik,"entity_name":company,"entity_kind":kind}
            if kind == "bank":
                _, rows, gap = memo_filing.bank_filing(fundamentals,utc_now())
                log(step="filing",symbol=symbol,rows=len(rows),gap=gap)
                if not rows:
                    return False
            else:
                fundamentals = sec_edgar.get_official_fundamentals(symbol)
            with patch.object(risk_memo,"fetch_market_context",return_value={"official_fundamentals":fundamentals}):
                result = risk_memo.export_risk_memo({"query":symbol},session_id="isolated-render-probe")
            if result["delivery_status"] != "ready":
                log(step="memo",symbol=symbol,status=result["delivery_status"])
                return False
            for artifact in result["artifacts"]:
                raw = b64decode(artifact["content"],validate=True)
                body = (" ".join(" ".join(page.extract_text().split()) for page in PdfReader(BytesIO(raw)).pages)
                        if artifact["format"] == "pdf" else raw.decode())
                missing = [value for value in (result["report_id"],"Incomplete - no overall risk rating",*expected)
                           if value not in body]
                log(step="memo",symbol=symbol,format=artifact["format"],report_id=result["report_id"],missing=missing)
                if missing:
                    return False
    return True


@asynccontextmanager
async def lifespan(app):
    try:
        log(step="complete",passed=probe())
    except Exception as error:
        log(step="complete",passed=False,error=type(error).__name__)
        raise
    yield


app = FastAPI(lifespan=lifespan,docs_url=None,redoc_url=None,openapi_url=None)


@app.get("/health")
def health():
    return {"alive":True}
