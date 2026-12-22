"""Immutable, source-validated data for one downloadable risk assessment."""
from __future__ import annotations

import re
from calendar import monthrange
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal
from uuid import uuid4

from memo_filing import CONCEPTS, filing_index, iso, number, period_kind
from sec_edgar import FIELD_SPECS

DISCLAIMER = "Preliminary risk assessment - not financial advice or a final credit opinion."
FRED_UNITS = {"DFF":"percent","DGS10":"percent","DGS2":"percent","T10Y2Y":"percentage points",
              "CPIAUCSL":"index","CPILFESL":"index","UNRATE":"percent","ICSA":"claims"}
CFPB_URL = "https://www.consumerfinance.gov/data-research/consumer-complaints/"
MONEY = "USD"

BANK_GROUPS = (
    ("Capital and earnings", ("B16", "B17", "B18", "B25", "D04", "B01", "B02", "B19", "B03", "B04", "B14", "B15")),
    ("Credit quality", ("B05", "B06", "B07", "B24", "D01")),
    ("Funding and liquidity", ("B08", "B09", "B10", "B11", "B12", "B13", "B28", "B21", "B26", "B27")),
    ("Management interest-rate scenarios", ("B22", "B23")),
)
CORPORATE_LABELS = {
    "revenue": "Revenue", "net_income": "Net income", "total_assets": "Total assets",
    "total_liabilities": "Total liabilities", "total_debt": "Reported debt and finance leases",
    "cash": "Cash and equivalents", "current_assets": "Current assets",
    "current_liabilities": "Current liabilities", "operating_cashflow": "Operating cash flow",
    "shares_outstanding": "Shares outstanding",
}

@dataclass(frozen=True, slots=True)
class Evidence:
    id: str
    metric: str
    value: Decimal
    unit: str
    period: str
    start: str | None
    end: str
    scope: str
    source: str
    url: str
    detail: str
    validation: str
    freshness: str
    corroboration: str
    kind: str = "Reported fact"
    filed: str | None = None
    retrieved: str | None = None
    accession: str | None = None
    form: str | None = None
    inputs: tuple[str, ...] = ()
    formula: str | None = None

@dataclass(frozen=True, slots=True)
class Finding:
    heading: str
    observation: str
    interpretation: str
    limitations: str
    citations: tuple[str, ...]
    summary: str | None = None

@dataclass(frozen=True, slots=True)
class Coverage:
    area: str
    status: str
    gap: str
    next_action: str

@dataclass(frozen=True, slots=True)
class Report:
    id: str
    symbol: str
    company: str
    generated_at: str
    scope: str
    status: str
    findings: tuple[Finding, ...]
    coverage: tuple[Coverage, ...]
    sections: tuple[tuple[str, tuple[Evidence, ...]], ...]
    notes: tuple[str, ...]

def timestamp(value):
    if not value:
        return "Not recorded"
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (ValueError, AttributeError):
        return "Not recorded"
    stamp = f"{dt:%b} {dt.day}, {dt.year}"
    if "T" not in value and ":" not in value:
        return stamp
    if dt.tzinfo is None:
        return f"{stamp}, {dt.hour % 12 or 12}:{dt:%M %p} (timezone unrecorded)"
    dt = dt.astimezone(timezone.utc)
    return f"{dt:%b} {dt.day}, {dt.year}, {dt.hour % 12 or 12}:{dt:%M %p} UTC"

def value_display(value, unit, *, signed=False):
    sign = ("-" if value < 0 else "+" if signed and value > 0 else "")
    value = abs(value)
    if unit in {"USD", "Price USD"}:
        if unit == "USD" and value >= 1_000_000:
            divisor, suffix = (1_000_000_000, "B") if value >= 1_000_000_000 else (1_000_000, "M")
            scaled = value / divisor
            display = f"{sign}${scaled:,.3f}"
            return (display if suffix == "B" else display.rstrip("0").rstrip(".")) + suffix
        return f"{sign}${value:,.2f}"
    if unit in {"%", "pp", "ratio"}:
        suffix = {"%": "%", "pp": " pp", "ratio": "x"}[unit]
        return f"{sign}{value:,.2f}" + suffix
    return sign + (f"{value:,.0f}" if value == value.to_integral_value() else f"{value:,.3f}".rstrip("0").rstrip("."))

