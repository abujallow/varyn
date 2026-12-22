"""Presentation for the same frozen risk memo in Markdown, HTML, and PDF."""
from __future__ import annotations

import io
from collections import defaultdict
from functools import lru_cache
from pathlib import Path
from html import escape

from memo_report import DISCLAIMER, period_display, quality, timestamp, value_display

COLUMNS = ("Metric / evidence", "Value", "Reporting or observation period", "Validation / freshness", "Reference")
ASSESSMENT = "Assessment status"
EVIDENCE = "Appendix A — Supporting evidence"
SOURCES = "Appendix B — Sources and methodology"

def header_fields(report):
    return (
        ("Generated", timestamp(report.generated_at)),
        ("Report ID", report.id),
        ("Scope", report.scope),
        (ASSESSMENT, report.status),
    )

def evidence_cells(row):
    return (f"{row.metric} [{row.id}]" + (f" · {row.scope}" if row.scope != "Consolidated registrant" else ""),
            value_display(row.value,row.unit), period_display(row), quality(row), row.source)

def finding_parts(finding):
    return (
        ("Source observation", finding.observation),
        ("Varyn interpretation", finding.interpretation),
        ("Limitation", finding.limitations),
    )

def source_groups(report):
    groups = defaultdict(list)
    for _, rows in report.sections:
        for row in rows:
            # Facts with the same concept and filing may use different observation anchors.
            base_url = row.url.split("#",1)[0]
            key = (row.source,base_url,row.detail,row.scope,row.unit,row.form,row.accession,row.filed,
                   row.retrieved,row.corroboration,row.kind,row.formula,row.inputs)
            groups[key].append(row.id)
    for key, ids in groups.items():
        source,url,detail,scope,unit,form,accession,filed,retrieved,corroboration,kind,formula,inputs = key
        filing = f"{form}, accession {accession}, filed {timestamp(filed)}. " if accession else ""
        formula_text = f" Calculation: {formula}" if formula else ""
        if inputs:
            formula_text += " Inputs: " + ", ".join(inputs) + "."
        yield ", ".join(ids), source, url, (
            f"{filing}{scope}; units {unit}. {detail} "
            f"Retrieved: {timestamp(retrieved)}. Validation context: {corroboration}. Type: {kind}.{formula_text}"
        )

def executive_lines(report):
    priority = {"Credit | nonaccrual loans": 0, "Liquidity | disclosed coverage": 1,
                "Earnings | net interest margin": 2, "Funding | deposit and borrowing mix": 3,
                "Interest rates | management scenarios": 4}
    selected = sorted(report.findings,key=lambda f: priority.get(f.heading,5))[:3]
    return [(f.heading,f.summary or f.observation,f.citations) for f in selected] or [
        ("Evidence coverage", "No material comparison met the source and period requirements.", ())
    ]

def gap_priority(report):
    if report.scope.startswith("Bank holding"):
        return ("A rating requires verified loss migration, stressed liquidity by legal entity and applicable risk limits. "
                "Reported balances and management scenarios provide partial coverage.")
    targets = report.coverage[:3]
    return " ".join(f"{x.area}: {x.gap}" for x in targets)

def first_follow_up(report):
    return next((c.next_action for c in report.coverage if c.area == "Funding and liquidity"),report.coverage[0].next_action)

def escape_md(text):
    return str(text).replace("|", r"\|").replace("\n", " ")

def render_markdown(report):
    refs = lambda ids: " ".join(f"[{ref}](#e-{ref})" for ref in ids)
    out = [f"# Preliminary risk assessment — {report.company} ({report.symbol})","", "## Executive summary",""]
    out.extend(f"- **{name}** — {value}" for name,value in header_fields(report))
    out += ["", DISCLAIMER, "", "### Material observations", ""]
    out.extend(f"- **{title}** — {observation} {refs(ids)}".rstrip() for title,observation,ids in executive_lines(report))
    out += ["", f"**Most consequential gaps** — {gap_priority(report)}",
            f"**First follow-up** — {first_follow_up(report)}", "", "## Risk findings", ""]
    for f in report.findings:
        out += [f"### {f.heading}", "", *(f"**{name}** — {value}" for name,value in finding_parts(f)),
                f"**Evidence** — {refs(f.citations)}", ""]
    if not report.findings:
        out += ["No validated finding available; see coverage.",""]
    out += ["## Coverage and follow-up", ""]
    for c in report.coverage:
        out += [f"- **{c.area} · {c.status}** — {c.gap} **Follow-up:** {c.next_action}"]
    out += ["", f"## {EVIDENCE}", ""]
    for title, rows in report.sections:
        if not rows:
            out += [f"### {title}", "", "No validated rows. See coverage and follow-up.", ""]
            continue
        out += [f"### {title}", "", "| " + " | ".join(COLUMNS) + " |", "| --- | ---: | --- | --- | --- |"]
        for row in rows:
            first, value, period, status, source = evidence_cells(row)
            out += ["| " + " | ".join(map(escape_md,(f'<a id="e-{row.id}"></a>{first}',value,period,status,
                                                     f"[{source}]({row.url})"))) + " |"]
        out.append("")
    out += [f"## {SOURCES}", "", *(f"{i}. **{ids}** — [{source}]({url}). {detail}"
              for i,(ids,source,url,detail) in enumerate(source_groups(report),1)),"",
            *(f"- {note}" for note in report.notes)]
    return "\n".join(out).strip()+"\n"

