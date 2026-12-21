# RiskModels_API Ledger — closed work, append-only

One line per closed item: `date · id · outcome · ref`. Newest first. The narrative lives
in the PR / commit / ADR the ref points to — this is the index, not a copy. An item is
added here at the moment it is cut from `BACKLOG.md`; a partial ship gets a line for the
shipped half while the remainder stays open there.

`BWMACRO/scripts/backlog_dispatch.py` instructs workers to close a master row by
appending a line here and cutting the row, rather than marking it ✅ in place.

Process: `BWMACRO/docs/architecture/BACKLOG_LEDGER_CHECKLIST_PROCESS.md`.

## 2026-12
- 2026-12-20 · RMAPI-54 · CLOSED: `/fundamentals/{ticker}`, its Excel scaffold and the chat tool now resolve a ticker the store does not list (GOOGL, BRK-A and BRK.B returned 404). A share-class sibling is disclosed (`resolved_via`, `modelled_ticker`), with market cap, `eps_basic`, `eps_diluted` and `shares_outstanding_sec` withheld; renamed tickers moved to RMAPI-55. Null price and market cap for GOOGL on `/metrics` is the ERM3-88 rule (`price_withheld_reason: share_class_sibling`), and null strict `wacc` for AAPL is the documented policy (`wacc_imputed` is served): neither changed. Reported by the Research Desk session. · fix/fundamentals-share-class [merged]
- 2026-12-19 · RMAPI-53 · CLOSED: `riskmodels_decompose` with `dollars` adds `recommended_hedge` (recommended level, side, positive dollars) and states it in `plain_english`; `hedge_notional` keeps its sign, documented as dollars to short at L3. · fix/recommended-hedge [merged]
- 2026-12-11 · RMAPI-51 · CLOSED: stock decomposition is the L3 attribution only (market + sector + subsector + residual = 1) on `/decompose` (#587) and `/v4/decompose`; the size/value style split of the residual is withdrawn (Conrad 2026-12-11, after a Fable review), because out of sample, refit daily on 512 names since 2016, it explained a median 0.3% of variance and was negative on 44% of stock-days (single-agent numbers). Also: `lstar` basis and skill statistics held out of `/v4/decompose` (#588); zarr overlay no longer blanked by a Supabase-only key (#589); `price_withheld_reason` on `/metrics` (#587). ERM3 still writes the split; nothing serves it. · #587 #588 #589 #590 [verified: live POST /decompose and /v4/decompose for NVDA, 2026-12-11]
- 2026-12-10 · RMAPI-50 · CLOSED: fund NAV dates stored as ISO strings (`ds_nav.zarr` `<U10`) now decode, so the snapshot's `nav_history` and `/funds/{id}/nav` serve NAV again; a store whose dates do not decode raises `nav_history_undecodable` in `data_quality_flags` (snapshot) or a 500 (`/nav`) instead of an empty series. FCNTX store read through the fixed reader: 201 month-ends, 14 in the snapshot window · this PR
- 2026-12-10 · RMAPI-49 · PARTIAL: fund and filer attribution history serve `lag_basis=available_at` (book used from the first trading day after filing), a separate fund `style` / `stock_specific` split and a `model` provenance block; `riskmodels_get_fund` takes `start_date` / `end_date` / `lag_basis`. AGTHX 2021-05-24..2026-05-29: 1260 sessions per clock, legs reconcile to gross within 3.3e-9, every available_at book switch on the first session after filing. ChatGPT refresh still open · #583
- 2026-12-09 · RMAPI-17 · CLOSED: filer `hedge_sleeve` reads the published `ds_hedge.zarr` (rolling regression of the filer's returns on the ETFs, `diversified` view; Conrad 2026-12-09) instead of the absent `ds_hr.zarr`, and states `basis` and the regression `fit` (out-of-sample R², per-layer explained R², unhedgeable vol). Was null for every filer. Live check: Chase L1 SPY 1.05, OOS R² 0.75; Berkshire L1 SPY 0.871 · this PR
- 2026-12-07 · RMAPI-47 · CLOSED: sibling-class holdings with no `symbols` row (Berkshire 2026-09-30: LLYVA, LEN-B) take their ticker from the `security_master` mirror; responses carry `ticker_coverage` (count, value, ids) of the returned rows and never drop an unlabelled row. Live check: Berkshire 29/29 and Pershing 16/16 rows labelled · this PR
- 2026-12-07 · RMAPI-18 · CLOSED: reader reads `aum_erm3` (was the absent `aum_in_erm3`), takes filed `total_aum_usd` / `mapped_aum_usd` / `unresolved_aum_usd` from the accession-vintage store (Berkshire: $304.197bn filed, $0.689bn unresolved) and returns `weight_basis`. Weights unchanged; denominator choice moved to RMAPI-20 · this PR
- 2026-12-07 · RMAPI-21 · REJECTED: filled months are not labelled as reports. Live `ds_ph.zarr` for BW-FUND-S000002848 carries July-August 2026 positions forward with NaT `filing_date`, null AUM and no new cells; latest, `report_date` and `available_date` reads all select the filed 2026-06-30 column (`selectFundHoldingsTeoIndex`), and the response's `teo`/`filing_date` name that book. Regression added to `tests/fund-holdings-pit.test.ts` · this PR
- 2026-12-07 · RMAPI-27 · CLOSED: filer search excludes `status = 'no_13f_book'` (720 live rows on 2026-12-07), keeps NULL status; id lookup still resolves retired rows; test on the live CalPERS/SWIB pairs (`tests/filer-search-retired.test.ts`) · this PR

## 2026-11
- 2026-11-24 · RMAPI-41 · DECIDED: the Ads tag stays as configured; ad measurement is kept and the Lighthouse cookie finding is accepted · owner decision
- 2026-11-24 · RMAPI-29 · CLOSED: fund holdings take `as_of` with a required `time_basis` · #515, #517
- 2026-11-24 · RMAPI-25 · CLOSED: filer search served by `riskmodels_search` with `type: "filer"`; the old tool name returns a pointer (`lib/mcp/removed-tools.ts`) · audit 2026-11-24
- 2026-11-24 · RMAPI-12 · CLOSED: filer search returns the current latest_report_date and AUM (Baupost 2026-09-30, $5.05B, live check) · audit 2026-11-24
- 2026-11-24 · RMAPI-6 · CLOSED: each security's history starts at its first real data · #518
- 2026-11-24 · RMAPI-1 · CLOSED: fund snapshot carries `net_expense_ratio` (`lib/funds/snapshot-composer.ts`), matching the search payload · audit 2026-11-24
- 2026-11-24 · RMAPI-37 · PARTIAL: `frame-ancestors 'self'` enforced with `X-Frame-Options: SAMEORIGIN`; full policy sent report-only with a report endpoint; enforcement stays open · site review 3 PR
- 2026-11-24 · RMAPI-36 · CLOSED: root layout reads no request headers (print frame chosen from the path in `components/SiteChrome.tsx`), so public pages are cacheable; `/get-key` and `/account` stay per-request; print renders refuse tag hosts · site review 3 PR
- 2026-11-24 · RMAPI-34 · CLOSED: unknown `/docs/<slug>` returns 404 on the deployed preview of #556 (production before the change: 200). The root layout and analytics provider no longer wrap the page in Suspense boundaries, so the status is set before the response starts. Re-check on production after merge. · #556
- 2026-11-23 · site fixes (docs) · CLOSED: `/docs/api` compiled with an MDX error (`*_hr` read as emphasis in `content/docs/api.mdx`); fixed, and `npm run lint` now compiles every `content/docs/*.mdx` (`scripts/check-docs-mdx.mjs`); unknown `/docs/<slug>` returns HTTP 404 with a styled not-found page; horizontal overflow at 390 px on `/docs/*`, `/api-reference`, `/installation`. · this PR
- 2026-11-23 · site fixes (copy) · CLOSED: the $20 credit is described as granted at sign-in with a card optional (pricing, estimator, sign-in email); `/installation` examples run as copied, SDK pin 0.5.1, API example leads with `POST /snapshot`; nav "Agents" links `/for-agents`; "41-factor" removed from pricing. · this PR

## 2026-10
- 2026-10-20 · RMAPI-28 · CLOSED: the filer 9-box style lookup read `filers_latest`, which no migration creates (PostgREST 404, error swallowed, so filers never got a 9-box); it now reads `filer_portfolios_latest.dominant_9box` (written by the Funds_DAG sync; 14,223 of 15,705 rows set) and logs a failed lookup. · this PR
- 2026-10-15 · RMAPI-15 · CLOSED: `/portfolio/exposure` adds `beta.risk_basis` (xᵀΣe_SPY/σ²_SPY beside the labelled L1 beta), `scenario_inputs` (ETF beta_to_spy and vol; per-name rows with `include_positions`), a `top_contributors` length parameter (1-1000 or "all"), the `hedge_added_variance` warning threshold 1.02 (owner decision 2026-10-15), and docs for the 2011-12-07 as_of floor and `X-Balance-Remaining` units (50,000 per USD). · #475
- 2026-10-15 · RMAPI-14 · PARTIAL: `/portfolio/exposure` reason codes `etf_outside_priced_universe` / `etf_no_return_history_in_window` with `see` (dropped and `etfs_excluded_from_covariance`), ERM3 register mirrored to `mcp/data/etf_register.json`, and `beta_to_spy` per ETF held; the rest stays open. · #475
- 2026-10-13 · Backlog migration · CLOSED: repo ids RMAPI-n introduced; 13 item(s) moved in from the archived master (`BWMACRO/docs/ceo/archive/MASTER_BACKLOG_2026-10.md`), each naming its master row. · migration PR

## 2026-09
2026-11-27 · RMAPI-38 · fixed: CLI 3.1.1 accepts keys containing "-"; released to npm · fix/cli-3.1.1