def change_display(current, prior):
    delta = current.value - prior.value
    change = value_display(delta, "pp" if current.unit == "%" else current.unit, signed=True)
    if current.unit == "USD" and prior.value > 0 and current.value >= 0 and delta:
        change += f" ({value_display(delta / prior.value * 100, '%', signed=True)})"
    return change

def period_display(row):
    if row.start:
        return f"{row.period}: {row.start} to {row.end}"
    return f"{row.period}: {row.end}"

def quality(row):
    return f"{row.validation} / {row.freshness}"

def confidence(payload):
    raw = payload.get("confidence")
    label = raw.get("level") if isinstance(raw, dict) else raw
    return label if label in {"High", "Medium", "Low", "Flagged"} else "Flagged"

def previous_quarter(end):
    year, month = end.year, end.month - 3
    if month <= 0:
        year, month = year - 1, month + 12
    return date_like(end, year, month)

def date_like(end, year, month):
    day = monthrange(year, month)[1] if end.day == monthrange(end.year, end.month)[1] else min(end.day, monthrange(year, month)[1])
    return end.replace(year=year, month=month, day=day)

def comparisons(rows, key, primary_end=None):
    eligible = [r for r in rows if r["key"] == key]
    target = iso(primary_end) or max((iso(r["end"]) for r in eligible if iso(r["end"])), default=None)
    if not target:
        return []
    result = []
    for kind, abbreviation in (("Point in time", "I"), ("Quarter", "Q"), ("Six months", "H"),
                               ("Nine months (YTD)", "YTD"), ("Full year", "FY")):
        current = next((r for r in eligible if r["end"] == target.isoformat() and period_kind(r["start"],r["end"]) == kind), None)
        if not current:
            continue
        as_of = [("", target)]
        if kind in {"Quarter", "Point in time"}:
            as_of.append(("-P", previous_quarter(target)))
        as_of.append(("-Y", date_like(target, target.year - 1, target.month)))
        for suffix, end in as_of:
            selected = next((r for r in eligible if r["scope"] == current["scope"] and r["unit"] == current["unit"]
                             and r.get("comparison_basis",r["concept"]) == current.get("comparison_basis",current["concept"])
                             and r["end"] == end.isoformat()
                             and period_kind(r["start"], r["end"]) == kind), None)
            if selected:
                result.append((f"{key}-{abbreviation}{suffix}", selected, kind))
    return result

def bank_evidence(facts, stale):
    target = max((fact["end"] for fact in facts), default=None)
    result = {}
    for key in dict.fromkeys(fact["key"] for fact in facts):
        result[key] = tuple(
            Evidence(
                identifier, row["label"], row["number"], row["unit"], kind, row["start"], row["end"],
                row["scope"], "SEC EDGAR primary filing", row["url"], row["concept"],
                "High - validated filing field" if not stale else "Low - retained filing",
                "Stale" if stale else "Filed period", "Primary disclosure",
                "Management scenario" if row["scenario"] else "Reported fact",
                filed=row["filed"], retrieved=row["retrieved"], accession=row["accession"], form=row["form"],
            )
            for identifier, row, kind in comparisons(facts, key, target)
        )
    return result

