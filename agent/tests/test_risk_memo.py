from __future__ import annotations

import unittest
from unittest.mock import MagicMock, patch

import risk_memo
from risk_memo import build_download_artifacts


class BuildDownloadArtifactsFailureTests(unittest.TestCase):
    """Covers the per-format swallowed-exception path in
    build_download_artifacts() -- one bad format must not block the other two
    browser-download artifacts, now with logging."""

    def test_one_bad_format_does_not_block_the_others(self):
        with patch.object(risk_memo, "get_audit_logger", return_value=MagicMock()):
            artifacts, errors = build_download_artifacts(
                "test-memo", "# markdown", "<html></html>", object()  # not bytes-like -- forces the PDF leg to fail
            )
        self.assertEqual({artifact["format"] for artifact in artifacts}, {"markdown", "html"})
        self.assertEqual(errors, ["PDF content could not be prepared for browser download."])

    def test_encoding_failure_logs_format_and_error_type_only(self):
        fake_logger = MagicMock()
        with patch.object(risk_memo, "get_audit_logger", return_value=fake_logger):
            build_download_artifacts("test-memo", "# markdown", "<html></html>", object())

        fake_logger.log.assert_called_once()
        call = fake_logger.log.call_args
        self.assertEqual(call.args[0], "risk_memo_artifact_encoding_failed")
        self.assertEqual(call.kwargs["details"], {"format": "pdf", "error_type": "TypeError"})

from dataclasses import FrozenInstanceError, replace
from decimal import Decimal
from io import BytesIO

import pytest
from pypdf import PdfReader

from memo_filing import parse_bank_filing
from memo_render import render_html, render_markdown, render_pdf
from memo_report import build_report, timestamp, validate_report


MTB_URL = "https://www.sec.gov/Archives/edgar/data/36270/000003627026000060/mtb-20260930.htm"
AS_OF = "2026-12-22T19:19:56+00:00"

def mtb_facts():
    # Minimal regression fixture distilled from the Q3 10-Q. These are test-only source facts.
    contexts = {
        "q": ("2026-07-01","2026-09-30"), "ytd": ("2026-01-01","2026-09-30"),
        "current": (None,"2026-09-30"), "prior": (None,"2026-06-30"), "year": (None,"2025-09-30"),
        "subsidiary": (None,"2026-09-30"),
    }
    selected = [
        ("RevenueFromContractWithCustomerExcludingAssessedTax","ytd","1,298"),
        ("NetIncomeLoss","q","775"), ("NetIncomeLoss","ytd","2,257"),
        ("Deposits","current","167,510"), ("Deposits","subsidiary","100,000"),
        ("ShortTermBorrowings","current","6,373"), ("LongTermDebt","current","13,648"),
        ("FinancingReceivableExcludingAccruedInterestNonaccrual","current","1,298"),
        ("FinancingReceivableExcludingAccruedInterestNonaccrual","prior","1,208"),
        ("FinancingReceivableExcludingAccruedInterestNonaccrual","year","1,512"),
        ("FinancingReceivableAllowanceForCreditLossExcludingAccruedInterest","current","2,179"),
    ]
    facts = [f'<ix:nonFraction id="fact-{i}" name="us-gaap:{tag}" contextRef="{ctx}" scale="6" unitRef="usd">{value}</ix:nonFraction>'
             for i,(tag,ctx,value) in enumerate(selected)]
    nodes = []
    for uid,(start,end) in contexts.items():
        dimensions = "<x:segment><x:explicitMember>BankMember</x:explicitMember></x:segment>" if uid == "subsidiary" else ""
        timing = f"<x:startDate>{start}</x:startDate><x:endDate>{end}</x:endDate>" if start else f"<x:instant>{end}</x:instant>"
        nodes.append(f'<x:context id="{uid}"><x:entity><x:identifier>36270</x:identifier>{dimensions}</x:entity>'
                     f'<x:period>{timing}</x:period></x:context>')
    fixture = f'<html xmlns:ix="urn:inline" xmlns:x="urn:instance"><x:unit id="usd"><x:measure>iso4217:USD</x:measure></x:unit>{"".join(nodes+facts)}</html>'
    return parse_bank_filing(fixture.encode(),"36270","2026-09-30","2026-11-05","0000036270-26-000060","10-Q",MTB_URL,
                             "2026-12-22T17:00:00Z")

