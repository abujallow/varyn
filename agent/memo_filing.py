"""Select comparable SEC observations and validate scoped banking disclosures."""
from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from calendar import monthrange
from datetime import date
from decimal import Decimal, InvalidOperation
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.error import HTTPError

from market_data_store import atomic_write_json, read_json, utc_now
from sec_edgar import SEC_DIR, SUBMISSIONS_DIR, fetch_submissions, load_sec_config, request_sec_bytes

FORMS = {"10-K", "10-K/A", "10-Q", "10-Q/A"}
ACCESSION = re.compile(r"\d{10}-\d{2}-\d{6}")
BANK_SICS = {"6021", "6022", "6029", "6035", "6036", "6712"}
CONCEPTS = {
    "B01": ("Net income", "us-gaap:NetIncomeLoss", "duration"),
    "B02": ("Net interest income (GAAP)", "us-gaap:InterestIncomeExpenseNet", "duration"),
    "B03": ("Noninterest income", "us-gaap:NoninterestIncome", "duration"),
    "B04": ("Provision for credit losses", "*:FinancingReceivableAndUnfundedCommitmentsExcludingAccruedInterestCreditLossExpenseReversal", "duration"),
    "B05": ("Nonaccrual loans", "us-gaap:FinancingReceivableExcludingAccruedInterestNonaccrual", "instant"),
    "B06": ("Net charge-offs", "us-gaap:FinancingReceivableExcludingAccruedInterestAllowanceForCreditLossWriteoffAfterRecovery", "duration"),
    "B07": ("Allowance for loan credit losses", "us-gaap:FinancingReceivableAllowanceForCreditLossExcludingAccruedInterest", "instant"),
    "B08": ("Total deposits", "us-gaap:Deposits", "instant"),
    "B09": ("Noninterest-bearing domestic deposits", "us-gaap:NoninterestBearingDepositLiabilitiesDomestic", "instant"),
    "B10": ("Savings and interest-checking deposits", "*:SavingsAndInterestCheckingDeposits", "instant"),
    "B11": ("Time deposits", "us-gaap:TimeDeposits", "instant"),
    "B12": ("Short-term borrowings", "us-gaap:ShortTermBorrowings", "instant"),
    "B13": ("Long-term borrowings", "us-gaap:LongTermDebt", "instant"),
    "B14": ("Revenue from contracts with customers, excluding assessed tax (subset)", "us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax", "duration"),
    "B15": ("Total assets", "us-gaap:Assets", "instant"),
}


def iso(value):
    try:
        return date.fromisoformat(value) if value else None
    except (ValueError, TypeError):
        return None


def number(value):
    if value is None or isinstance(value, bool):
        return None
    try:
        text = str(value).strip().replace(",", "")
        if text.startswith("(") and text.endswith(")"):
            text = "-" + text[1:-1].strip()
        result = Decimal(text)
        return result if result.is_finite() else None
    except InvalidOperation:
        return None


def filing_index(cik, accession):
    if str(cik).isdigit() and ACCESSION.fullmatch(str(accession)):
        return f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{accession.replace('-', '')}/{accession}-index.htm"
    return None


def is_bank(fundamentals, submissions=None):
    return (fundamentals.get("entity_kind") == "bank" or str((submissions or {}).get("sic")) in BANK_SICS
            or bool(re.search(r"\b(?:bank|bancorp|bancshares)\b", fundamentals.get("entity_name") or "", re.I)))