def corporate_evidence(fundamentals, cutoff):
    mapped = fundamentals.get("fields") or {}
    raw_mapped = fundamentals.get("raw_mapped_facts") or {}
    results = []
    cik = fundamentals.get("cik")
    for position, (key, spec) in enumerate(FIELD_SPECS.items(), 1):
        primary = mapped.get(key) or {}
        candidates = [primary, *(raw_mapped.get(key) or [])]
        metric = f"S{position:02}"
        eligible = []
        seen = set()
        for fact in candidates:
            tag, form, unit = fact.get("tag"), fact.get("form"), fact.get("unit")
            filed, end, start = fact.get("filing_date"), fact.get("period_end"), fact.get("period_start")
            url = filing_index(cik, fact.get("accession"))
            value = number(fact.get("value"))
            if (not url or not iso(filed) or not iso(end) or not end <= filed <= cutoff or value is None
                or form not in {"10-K", "10-K/A", "10-Q", "10-Q/A"} or tag not in spec["tags"]
                or unit not in spec["units"] or not period_kind(start,end)):
                continue
            if (start,end,tag) in seen:
                continue
            seen.add((start,end,tag))
            label = CORPORATE_LABELS[key]
            if tag == "RevenueFromContractWithCustomerExcludingAssessedTax":
                label = "Revenue from contracts with customers, excluding assessed tax"
            elif tag == "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents":
                label = "Cash, cash equivalents and restricted cash"
            elif tag == "LongTermDebtAndFinanceLeaseObligations":
                label = "Long-term debt and finance lease obligations"
            elif tag == "ProfitLoss":
                label = "Profit or loss (including noncontrolling interests)"
            eligible.append(dict(key=metric, label=label, number=value, unit=unit, start=start, end=end,
                                 scope="Consolidated registrant", concept=f"{fact.get('taxonomy') or 'us-gaap'}:{tag}",
                                 filed=filed, accession=fact.get("accession"), form=form, url=url))
        for identifier, row, kind in comparisons(eligible, metric):
            results.append(Evidence(identifier,row["label"],row["number"],row["unit"],kind,row["start"],row["end"],
                row["scope"],"SEC EDGAR filing and companyfacts",row["url"],row["concept"],
                "Low - retained filing" if fundamentals.get("stale") else "Medium - mapped SEC fact",
                "Stale" if fundamentals.get("stale") else "Filed period","Single official source",
                filed=row["filed"],retrieved=fundamentals.get("pulled_at"),accession=row["accession"],form=row["form"]))
    return tuple(results)

def market_evidence(symbol, market, cutoff):
    end = market.get("price_date") or market.get("quote_time")
    if not market.get("found") or not iso(str(end)[:10]) or str(end)[:10] > cutoff:
        return ()
    source = market.get("data_source")
    if source not in {"yfinance", "stooq"}:
        return ()
    url = f"https://finance.yahoo.com/quote/{symbol}/history/" if source == "yfinance" else f"https://stooq.com/q/d/l/?s={symbol.lower()}.us&i=d"
    session = "Daily close" if market.get("data_type") == "daily_close" else "Quote session unverified"
    freshness = "Stale" if market.get("stale") else "Dated" if session == "Daily close" else "Session unverified"
    policy = market.get("confidence") or {}
    quote_stamp = market.get("quote_time")
    detail = (policy.get("reason") if isinstance(policy, dict) else "") or "No same-period benchmark was collected."
    detail += f" Quote time: {timestamp(quote_stamp)}." if quote_stamp else " Intraday quote time not recorded."
    corroboration = ("Cross-source check" if isinstance(policy, dict) and policy.get("level") == "High"
                     and len(policy.get("validated_sources") or []) > 1 else "Independent check unavailable")
    retrieval = market.get("sampled_at") or market.get("pulled_at")
    result = []
    for id_, label, key, unit in (("M01","Price","price","Price USD"),("M02","Daily change","change_percent","%"),
                                 ("M03","Volume","volume","shares")):
        value = number(market.get(key))
        if value is None:
            continue
        if id_ == "M02":
            previous = number(market.get("previous_close"))
            close = number(market.get("price"))
            formula = ("(Close minus previous close) / previous close × 100. "
                       f"Inputs: {value_display(close, 'Price USD')} and {value_display(previous, 'Price USD')}.") if previous and close else None
            result.append(Evidence(id_, label, value, unit, session, None, str(end)[:10], symbol, source, url, detail,
                                   f"{confidence(market)} - provider observation", freshness, corroboration,
                                   "Derived figure" if formula else "Provider-reported change", retrieved=retrieval,
                                   formula=formula))
        else:
            result.append(Evidence(id_, label, value, unit, session, None, str(end)[:10], symbol, source, url, detail,
                                   f"{confidence(market)} - provider observation", freshness, corroboration,
                                   retrieved=retrieval))
    return tuple(result)

