# Risk memo review checkpoint

The owner reviewed the original three MTB exports and authorized a backend-only release after the focused refinement and validation gates.

## Implementation and verification

- The existing approval and browser download route builds one frozen, identified report. The three presentations share values, reporting periods, qualifications, citations, and follow-ups. Optional local audit copies also retain the precise report snapshot.
- The MTB review files were created from the Q3 2026 EDGAR primary document and the observations supplied in the prior memo. The date and retrieval context for the original market price could not be verified, so it is withheld. FRED and CFPB observations were reused as fixtures and were not refreshed. No AI narrative call was needed.
- The filing reader validates the registrant, dimensions, units, context dates, signs and scale. It reads tagged observations and selectively mapped disclosure layouts. Other or conflicting layouts remain unmapped. The banking assessment distinguishes consolidated balances, subsidiary disclosures, and management scenarios.
- Verified material MTB values, distinct quarter and year-to-date periods, same-date Treasury spread arithmetic, complaint-count limitations, non-bank reporting, missing evidence, and downloadable artifacts through the HTTP approval route. The full backend suite passed 235 tests and 2 subtests. PDF pages and source annotations were checked. Edge verified HTML at 390 and 1440 pixels and the finding-to-evidence link.
- Overall risk ratings remain withheld. Source and coverage limitations include the lack of matched market and volatility history, an exposure-adjusted complaint series, a complete debt maturity ladder, independent capital or liquidity stress validation, and the need to verify unusual filing layouts. The market ticker, speech, reasoning provider, authentication, and monitoring configurations were outside the code changes.

## Proposed release and rollback

1. After approval, confirm the current Render and Vercel aliases, free-tier settings, and rollback actions. The last recorded rollback baseline for this change is the existing Render and Vercel release on ccbe10f.
2. Publish the approved source on a guarded release branch. On an isolated or pinned Render candidate, exercise the existing confirmation and download route with both bank and non-bank examples. Verify primary filing access, clean timeouts, source metadata, PDF layout and all three MIME types.
3. Deploy the validated backend to the existing Render service, with the existing secrets, cron, memory and limiter configuration. The current Vercel frontend already understands the artifact payload. Keep its live alias during backend validation. Integrate the approved source into main after the smoke check.
4. If the new memo path fails, restore the preceding Render deployment and repeat one browser download. Vercel rollback is only needed if its alias also changed. No database migration or feature flag is involved.

## Final refinement and isolated validation

- The summary leads with three evidence-linked observations and a focused follow-up. Dollar comparisons show absolute and relative changes against a positive base. Margin changes use percentage points. Funding, liquidity and management rate scenarios each have a distinct finding where supported.
- PNC's Q3 2026 filing independently verified the financial highlights and instantaneous shock layouts. Its balance sheet labels $79.757B as total borrowed funds despite the XBRL tag `us-gaap:LongTermDebt`. This memo follows the stated row label. PNC's filed 2.94% quarterly margin, $466.362B in deposits, and management shocks of -1.30% and -0.20% appear in all three exports. [PNC 10-Q](https://www.sec.gov/Archives/edgar/data/713676/000162828026069377/pnc-20260930.htm)
- All three regenerated MTB downloads agree on evidence, assessment status and citations. Edge verified the HTML layout at 390 and 1440 pixels. The backend suite passed 236 tests and 2 subtests, including the existing non-bank and ordinary download approval routes.
- The Vercel Git guard skips this isolated branch and the two named backend-only release commits. Future frontend commits follow the normal Git deployment path.

## Production acceptance stopped and rolled back

- Render pinned candidate `fb67a3f` as deployment `dep-dcldv059fdbs73a61lq0`. The public request and confirmation returned HTTP 200 with all three formats. All displayed report ID `96f7ea280f8945beb0b9f7dd1b6ab738` and the same incomplete assessment. SEC companyfacts supplied $775M quarterly and $2.257B year-to-date net income. The primary filing path returned a generic unavailable-or-invalid status, so the exports omitted deposits, borrowings, nonaccrual comparisons and other primary-filing findings.
- Render rollback `dep-dcle0a49v7es73cvv5u0` is Live at `ccbe10f` and records the restored deployment `dep-dcjhuqss728c738fhd0g`. Vercel remains Ready on `dpl_84iwdN26n6UEziw7i4TLHJH73Sso`. GitHub main and the active production checkout remain at `ccbe10f`. Candidate code is preserved on `development/risk-memo-evidence`.
- After rollback, config, heartbeat, telemetry and public auth returned 200. The revoked owner-cookie name returned 403. A public request showed the existing hourly quota and streamed OpenRouter reasoning without durable owner metadata. Hannah returned valid MPEG audio. No owner sign-in or physical playback retest was performed.
- The production failure is isolated to the primary-document path. The same SEC document parsed locally and falls below the configured size ceiling. Existing error handling combines fetch, parse and local I/O failures, so the exact underlying cause is unverified. On an isolated Render target, classify transport HTTP status, timeout, content validation, parse and cache-write failures without logging payloads or credentials. Repeat the bounded public bank memo acceptance only after reproducing and resolving the cause. Leave GitHub main and the live frontend on the working release until that gate passes.

## SEC primary document diagnostic

- The previous hypothesis is resolved. Render Free in Oregon, using native Python 3.11.9 and the original application request, received HTTP 403 and SEC's “undeclared automated tool” notice for the MTB primary 10-Q. The request never reached the parser. A local request with the same declaration reproduced the same 403. The checked-in User-Agent supplied a portfolio URL as contact instead of a monitored email. [SEC declared user-agent guidance](https://www.sec.gov/search-filings/edgar-search-assistance/accessing-edgar-data#fair-access)
- Candidate code accepts a monitored project email in the Render environment variable `VARYN_SEC_CONTACT_EMAIL`. Both SEC request paths use the same declaration. Approval, request pacing, byte limits and financial validation are unchanged. A filing HTTP error now names its status and supplies no evidence. The focused tests passed 28 checks.
- The owner configured `VARYN_SEC_CONTACT_EMAIL` on the isolated Render service. On deployment `dep-dclfhhdbedkc73f9br30` at `0057a46`, the declared client retrieved both primary documents and rendered all three formats for each issuer. The MTB parser returned 66 observations and PNC returned 33. AAPL used the corporate evidence path and passed all three checks. Each issuer's formats agreed on the report ID, assessment and checked evidence fields. The diagnostic service is suspended.

## Production acceptance passed

- Render Free is Live on `dep-dclfjlafngtc73c8t240` at `aa998e5`, with the owner-approved contact set as a service-scoped environment variable. The confirmed rollback baseline is `dep-dcle0a49v7es73cvv5u0` at `ccbe10f`. Preserve the existing Vercel deployment `dpl_84iwdN26n6UEziw7i4TLHJH73Sso`.
- The public chat and approval route returned a complete set of MTB downloads with report ID `931a346a97d64cd689b6bd7e40215621`. All three formats matched for the checked period values, nonaccrual changes, funding balances, NIM, management scenario, assessment status and citation evidence. The PDF had 10 pages and linked the primary SEC document.
- Production config, heartbeat, telemetry and public authentication returned HTTP 200. The legacy-cookie firewall returned 403. Anonymous limits and owner-memory isolation held. OpenRouter streamed reasoning and Hannah returned MPEG audio. Physical playback and a fresh owner sign-in were outside this smoke check.
- If a release regression requires recovery, roll Render back to the verified `ccbe10f` baseline and repeat the bounded health and security checks. A rollback uses the target deploy's environment. Keep the approved contact in the saved service configuration for future valid releases. No database migration, new dependency or Vercel rollout is needed.