def bank_filing(fundamentals, generated_at):
    """Use the latest eligible primary document. Cache bytes by immutable accession."""
    cik = str(fundamentals.get("cik") or "")
    if not cik.isdigit():
        return is_bank(fundamentals), (), "SEC registrant identity is unmapped."
    cik = cik.zfill(10)
    submissions_path = SUBMISSIONS_DIR / f"CIK{cik}.json"
    cached_submissions = read_json(submissions_path, {})
    if not is_bank(fundamentals, cached_submissions):
        return False, (), ""
    config = load_sec_config()
    if not config["enabled"]:
        return True, (), "SEC filing retrieval is disabled."
    as_of = iso(generated_at[:10])

    def candidates(payload):
        recent = (payload.get("filings") or {}).get("recent") or {}
        columns = ("filingDate", "reportDate", "accessionNumber", "form", "primaryDocument")
        return sorted(
            ((filed, period, accession, form, doc)
             for filed, period, accession, form, doc in zip(*(recent.get(key) or [] for key in columns))
             if form in FORMS and iso(filed) and iso(period) and iso(period) <= iso(filed) <= as_of
             and filing_index(cik, accession) and re.fullmatch(r"[\w.-]+\.html?", doc, re.I)),
            key=lambda row: (row[1], row[0]), reverse=True,
        )

    filings = candidates(cached_submissions)
    if not filings or filings[0][0] < (fundamentals.get("latest_filing_date") or ""):
        fetch_submissions({"cik": cik, "name": fundamentals.get("entity_name")}, config)
        filings = candidates(read_json(submissions_path, {}))
    if not filings:
        return True, (), "No eligible bank filing and primary-document mapping was available."

    filed, period, accession, form, doc = filings[0]
    url = filing_index(cik, accession).rsplit("/", 1)[0] + "/" + doc
    cache = SEC_DIR / "memo_filings" / (accession + ".html")
    try:
        cached = cache.is_file()
        content = cache.read_bytes() if cached else request_sec_bytes(url, config, limit=12_000_000)
        retrieved = read_json(cache.with_suffix(".json"), {}).get("retrieved_at") if cached else utc_now()
        rows = parse_bank_filing(content, cik, period, filed, accession, form, url, retrieved)
        if rows and not cached:
            cache.parent.mkdir(parents=True, exist_ok=True)
            with NamedTemporaryFile(dir=cache.parent, delete=False) as temporary:
                temporary.write(content)
            Path(temporary.name).replace(cache)
            atomic_write_json(cache.with_suffix(".json"), {"retrieved_at": retrieved})
        return True, rows, "" if rows else "Bank filing contained no validated mapped observations."
    except HTTPError as error:
        error.close()
        return True, (), f"SEC primary filing request returned HTTP {error.code}."
    except (OSError, ValueError, ET.ParseError):
        return True, (), "Bank filing was unavailable or its structured disclosures could not be validated."


def period_kind(start, end):
    first, last = iso(start), iso(end)
    if not last or (start and (not first or first > last)):
        return None
    if not first:
        return "Point in time"
    days = (last - first).days + 1
    for low, high, label in (
        (77, 105, "Quarter"), (160, 196, "Six months"), (250, 290, "Nine months (YTD)"), (350, 380, "Full year"),
    ):
        if low <= days <= high:
            return label
    return "Reported duration"


def parse_bank_filing(content, cik, period, filed, accession, form, url, retrieved):
    if b"<!DOCTYPE" in content:
        raise ValueError("Unexpected document type")
    root = ET.fromstring(content)
    contexts = {}
    for node in root.findall(".//{*}context"):
        identifier = node.findtext(".//{*}identifier")
        if not str(identifier).isdigit() or int(identifier) != int(cik):
            continue
        if node.find(".//{*}typedMember") is not None:
            continue
        members = tuple((n.text or "") for n in node.findall(".//{*}explicitMember"))
        start = node.findtext(".//{*}startDate")
        end = node.findtext(".//{*}instant") or node.findtext(".//{*}endDate")
        if period_kind(start, end) and end <= period:
            contexts[node.get("id")] = (start, end, members)
    units = {node.get("id"): node.findtext("./{*}measure") for node in root.findall(".//{*}unit")}
    lookup = {concept: (code, label, kind) for code, (label, concept, kind) in CONCEPTS.items()}
    facts, capacity = {}, []
    debt_labels = {}
    for tr in root.findall(".//{*}tr"):
        cells = tr.findall("./{*}td")
        if not cells:
            continue
        label = cell_text(cells[0]).lower()
        for node in tr.findall(".//{*}nonFraction"):
            if node.get("name") == "us-gaap:LongTermDebt":
                if label in {"total borrowed funds", "borrowed funds"}:
                    debt_labels[node] = ("B28", "Total borrowed funds")
                elif re.match(r"^long-term (?:borrowings|debt)(?:\s*\(.*\))?$", label):
                    debt_labels[node] = ("B13", "Long-term borrowings")

    def add(code, label, unit, value, start, end, concept, *, fact_id=None, scope="Consolidated registrant",
            scenario=False, comparison_basis=None):
        if value is None or not period_kind(start, end):
            return
        values = facts.setdefault((code, start, end, scope), {})
        values.setdefault(value, {
            "key": code, "label": label, "unit": unit, "number": value, "start": start, "end": end,
            "concept": concept, "scope": scope, "scenario": scenario, "comparison_basis": comparison_basis or concept,
            "url": url + ("#" + fact_id if fact_id else ""), "filed": filed, "accession": accession,
            "form": form, "retrieved": retrieved,
        })

    for node in root.findall(".//{*}nonFraction"):
        ref, name = node.get("contextRef"), node.get("name", "")
        if ref not in contexts or units.get(node.get("unitRef")) != "iso4217:USD":
            continue
        mapping = lookup.get(name) or lookup.get("*:" + name.split(":")[-1])
        start, end, members = contexts[ref]
        if node.get("format", "").split(":")[-1] not in {"", "num-dot-decimal", "numdotdecimal"}:
            continue
        value = number("".join(node.itertext()))
        scale = node.get("scale", "0")
        if value is None or scale not in {"0", "3", "6", "9"}:
            continue
        value = value.scaleb(int(scale)) * (-1 if node.get("sign") == "-" else 1)
        if mapping and not members:
            code, label, kind = mapping
            if code == "B13":
                if node not in debt_labels:
                    continue
                code, label = debt_labels[node]
                name += f"; filed row: {label}"
            if bool(start) == (kind == "duration"):
                add(code,label,"USD",value,start,end,name,fact_id=node.get("id"))
        elif (name == "us-gaap:LineOfCreditFacilityCurrentBorrowingCapacity" and len(members) == 1
              and members[0].split(":")[-1] == "FrbOfNewYorkMember"):
            capacity.append((value,start,end,name,node.get("id")))
    add_bank_tables(root, period, add, facts)
    borrower = add_bank_notes(root, period, add)
    if borrower:
        for value,start,end,name,fact_id in capacity:
            add("B21","Available New York Fed credit line","USD",value,start,end,name + "; Note 5, Borrowings",
                fact_id=fact_id,scope=borrower + " subsidiary")
    # Conflicting duplicate values are ambiguous and should not publish.
    return tuple(next(iter(values.values())) for values in facts.values() if len(values) == 1)