def macro_evidence(macro, cutoff):
    observations = {item.get("id"): item for item in macro.get("series") or []}
    rows = []
    for position, series in enumerate(FRED_UNITS, 1):
        item = observations.get(series) or {}
        end, unit, value = item.get("observation_date"), item.get("unit"), number(item.get("raw_value", item.get("value")))
        if not item.get("available") or value is None or not iso(end) or end > cutoff or unit != FRED_UNITS[series]:
            continue
        rows.append(Evidence(f"F{position:02}",f"{item.get('name') or series} ({series})",value,
            {"percent":"%", "percentage points":"pp"}.get(unit,unit),"Observation",None,end,"United States",
            "FRED",f"https://fred.stlouisfed.org/series/{series}",f"Series {series}; published observation.",
            f"{confidence(item)} - published series","Stale" if item.get("stale") else "Dated",
            "Official series",retrieved=item.get("pulled_at") or macro.get("pulled_at")))
    ten = next((r for r in rows if r.id == "F02"),None)
    two = next((r for r in rows if r.id == "F03"),None)
    if ten and two and ten.end == two.end and ten.unit == two.unit == "%":
        rows.append(Evidence("D02","10-year less 2-year Treasury yield (calculated)",ten.value-two.value,"pp",
            "Observation",None,ten.end,"United States","FRED inputs",ten.url,
            "Calculated only from same-date yields; may differ from a separately published spread.",
            "Validated calculation","Stale" if "Stale" in {ten.freshness,two.freshness} else "Dated",
            "Two source observations","Derived figure",inputs=(ten.id,two.id),
            formula=f"DGS10 {value_display(ten.value, '%')} minus DGS2 {value_display(two.value, '%')}."))
    return tuple(rows)

def complaint_evidence(signal, cutoff):
    company = signal.get("company")
    if not signal.get("found") or not company:
        return ()
    windows = []
    for key in ("current_window","previous_window"):
        item = signal.get(key) or {}
        value = number(item.get("count"))
        start,end = iso(item.get("start")),iso(item.get("end"))
        if not start or not end or not start <= end or end.isoformat() > cutoff or value is None or value < 0 or value != value.to_integral_value():
            return ()
        windows.append((start,end,value))
    latest,prior = windows
    if latest[0] <= prior[1] or latest[1]-latest[0] != prior[1]-prior[0]:
        return ()
    cutoff_text = timestamp(signal.get("dataset_cutoff"))
    detail = (f"Company filter: {company}; inclusive date_received window; dataset cutoff: {cutoff_text}; "
              "no product filter or size denominator. Recent complaints may still be unpublished.")
    rows = [Evidence(f"C0{i}",label,value,"complaints","Date received",start.isoformat(),end.isoformat(),company,
                     "CFPB Consumer Complaint Database",CFPB_URL,detail,
                     f"{confidence(signal)} - aggregate response","Stale" if signal.get("stale") else "Publication lag",
                     "Unadjusted aggregate",retrieved=signal.get("pulled_at"))
            for i,label,(start,end,value) in zip((1,2),("Complaints received","Prior-window complaints"),windows)]
    if prior[2] > 0 and confidence(signal) != "Flagged":
        result = (latest[2]-prior[2])/prior[2]*100
        rows.append(Evidence("D03","Complaint count change versus prior window",result,"%",
            "Date received",latest[0].isoformat(),latest[1].isoformat(),company,"CFPB input counts",CFPB_URL,detail,
            "Validated calculation","Stale" if signal.get("stale") else "Publication lag","Unadjusted aggregate","Derived figure",
            inputs=("C01","C02"),formula=f"({latest[2]} − {prior[2]}) ÷ {prior[2]} × 100."))
    return tuple(rows)