def render_html(report):
    def refs(ids):
        return " ".join(f'<a href="#e-{escape(ref)}">[{escape(ref)}]</a>' for ref in ids)
    def labelled(name, value):
        return f"<p><strong>{escape(name)}</strong> — {escape(value)}</p>"
    fields = "".join(f"<dt>{escape(name)}</dt><dd>{escape(value)}</dd>" for name,value in header_fields(report))
    executive = "".join(f"<li><strong>{escape(title)}</strong><span>{escape(observation)} {refs(ids)}</span></li>"
                        for title,observation,ids in executive_lines(report))
    findings = "".join(f"<article><h3>{escape(f.heading)}</h3>" +
                       "".join(labelled(n,v) for n,v in finding_parts(f)) +
                       f"<p>Evidence {refs(f.citations)}</p></article>" for f in report.findings)
    coverage = "".join(f"<li><strong>{escape(c.area)} · {escape(c.status)}</strong> — {escape(c.gap)} "
                       f"<strong>Follow-up:</strong> {escape(c.next_action)}</li>" for c in report.coverage)
    tables = []
    for title, rows in report.sections:
        if not rows:
            tables.append(f"<h3>{escape(title)}</h3><p>No validated rows. See <a href='#coverage'>coverage and follow-up</a>.</p>")
            continue
        columns = "".join(f'<th scope="col">{escape(col)}</th>' for col in COLUMNS)
        cells = []
        for row in rows:
            first,value,period,status,source = map(escape,evidence_cells(row))
            cells.append(f'<tr id="e-{row.id}"><th scope="row">{first}</th><td class="numeric">{value}</td>'
                         f'<td>{period}</td><td>{status}</td><td><a href="{escape(row.url,quote=True)}">'
                         f'{source} [{row.id}]</a></td></tr>')
        tables.append(f'<h3>{escape(title)}</h3><div class="table-scroll" tabindex="0" role="region" aria-label="{escape(title,quote=True)}">'
                      f'<table aria-label="{escape(title,quote=True)}"><thead><tr>{columns}</tr></thead><tbody>{"".join(cells)}</tbody></table></div>')
    sources = "".join(f'<li>{refs(ids.split(", "))} — <a href="{escape(url,quote=True)}">{escape(source)}</a>. '
                      f'{escape(detail)}</li>' for ids,source,url,detail in source_groups(report))
    notes = "".join(f"<li>{escape(note)}</li>" for note in report.notes)
    title = f"{report.company} ({report.symbol})"
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{escape(title)} | Varyn risk memo</title>
<style>
:root {{ color-scheme: light; font-family: system-ui,sans-serif; color:#192d3c; background:#f3f6f8; }}
* {{ box-sizing:border-box; }} body {{ margin:0; }} main {{ overflow-wrap:anywhere; max-width:72rem; margin:auto; padding:clamp(1rem,4vw,3.2rem); }}
header, section {{ background:#fff; border:1px solid #d5e0e8; border-radius:.8rem; padding:clamp(1rem,3vw,2rem); margin:0 0 1rem; }}
header {{ border-top:4px solid #14716d; }} h1,h2,h3 {{ margin:0 0 .6em; line-height:1.22; letter-spacing:-.02em; }}
h3 {{ margin-top:1.15em; }} p,li,dd {{ line-height:1.5; }} p {{ margin:.55rem 0; }}
a {{ color:#075b66; text-underline-offset:.17em; overflow-wrap:anywhere; }} nav {{ display:flex; gap:.9rem; flex-wrap:wrap; padding:0 0 1rem; }}
dl {{ display:grid; grid-template-columns:max-content minmax(0,1fr); gap:.4rem .9rem; }} dd {{ margin:0; overflow-wrap:anywhere; }} dt {{ font-weight:650; }}
article {{ padding:.5rem 0; border-top:1px solid #d5e0e8; }} li {{ margin:.4rem 0; }}
.executive {{ list-style:none; padding:0; }} .executive li {{ border-left:3px solid #14716d; padding:.55rem .8rem; background:#edf5f4; margin:.65rem 0; }}
.executive strong,.executive span {{ display:block; }} .next {{ border-top:1px solid #d5e0e8; padding-top:.6rem; }}
.table-scroll {{ overflow-x:auto; border:1px solid #d5e0e8; border-radius:.4rem; }} table {{ min-width:37rem; width:100%; border-collapse:collapse; font-size:.9rem; }}
td,th {{ padding:.55rem .6rem; text-align:left; vertical-align:top; border-bottom:1px solid #d5e0e8; }}
thead {{ background:#eaf3f2; }} tr:target {{ background:#f7f0d5; }} .numeric {{ text-align:right; white-space:nowrap; font-variant-numeric:tabular-nums; }}
footer {{ color:#455d70; }} @media(max-width:480px) {{ dl {{ grid-template-columns:1fr; }} }}
</style></head><body><main>
<header><p>VARYN RISK INTELLIGENCE</p><h1>{escape(title)}</h1><p>{escape(DISCLAIMER)}</p></header>
<nav aria-label="Report sections"><a href="#summary">Summary</a><a href="#findings">Findings</a><a href="#coverage">Coverage</a><a href="#evidence">Evidence</a><a href="#sources">Sources</a></nav>
<section id="summary"><h2>Executive summary</h2><dl>{fields}</dl><h3>Material observations</h3><ul class="executive">{executive}</ul>
{labelled("Most consequential gaps",gap_priority(report))}
<div class="next">{labelled("First follow-up",first_follow_up(report))}</div></section>
<section id="findings"><h2>Risk findings</h2>{findings or '<p>No validated finding available; see coverage.</p>'}</section>
<section id="coverage"><h2>Coverage and follow-up</h2><ul>{coverage}</ul></section>
<section id="evidence"><h2>{EVIDENCE}</h2>{''.join(tables)}</section>
<section id="sources"><h2>{SOURCES}</h2><ol>{sources}</ol><ul>{notes}</ul></section>
<footer>Varyn Risk Intelligence · {escape(report.id)}</footer></main></body></html>"""

@lru_cache(maxsize=1)
def register_memo_fonts():
    import reportlab
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont

    folder = Path(reportlab.__file__).parent / "fonts"
    variants = {"MemoSans": "Vera.ttf", "MemoSans-Bold": "VeraBd.ttf",
                "MemoSans-Italic": "VeraIt.ttf", "MemoSans-BoldItalic": "VeraBI.ttf"}
    for family, filename in variants.items():
        pdfmetrics.registerFont(TTFont(family, str(folder / filename)))
    pdfmetrics.registerFontFamily("MemoSans", normal="MemoSans", bold="MemoSans-Bold",
                                   italic="MemoSans-Italic", boldItalic="MemoSans-BoldItalic")


def render_pdf(report):
    from reportlab.lib import colors
    from reportlab.lib.enums import TA_RIGHT
    from reportlab.lib.pagesizes import letter
    from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
    from reportlab.platypus import KeepTogether, LongTable, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

    register_memo_fonts()
    output = io.BytesIO()
    doc = SimpleDocTemplate(output,pagesize=letter,rightMargin=43,leftMargin=43,topMargin=36,bottomMargin=39,
                            title=f"{report.company} ({report.symbol}) | Varyn Risk Intelligence")
    styles = getSampleStyleSheet()
    dark = colors.HexColor("#192d3c")
    muted = colors.HexColor("#476277")
    teal = colors.HexColor("#13716d")
    body = ParagraphStyle("MemoBody", parent=styles["BodyText"],fontName="MemoSans",fontSize=9.5,leading=13.6,
                          textColor=dark,spaceAfter=5,splitLongWords=True,allowWidows=0,allowOrphans=0)
    small = ParagraphStyle("MemoCell",parent=body,fontSize=8,leading=10.3,spaceAfter=0)
    numeric = ParagraphStyle("MemoNumeric",parent=small,alignment=TA_RIGHT)
    source_style = ParagraphStyle("MemoSource",parent=small,fontSize=8.2,leading=10.2,spaceAfter=2)
    heading = ParagraphStyle("MemoHeading",parent=styles["Heading2"],fontName="MemoSans-Bold",fontSize=14,leading=18,textColor=teal,spaceBefore=11)
    sub = ParagraphStyle("MemoSubheading",parent=styles["Heading3"],fontName="MemoSans-Bold",fontSize=10.5,leading=14,textColor=dark,spaceBefore=7)
    title_style = ParagraphStyle("MemoTitle",parent=styles["Heading1"],fontName="MemoSans-Bold",fontSize=22,leading=26,textColor=dark)
    story = []

    def plain(value):
        return escape(str(value).replace("−","-"))
    def text(value, style=body):
        return Paragraph(plain(value),style)
    def link(label,url):
        return f'<link href="{escape(url,quote=True)}" color="#075b66">{plain(label)}</link>'
    def labeled(name,value,style=body):
        return Paragraph(f"<b>{plain(name)}</b> — {plain(value)}",style)
    def references(ids):
        return " ".join(link(f"[{ref}]","#e-"+ref) for ref in ids)

    story += [text("VARYN RISK INTELLIGENCE",sub),text(f"{report.company} ({report.symbol})",title_style),
              text(DISCLAIMER), text("Executive summary",heading)]
    metadata = Table([[text(name,small),text(value,small)] for name,value in header_fields(report)],
                     colWidths=(102,424),hAlign="LEFT")
    metadata.setStyle(TableStyle([("BACKGROUND",(0,0),(-1,-1),colors.HexColor("#edf5f4")),
                                  ("VALIGN",(0,0),(-1,-1),"TOP")]))
    story += [metadata,text("Material observations",sub)]
    for label,observation,ids in executive_lines(report):
        story.append(Paragraph(f"<b>{plain(label)}</b><br/>{plain(observation)} {references(ids)}",body))
    story += [labeled("Most consequential gaps",gap_priority(report)),labeled("First follow-up",first_follow_up(report)),
              text("Risk findings",heading)]
    if not report.findings:
        story.append(text("No validated finding available; see coverage."))
    for finding in report.findings:
        story.append(KeepTogether([text(finding.heading,sub),*(labeled(name,value) for name,value in finding_parts(finding)),
                                   Paragraph("Evidence " + references(finding.citations),body)]))
    story.append(text("Coverage and follow-up",heading))
    for c in report.coverage:
        story.append(KeepTogether([labeled(f"{c.area} · {c.status}",c.gap),labeled("Follow-up",c.next_action)]))
    story.append(text(EVIDENCE,heading))
    for name,rows in report.sections:
        if not rows:
            story.append(KeepTogether([text(name,sub),text("No validated rows. See coverage and follow-up.")]))
            continue
        cells = [[text(name,sub),"","","",""],
                 [Paragraph(f"<b>{plain(col)}</b>",small) for col in COLUMNS]]
        for row in rows:
            first,value,period,status,source = evidence_cells(row)
            cells.append([
                Paragraph(f'<a name="e-{row.id}"/>{plain(first)}',small),text(value,numeric),
                text(period,small),text(status,small),Paragraph(link(f"{source} [{row.id}]",row.url),small),
            ])
        table = LongTable(cells,colWidths=(147,58,108,103,110),repeatRows=2,hAlign="LEFT")
        table.setStyle(TableStyle([
            ("SPAN",(0,0),(-1,0)),
            ("BACKGROUND",(0,1),(-1,1),colors.HexColor("#e0eeec")),
            ("ROWBACKGROUNDS",(0,2),(-1,-1),(colors.white,colors.HexColor("#f6f8f9"))),
            ("LINEBELOW",(0,1),(-1,1),.5,colors.HexColor("#a2bdc5")),
            ("TOPPADDING",(0,0),(-1,-1),5),("BOTTOMPADDING",(0,0),(-1,-1),5),
            ("VALIGN",(0,0),(-1,-1),"TOP"),
        ]))
        story += [table,Spacer(1,4)]
    story.append(text(SOURCES,heading))
    for ordinal,(ids,source,url,detail) in enumerate(source_groups(report),1):
        story.append(Paragraph(f"<b>{ordinal}.</b> {references(ids.split(', '))} — {link(source,url)}. {plain(detail)}",source_style))
    story.extend(text(note,source_style) for note in report.notes)

    def footer(canvas, document):
        width,_ = letter
        canvas.setStrokeColor(colors.HexColor("#d5e0e8"))
        canvas.line(43,32,width-43,32)
        canvas.setFont("MemoSans",8)
        canvas.setFillColor(muted)
        canvas.drawString(43,20,"Varyn Risk Intelligence  |  Preliminary risk assessment")
        canvas.drawRightString(width-43,20,f"Page {document.page}")

    doc.build(story,onFirstPage=footer,onLaterPages=footer)
    return output.getvalue()