def cell_text(node):
    return " ".join(" ".join(node.itertext()).split())


def add_bank_tables(root, period, add, facts):
    end = iso(period)
    if not end or end.month < 3:
        return
    date_label = f"{end:%B} {end.day}, {end.year}"
    if end.month < 4:
        prior_end = date(end.year - 1, 12, 31)
    else:
        prior_end = date(end.year, end.month - 3, monthrange(end.year, end.month - 3)[1])
    year_end = date(end.year - 1, end.month, monthrange(end.year - 1, end.month)[1])

    def date_heading(day):
        return f"{day:%B} {day.day}"

    def add_margin(values, dates, reference):
        for finish, value in zip(dates, values):
            first = finish.replace(month=finish.month - 2, day=1)
            add("B19","Net interest margin (taxable-equivalent basis)","%",number(value),first.isoformat(),
                finish.isoformat(),reference)

    for table in root.findall(".//{*}table"):
        rows = [[cell_text(cell) for cell in tr if cell.tag.rsplit("}", 1)[-1] in {"td", "th"}]
                for tr in table.findall("./{*}tr") + table.findall("./{*}tbody/{*}tr")]
        compact = [[value for value in row if value not in {"", "$", "%"}] for row in rows]
        row_map = {row[0]: row[1:] for row in compact if len(row) > 1}
        head = " ".join(value for row in compact[:4] for value in row)
        cet = [number(v) for v in row_map.get("CET1 capital", [])]
        if len(cet) == 4 and "Regulatory Minimum" in head and "(Consolidated)" in head and "RWA" in row_map:
            add("B16","CET1 capital ratio","%",cet[1],None,period,"MD&A Capital: regulatory capital ratios")
            add("B17","CET1 regulatory minimum, excluding buffers","%",cet[0],None,period,
                "MD&A Capital: regulatory capital ratios, footnote (a)")
            header = next((row for row in compact[:4] if len(row) >= 4 and "Regulatory Minimum" in " ".join(row)
                           and "(Consolidated)" in " ".join(row)), None)
            if header and header[-2].endswith(" Bank"):
                add("B18","CET1 capital ratio","%",cet[2],None,period,"MD&A Capital: regulatory capital ratios",
                    scope=header[-2] + " subsidiary")
        nim = row_map.get("Net interest margin", [])
        if (len(nim) == 4 and "Three Months Ended" in head and "Nine Months Ended" in head
                and date_label.replace(" ", "") in head.replace(" ", "") and "Taxable-equivalent adjustment (a)" in row_map):
            add_margin(nim[:2],(end,prior_end),"MD&A Results of Operations: quarterly taxable-equivalent margin")
        # Other filings provide the quarterly comparisons in a financial highlights table.
        highlights = row_map.get("Net interest margin (non-GAAP) (a)", [])
        headers = [[date_heading(end),date_heading(prior_end),date_heading(year_end),date_heading(end),date_heading(year_end)],
                   [str(end.year),str(prior_end.year),str(year_end.year),str(end.year),str(year_end.year)]]
        if (len(highlights) == 5 and compact[2:4] == headers and "Three months ended Nine months ended" in head
                and ["Performance Ratios"] in compact):
            add_margin(highlights[:3],(end,prior_end,year_end),"MD&A Consolidated Financial Highlights: quarterly taxable-equivalent margin (non-GAAP)")
        if "Calculated Percentage Change" in head and "Projected Net Interest Income" in head and date_label in head:
            for code, shock in (("B22", "+200 basis points"), ("B23", "-200 basis points")):
                values = row_map.get(shock) or []
                if len(values) == 2:
                    add(code,f"Projected NII change, {shock} gradual parallel shock","%",number(values[0]),None,period,
                        "MD&A Interest Rate Sensitivity: 12-month forward-rate baseline; gradual parallel first-year scenario",scenario=True)
        if (date_label in head and "Net Interest Income Sensitivity Simulation (a)" in head
                and "Effect on NII in first year from shocked interest rate:" in head):
            for code, direction, shock in (("B22", "increase", "+200 bp"), ("B23", "decrease", "-200 bp")):
                values = row_map.get(f"200 basis point instantaneous {direction}", [])
                if len(values) == 2:
                    add(code,f"Projected NII change, {shock} instantaneous shock","%",number(values[0]),None,period,
                        "MD&A Net Interest Income Sensitivity Simulation: instantaneous shock; first-year model result",scenario=True)
        if date_label in head and "Outstanding" in head and "Criticized Nonaccrual" in head:
            values = row_map.get("Total commercial real estate") or []
            if len(values) == 8:
                value = number(values[0])
                add("B24","Commercial real estate loans outstanding (MD&A scope)","USD",value.scaleb(6) if value is not None else None,
                    None,period,"MD&A Credit Risk: commercial real estate by property type (USD millions)")

        headers = [row for row in compact[:4] if row and all(re.fullmatch(r"20\d{2} Quarters", v) for v in row)]
        quarters = ["Third", "Second", "First", "Fourth", "Third", "Second", "First"]
        if (headers == [[f"{end.year} Quarters", f"{end.year-1} Quarters"]] and quarters in compact[:4]
                and end.month == 9 and end.day == 30 and "Dollars in millions" in head):
            for code, label, start in (("B01","Net income",f"{end.year}-07-01"),("B08","Deposits",None)):
                metric, concept, _ = CONCEPTS[code]
                reported = facts.get((code,start,period,"Consolidated registrant"), {})
                # Match the filed total so period-end deposits cannot be confused with average deposits.
                matching = [r[1:] for r in compact if len(r) == 8 and r[0] == label and number(r[1]) is not None
                            and number(r[1]).scaleb(6) in reported]
                if len(matching) != 1 or len(reported) != 1:
                    continue
                for idx,year,month in ((1,end.year,6),(4,end.year-1,9)):
                    value = number(matching[0][idx])
                    first = f"{year}-{month-2:02}-01" if start else None
                    add(code,metric,"USD",value.scaleb(6) if value is not None else None,first,f"{year}-{month:02}-30",
                        "MD&A Quarterly Trends: filed comparison in USD millions",comparison_basis=concept)