def build_report(symbol, generated_at, market, fundamentals, macro, regulatory, *,
                 bank=False, bank_facts=(), filing_gap=""):
    cutoff = generated_at[:10]
    company = fundamentals.get("entity_name") or market.get("name") or symbol
    findings = []
    market_rows = market_evidence(symbol, market, cutoff)
    macro_rows = macro_evidence(macro, cutoff)
    complaints = complaint_evidence(regulatory, cutoff)
    corporate = () if bank else corporate_evidence(fundamentals, cutoff)
    if not bank:
        current = {r.id:r for r in corporate}
        assets,liabilities = current.get("S07-I"),current.get("S08-I")
        if (assets and liabilities and liabilities.value > 0
            and (assets.end,assets.unit,assets.scope) == (liabilities.end,liabilities.unit,liabilities.scope)):
            corporate += (Evidence("D06","Current ratio",assets.value/liabilities.value,"ratio",
                "Point in time",None,assets.end,assets.scope,"SEC filing inputs",assets.url,
                "Illustrative working-capital measure; excludes maturity and restricted-cash analysis.",
                "Validated calculation","Stale" if "Stale" in {assets.freshness,liabilities.freshness} else "Filed period",
                "Two same-period observations","Derived figure",inputs=(assets.id,liabilities.id),
                formula=f"{value_display(assets.value,'USD')} ÷ {value_display(liabilities.value,'USD')}."),)

    banks = bank_evidence(bank_facts, fundamentals.get("stale")) if bank else {}
    bank_by_id = {r.id: r for rows in banks.values() for r in rows}
    if bank and "B05-I" in bank_by_id and "B07-I" in bank_by_id:
        loans, allowance = bank_by_id["B05-I"], bank_by_id["B07-I"]
        if loans.end == allowance.end and loans.value > 0 and loans.scope == allowance.scope:
            banks["D01"] = (Evidence("D01","Loan allowance / nonaccrual loans",allowance.value / loans.value * 100,
                "%","Point in time",None,loans.end,loans.scope,"SEC filing inputs",loans.url,
                "Arithmetic coverage context; allowance also covers performing loans.",
                "Validated calculation","Stale" if "Stale" in {loans.freshness,allowance.freshness} else "Filed period",
                "Two same-scope filing observations","Derived figure",
                inputs=(allowance.id,loans.id),formula=f"{value_display(allowance.value,'USD')} ÷ {value_display(loans.value,'USD')} × 100."),)
    if bank and all(code in bank_by_id for code in ("B16-I","B17-I","B25-I")):
        capital, minimum, buffer = (bank_by_id[c] for c in ("B16-I","B17-I","B25-I"))
        if len({(r.scope,r.end,r.unit) for r in (capital,minimum,buffer)}) == 1:
            requirement = minimum.value + buffer.value
            banks["D04"] = (
                Evidence("D04","Consolidated CET1 requirement including disclosed stress buffer",requirement,"%","Point in time",None,capital.end,
                         capital.scope,"SEC filing inputs",minimum.url,"Applicable filed minimum plus stress capital buffer; no assumption about future requirements.",
                         "Validated calculation",minimum.freshness,"Same-period disclosures","Derived figure",
                         inputs=(minimum.id,buffer.id),formula=f"{value_display(minimum.value,'%')} + {value_display(buffer.value,'%')}."),
                Evidence("D05","Consolidated CET1 headroom versus disclosed requirement",capital.value-requirement,"pp","Point in time",None,capital.end,
                         capital.scope,"SEC filing inputs",capital.url,"Point-in-time regulatory comparison; not a stress forecast.",
                         "Validated calculation",capital.freshness,"Same-period disclosures","Derived figure",
                         inputs=(capital.id,"D04"),formula=f"{value_display(capital.value,'%')} − {value_display(requirement,'%')}."),
            )

    def compare(heading, rows, current_id, meaning, limit):
        current = next((r for r in rows if r.id == current_id), None)
        if not current or current.freshness == "Stale":
            return
        comparable = tuple(r for r in rows if r.id in {current_id+"-P", current_id+"-Y"} and
                           r.unit == current.unit and r.scope == current.scope and r.period == current.period
                           and r.freshness != "Stale")
        if not comparable:
            return
        labels = {"P": "prior quarter","Y":"prior year"}
        current_value = value_display(current.value,current.unit)
        text = f"Reported {current.metric[0].lower() + current.metric[1:]}: {current_value} ({period_display(current)})."
        for prior in comparable:
            text += (f" Compared with {value_display(prior.value,prior.unit)} in the {labels[prior.id[-1]]} "
                     f"({period_display(prior)}), the change was {change_display(current,prior)}.")
        changes = " and ".join(f"{change_display(current,r)} versus the {labels[r.id[-1]]}" for r in comparable)
        summary = f"{current_value}, {changes}."
        findings.append(Finding(heading,text,meaning,limit,(current.id,*(r.id for r in comparable)),summary))

    if bank:
        compare("Credit | nonaccrual loans",banks.get("B05",()),"B05-I",
                "The two horizons help separate the latest migration in troubled balances from the year-over-year direction.",
                "Balances can move because of charge-offs, sales and cures; the nonaccrual roll-forward is needed to attribute the change.")
        compare("Earnings | quarterly net income",banks.get("B01",()),"B01-Q",
                "Quarter-to-quarter or annual comparisons inform the earnings available to absorb credit costs.",
                "Compare recurring earnings and expense drivers before extrapolating. The nine-month figure covers a different period.")
        compare("Earnings | net interest margin",banks.get("B19",()),"B19-Q",
                "The taxable-equivalent margin measures net interest income relative to average earning assets.",
                "The comparison does not isolate changes in funding costs, asset mix or repricing.")
        if banks.get("D04"):
            requirement, headroom = banks["D04"]
            cap=bank_by_id["B16-I"]
            findings.append(Finding("Capital | reported CET1 versus requirement",
                f"Consolidated CET1 was {value_display(cap.value,'%')} on {cap.end}. The derived buffered requirement was "
                f"{value_display(requirement.value,'%')} and headroom was {value_display(headroom.value,'pp')}.",
                "The comparison quantifies how far reported capital stood from the filed regulatory requirement.",
                "This snapshot uses reported risk-weighted assets and does not establish stress or internal target headroom.",
                (cap.id,requirement.id,headroom.id)))
        deposits = bank_by_id.get("B08-I")
        if deposits and deposits.freshness != "Stale":
            borrowing_ids = ("B28-I",) if "B28-I" in bank_by_id else ("B12-I","B13-I")
            borrowings = [bank_by_id[c] for c in borrowing_ids if c in bank_by_id
                          and (bank_by_id[c].scope,bank_by_id[c].end,bank_by_id[c].unit) ==
                              (deposits.scope,deposits.end,deposits.unit)]
            if borrowings:
                deposit_comparators = [r for r in banks.get("B08", ()) if r.id in {"B08-I-P", "B08-I-Y"}]
                comparison = " ".join(
                    f"Deposits were {value_display(r.value, 'USD')} on {r.end}, a change of {change_display(deposits,r)}."
                    for r in deposit_comparators
                )
                amounts = ", ".join([f"{value_display(deposits.value,'USD')} in deposits", *(
                    f"{value_display(r.value,'USD')} in {r.metric.lower()}" for r in borrowings)])
                findings.append(Finding("Funding | deposit and borrowing mix",
                    (f"As of {deposits.end}: {amounts}. " + comparison).strip(),
                    "The funding mix identifies balances to test against deposit runoff and debt maturities.",
                    "Reported balances do not isolate acquisitions or establish available collateral, maturities or stressed outflows.",
                    (deposits.id,*(r.id for r in borrowings),*(r.id for r in deposit_comparators)),
                    amounts[0].upper() + amounts[1:] + "."))
        uninsured, liquidity = (bank_by_id.get(c) for c in ("B26-I","B27-I"))
        if (uninsured and liquidity and uninsured.freshness != "Stale" and liquidity.freshness != "Stale"
                and (uninsured.scope,uninsured.end) == (liquidity.scope,liquidity.end)):
            coverage_value = value_display(liquidity.value,"%")
            facts = (f"Management reported liquidity sources equal to about {coverage_value} of uncollateralized "
                     f"uninsured deposits and estimated {value_display(uninsured.value,'USD')} in total uninsured deposits.")
            findings.append(Finding("Liquidity | disclosed coverage",f"As of {liquidity.end}, {facts[0].lower() + facts[1:]}",
                "The disclosed measure compares available funding sources with a subset of uninsured deposits.",
                "The coverage denominator excludes collateralized uninsured deposits. The measure does not establish coverage of modeled outflows.",
                (liquidity.id,uninsured.id),f"Reported sources covered about {coverage_value} of uncollateralized uninsured deposits."))
        rise, fall = (bank_by_id.get(c) for c in ("B22-I","B23-I"))
        if (rise and fall and all(r.kind == "Management scenario" and r.freshness != "Stale" for r in (rise,fall))
                and (rise.scope,rise.end,rise.detail) == (fall.scope,fall.end,fall.detail)):
            shocks = "gradual parallel" if "gradual parallel" in rise.detail else "instantaneous"
            summary = (f"Management modeled first-year net interest income changes of {value_display(rise.value,'%',signed=True)} "
                       f"under a +200 bp {shocks} shock and {value_display(fall.value,'%',signed=True)} under a -200 bp shock.")
            findings.append(Finding("Interest rates | management scenarios",f"At {rise.end}, {summary[0].lower() + summary[1:]}",
                "The paired shocks show how modeled earnings responded to the direction of the rate change.",
                "These are reported scenarios rather than forecasts or Varyn stress tests. Results depend on modeled funding and repricing assumptions.",
                (rise.id,fall.id),summary))
        sections = [(title,tuple(row for key in ids for row in banks.get(key,()))) for title,ids in BANK_GROUPS]
        if not bank_facts:
            # A failed filing download should not suppress safe, generic filing observations.
            filed = corporate_evidence(fundamentals, cutoff)
            partial = tuple(row for row in filed if row.id.startswith(("S02-", "S03-", "S04-")))
            sections.insert(0,("Retained official fundamentals",partial))
        coverage = [
            Coverage("Capital and earnings","Partial" if banks.get("B01") else "Unavailable",
                filing_gap or "Filed capital and earnings cover historical results. Supervisory projections and internal capital targets remain unverified.",
                "Compare the latest consolidated CET1 and applicable buffer with the internal target under adverse loss and risk-weight scenarios; escalate a confirmed target breach."),
            Coverage("Credit quality","Partial" if banks.get("B05") else "Unmapped",
                "Nonaccruals and allowance are observations. Migration, vintage drivers and severity under stress remain unverified."
                if banks.get("B05") else "Consolidated nonaccruals and comparable periods were not mapped or accessible.",
                "Reconcile the nonaccrual roll-forward to quarterly charge-offs, cures, sales and CRE property types. Investigate any unexplained increase."),
            Coverage("Funding and liquidity","Partial" if banks.get("B08") else "Unmapped",
                "Disclosed balances and facilities do not establish freely available collateral, entity-specific runoff or full maturity coverage.",
                "Build a 30-day deposit runoff and debt maturity ladder by legal entity, after haircuts and encumbrance; escalate any uncovered cash outflow."),
            Coverage("Interest-rate sensitivity","Partial" if banks.get("B22") else "Unmapped",
                "The filed scenario estimates first-year net interest income under specified rate shocks. Deposit and repricing assumptions remain unverified."
                if banks.get("B22") else "Bank-specific scenario, baseline and assumptions were not validated.",
                "Re-run earnings sensitivity with alternative deposit betas and funding mix; compare results with approved earnings-at-risk limits."),
        ]
    else:
        for uid, heading in (("S02-Q","Earnings | quarterly net income"),("S01-Q","Revenue | reported comparison")):
            compare(heading,corporate,uid,"The matched periods provide historical operating context.",
                    "The filing alone does not establish forward performance or explain the change.")
        if findings:
            findings = findings[:3]
        sections = [("Official fundamentals",corporate)]
        coverage = [
            Coverage("Credit and liquidity","Partial" if corporate else "Unavailable",
                "Filed balance-sheet and earnings evidence does not establish stressed cash needs or refinancing capacity." if corporate
                else "Required filing fields, periods, or registrant mapping were not validated.",
                "Reconcile debt maturities, cash restrictions, covenants and downside cash flow; escalate a projected funding or covenant shortfall."),
            Coverage("Operating risk","Unassessed","Issuer-specific disruption, controls testing and recovery metrics were not collected.",
                "Review disclosed material incidents and continuity tests, and track unresolved issues against operating tolerances."),
        ]

    if market_rows:
        market_gap = ("Dated prices and volume only. No matched benchmark or multi-period return series was collected."
                      if market_rows[0].freshness == "Dated" else
                      "Quote session or freshness is limited. No matched benchmark or multi-period return series was collected.")
    else:
        market_gap = "Quote unavailable or validation failed because price date, source or price was missing."
    coverage += [
        Coverage("Market","Partial" if market_rows else "Unavailable",market_gap,
            "Compare same-session returns and multi-period volatility with a relevant bank index for banks or the issuer's sector benchmark; investigate persistent relative moves."),
        Coverage("Conduct and operational resilience","Context only" if complaints else
                 "Not applicable" if regulatory.get("applicable") is False else "Unmapped or unavailable",
                 "CFPB counts are unadjusted and exposed to publication lag. Counts do not measure conduct or control effectiveness."
                 if complaints else "A comparable complaint window, verified entity filter or applicable denominator is unavailable.",
                 "Recheck sufficiently mature complaint windows by product and confirm an exposure denominator before assessing changes in complaint rates."),
    ]
    if not macro_rows:
        coverage.append(Coverage("Macro","Unavailable","FRED series, units or observation dates could not be validated.",
                                 "Retrieve dated FRED observations and reconcile series periods before using market scenarios."))
    sections.extend((("Market observations",market_rows),("Macro observations",macro_rows),("CFPB complaint context",complaints)))
    report = Report(
        uuid4().hex, symbol, company, generated_at, "Bank holding company and expressly identified subsidiaries" if bank
        else "Single public issuer, with market and macro context",
        "Incomplete - no overall risk rating",tuple(findings),tuple(coverage),tuple(sections),
        ("Findings are evidence-linked deterministic interpretations. No separate AI narrative or inference was required.",
         "A rating is withheld because the available evidence does not support calibrated risk thresholds. The conversational risk heuristic is not a rating methodology.",
         "Point-in-time balances and matched durations use reporting dates. Filing, retrieval and generation times are separate.",
         "Primary-source validation checks scope, units, filing metadata and period. It does not imply independent corroboration or present-day accuracy.",
         "Published Treasury spread and any same-date yield calculation are distinct. Macro conditions alone do not establish issuer-level risk.",
         "Amounts are displayed in compact units. The snapshot retains the exact filed numbers and derived calculation inputs.",
         "Balance changes use current minus comparator. Relative change divides that difference by the positive comparator. Margin changes use percentage points.",
         "Review owners and dates were not provided. Follow-ups are proposed."),
    )
    validate_report(report)
    return report

def validate_report(report):
    ids = set()
    all_rows = [r for _,rows in report.sections for r in rows]
    for row in all_rows:
        if (row.id in ids or not row.value.is_finite() or not iso(row.end) or not row.unit or not row.scope
            or not row.detail or not row.url.startswith("https://") or not row.source):
            raise ValueError("Invalid memo evidence: " + row.id)
        if row.source.startswith("SEC EDGAR") and not (iso(row.filed) and row.end <= row.filed
                and row.accession and row.form and row.end <= report.generated_at[:10]):
            raise ValueError("Missing or inconsistent filing metadata: " + row.id)
        ids.add(row.id)
    for row in all_rows:
        if any(i not in ids or i == row.id for i in row.inputs) or (row.inputs and not row.formula):
            raise ValueError("Invalid calculation references: " + row.id)
    if any(not finding.citations or any(ref not in ids for ref in finding.citations) for finding in report.findings):
        raise ValueError("Uncited memo finding")
