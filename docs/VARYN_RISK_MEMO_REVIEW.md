# Risk memo review checkpoint

The candidate is isolated on development/risk-memo-evidence. Review approval is required before merging, publishing a deployment branch, or changing production.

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
