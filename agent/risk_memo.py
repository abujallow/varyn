from __future__ import annotations

import base64
import json
import os
import re
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path

from audit import AuditLogger, get_audit_logger
from cfpb import get_complaint_signal
from config import AGENT_DIR
from fred import get_macro_context
from memo_filing import bank_filing
from memo_render import render_html, render_markdown, render_pdf
from memo_report import build_report
from sec_edgar import get_official_fundamentals
from tools.market import extract_symbol, fetch_market_context
from varyn_settings import setting


_MEMO_DIRECTORY = Path(setting("risk_memo.output_directory", "data/memos"))
MEMO_DIR = _MEMO_DIRECTORY if _MEMO_DIRECTORY.is_absolute() else AGENT_DIR / _MEMO_DIRECTORY


def prepare_memo_arguments(arguments: dict) -> dict:
    query = str(arguments.get("query") or "").strip()
    symbol = extract_symbol(query)
    if not symbol:
        raise ValueError("A supported company name or ticker is required for a risk memo.")

    generated_at = parse_or_now(arguments.get("generated_at"))
    stamp = generated_at.strftime("%Y%m%d-%H%M%S")
    safe_symbol = re.sub(r"[^A-Z0-9.-]", "", symbol.upper())
    base_name = f"{safe_symbol}-risk-memo-{stamp}"
    return {
        "query": query,
        "symbol": safe_symbol,
        "generated_at": generated_at.isoformat(),
        "markdown_path": str(MEMO_DIR / f"{base_name}.md"),
        "html_path": str(MEMO_DIR / f"{base_name}.html"),
        "pdf_path": str(MEMO_DIR / f"{base_name}.pdf"),
        "base_name": base_name,
    }


def memo_confirmation_description(arguments: dict) -> str:
    prepared = prepare_memo_arguments(arguments)
    return (
        f"Generate a preliminary risk memo for {prepared['symbol']} in Markdown, HTML, and PDF "
        "and make all three formats available for immediate browser download. Optional local audit "
        "copies may also be written. Nothing will be generated until this exact action is approved."
    )


def export_risk_memo(arguments: dict, *, session_id: str, audit: AuditLogger | None = None) -> dict:
    prepared = prepare_memo_arguments(arguments)
    symbol = prepared["symbol"]
    logger = audit or get_audit_logger()
    market = fetch_market_context(symbol, prefer_cache=True) or {}
    fundamentals = market.get("official_fundamentals") or get_official_fundamentals(symbol) or {}
    macro = get_macro_context("") or {}
    regulatory = get_complaint_signal(symbol) or {}
    bank, bank_facts, filing_gap = bank_filing(fundamentals, parse_or_now(None).isoformat())
    report = build_report(
        symbol, parse_or_now(None).isoformat(), market, fundamentals, macro, regulatory,
        bank=bank, bank_facts=bank_facts, filing_gap=filing_gap,
    )
    renderers = {"markdown": render_markdown, "html": render_html, "pdf": render_pdf}
    content = {}
    errors = []
    for fmt,render in renderers.items():
        try:
            content[fmt] = render(report)
        except Exception as exc:
            logger.log("risk_memo_render_failed", session_id=session_id,
                       reason="A report format failed to render.",
                       details={"format":fmt,"error_type":type(exc).__name__,"report_id":report.id})
            errors.append(f"{fmt.upper()} could not be rendered.")
    artifacts, encoding_errors = build_download_artifacts(
        prepared["base_name"], content.get("markdown"), content.get("html"), content.get("pdf")
    )
    errors.extend(encoding_errors)
    copies = []
    for fmt, value in content.items():
        path = trusted_memo_path(prepared[fmt + "_path"])
        copies.append((fmt,path,value.encode("utf-8") if isinstance(value,str) else value))
    if local_memo_copies_enabled():
        # The audit snapshot preserves precise decimals and immutable run identity. It is not a fourth download.
        snapshot = json.dumps(asdict(report), default=str, ensure_ascii=False).encode("utf-8")
        copies.append(("report_snapshot", MEMO_DIR / (report.id + ".json"), snapshot))
    sources = sorted({row.source for _,rows in report.sections for row in rows})
    result = {
        "ok": True, "symbol": symbol, "company": report.company, "generated_at": report.generated_at,
        "report_id": report.id, "assessment_status": report.status, "artifacts": artifacts,
        "delivery_status": delivery_status(artifacts), "delivery_errors": errors, "sources": sources,
    }
    logger.log("risk_memo_generated",session_id=session_id,
        reason="User approved export of a preliminary single-company risk memo.",
        details={k:v for k,v in result.items() if k not in {"artifacts","ok"}} | {
            "local_audit_copies":persist_optional_audit_copies(copies),
            "download_formats":[a["format"] for a in artifacts],
        })
    return result


