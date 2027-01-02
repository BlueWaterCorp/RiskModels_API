# RiskModels_API Backlog — OPEN items only

**Id prefix:** `RMAPI` · **Next id:** `RMAPI-82`

**If it is in this file, it is open.** Closed work moves to `LEDGER.md` in the PR that closes it — the PR body says
`Backlog: closes RMAPI-n` (or `Backlog: none`), and the same diff cuts the item and appends
`date · RMAPI-n · outcome · ref` to the ledger. Never mark an item done in place. Ids are monotonic and never
reused; take the next id from the header and bump it. An item moved to another repo gets a ledger line
`MOVED → <new id>` here, and the new item says `from RMAPI-n`. Two heading annotations are allowed:
`BLOCKED (on X)` and `DEFERRED (until Y)`.

Every item leads with **Impact** — what is wrong, or could silently go wrong, if this is never done — and **Needs**:
`engineering`, `DECISION` (a human must choose first; keep at most five open), or the owning repo. Classes:
`MATERIAL` (a published number is wrong or unattributable today, or a silent failure is live), `IMPROVEMENT`,
`HYGIENE`, `NOT-OURS`, `BLOCKED`. Oldest first, new items at the bottom, at most 40 lines each. Monthly: any
non-MATERIAL item older than eight weeks is cut to the ledger as `PARKED` (reopening means a new id).

`BWMACRO/docs/ceo/MASTER_BACKLOG.md` is generated from these files (`BWMACRO/scripts/backlog_rollup.py`); do not
edit it. `BWMACRO/scripts/backlog_lint.py` checks this file, the ledger, and a PR's `Backlog:` claim. Rows moved
here from the old hand-maintained master on 2026-10-13 keep their full text in `BWMACRO/docs/ceo/archive/MASTER_BACKLOG_2026-10.md`.

Process: `BWMACRO/docs/architecture/BACKLOG_LEDGER_CHECKLIST_PROCESS.md`.

## RMAPI-2 · Long-short sheet, phase 1 (internal)