def mtb_report():
    macro = {"series":[dict(id=id_, unit=unit, value=value, observation_date=date, available=True, confidence={"level":"High"})
                       for id_,unit,value,date in (("DGS10","percent","4.98","2026-12-18"),
                                                   ("DGS2","percent","4.81","2026-12-18"),
                                                   ("T10Y2Y","percentage points","0.16","2026-12-21"))]}
    complaints = {"company":"M&T Bank Corporation","found":True,"applicable":True,"confidence":"High",
                  "dataset_cutoff":"2026-12-22T17:00:00Z",
                  "current_window":{"start":"2026-09-24","end":"2026-12-22","count":377},
                  "previous_window":{"start":"2026-06-26","end":"2026-09-23","count":414}}
    market = {"found":True,"price":188.05,"change_percent":-0.42,"confidence":"Low","data_source":"yfinance",
              "price_date":"2026-12-22","data_type":"daily_close"}
    return build_report("MTB",AS_OF,market,{"entity_name":"M&T Bank Corporation"},macro,complaints,
                        bank=True,bank_facts=mtb_facts())

def test_mtb_material_values_periods_and_scope():
    report=mtb_report()
    rows={r.id:r for _,items in report.sections for r in items}
    for key,value in {"B01-Q":775_000_000,"B01-YTD":2_257_000_000,"B05-I":1_298_000_000,
                      "B05-I-P":1_208_000_000,"B05-I-Y":1_512_000_000,"B14-YTD":1_298_000_000,
                      "B08-I":167_510_000_000,"B12-I":6_373_000_000,"B13-I":13_648_000_000}.items():
        assert rows[key].value==value
        assert rows[key].filed=="2026-11-05"
        assert rows[key].url.startswith(MTB_URL)
    assert rows["B01-Q"].start=="2026-07-01"
    assert rows["B01-YTD"].start==rows["B14-YTD"].start=="2026-01-01"
    assert rows["B05-I"].detail!=rows["B14-YTD"].detail
    assert rows["B05-I-Y"].end=="2025-09-30"
    assert rows["B05-I-P"].end=="2026-06-30"
    assert rows["D02"].value==Decimal("0.17")
    assert rows["D02"].end!=rows["F04"].end
    assert rows["D03"].inputs==("C01","C02")
    assert report.findings[0].citations==("B05-I","B05-I-P","B05-I-Y")
    assert not any(ref.startswith(("M","C","F")) for finding in report.findings for ref in finding.citations)

def test_exports_have_same_report_and_evidence_without_inference():
    report=mtb_report()
    with pytest.raises(FrozenInstanceError):
        report.status="High"
    pdf=PdfReader(BytesIO(render_pdf(report)))
    bodies=(render_markdown(report), render_html(report), " ".join(" ".join(p.extract_text().split()) for p in pdf.pages))
    for text in bodies:
        for expected in (report.id, "Incomplete - no overall risk rating","$1.298B","$1.208B","$1.512B","$775M",
                         "$2.257B","$167.510B","$6.373B","$13.648B","5:00 PM UTC","B05-I-Y","0.17 pp","0.16 pp"):
            assert expected in text
        assert "current ratio" not in text.lower()
        assert "No separate AI narrative" in text
        assert "stable operational conduct" not in text
    assert any(
        annotation.get_object().get("/A",{}).get("/URI","").startswith(MTB_URL)
        for page in pdf.pages for annotation in page.get("/Annots",[])
    )

def test_missing_and_invalid_evidence_withholds_assessment():
    report=build_report("MTB",AS_OF,{"found":True,"price":100,"change_percent":-0.42,"sampled_at":AS_OF},
                        {"entity_name":"M&T Bank Corporation"},{},{"found":True,"company":"M&T Bank Corporation"},
                        bank=True,filing_gap="SEC publication temporarily unavailable.")
    assert not report.findings
    assert all(not rows for _,rows in report.sections)
    body=render_markdown(report)
    assert "SEC publication temporarily unavailable" in body and "-0.42" not in body
    assert timestamp("2026-12-22T17:00:00Z").endswith("5:00 PM UTC")
    invalid=replace(mtb_report(),findings=(replace(mtb_report().findings[0],citations=("missing",)),))
    with pytest.raises(ValueError,match="Uncited"):
        validate_report(invalid)

def test_non_bank_retains_filing_evidence_and_current_ratio():
    def row(tag,amount):
        return {"available":True,"taxonomy":"us-gaap","tag":tag,"unit":"USD","value":amount,
                "form":"10-K","filing_date":"2026-10-30","period_end":"2026-09-26","accession":"0000320193-26-000013"}
    report=build_report("AAPL",AS_OF,{},{"entity_name":"Apple Inc.","cik":"320193","fields":{
        "current_assets":row("AssetsCurrent",150_000_000_000),
        "current_liabilities":row("LiabilitiesCurrent",120_000_000_000),
    }},{},{})
    assert report.scope.startswith("Single public issuer")
    assert "$150.000B" in render_markdown(report)
    assert "Current ratio [D06]" in render_markdown(report)
    assert "1.25x" in render_markdown(report)