def add_bank_notes(root, period, add):
    ending = iso(period)
    date_label = f"{ending:%B} {ending.day}, {ending.year}"
    uninsured = re.compile(r"Total uninsured deposits were estimated to be \$([\d.]+) billion at " + re.escape(date_label), re.I)
    liquidity = re.compile(r"available liquidity sources, which at " + re.escape(date_label) +
                          r" represented approximately ([\d.]+)% of uninsured deposits that were not collateralized", re.I)
    buffer = re.compile(r"\bSCB remains ([\d.]+)%", re.I)
    lender = re.compile(r"([A-Z][\w &.'-]{1,60} Bank) had an available line of credit with the FRB of New York")
    borrowers = set()
    for node in root.iter():
        if node.tag.rsplit("}", 1)[-1] not in {"p","div"} or len(node) > 20:
            continue
        text = cell_text(node).replace(" %","%").replace("$ ","$")
        if len(text) > 1400:
            continue
        if date_label in text:
            match = lender.search(text)
            if match:
                borrowers.add(match.group(1).strip().removeprefix("Additionally, "))
        for code,label,pattern,unit,ref in (
            ("B26","Estimated total uninsured deposits",uninsured,"USD","MD&A Liquidity: management deposit estimate"),
            ("B27","Available liquidity as a share of uncollateralized uninsured deposits",liquidity,"%","MD&A Liquidity: management coverage measure"),
            ("B25","Disclosed consolidated stress capital buffer",buffer,"%","MD&A Capital: continuing stress capital buffer"),
        ):
            if code == "B25" and (date_label not in text or "regulatory capital ratios" not in text.lower()):
                continue
            match = pattern.search(text)
            value = number(match.group(1)) if match else None
            if value is not None:
                add(code,label,unit,value.scaleb(9) if unit == "USD" else value,None,period,ref)
    return next(iter(borrowers)) if len(borrowers) == 1 else None