**Impact:** IMPROVEMENT · Long-short sheet, phase 1 (internal). Two pages from reported NAV and N-PORT signed positions over NET_ASSETS: statistics (CAGR, vol, Sharpe, Sortino, max DD, Calmar, best/worst, % positive, beta, 36m beta, correlation, CAPM alpha, up/down capture), monthly grid, rolling 12m, drawdown; long/short/gross/net history, top longs and shorts, sector long/short/net, holdings-implied vs realised beta, ERM3 L3 hedge legs. … **Needs:** engineering.
From the archived master, row F.27 (`BWMACRO/docs/ceo/archive/MASTER_BACKLOG_2026-10.md`; full text and evidence there). Status at archive: F.27: Moved 2026-10-10 to the RiskModels_API session building the long-short endpoint. Draft code (data and stats modules with each statistic …. Note: owned by the RiskModels_API long-short session.

## RMAPI-3 · Anthropic Connectors directory: updated listing in review since 2026-12-19

**Impact:** IMPROVEMENT · The hosted MCP connector (`https://riskmodels.app/api/mcp/sse`, OAuth) was approved as a
community connector on 2026-12-15 (Directory team email, conrad@bwmacro.com, "Anthropic MCP Directory Follow-Up").
It is not live until published, so directory users cannot find or add it. Conrad resubmitted it on 2026-12-19 with new
text and the current tool list; the portal shows "In review". **Needs:** Anthropic review, then Conrad (new-account test, publish), then engineering.

Checked 2026-12-19: all 26 tools returned data on production through an existing account's connector. Two fixes came
out of it (response size of `riskmodels_get_returns` / `riskmodels_get_fund`; Sharpe figures in the residual signal
note); both are deployed and confirmed live (#602). Do the new-account connect in step 3 before publishing as well,
as a custom connector: sign-up, the $20 credit, one tool with data, and the message once credit runs out.

Steps, in order:
1. Check the portal listing against the live connector before publishing: description, tagline and tool list
   (copy to paste: `docs/gtm/anthropic-directory-submissions.md` §2, rewritten 2026-12-19 from the live tools). Portal: https://claude.ai/admin-settings/directory/submissions/riskmodels
2. Conrad publishes from the portal (or replies to the email to have the Directory team publish).
3. Verify https://claude.ai/directory/connectors/riskmodels loads and Connect from a fresh account lists the tools
   with data (the unticked "populated reviewer account" item in the submissions doc).
4. Close this item with a ledger line `[verified: listing live + connect]`; draft channel copy for owner approval.

## RMAPI-4 · render-svc has no filer loader, so filer artifacts cannot render at an arbitrary as-of

**Impact:** IMPROVEMENT · render-svc has no filer loader, so filer artifacts cannot render at an arbitrary as-of — the narrow real gap behind G.50 (booked 2026-08-02, correcting an over-broad earlier claim). Filer *data* and *API* already do point-in-time properly: `/api/13f/filers/{id}/holdings` and `/portfolio` implement the house convention (knowledge-mode `filing_date <= as_of`, reality-mode fallback, `as_of_basis` echoed, typed 404 when … **Needs:** engineering.
From the archived master, row G.58 (`BWMACRO/docs/ceo/archive/MASTER_BACKLOG_2026-10.md`; full text and evidence there). Status at archive: G.58: Open — booked 2026-08-02. Reconfirmed 2026-09-06 (snapshots-deploy Phase 2): do not claim filer live-on-miss until this loader exists..

## RMAPI-5 · Pre-rendered subject kinds accept no render params, and no vocabulary said so

**Impact:** HYGIENE · Pre-rendered subject kinds accept no render params, and no vocabulary said so (found 2026-08-02 building G.60). Capability reports `top_holdings_erm_stacked` honors `top_n` and that the `filer_13f` pair is `prerendered: true`. Those two facts disagree in practice: render-svc reads a GCS object whose key includes the params, and only the default render was published. Measured on `BW-FILER-0001067983` @ 2026-03-31 … **Needs:** engineering.
From the archived master, row G.61 (`BWMACRO/docs/ceo/archive/MASTER_BACKLOG_2026-10.md`; full text and evidence there). Status at archive: G.61: Open — booked 2026-08-02; worked around in #272.

## RMAPI-7 · Interpretive IP (analyst doctrine) sits in the public repo's fallback stub

**Impact:** MATERIAL · Interpretive IP is sitting in the PUBLIC repo — the analyst doctrine leaked into the fallback stub because the private channel was never wired (CEO-raised 2026-08-02). Verified: `RiskModels_API` is PUBLIC; `Risk_Models`, `BWMACRO`, `ERM3` are private. `lib/chat/load-analyst-doctrine-append.ts` `MINIMAL_OPERATIONAL_DOCTRINE` carries ~22 lines of institutional interpretation in the open — e.g. *"Negative HRs can arise … **Needs:** DECISION.
From the archived master, row G.77 (`BWMACRO/docs/ceo/archive/MASTER_BACKLOG_2026-10.md`; full text and evidence there). Status at archive: G.77: Open — booked 2026-08-02. Two facts for the decision, added 2026-08-03: (1) `RiskModels_API` visibility re-confirmed `PUBLIC` via the ….

## RMAPI-8 · P1 — Premium agent tier (bwmacro skills + what-if)

**Impact:** BLOCKED · P1 — Premium agent tier (bwmacro skills + what-if) **Needs:** product gate.
From the archived master, row O.11 (`BWMACRO/docs/ceo/archive/MASTER_BACKLOG_2026-10.md`; full text and evidence there). Status at archive: O.11: Held — product gate. Before expanding portfolio what-if, drift monitoring, or higher-level bwmacro interpretation skills into chat/MCP ….

## RMAPI-9 · Fund PDF endpoint returns 503 while the capability list offers it (2026-12-20)

**Impact:** IMPROVEMENT · `GET /funds/snapshot.pdf/{id}` returns 503 because `PLAYWRIGHT_PDF_ENABLED` is not set in production.
**Needs:** turn PDF rendering on, or stop listing the endpoint

1. The fund charts this item covered work again since the 2026-12-21 render-svc deploy (see the ledger).
2. Cosmetic: value labels overlap the bar ends on the fund holdings chart.

## RMAPI-11 · EODHD Exhibit B posture: signed PDF links, the free tier, and print-render price columns

**Impact:** MATERIAL · V.11: Verify whether the DD artifact renders price/market cap; V.13: Free tier weakens "authenticated": `POST /api/auth/provision-free` is unauthenticated + self-serve (anonymous user, no identity, no payment), 3 keys/IP/day × …; V.15: `/(print)/render-snapshot` renders a Price column across the holder's portfolio (up to 100 rows) in one authenticated, billed request. **Needs:** DECISION.
From the archived master, rows V.11, V.13, V.15 (`BWMACRO/docs/ceo/archive/MASTER_BACKLOG_2026-10.md`; full text and evidence there). Status at archive: V.11: Open — conditional, verify bucket contents + renderer; V.13: Open — posture question, no code change proposed; V.15: Open — posture decision, ask counsel/EODHD directly. Cleanest framing to raise on the next call: is a holder's own portfolio table one ….

## RMAPI-13 · RiskModels API defects found in the 13F attribution study (RiskModels_API #373)

**Impact:** MATERIAL · RiskModels API defects found by @nijataliyev03 in the 13F attribution study (RiskModels_API PR #373, closed unmerged 2026-10-03). Source: `research/portfolio_timeseries/DATA_ISSUES.md` on branch `feat/13f-attribution-toolkit` (kept as archive). Credit the finder in each fix PR. Endpoint defects: (1) `get_filer_portfolio` terminal row carries a forward return over an open-ended window, not one quarter; (2) stub rows … **Needs:** engineering.
From the archived master, row H.307 (`BWMACRO/docs/ceo/archive/MASTER_BACKLOG_2026-10.md`; full text and evidence there). Status at archive: H.307: 2026-10-06 (researcher API enhancements 1–2): (1)(2)(3)(4)(7)(8) addressed in RiskModels_API #398 (per-row original_filing_date / ….

## RMAPI-14 · ETF coverage: say what each ETF supports and why, and stop billing empty responses (2026-10-14)

**Impact:** MATERIAL · ETF answers contradict each other today:
- `/data/etf/search` finds EFA, but `/portfolio/exposure` drops it as `symbol_not_found`.
- `/data/etf/{ticker}` returns 404 for any fund without holdings.
- `/ticker-returns?ticker=HYG` returns 0 rows, still bills $0.005 (request `req_mv8frd0k_vut3r8`), and tells the caller to retry and contact support.
A client lost 28 ETFs ($90k of gross) from a 576-position book with no explanation (review of 2026-10-13).

**Needs:** engineering, after the 2026-10-14 publish; data side is ERM3-68. Model: one ETF universe with three capabilities, any combination per fund:
- `cascade`: SPY, sectors and subsectors;
- `priced`: daily returns, covariance and beta to SPY;
- `holdings`: look-through and benchmark-fit.
Each fund also has a `factor_role`: market, sector, subsector, style, `macro:<factor>`, or none.

Work (the `/portfolio/exposure` reason codes and per-ETF `beta_to_spy` shipped 2026-10-15, see LEDGER):
- **`/data/etf/{ticker}`** returns 200 for every known fund, with `capabilities` (cascade, priced, priced_from, holdings, holdings_as_of, factor_role) and `identifiers` (bw_sym_id, bw_etf_id, figi, cik, ticker).
- **`GET /data/etf/universe`** is free: a static JSON generated at sync time from the register, the catalog and the store's symbol list, filterable by capability. `/data/etf/search` and `/tickers` search the same union and return the capability flags.
- **No billing for empty responses.** `/ticker-returns` calls `setBillableItemCount(0)` when `data` is empty, and the warning names the reason.
- **MCP and docs.**
  - Add one sentence on the three capabilities to `riskmodels_search_etfs`, `riskmodels_get_returns`, `riskmodels_get_etf` and `riskmodels_portfolio_exposure`.
  - Add a `docs/ETF_COVERAGE.md` page and an `llms.txt` entry with the lists, counts and reason codes.
  - Fix the stale "~100 ETFs" comment in `lib/dal/zarr-reader.ts`.

Review: Fable, 2026-10-14 (ETF strategy review).

## RMAPI-16 · Cohort fundamentals in the API: free hedge-basket block, priced endpoints on request (2026-10-14)

**Impact:** IMPROVEMENT · The hedge and exposure endpoints tell a user which ETF basket offsets a name but nothing about that basket's fundamentals, so "is this name's margin move company-specific or cohort-wide?" needs another vendor. Positioned as an enhancement of current offerings, not a standalone product.

**Needs:** engineering, after ERM3-69 builds the store. Plan agreed 2026-10-14 (operator, after GPT and Fable reviews). Serve the SEC-only plane only; the all-source plane never leaves ERM3 (its dollar sums over thin cohorts would nearly expose single vendor values).
1. **Free embedded block** in `/hedge-basket`, `/portfolio/exposure`, the stock snapshot (`/metrics`, MCP `riskmodels_get_stock_snapshot`) and any other endpoint where a name's cohort context fits (operator, 2026-10-15): the name's sector and subsector cohort fundamentals at the latest teo (TTM margins, growth, yields, reported share, contributor count). No surcharge: `PricingModel` has no add-on mechanism, and the block is the retention surface. In MCP it arrives as an `include` value (`cohort_fundamentals`), not a new tool.
2. **Static sample** (12 public cohorts) from the store for clients; log who asks for history or subsectors.
3. **Dedicated endpoints, only when a client asks:**
   - `GET /cohorts/fundamentals`: one-teo cross-section of the 12 public cohorts, $0.04 (same as `/cohorts`); `as_of` limited to the trailing 24 months so month-end loops cannot rebuild history cheaply.
   - `GET /cohorts/fundamentals/series`: one cohort over a range, $0.15 base with `size_tiers` (e.g. $1.00 above 3 cohorts or 60 months), mirroring exposure's tiering.
   - Subsector cohorts: no dedicated endpoints until asked (the `/cohorts` contract treats the subsector slate as proprietary; the embedded block already serves a name's own subsector).
   - Roster / metric catalogue free.
4. **Disclosures:** yields divide SEC-filed flows by market cap served under the existing derived-data terms; say so in the field descriptions. Earnings surprise is not served.

## RMAPI-19 · Filer holdings `as_of` uses the filing date and an amendment hides the original book (2026-10-18)

**Impact:** MATERIAL · `as_of` selects the latest quarter by `filing_date` (`lib/dal/funds-zarr-reader.ts:1893`). The pipeline's knowledge clock is acceptance time with the next-session rule, so a book accepted after the close is visible one session early. An amendment filed for a quarter replaces the original book in the same slot, so a caller asking for a date between the two filings gets the amended book. **Needs:** engineering. Select on acceptance time with the next-session rule and serve the original and amended books as separate vintages (depends on the vintage store).

## RMAPI-20 · One documented weight basis for funds and filers (2026-10-18)

**Impact:** IMPROVEMENT · Fund and filer holdings responses compute `weight` against different denominators (net assets, reported AUM, sum of positive positions) and the docs do not name the basis. Weights from the two routes are not comparable. **Needs:** Funds_DAG (modelled flag in the holdings stores), then engineering. Filer holdings now state `weight_basis` (`sum_of_positions`) and carry filed `total_aum_usd` / `unresolved_aum_usd` (RMAPI-18, 2026-12-07).

Decided by Conrad, 2026-12-08: weights for funds and filers are taken over the modelled book, the positions in uni_mc_3000 where we have stats, and sum to 100% of it. Analytics cover the modelled book only. Nothing is scaled to or inferred about unmodelled holdings; filed AUM, net assets and coverage are returned as description only. Funds and filers use the same basis (funds move off N-PORT net assets, a change for existing callers that needs a changelog entry). Blocker: `ds_ph.zarr` cannot tell modelled from merely mapped positions (its `aum_erm3` is the mapped total). Data side is Funds_DAG FDAG-141.

Two AUM numbers, decided by Conrad on 2026-12-08 for funds and filers alike (FDAG-141):
- `aum_filed`: the book as filed. For funds, N-PORT net assets. For filers, the 13F total for the report date minus call and put notional (Conrad 2026-12-09; 0001445893 sizes on about $57bn of a $357bn filed total). Option notional is reported separately. Used for size, tiers, rankings and description.
- `aum_modelled`: the sum of `adj_mv` over positions with `in_uni_mc_3000` = 1. It is the only weight denominator.
- `coverage_modelled` = `aum_modelled` / `aum_filed`.
- The mapped total is a build diagnostic only and is not published.
- Retired: `aum_in_erm3` / `coverage_in_erm3` (the style-table share), `aum_erm3`, `total_13f_aum_usd`, `mapped_aum_usd`, `total_aum_usd`, `latest_aum_usd`.

API plan:
1. When FDAG-141 step 1 publishes (filer `ds_ph`, with the FDAG-140 second pass): filer weights become `adj_mv / aum_modelled` over flagged rows, with `weight_basis: "modelled_book"`. Responses add `aum_filed`, `aum_modelled`, `coverage_modelled` and a per-row `modelled` flag.
2. Funds switch the same way when their stores publish. Until then they report `weight_basis: "net_assets"`.
3. Step 2 (ds_portfolio, returns stores, masters, Supabase): move search, tiers, rankings and snapshots onto `aum_filed`, and coverage onto `coverage_modelled`.
4. Response fields under the old names stay one release as deprecated aliases, computed by the API from the new names, so the stores can drop the old names once the API reads only the new ones:
   - `total_aum_usd` and `latest_aum_usd` become aliases of `aum_filed`.
   - `aum_in_erm3`, `coverage_in_erm3`, `mapped_aum_usd` and `unresolved_aum_usd` return null with a deprecation note. Their meaning has no successor.
   - Changelog entry, OpenAPI and SEMANTIC_ALIASES updated in the same PR.
5. Before switching, audit exposure, hedge notional, concentration and attribution for any scaling to total AUM.
6. Confirm to the Funds Agent when no reader opens the old store names.

## RMAPI-22 · Free `/api/data/funds/*` routes return fields that are metered elsewhere (2026-10-18)

**Impact:** MATERIAL · The routes under `/api/data/funds/*` are free and return fields that the metered fund routes charge for. A caller can obtain the metered content through the free route. **Needs:** engineering, then DECISION on which fields the free tier keeps. Slim the payload to the free-tier field set or put the routes behind the same authentication and metering as the paid routes; add a test that compares the free and metered field lists.

## RMAPI-23 · A response field name carries a third-party brand (2026-10-18)

**Impact:** HYGIENE · One category field in the fund responses is named after a third-party brand. The name appears in the public schema and SDK. **Needs:** engineering. Rename it to a neutral name, keep the old name as a deprecated alias for one release, and update the OpenAPI schema and SDK types.

## RMAPI-24 · Stale route documentation: filer portfolio, fund NAV, filer snapshot (2026-10-18)

**Impact:** HYGIENE · The route docs for the filer portfolio, the fund NAV series and the filer snapshot describe fields and clocks that the handlers no longer return. **Needs:** engineering. Regenerate the three pages from the OpenAPI schema and add a drift check to CI.

## RMAPI-26 · Panel endpoints, holders of a security, entity history (2026-10-18)

**Impact:** IMPROVEMENT · Three read paths do not exist: a panel read (many entities, one date range, one request), holders of a security at a date, and an entity's history of names and identifiers. Research clients call the per-entity routes in a loop. **Needs:** engineering, after RMAPI-17 to RMAPI-19. Specify the three routes together so they share the weight basis (RMAPI-20) and the acceptance-time clock (RMAPI-19).

## RMAPI-30 · Fund look-through for individual accounts (from RMWEB-25)

**Impact:** IMPROVEMENT · Individual accounts are mostly mutual funds, which the workspace cannot model today. Design notes are held privately; ask Conrad. **Needs:** engineering.

## RMAPI-31 · Free-tier keys still receive the $20 starter balance on their first billed call (2026-11-21)

**Impact:** IMPROVEMENT · `withBilling` calls `ensureStarterCredits` for every caller (`lib/agent/billing-middleware.ts`, step 3.5), so an anonymous `provision-free` account, and an unverified `provision` account, gets a $20 balance on its first billed request. The free tier's 100 requests/day cap is the only bound; the balance is not held until the contact email is confirmed. Holding it back today would return 402 to every free-tier key, because the deduct step needs a balance on the free tier too. **Needs:** DECISION: either free-tier requests stop deducting (the daily cap is the limit) and the starter credit is granted only on verification, or the current behaviour is accepted. Related: RMAPI-11 (free-tier posture).

## RMAPI-32 · API key checksum secret and hash salt are the public defaults in production (2026-11-21)

**Impact:** HYGIENE · Downgraded from MATERIAL on 2026-11-23. `API_KEY_SECRET` and `API_KEY_SALT` are unset in production, so keys are checksummed and hashed with the defaults in this repo. Keys carry 32 random characters (about 190 bits), so their SHA-256 hash cannot be reversed with or without a salt, and a hash alone does not authenticate. A public checksum secret only lets a junk key pass the format check before it fails the database lookup with 401. The cost is in an outside security review, not in access. **Needs:** DECISION (rotate when a customer review asks). The rotation code is in place (#550): set the new values on riskmodels.app, riskmodels.net and the BWMACRO admin together; old keys validate and are re-hashed on use; `scripts/key-rotation-status.mjs` counts what remains on the old salt; `API_KEY_ACCEPT_LEGACY=off` ends the window. Re-hashing makes the switch one-way.

## RMAPI-33 · Event Ledger edition table is cramped at phone width (2026-11-23)

**Impact:** IMPROVEMENT · At 390 px the six-column event table in `emails/event-ledger-digest.tsx` wraps accession numbers over five lines and the Status and Source role columns touch. The content is complete and readable at desktop width. **Needs:** engineering

Seen in a rendered preview of the 2026-11-23 edition (12 events). Stack the Status, Source role and Source cells under the event cell below about 480 px, or drop Source role at that width. Check the result in a real mail client, since several ignore media queries.


## RMAPI-35 · Metrics response does not state the estimation window (2026-11-24)

**Impact:** IMPROVEMENT · `GET /api/metrics/{ticker}` returns `_metadata.model_version`, `data_as_of`, `factor_set_id` and `universe_size`, and the matching `x-risk-model-version` / `x-data-as-of` headers, but no field or header states the estimation window behind the hedge ratios. A reader cannot cite the window from the response; the home page says so and links the methodology. **Needs:** engineering

Add the window (or a pointer to it) to `_metadata` in the shared metadata builder so every endpoint carries it, then print it in the home-page exhibit caption (`app/page.tsx`).

## RMAPI-37 · Full Content-Security-Policy is report-only (2026-11-24)

**Impact:** IMPROVEMENT · `next.config.mjs` enforces `frame-ancestors 'self'` (with `X-Frame-Options: SAMEORIGIN`) and sends the full policy as `Content-Security-Policy-Report-Only`; reports post to `/api/csp-report` and appear in the function log. **Needs:** engineering

Enforce the full policy after sign-in with the bot check, the OAuth authorize page, the card-setup redirect, chat and analytics have each run with zero reports. Inline scripts are allowed by `'unsafe-inline'`; replacing that with nonces makes every page render per request, which reverses the caching change, so hash the fixed inline scripts instead.

## RMAPI-39 · Low-contrast small text remains on pages outside the redesign (2026-11-24)

**Impact:** HYGIENE · Pages not restyled in the site redesign (account, docs MDX bodies, API reference panels, chat panel) still use the `zinc-600` text step for small copy, which computes to about 3.5:1 on the light surface, under the 4.5:1 threshold. **Needs:** engineering

Replace with `text-ink-muted` / `text-ink-faint` and re-run an automated accessibility audit; none was run for the redesign (contrast was computed by hand).

## RMAPI-40 · Membership history for the published universes (2026-11-24)

**Impact:** IMPROVEMENT · `GET /api/universe/{name}/members` returns one date per request, so a backtest over N months needs N calls. Eight universes are documented and the site presents one of them, the 3,000-stock list.
**Needs:** engineering

- Add a history call per universe: each stock's entry and exit dates over a date range, priced per request from the price list.
- List the eight universes on /pricing and in the home universe paragraph.
- Add the SDK method and an MCP tool for the same call.

## RMAPI-42 · Filer attribution history applies the coverage rule itself until a published filer mask exists

**Impact:** IMPROVEMENT · `/13f/filers/{id}/attribution-history` (2026-11-24) sets `first_reliable_date` by applying the 50% enter / 10% exit thresholds in `lib/portfolio/actual-history.ts` to the session coverage of the filer's daily returns store (mapped share × priced share). Funds read the same rule from their store, which is already blanked outside the fund mask. Two copies of one rule can drift: if the fund mask thresholds change, the filer side does not follow. Example dates on the current stores: Pershing Square first return 2006-01-03, first reliable 2007-01-04 (2006 books 27% covered); Baupost 2002-07-02 and 2011-07-01. When the filer coverage mask lands in the filer masks store (tracked in Funds_DAG FDAG-97, the FDAG-81 remainder "filer masks were not built"), read it instead and delete the local thresholds. **Needs:** Funds_DAG (FDAG-97), then engineering.

## RMAPI-43 · Dividend yield and distribution history per stock (2026-11-25)

**Impact:** IMPROVEMENT · The API serves total returns but no dividend fields per stock, so a caller cannot separate income from price return or screen by yield, and the imputed-trades scorecard cannot tell a dividend taken as cash from a small sale (FDAG-134). Conrad, 2026-11-25: dividend yield is a valuable point to build for the API. **Needs:** engineering (yield from existing fields); ERM3 only for ex-dates.
Proposed: `GET /api/metrics/{ticker}` gains trailing-12-month dividend yield and its as-of date; a priced history endpoint returns dated distributions with yield per period. Primary source, available now: the SEC fundamentals already carry quarterly `dividends_paid` (cash paid, 99.7% of a 1,200-company sample) and `dividends_declared` (98.1%), point in time by filing date (`ERM3/erm3/core/fundamentals_concepts.py`); trailing yield = TTM `dividends_paid` / point-in-time market cap, the basis `payout_ratio` already uses. Ex-dates and per-share amounts, if wanted later, come from the adjusted-close inference ERM3-76 already runs, as a second witness. Serve yields and per-share amounts under the derived-data terms; confirm the raw-field rule before any amount is exposed. Price on the existing per-stock scale.

## RMAPI-44 · Website standards audit: remaining riskmodels.app findings (2026-11-27)

**Impact:** IMPROVEMENT · The first audit of riskmodels.app against BWMACRO `docs/WEBSITE_STANDARDS.md` (findings in `docs/site-audit/2026-11-27/FINDINGS.md` in BWMACRO) found five MATERIAL failures, fixed in the audit branch, and the items below, each a visible but smaller miss. **Needs:** engineering

- A11Y-9: no skip link; the first tab stop is the logo. Add a visually hidden "Skip to content" link to `<main id="main">` in the root layout.
- A11Y-13: the chat button's ping dot animates under `prefers-reduced-motion: reduce`. Add `motion-reduce:animate-none`.
- A11Y-11: on `/get-key` the "Email address" text is not bound to the input. Add `<label for>`.
- AUTH-2: "Sign in" links to `/get-key` with no return path on every page except home. Pass `?next=<current path>` and honour it.
- AGT-3: `/api/metrics` is named in `llms.txt` and `llms-full.txt` and absent from `openapi.json`. Add the path.
- MOB-3, MOB-4: tap targets below 44 px (top bar, footer, menu, copy buttons) and 11 px paragraphs on docs, status and 404 at phone width.
- PERF-4: 780 KB compressed JavaScript per page. Lazy-load the chat widget and chart libraries.
- LEG-2: analytics and ad tags set cookies before interaction for US visitors. The policy discloses this; check the EEA banner from an EU address quarterly.
- HYGIENE: `aria-current="page"` on the current nav link; one `<main>` per page on `/api-reference`, `/legal`, `/privacy`; h2 for "Parameters"; canonicals on `/legal` and `/privacy`; `Organization` and `WebSite` JSON-LD on home; solid top-bar ground and no violet gradient on `/legal`; banner `<header>` on `/get-key`.
- Contrast beyond the audited pages: RMAPI-39 (zinc-600 copy outside the redesign) overlaps; the light-theme `zinc-600` step now computes to `#586579`, so re-audit those pages before closing it.

## RMAPI-45 · Home: an interactive hedge example that writes its own request (2026-11-27)

**Impact:** IMPROVEMENT · The home page shows a fixed NVDA hedge table. A visitor who wants to try it on their own position has to leave the page and read the docs. A desktop review (2026-11-27) found room beside the hero for a working example. **Needs:** engineering, next design round.
Proposed: in the space beside the hero, a small playground: choose a stock (NVDA, MSFT, a search box) and a position size; show the ETF hedge in dollars per layer and the variance shares (which do not change with size); under the result, "Copy this request" with the exact API call and the data date, as in Mapbox's API playground. Served by the existing metrics endpoint with caching; guests see a capped number of lookups.

## RMAPI-46 · Pick up the 2026-12-07 filer data corrections and the consolidated store format

**Impact:** MATERIAL · Filer books and AUM were corrected upstream on 2026-12-07 for 132 filers whose 13F values had been stored 1000x low (Funds_DAG FDAG-140); they are republished to the published stores and synced to the database after a downstream rebuild planned for 2026-12-08 (check FDAG-140 in Funds_DAG for completion before relying on them). The API may still serve the old figures from any cache or index built before then.
**Needs:** DECISION · Conrad asked on 2026-12-07 for the API to be updated; scope to be confirmed.

Candidates, check before building:
1. Refresh any filer AUM / size-tier index or cache from the republished stores (separate from RMAPI-12, Baupost's stale 2024 index).
2. The first FUNDS publish will write consolidated metadata only (Funds_DAG FDAG-115); run the 200-fund / 200-filer parity check against the live endpoints with it.

Live check 2026-12-19 (`GET /13f/filers/search`, `latest_aum_usd`, 9 affected filers): 7 plausible, including Parkwood
(CIK 0001597823) at $1,450,155,000. Still wrong: LM Advisors (CIK 0002011314) $899,583 across 230 holdings at
2026-09-30, and Somerset Capital (CIK 0001616009) $8,118 at 2023-12-31. Both are on FDAG-140's second-pass list.


## RMAPI-48 · FINOS Workspace connector: Manager Skill Review widget (suggested by BigQuery) (2026-12-07)

**Impact:** IMPROVEMENT · FINOS was suggested to us by BigQuery as a distribution channel. A spike (PR #542, closed unmerged 2026-12-07; branch `feat/finos-manager-skill-spike` kept) adds a FINOS Workspace v0.1.0-alpha.1 connector under `/finos` with one Manager Skill Review widget (Berkshire as the public 13F example; holdings, concentration, coverage, attribution, risk, provenance; raw rows and Copilot retrieval disabled). Merging it opens public routes, so it was held. **Needs:** DECISION, then engineering.

Open before merge: (1) licensed-data review of what the widget shows; (2) the in-host connection test against the pinned FINOS Workspace Docker stack (it was waiting on a macOS admin prompt for Docker Desktop). Rebase the branch onto main when picked up; it predates the site redesign.

## RMAPI-49 · ChatGPT test app still offers the pre-2.0 tool list; acceptance of the filing-clock attribution from ChatGPT (2026-12-10)

**Impact:** MATERIAL · The ChatGPT "RiskModels OpenAI Test" app offered `riskmodels_search_funds` and `riskmodels_get_fund_snapshot` (removed in tool set 2.0). The deployed `/api/mcp/openai` lists 26 current tools to any authenticated session, so the old list is ChatGPT's cached snapshot. The server answers the old names with the replacement (`lib/mcp/removed-tools.ts`). PR #583 added `lag_basis` to the attribution-history routes and `start_date` / `end_date` / `lag_basis` to `riskmodels_get_fund`.
**Needs:** Conrad (owner-side): refresh the app's tools in ChatGPT or the OpenAI app dashboard (or disconnect and reconnect), start a new conversation, then run `riskmodels_get_fund` with `bw_fund_id: "BW-FUND-S000009228"`, `snapshot: false`, `include: ["attribution_history"]`, `start_date: "2021-05-24"`, `end_date: "2026-05-29"`, once with `lag_basis: "report_date"` and once with `"available_at"`. Expected: 1260 sessions each; available_at has 13 null sessions 2022-05-03..05-19.

Open with Funds_DAG: in the AGTHX daily store the 2022-02-28 book enters the available_at clock on 2022-05-20, while `ds_ph.zarr` gives filing date 2022-04-27 (asked the Funds Agent 2026-12-10). The available_at column also has no finite session before 2020-01-29.

## RMAPI-52 · MCP descriptions and data that disagree with what the tools return (2026-12-19)

**Impact:** IMPROVEMENT · An agent that trusts the tool text gets something else. Found running all 26 tools on production.
**Needs:** engineering, after Funds republishes

1. `riskmodels_get_filer` gives Parkwood two totals in one response: snapshot `total_aum_usd` $1,182,801,000 (mapped
   positions) and holdings `total_aum_usd` $1,450,155,000 (as filed). RMAPI-46 covers the names.
2. When FDAG-154 fixes the amounts for State Street funds and QQQ, remove the percentage note from the OpenAPI spec and
   `riskmodels_get_etf`. Still percentages on 2026-12-22 after the second ETF republish (checked on SPY, XLK, XLE and QQQ).
3. Holdings gaps, each pending a Funds republish and a live check: 28 changed security identifiers (check
   Exxon and CRH in `BW-FUND-S000002839` and the BlackRock 13F book), foreign-registered issuers in fund books from July 2026 (Linde in `BW-FUND-S000006027`). The missing
   names are back in SPY, XLE and IVV (live check 2026-12-22, books of 2026-12-21). As each lands and passes live, remove its part of the known-issue text (OpenAPI spec, the ETF, fund, filer and benchmark-fit MCP tools).
4. Benchmark fit does not show how much of an ETF was matched: its weights are rescaled to 100% of the matched names. Add the ETF's `coverage_pct`.
5. ETF return history (`/data/etf/{ticker}/portfolio`) blanks months resting on 3 or fewer covered holdings. When Funds restores the missing foreign
   holdings (FDAG-169), check how many months come back, and consider a covered share per month. `n_holdings_active` also counts
   holdings whose return is missing, so a month can rest on fewer than it says; ask Funds for the contributing count.

## RMAPI-56 · Tickers the fundamentals store lists directly: stale, empty or unnamed rows (2026-12-20)

**Impact:** MATERIAL · `/fundamentals` answers these with a normal 200, so a reader cannot tell. Causes traced on 2026-12-20 (production store and `security_master`, single-agent counts).
**Needs:** ERM3 for the identity records (ERM3-203 for item 1, ERM3-186 for item 2, ERM3-142 for item 3), then engineering for item 4

1. Filings after the close: 1,289 closed securities have fundamentals for periods more than 100 days past their closing date; 421 share
   a CIK with a live line. `UTX` (closed 2020-06-30) carries RTX's quarters to 2026-09-30. Some are preferred lines or notes of a company that still files.
2. Filings that stop early: `CTRA` ends 2021-09-30 (Coterra, `BW-BBG000C3GN47`, closed 2026-03-31, has no CIK). 299 closed securities
   stop more than a year before their close; 237 of them have no CIK. 291 open ones have no period from 2025-12-31 on; 170 have no CIK.
3. `SQ` is held by `BW-SVPDJ6JAQTBW9`, EQC Liquidating Trust, with no filings; a reader expects Block (`XYZ`).
4. API: when the listed security is closed, say so (`delisted`, closing date, company name) and do not serve periods after the close as its own.
5. 4,696 store rows carry the symbol id as their display ticker (ERM3-204). `/fundamentals/ACVA` still answers directly, and `answered_by` never shows an id.

## RMAPI-57 · Unmetered signed-in routes ignore a key's own rate limit (2026-12-20)

**Impact:** HYGIENE · `authenticateRequest` (`lib/supabase/auth-helper.ts`) reads a per-minute limit only from a `rate:N` scope and otherwise uses 60, while the metered routes use the key's `rate_limit_per_minute`. An org key set to 120 is refused at 61 on `/balance`, `/estimate` and the full `/tickers` list; a key set to 30 is allowed 60.
**Needs:** engineering. Use the validated key's limit, after checking which stored limits are below 60.

## RMAPI-58 · `/returns-decomposition` options that do not do what they say (2026-12-20)

**Impact:** MATERIAL · A caller who sets either option gets numbers that do not match the label.
**Needs:** engineering

1. `market_factor_etf` is copied into the response and never used; the split is always against SPY. Refuse other values, or remove it.
2. `threshold` is reported as `threshold_used`, but the stored Lstar level and residual, built at 0.01, win whenever they exist
   (`resolveLstarForRow` in `lib/risk/returns-decomposition-service.ts`). Apply it, or refuse other values. Check `/lstar` and `/batch/lstar` too.

## RMAPI-59 · Reused tickers: say so when the new holder is covered, and serve dated lookups (2026-12-21)

**Impact:** IMPROVEMENT · step 1 shipped (see the ledger); a ticker whose current holder we cover still answers with no note that another company held it.
**Needs:** the ERM3 ticker-holder table (ERM3-211); Conrad turns the notes on after seeing fixture results

1. Rule (Conrad, 2026-12-21): undated means today's holder. Holder not covered: no data, with the reason. Holder covered: normal risk plus a note
   naming the earlier company and the date it left; ask for a date only when the submitted holding date is before the change.
2. Notes and dated lookups read reviewed rows of the ERM3 table only; no copy of it in this repo.
3. Four tickers (`ARTC`, `PAAC`, `ARTCW`, `CCXIW`) are blocked by `WRONG_REGISTRY_LABELS` until ERM3 corrects the labels. The block lifts by itself; then delete the entries.
4. A dated book keeps a ticker when today's holder is among conflicting candidates, because some old-ticker records are unreliable.

## RMAPI-70 · Renamed-ETF labels in two more places (2026-12-22)

**Impact:** IMPROVEMENT · no current hedge ETF has been renamed, so only the second case can happen today.
**Needs:** nothing; found by review of RMAPI-62

1. `signed-exposure-data.ts`: if a held ETF and a stock's sector or subsector ETF are two names of one fund, `etfBySymbol` keeps one label and the other loses its covariance.
2. The exposure-history routes (`resolveHistoryNames`): asking for both SPLG and SPYM reports one as undelivered.

## RMAPI-68 · One validation path for API-key callers in billing (2026-12-21)

**Impact:** IMPROVEMENT · when the first key lookup fails on a transient error, the second lookup returns the user without the key's own settings.
**Needs:** nothing; found by review of RMAPI-66

1. `withBilling` keeps only `user.id` from `authenticateRequest`. Carry the key's org, scopes and limits through, or retry `validateApiKey` once and answer 503 if it still errors. Cover with a test.

## RMAPI-67 · Overlapping retries with one Idempotency-Key each run and bill (2026-12-21)

**Impact:** HYGIENE · only when a retry starts before the first call has finished, or the store write fails; a retry after completion replays.
**Needs:** nothing; found by review of RMAPI-66

1. Claim the key in Redis (`SET NX`) before the handler and answer 409 with `Retry-After` while the first call runs; release the claim on failure.

## RMAPI-64 · Browser-rendered snapshot report: modelled-through label and empty ER cells (2026-12-21)

**Impact:** HYGIENE · only on the Playwright path (`PLAYWRIGHT_PDF_ENABLED` PDFs, and all snapshot PNGs); the default PDF renderer is right.
**Needs:** nothing

1. `toReportData` in `lib/portfolio/risk-snapshot-pdf.ts` drops `modelled_ticker`, so the Playwright page cannot say "modelled through BRK-B" for a projected class (the price is already blank).
2. `app/(print)/render-snapshot/page.tsx` prints a null residual ER as `0.0%` (`pct(r.l3_res_er ?? 0)`); show a dash.

## RMAPI-61 · Partial books in the Python SDK, and two contract errors (2026-12-21)

**Impact:** IMPROVEMENT · the Python SDK rescales partial books to 100% and totals volatility without the missing names.
**Needs:** the next SDK release (Conrad)

1. `sdk/riskmodels/portfolio_math.py` and `exposure_history.py`: keep submitted weights and return no total volatility when a non-zero position is missing.
2. The published risk-snapshot schema says `per_ticker` is an array; the response is an object keyed by ticker.
3. The OpenAPI text says the snapshot PNG always returns 501; it returns 200 when rendering is enabled.

## RMAPI-80 · Follow-up questions on the remaining MCP tools (2026-12-22)

**Impact:** IMPROVEMENT · an answer can point to the next useful question; today only the three stock risk answers do (`packages/riskmodels-sdk/src/follow-up-questions.ts`).
**Needs:** nothing for steps 1 and 2; step 3 after usage of the first three is read

1. Record the MCP tool name with each billed call. `riskmodels_decompose` and `riskmodels_hedge` both bill as `POST /decompose`, so a hedge call that follows a risk answer cannot be told apart.
2. Add questions where the next tool is one step deeper and costs $0.05 or less: a single stock match in `riskmodels_search`, `riskmodels_get_rankings` and `riskmodels_get_fundamentals` ("Where does NVDA's risk come from?"), `riskmodels_get_peers` ("How do NVDA and its two closest peers compare on risk?") and `riskmodels_get_returns` ("How much of NVDA's return came from the market and its sector?").
3. Then fund and filer answers (difference from a benchmark). None on hedge answers, the residual signal, linked positions or identity lookups.
4. Remove the field if it leads Claude to run hedges nobody asked for, or if it adds no follow-on use. Checked in fresh chats on 2026-12-22, 20 with the field and 20 without: unrequested hedge calls were 2 of 20 in each.
5. Two starting prompts still ask for hedge data in a first answer: `FIRST_LIVE_PROMPT_REST` and `follow_whitepaper`.

## RMAPI-71 · SDK help text states prices from before August 2026 (2026-12-25)

**Impact:** IMPROVEMENT · A user reading the SDK help expects to pay less than the call costs.
**Needs:** engineering, then an SDK release (Conrad)

1. `sdk/riskmodels/client.py` says `$0.005` on the fund, filer and style-cohort readers; the registry charges $0.02 (`docs/PRICING_REPRICE_2026-08.md`).
   `capabilities.py` gives ticker returns as about $0.005. The custom benchmark-fit price is corrected. Take prices from the registry, or drop them.

## RMAPI-77 · Serve the withheld long-short fund figures again (2026-12-26)

**Impact:** MATERIAL · some long-short funds have no return, risk or hedge figures for some or all dates.
**Needs:** refreshed lists from Funds (FDAG-177)

`longShort` and `hedge` in the sealed list; filed holdings are served. After each fund data refresh, reseal with the
new lists from Funds and check live. When both are empty, remove the sentences on `long_short_unavailable` from `OPENAPI_SPEC.yaml`.

## RMAPI-81 · Serve single withheld return dates again (2027-01-01)

**Impact:** MATERIAL · some funds and filers have no return for single dates, and no figure computed over them.
**Needs:** the recalculated returns from Funds

`returns` in the sealed list: a date, its month or quarter, and variance shares, ranks, cumulative charts and fund snapshots that cover it. Holdings and hedge ratios are served. When the recalculated returns are published and checked live, reseal the list without `returns` and remove the sentences on single sessions and months from `OPENAPI_SPEC.yaml`.

## RMAPI-76 · Serve recent fund sessions on the filing clock again (2026-12-26)

**Impact:** MATERIAL · the most recent sessions on the filing clock are not served.
**Needs:** the next fund data refresh from Funds (FDAG-178)

`attribution-history` with `lag_basis=available_at` withholds the most recent sessions of every fund (`filingClock` in the sealed list; null and counted in `n_withheld_periods`). The default clock is unchanged. When the refreshed fund data is published and checked live, reseal the list without `filingClock` and remove the sentence from `OPENAPI_SPEC.yaml`.

## RMAPI-72 · Serve the withheld fund history again (2026-12-26)

**Impact:** MATERIAL · some fund months, books and style-box years before 2020 are not served.
**Needs:** the rebuilt fund stores from Funds (FDAG-170)

Some fund months, books and style-box years before 2020 are withheld while Funds rebuilds them (FDAG-170). The sealed
list is `lib/funds/history-holds.sealed.ts`, applied by `lib/funds/history-holds.ts`.

- [ ] When the rebuilt stores are live and checked: `node scripts/seal-fund-history-holds.mjs --empty` (this also ends RMAPI-76 and RMAPI-77; keep their parts of the list if they are still open), merge, then
  check a fund, a closed fund and a style box live. A partial rebuild: seal a shorter list.
- [ ] Then remove the sentences on withheld history from `OPENAPI_SPEC.yaml`, and `FUND_HISTORY_HOLDS_KEY` from Doppler.