def build_download_artifacts(
    base_name: str,
    markdown_content: str | None,
    html_content: str | None,
    pdf_content: bytes | None,
) -> tuple[list[dict], list[str]]:
    payloads = (
        ("markdown", f"{base_name}.md", "text/markdown;charset=utf-8", markdown_content.encode("utf-8") if markdown_content is not None else None),
        ("html", f"{base_name}.html", "text/html;charset=utf-8", html_content.encode("utf-8") if html_content is not None else None),
        ("pdf", f"{base_name}.pdf", "application/pdf", pdf_content),
    )
    artifacts = []
    errors = []
    for format_name, filename, mime_type, content in payloads:
        if content is None:
            continue
        try:
            artifacts.append(
                {
                    "format": format_name,
                    "filename": filename,
                    "mime_type": mime_type,
                    "encoding": "base64",
                    "content": base64.b64encode(content).decode("ascii"),
                    "size_bytes": len(content),
                }
            )
        except Exception as exc:
            get_audit_logger().log(
                "risk_memo_artifact_encoding_failed",
                reason="A memo artifact could not be base64-encoded for browser download; other formats continue.",
                details={"format": format_name, "error_type": type(exc).__name__},
            )
            errors.append(f"{format_name.upper()} content could not be prepared for browser download.")
    return artifacts, errors


def delivery_status(artifacts: list[dict]) -> str:
    if len(artifacts) == 3:
        return "ready"
    return "partial" if artifacts else "unavailable"


def local_memo_copies_enabled() -> bool:
    override = os.getenv("VARYN_PERSIST_MEMO_COPIES", "").strip().casefold()
    if override in {"1", "true", "yes", "on"}:
        return True
    if override in {"0", "false", "no", "off"}:
        return False
    return bool(setting("risk_memo.local_audit_copies", True))


def persist_optional_audit_copies(entries) -> dict:
    if not local_memo_copies_enabled():
        return {
            format_name: {"written": False, "path": str(path), "reason": "local copies disabled"}
            for format_name, path, _content in entries
        }
    results = {}
    for format_name, path, content in entries:
        try:
            write_bytes_atomic(path, content)
            results[format_name] = {"written": True, "path": str(path)}
        except OSError:
            results[format_name] = {"written": False, "path": str(path)}
    return results


def parse_or_now(value) -> datetime:
    if value:
        try:
            parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return parsed.astimezone(timezone.utc).replace(microsecond=0)
        except ValueError:
            pass
    return datetime.now(timezone.utc).replace(microsecond=0)


def trusted_memo_path(value: str) -> Path:
    root = MEMO_DIR.resolve()
    path = Path(value).resolve()
    if path.parent != root or path.suffix.lower() not in {".md", ".html", ".pdf"}:
        raise ValueError("Memo export path is outside the approved local memo folder.")
    return path


def write_bytes_atomic(path: Path, value: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(f"{path.suffix}.tmp")
    temporary.write_bytes(value)
    temporary.replace(path)
