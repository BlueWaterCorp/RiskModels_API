# Changelog

## 2026-12-25 — Three ETFs removed from the list

- KWT, UAE and THD are no longer in the ETF list: none has usable holdings.

## 2026-12-25 — Holdings listed for 37 more ETFs, and thin months blank

- `GET /data/etf/universe`, `/data/etf/search` and `/data/etf/{ticker}` now say that holdings are available for 37 more ETFs, including JEPI, JEPQ, FDN, SKYY and CGDV. Most were not listed before. The holdings themselves are on `/data/etf/{ticker}/holdings`, as before.
- `GET /data/etf/{ticker}/portfolio`: a month with `n_holdings_active` of 3 or fewer now has null returns, because they would not describe the fund. EWH showed +82% for November 2022 from one stock. `n_months_withheld` counts the returns withheld this way, and `variance_shares` is null when any return in the full history is withheld.
- `X-Data-As-Of` on that route is now the last month that has a return.

## 2026-12-25 — ETF holdings of non-US funds corrected

- ETF holdings were republished without the wrong matches: Roper Technologies is no longer in EFA or EWL, nor Autoliv in EWG. The known issue of 2026-12-22 is closed for holdings and for benchmark fit on current holdings. With an earlier `as_of`, a few ETF books from before 2017 can still contain a wrong company.
- We often cover only a small part of ETFs that hold mainly non-US stocks (EFA 14%, EEM 2%; EWC 71%); `coverage_pct` gives the share for each. AIA, CNYA, EIDO, ENZL, EPHE, EPOL, EWM, EWO, EWW, FXI, KSA and SMIN have no covered holdings and say so.
- `GET /data/etf/{ticker}/portfolio` was recalculated from the corrected holdings: EWA for December 2006 is -2.1%, not +98.3%. For many ETFs its latest month is null, because no holdings are on file for the month before.
- That history covers only the holdings we cover. For many ETFs that hold mainly non-US stocks, `n_holdings_active` is 3 or fewer in recent years; do not read those months as the fund's return.

## 2026-12-24 — ETFs with no covered holdings say so

- `GET /data/etf/{ticker}/portfolio` no longer returns old history for an ETF whose latest holdings include no security we cover. EWJ's series ended in January 2019 with no warning.
- For these ETFs, `/portfolio`, `/holdings` and a current benchmark fit return 404 with `code: etf_no_current_holdings` and a message that the ETF is known but has no covered holdings.

## 2026-12-24 — Python SDK licensed under Apache 2.0

- The Python SDK (`riskmodels-py`) code is licensed under Apache 2.0, matching the repository's top-level license. The package metadata changes with the next PyPI release. API data and use of the service stay under the API Terms, and the bundled fonts keep their own licenses.

## 2026-12-24 — ETF list and SPYM holdings

- `GET /data/etf/SPYM/holdings`, `/portfolio` and benchmark fit returned 404 because the fund's data is filed under its former ticker, SPLG. Both tickers now work.
- `GET /data/etf/universe` and `/data/etf/search`: `capabilities.holdings` was true for every listed fund. It is now false when the fund's latest book has no holding we cover, such as EWJ.

## 2026-12-24 — ETF coverage is measured against the whole fund

- `GET /data/etf/{ticker}` and `/holdings`: `coverage_pct` divided the matched holdings by a total that left out most unmatched ones, so it was too high for about 90 ETFs, mainly funds of non-US stocks. EFA showed 0.98; its 2026-12-21 book as then published was 0.28 (0.14 after the correction of 2026-12-25). It is now the share of the fund's listed value that is matched to a security we cover.
- New fields: `listed_value`, the value of every row in the sponsor's file, and `coverage_as_of`, the date of that file.

## 2026-12-22 — Two portfolio fixes

- `POST /portfolio/exposure`: a book holding a renamed ETF under both names (SPLG and SPYM) dropped one of them as having no return history. The two are now one position under the current name, with a `share_class_netted` warning naming both when the fund is modelled. Tickers of one security that offset exactly no longer make total volatility unavailable when that security cannot be modelled.
- `POST /snapshot`: when few days in the lookback had complete data for every holding, the daily series could shrink to one old day. It now uses days covering at least 94%, or else 80%, of the weight of the modelled holdings when full coverage has fewer than half the days available in the lookback. The existing caveat says when this happens. Days from before the lookback are no longer used to fill gaps, so the series can be shorter than `lookback_days`.

## 2026-12-22 — Stock snapshot and comparison return risk only

- MCP `riskmodels_get_stock_snapshot` and `riskmodels_compare` return each stock's share of risk by layer, volatility over the trailing year and the last 23 trading days, and market beta; the snapshot adds price and market cap. They no longer return hedge ratios, hedge ETFs or hedge levels, or the latest-day residual and factor returns. For a hedge use `riskmodels_hedge`; for daily returns use `riskmodels_get_return_attribution` or `riskmodels_get_residual_returns`.
- Risk answers include `follow_up_question`, a related question to ask next.
- REST `GET /metrics/{ticker}` and `POST /batch/analyze` are unchanged. The SDK adds `stockRisk` and `compareRisk`; `compare` is unchanged.

## 2026-12-22 — Separate tools for risk and for hedging

- MCP `riskmodels_decompose` answers where one stock's risk comes from: the share from the overall market, its sector, its subsector, and the residual. It no longer returns ETFs, hedge ratios or hedge levels. An estimate slightly below zero is shown as 0 and noted.
- New MCP tool `riskmodels_hedge` answers how to hedge one stock. For SPY alone (L1), plus the sector ETF (L2), plus the subsector ETF (L3), it lists each ETF position, the market, sector and subsector weight that position carries, and the share of trailing-year variance left. It says whether the model's pick lowered risk over that year.
- `riskmodels_decompose` with `dollars` still returns the earlier hedge output for older clients. REST `POST /decompose` is unchanged. The SDK adds `riskComposition` and `hedgePlan`; `decompose` and `hedgePosition` are unchanged.

## 2026-12-22 — ETF holdings updated

- ETF holdings were republished with the stocks that were missing: Exxon, CRH and ONEOK are back in SPY, Exxon in XLE, and Berkshire Hathaway B in IVV. Those three books are dated 2026-12-21. The known issue below still applies to fund and 13F holdings.
- (Closed 2026-12-25, see above.) New known issue: do not use the holdings of ETFs that hold mainly non-US stocks, or benchmark-fit results for them. In affected ETFs, foreign listings are matched to an unrelated US-listed security with the same ticker: in the books of 2026-12-21, Roper Technologies appears as 63% of EWL and 5.7% of EFA. In FXI, a cash line is matched to AMTD Digital, the only holding returned. IEFA, IEMG, EEM, EFV, EWG and EWQ are also affected. This was present before the republish.

## 2026-12-22 — Known issue: some recent holdings are incomplete

- Three groups can be missing from holdings as served here: issuers whose security identifier recently changed, such as Exxon and CRH, in ETF, fund and 13F books (SPY and XLE lack Exxon); foreign-registered issuers, such as Linde, in fund books dated July 2026 or later; and dual-class tickers, such as Berkshire Hathaway B, in iShares ETFs. Weights taken as shares of the holdings present are too high for the others in those books; fund weights against net assets are not affected. Benchmark fit can show the missing stock as an underweight. This corrects the 2026-12-20 note that ETF weights are correct.
- `aum_reported` was wrong for 11 ETFs. (Closed 2026-12-25: CGHY and INDY now report the value of the holdings we cover; the other nine have no covered holdings.)

## 2026-12-21 — Ticker identity and partial portfolio coverage

- RMAPI-59 rejects unmodelled reassignments across companies, unreviewed share-class substitutions, and known incorrect registry labels. API errors and batch exports report the reason. Weights are shares of the whole submitted book, missing positions included. Partial portfolios list missing positions and leave total volatility unavailable. Dated books drop holdings with conflicting identity evidence across CIKs, including unreviewed ticker reassignments.

## 2026-12-20 — The full ticker list is complete

- `GET /tickers` without `search` or `mag7` stopped at 10,000 of about 17,100 tickers and left out NVDA, MSFT and SPY, among others. It now returns all of them, delisted ones included, and an incomplete read is an error.

## 2026-12-20 — Shorter return attribution, and tool text that matches the data

- MCP `riskmodels_get_return_attribution` returns period totals by default: the compounded gross return and the sum of daily returns for each factor layer and residual. `include_daily: true` returns the daily arrays. `GET /returns-decomposition` is unchanged.
- The macro factor routes and tools return 18 factors by default, 10 macro and 8 style. The descriptions now say so.
- ETF holdings: the documentation states that dollar amounts for State Street funds and QQQ are currently percentages of the fund. (Weights: see 2026-12-22.)

## 2026-12-20 — Full ticker list with names and sectors needs a key

- `GET /tickers?include_metadata=true` for the whole universe needs an API key or a signed-in session and returns 401 without one. It is still free. `search`, `mag7=true` (with or without metadata), `array=teo` and the plain symbol list still need no key.
- CLI: `riskmodels tickers` sends the configured key. Version 3.1.1 and earlier do not, so `riskmodels tickers --metadata` returns 401 there unless used with `--search`, `--mag7` or `--array teo`.

## 2026-12-19 — Recommended hedge with side and dollars

- MCP `riskmodels_decompose` with `dollars` (SDK `hedgePosition`) adds `normalized.recommended_hedge`: the ETF legs at the recommended level, each with `side` (short or long) and positive `dollars`. The existing `hedge_notional` amounts are unchanged; they are the L3 legs and use positive for dollars to short, the opposite sign to `hedge_ratio`.
- `plain_english` states that hedge in words. Without `dollars` it lists each layer's share of return variance and calls the residual the part these ETFs do not explain.

## 2026-12-19 — Product updates to account holders

- The privacy policy states that account holders may receive occasional product updates, each with an unsubscribe link.
- `/email-preferences` unsubscribes any account, including accounts that never used the API, and supports one-click unsubscribe from mail clients.

## 2026-12-19 — Comparison shows one-year and 23-day volatility

- `POST /batch/analyze` `full_metrics` (and MCP `riskmodels_compare`) adds `vol_252d_ann`, annualized volatility over the trailing 252 trading days, and `vol_23d`. `volatility` is unchanged and equals `vol_23d`; it was returned without its window beside one-year risk shares.
- The `riskmodels_compare` description states both windows and what a small negative sector or subsector share means.

## 2026-12-19 — Creating an account from a connector

- The connector sign-in page (`/oauth/authorize`) has a "Create an account" button and states the $20 credit. It showed an email and password form, with account creation behind a small "Use Google, GitHub, or an email link instead" link.
- `/get-key` describes account creation, not API keys, when a connector sent the user there. After sign-in the user returns to approve the connection, as before.

## 2026-12-19 — Smaller MCP responses; no performance figures in the residual signal note

- MCP `riskmodels_get_returns` returns the date, daily return and closing price by default. `include_hedge_ratios: true` adds the daily hedge ratios, explained-risk shares and combined factor returns it used to return. One year of a stock was about 210,000 characters, more than MCP clients display.
- MCP `riskmodels_get_fund` summarizes the snapshot's daily portfolio series (date range and row count). `include_daily: true` returns the rows.
- Both responses name what was left out and how to request it. The REST responses of `GET /ticker-returns` and `GET /funds/snapshot/{bw_fund_id}` are unchanged.
- `capacity_note` on the residual signal endpoints no longer quotes Sharpe ratios; the capacity limit and the "not a standalone strategy" statement stay. The API reference, docs and SDK docstrings match.

## 2026-12-10 — Fund NAV history served again (RMAPI-50)

- `GET /api/funds/snapshot/{bw_fund_id}` returns `nav_history` (trailing 12 months of month-end NAV) for funds with a NAV store. It had been `null` for every fund: the NAV store's dates are ISO strings, and the reader decoded only numeric dates. `GET /api/funds/{bw_fund_id}/nav` returned 404 for the same reason and now returns the series.
- The snapshot adds `data_quality_flags`, an array that is empty when every block loaded. `nav_history_undecodable` marks a fund whose NAV store exists but whose dates cannot be read; `/nav` returns 500 with `code: NAV_HISTORY_UNDECODABLE` in that case, not 404.
- Python SDK: the fund snapshot's `teo` decoder parses ISO-string dates explicitly and raises on a value that is not a date.

## 2026-12-07 — One sector label set (ERM3-41)

- `GET /tickers?include_metadata=true`: `sector_etf` / `subsector_etf` now come from the `symbols` registry, the BW taxonomy labels the model's L2 / L3 hedges and `GET /peers` use. They came from the security master's SIC crosswalk, which disagreed with the registry on 243 live names when measured on 2026-10-27 (e.g. DIS XLY → XLC, V and MA XLI → XLF, KLAC XLV → XLK). `subsector_etf` is a bare ticker (`"SMH"`), no longer a JSON list in a string (`"[\"SMH\"]"`); `name` prefers the registry name.
- Python SDK: `get_ticker_metadata()` and `PeerGroupProxy` read `symbols` plus the latest `market_cap` from `security_history_latest` instead of the legacy `ticker_metadata` table (frozen since 2026-01), so peer cohorts match the model's hedges. `columns` accepts `ticker, symbol, company_name, market_cap, sector_etf, subsector_etf` (or `*`).

## 2026-11-24 — Attribution history of reported books (funds, 13F filers)

- `GET /api/funds/{bw_fund_id}/attribution-history` and `GET /api/13f/filers/{bw_filer_id}/attribution-history` ($0.02 each, same tier as `/portfolio`): daily market, sector, subsector and residual returns of the subject's reported books, weights changing at each report date. The body states `history_kind: "actual"`, `time_basis: "period_of_report"` and `frequency: "daily"`.
- The series starts at `first_reliable_date`, the first session whose book has at least 50% of its weight covered; after it, sessions below 10% coverage carry null legs until coverage is back to 50% (`first_reliable_rule`, `n_gap_periods`). Each session carries `coverage`; filer sessions also carry `book_report_date`.
- SDK: `get_fund_attribution_history`, `get_filer_attribution_history`. MCP: `riskmodels_get_fund` and `riskmodels_get_filer` accept `include: ["attribution_history"]`.

## 2026-11-23 — Event Ledger subscriber access

- `/security-master-feed/latest.json` now serves a dated public sample: up to five verified events, each at least seven days old, marked `sample: true`.
- Approved subscribers read the current ledger at `/security-master-feed/private/feed.xml` and `/security-master-feed/private/latest.json` with a personal, revocable feed address created at `/security-master-feed/access`.
- The sign-up form asks for name, firm or affiliation, role and intended use. A person reviews each request after the address is confirmed. Editions go to approved subscribers.
- Daily Event Ledger emails link to the feed-address page. Event IDs, revision handling, filing citations and publication filters are unchanged.

## 2026-11-23 — Event Ledger RSS

- Public Event Ledger presentation export at `/security-master-feed/latest.json`, using the daily edition's existing publication gate, corrections and withdrawal handling, and output scans. RM_ORG reads it for `/events` and `/events/feed.xml`.
- Daily Event Ledger emails include the RSS subscription link in HTML and plain text. Attached event data, recipient selection and delivery controls are unchanged.

## 2026-11-22 — Python SDK 0.5.1

- `riskmodels-py` 0.5.1 ships the SDK changes merged since 0.5.0 (2026-10-08). Fund zarr stores open from consolidated metadata first, falling back to per-array metadata (#525), so the SDK keeps working when Funds_DAG publishes stores as chunks plus `.zmetadata` only (FDAG-115). Also: `get_alpha` (#531); point-in-time `fund_holdings(as_of=..., time_basis=...)` (#515); held-date ticker identity (#516, ERM3-73); portfolio-exposure additions (#419, #475); industry 160 taxonomy row (#501). New parameters are optional; existing calls are unchanged.

## 2026-11-21 — Sign-in, first key and agent provisioning

- `/get-key` issues the first API key on the first signed-in load and shows it once with a `curl` example; no Generate click. One call, `POST /api/get-key/bootstrap`, creates the account with the $20 starter credit, writes first-touch attribution and issues the key. A reload or a second tab does not create a second key. `GET /api/account` no longer creates the account.
- `POST /api/auth/provision` no longer creates a pre-confirmed auth user under the caller's `contact_email`. The account is created under an internal address; `contact_email` is an unverified contact that is emailed a confirmation link (`/api/auth/provision/claim`). The key works at once at free-tier limits (100 requests/day, 10/minute); confirming moves the account to 60 requests/minute with no daily cap. Response shape changed: `account.status` is `active` (was `pending_payment`), with new `account.tier`, `account.contact_email_status`, `account.limits` and `claim`. `agent_id` must now match `[A-Za-z0-9._:-]{3,100}`.
- `POST /api/auth/provision` and `POST /api/auth/provision-free` share one limit of 3 accounts per IP per 24 hours. With an unknown client IP or an unavailable rate limiter a smaller shared limit applies; before, such requests were not limited. New `429` and `503` responses carry `Retry-After`.
- 401 responses without credentials now describe `POST /api/auth/provision` in `_agent` (method, body fields, limits) instead of only naming the URL. OpenAPI, the authentication guide and the Plaid guide described `/auth/provision` as a session-JWT exchange that creates an email login; they now describe what it does.
- Sign-in failures are shown on `/get-key` with the reason and a retry. `next` parameters are accepted only as same-origin paths.
- The card checkout no longer creates an `rm_user_*` key whose value was never shown.
- Key checksum and hash secrets are read in one place (`lib/agent/key-secrets.ts`). Values and behaviour are unchanged; production logs one error per process while the built-in defaults are in use.
- Optional Cloudflare Turnstile on sign-in forms, off unless `NEXT_PUBLIC_TURNSTILE_SITE_KEY` is set.

## 2026-11-08 — Hedge basket: sector and subsector `beta_to_spy` from the cohort store (RMAPI-30)

- `GET /hedge-basket/{ticker}` reported the sector ETF leg's `beta_to_spy` as 0 and left it out of `net_market_beta_after_hedge`. The route read a retired link-beta store that is no longer published. It now reads the sector and subsector link betas from the cohort store (`ds_erm3_cohorts`).
- A beta or hedge ratio that cannot be read is returned as `null` (with the leg's `side` and `market_beta_contribution`), and `net_market_beta_after_hedge` is then `null`. The response adds `data_quality_flags` and `link_betas_as_of`. The `*_unavailable` flags name the missing input. Link betas more than 60 calendar days behind `as_of` are not used. More than 10 trading days behind, they are used and flagged `link_betas_stale`.
- The sector leg carries `beta_to_spy_r2`, the r² of its link regression. Below 0.1 the basket adds `sector_link_beta_weak`; XLE was 0.053 at 2026-10-23.
- Link betas are read at the latest cohort date on or before the basket's `as_of`. Link betas dated after it are never used. When no qualifying date exists, the betas are null and the basket flags `link_betas_unavailable`.
- Level selection no longer decides on a missing value. A level missing a hedge ratio or its marginal ER is not recommended, and the ladder steps down only through levels with complete inputs. This applies everywhere the recommendation is shown. The basket flags `hedge_level_inputs_incomplete`, reports that level's `hedge_gross` as `null`, and reports a haircut as `null` when its raw ER is null.
- When no level has complete inputs (L1 lacks its market hedge ratio), there is no recommendation: `recommended_hedge_level` and `hedge_levels.recommended_level` are `null`. Every `hedge_levels` block (metrics, decompose, batch/analyze, portfolio, hedge-basket) and the metrics hedge block carry `incomplete_levels`. `higher_er_haircut` is `null` when either component ER is missing; it was a partial sum or 0. The per-level hedge gross (`l1_hedge_gross` / `l2_hedge_gross` / `l3_hedge_gross` on metrics and in the stock commentary bundle) is `null` when any hedge ratio that level needs is missing; it was the sum of the ratios present. The `hedge-levels-v1` and `decompose-v1` JSON schemas and the TypeScript SDK's `HedgeLevelsBlock` add `incomplete_levels` and a nullable `recommended_level`. The basket's `link_betas_as_of` is `null` when the link betas were rejected or not needed.
- `POST /batch/analyze` `returns` arrays (`values`, `l1`/`l2`/`l3`, `l3_market_hr`/`l3_sector_hr`/`l3_subsector_hr`) carry `null` on masked or unavailable sessions. They used to write 0, which showed a masked session as a real zero hedge or a zero return.
- `market_factor_etf` other than SPY now returns 400. The basket had labelled SPY hedge ratios with the requested ETF.
- The OpenAPI response schema now matches the response: fields at the top level, `lstar` as a level string.
- Portfolio coverage fields are documented as absolute-weight ratios in OpenAPI and MCP schemas. Snapshot schemas now expose their coverage and quality flags, and the portfolio risk-index time-series schema uses the emitted `*_er` field names.
- Missing cohort selection/drift aggregates and incomplete total-payout inputs remain null with explicit quality flags instead of becoming zero. The silent-default lint now parses TypeScript syntax across risk, portfolio, data-access, API, fundamentals, chat, and route code, with category-and-reason exceptions limited to control values.

## 2026-11-03 — Fund snapshots expose factor ETF identities and risk-window scale

- Fund top holdings add optional `sector_etf` and `subsector_etf` identities from the symbol registry so reports can explain which orthogonal sector sleeves classify each position without inventing per-ETF return attribution.
- Fund variance-share blocks accept additive window metadata (`total_vol_ann`, observation count and start/end dates), allowing full-history and recent risk mixes to share one annualized-volatility scale.

## 2026-10-31 — Gemini CLI extension

- Public extension: `gemini extensions install https://github.com/BlueWaterCorp/riskmodels-gemini --consent`, then `/mcp auth riskmodels`. The extension uses `https://riskmodels.app/api/mcp/openai`. The agent-integration page, `llms.txt`, and `/.well-known/mcp.json` point at that repo.

## 2026-10-30 — Point-in-time fund holdings (RMAPI-29)

- `GET /funds/{bw_fund_id}/holdings` accepts `as_of` with a required `time_basis=report_date|available_date`; `as_of` alone is a 400 (`time_basis_required`) whose body explains both choices, and `time_basis` alone is a 400 (`as_of_required`). Requests without either parameter are unchanged. Report-date mode skips forward-filled months; availability mode selects only filings public by the cutoff. Dated requests return 404 instead of falling forward.
- Full-book responses now echo the selection basis and filing provenance, source-row count when available, model-universe exclusions, and the current-registry ticker basis.
- Python SDK `get_fund_holdings` accepts the same optional parameters.

## 2026-10-29 — MCP `riskmodels_portfolio_exposure`: integer `top_contributors`

- The tool's `top_contributors` input is an integer from 1 to 1000. `1000` lists every name. The string `"all"` is no longer accepted on the tool. `POST /portfolio/exposure` still accepts `"all"`.
## 2026-10-27 — Exposure history feeds resolve tickers by holding date (ERM3-73)

- `POST /portfolio/exposure/history` and `/daily`: a ticker that appears in a reviewed corporate-action event now comes with `ticker_windows` (holding-date ranges, `held_from` inclusive and `held_to` exclusive, each naming the security a holding dated inside it is priced as: `priced_as`, `bw_sym_id`, `status`, `event_ids`). The windows come from the same step as `POST /portfolio/exposure` with `positions_as_of`. The securities they name are delivered too and listed in `window_targets`; billing stays at most the number of distinct tickers submitted. New drop reason `window_target_not_found`; `as_of.ticker_resolution` states the rule. Tickers in no reviewed event are unchanged.
- Dated exposure books retain the prior behavior for tickers resolved on the held date. Only unresolved submitted tickers use the batched current-security fallback, which requires a unique current security and a dated held-date existence proof. Overlapping held-date labels are returned in `held_date_tickers`; transition drops remain in `coverage.dropped`, and original gross dollars remain in `coverage.input_gross_usd`. Retired submitted tickers use outcome `submitted_ticker_retired`.
- Python SDK: `ExposureHistoryPack.exposure` resolves each dated holding through the window covering the book's date, so SPCX held before 2026-04-07 joins the ETF now listed as SPCK rather than SpaceX, and FB held before 2022-06-09 joins Meta. Holdings that resolve to the same security are netted. An undated book is treated as today's book and uses today's registry. Per-date detail adds `transitions` and `dropped_by_event`; new `pack.ticker_windows` and `pack.window_for(ticker, held_on)`.
- MCP `riskmodels_portfolio_exposure` accepts `positions_as_of` and passes it to `POST /portfolio/exposure`.
- Spin-offs stay `unsupported` (left as submitted).

## 2026-10-27 — npm CLI `riskmodels` 3.1.0

- `riskmodels install` registers the MCP server, then runs `npx skills add BlueWaterCorp/riskmodels-plugin` for each detected client (Claude Code, Cursor, Codex, GitHub Copilot). `--no-skills` registers the server only. The five playbooks stay in that git repo; the npm package does not vendor them.

## 2026-10-15 — `/portfolio/exposure`: risk-basis beta, scenario inputs, `top_contributors`, ETF reason codes

- `beta.risk_basis`: the market beta implied by the exposure vector the risk split uses and the ETF covariance, xᵀΣe_SPY / σ²_SPY, in SPY-equivalent dollars (`beta_usd`), as a share of gross, and by layer. The existing fields stay ERM3 L1 betas and are labelled `method: "l1_market_beta"`; the two agree under `hedge_level: "l1"`.
- `scenario_inputs`: every ETF in the covariance, held or used as a hedge leg, with `beta_to_spy` and `annual_vol` over the covariance window. New request flag `include_positions` adds per-name rows: level used, L1 beta, hedge ratios, residual share and residual volatility. No built-in scenarios yet.
- New request field `top_contributors`: length of `risk.residual.top_contributors`, 1 to 1000 or `"all"` (default 15).
- A known ETF that cannot be priced is no longer `symbol_not_found`: dropped as `etf_outside_priced_universe`, and in `coverage.etfs_excluded_from_covariance` (now objects: `ticker`, `reason`, `detail`, `see`) as `etf_outside_priced_universe` or `etf_no_return_history_in_window`, each with `see: /api/data/etf/{ticker}`. Known means the ETF catalog or the ERM3 register, mirrored to `mcp/data/etf_register.json` by `scripts/export_etf_register_json.py`.
- `hedge_added_variance` now warns only for residual shares above 1.02 (was any share above 1). Values are used uncapped as before. The Python SDK port follows.
- Docs: `X-Balance-Remaining` is in billing units of 50,000 per US dollar. The 2026-10-08 entry below said `as_of` reached back to 2006; the earliest supported date is 2011-12-07.

## 2026-10-15 — `@riskmodels/mcp` 2.0.1

- 2.0.0 was published with a local-path SDK dependency and failed to start for every installer; it is deprecated. 2.0.1 depends on the published `@riskmodels/sdk` ^0.1.4 and is otherwise identical.
- `npm publish` now runs `scripts/check-publish-deps.mjs` (prepublishOnly) and refuses to publish while any dependency uses `file:`, `link:` or `workspace:`.

## 2026-10-15 — MCP tool set 2.0 (`@riskmodels/mcp` 2.0.0)

- One tool registry (`registerRiskModelsTools`) for the npm stdio server and both hosted surfaces. npm registers 24 tools; `/api/mcp/sse` and `/api/mcp/openai` register the same 24 plus `riskmodels_render_artifact` (25). Before: npm 39, `/sse` 37, `/openai` 39, hand-copied and drifting.
- Merged tools: `get_metrics` + `riskmodels_get_hedge_levels` → `riskmodels_get_stock_snapshot`; `riskmodels_hedge_position` → `riskmodels_decompose` with `dollars`; `riskmodels_get_lstar` + `riskmodels_batch_lstar` → `riskmodels_get_residual_returns` (1 ticker `GET /lstar`, 2-100 `POST /batch/lstar`); `riskmodels_hedge_portfolio` → `riskmodels_analyze_portfolio` with dollar positions; `riskmodels_portfolio_decompose` + `get_portfolio_risk_snapshot` + `post_snapshot` → `riskmodels_get_portfolio_risk_snapshot` on `POST /snapshot` (the canonical superset, same $1.25); four search tools → `riskmodels_search`; filer, fund and ETF snapshot/holdings pairs → `riskmodels_get_filer`, `riskmodels_get_fund`, `riskmodels_get_etf`; macro and sector ETF returns → `riskmodels_get_factor_returns`.
- `riskmodels_get_peers`, fund tools and factor returns, previously OpenAI-only, are on every surface. Removed: `get_l3_decomposition` (use `riskmodels_get_returns` or `riskmodels_get_return_attribution`; the REST route is unchanged), `riskmodels_call_endpoint`, the catalog tools (`riskmodels_list_endpoints`, `riskmodels_get_capability`, `riskmodels_get_schema`, `riskmodels_get_openapi_spec`; the catalog stays as MCP resources) and `riskmodels_whitepaper_example` (the prompt and resources stay).
- Descriptions follow one shape (when to use, what to use instead, returns, freshness, price). Price text fixes: benchmark fit is $0.02 (was stated $0.005); residual returns state the per-extra-year charge.
- One server-instructions text and first prompt for every surface. Migration table: `mcp/README.md` and `/docs/agent-integration`.

## 2026-10-12 — Exposure history feeds follow the served-history start

- `POST /portfolio/exposure/history` and `/history/daily` served every column from 2006, contrary to the served-history policy (`lib/dal/served-history.ts`). They now read from 2010-12-08 and withhold each column before its own start: hedge ratios and `l1_mkt_beta` 2010-12-08, explained-risk / residual shares and `stock_var` 2011-12-07, `lstar_level` 2013-01-01 (`maskBeforeServedStart`). Default `start` is 2010-12-08 (was 2006-01-01 on the daily feed).
- Responses add `history_available_from` (first date per column) and `warnings` (`before_served_history`, one per later start date) when the requested `start` is earlier. The cache key includes the floors, so files written with pre-floor rows are not reused.
- Docs, OpenAPI, capabilities, llms.txt, pricing copy and the SDK docstrings state these dates instead of "since 2006".

## 2026-10-08 — Daily exposure history

- New `POST /portfolio/exposure/history/daily`: every trading day for up to 1000 names, read straight from the ERM3 stores (no extra stored data), delivered as one Parquet file per year plus the month-end ETF covariance. Full history for 1000 names: ~18 s to read, ~51 s to write.
- `readDailyExposureHistory` reads each symbol chunk once per variable into typed arrays, 16 at a time (76 s → 7 s for 25 names), instead of one object per cell.
- SDK: `client.exposure_history(tickers, frequency="daily")` downloads and combines the yearly files; each day uses the latest covariance month-end on or before it.
- Priced at $2.50 up to 25 names delivered, $10.00 above (2x the month-end feed).

## 2026-10-08 — Python SDK 0.5.0

- `riskmodels-py` 0.5.0 on PyPI adds `client.exposure_history(tickers)` and `ExposureHistoryPack.exposure(holdings)`: download the month-end model history for a list of names and join it with dated holdings locally (holdings never leave the client).

## 2026-10-08 — Exposure history files move to a private bucket

- Fix: `POST /portfolio/exposure/history` returned 500 on every live request because it uploaded Parquet to the public `reports` bucket, which accepts only PDF/PNG. Feed files now go to a private storage bucket and are served only via 1-hour signed URLs.

## 2026-10-08 — Large history reads no longer try to cache themselves

- `setCache` skips values over `CACHE_MAX_VALUE_BYTES` (default 5 MB) and values that cannot be serialized, instead of handing them to Upstash to reject.
- History slices over 50,000 rows skip the cache write and lookup. A 300-name full daily history (14.3M rows) used to crash with "Invalid array length" after failed Redis writes; it now completes in 52 s. 25 names: 20 s → 10 s.

## 2026-10-08 — Exposure history as a model data feed

- New `POST /portfolio/exposure/history`: send tickers only (no values) and receive signed URLs to two Parquet files — each name's month-end ERM3 history (hedge ratios at L1/L2/L3, explained-risk and residual shares, `stock_var`, `lstar_level`, `l1_mkt_beta`) and the ETF covariance at each month-end. Holdings never leave the client.
- Python SDK: `client.exposure_history(tickers)` downloads the feed; `pack.exposure(holdings_by_date)` joins it with dated holdings locally and returns the same quantities as `/portfolio/exposure` at each month-end (L* default). The port is pinned to the TypeScript by a shared parity fixture.
- Priced per call by names delivered: $1.25 up to 25, $5.00 above 25.
- Served from a precomputed month-end panel, because the daily stores are chunked by full history. The endpoint returns 503 until the panel is published.
- Derived data only; a test asserts no raw price, market cap or return column can be delivered. Design and licensing: `docs/EXPOSURE_HISTORY_FEED.md`.

## 2026-10-08 — `/portfolio/exposure` priced by book size

- $0.25 per call up to 25 names, $1.00 above 25. Latest and `as_of` cost the same. Billing code `portfolio_exposure_v2`.
- The tier counts names actually modelled (stocks plus ETFs held): the up-front balance check uses names submitted, and the charge drops to the lower tier if enough names fail to resolve.
- New pricing option `size_tiers` for per-request capabilities; `/api/pricing` and `/api/estimate` report it, and `/api/estimate` now knows `portfolio-exposure`.

## 2026-10-08 — `/portfolio/exposure`: `as_of` history, L1 fallback, Zarr fill-in fix

- New `as_of` (YYYY-MM-DD; earliest supported date 2011-12-07, corrected 2026-10-15 from "2006-01-01"): the same output at a past model date, read from Zarr. Each name uses its newest row on or before `as_of`; the ETF covariance ends on the resulting snapshot date. Same price as a latest call. Names with no model data on that date (e.g. not yet listed) are dropped as `no_data_at_as_of`.
- L1 beta at past dates is `-l1_mkt_hr`. At L1 the only factor is SPY, so the hedge ratio is exactly `-beta`: verified against `ds_erm3_betas` at 2012-06-29, 2020-03-31, 2024-12-31 and 2026-09-30 (311 of 311 name-dates exact).
- No L* fallback: names without an L*, or whose L* level lacks data, are excluded from hedges and risk and listed in `coverage.excluded_from_lstar`. Every level uses the same estimation window, so such names have no L1 either (all 350 on 2026-10-07). A name whose model row is entirely empty is dropped as `insufficient_history`: ERM3 needs at least 126 trading days within its 252-day window. The spec documents this.
- Fix: the Zarr fill-in for empty L2/L3 sector and subsector legs and missing `lstar_level` never ran, because it requested `l1_mkt_beta`, which Zarr does not serve, so the whole read returned nothing. It now requests only Zarr keys and derives the L1 beta.

## 2026-10-08 — `/portfolio/exposure` hedges each name at its L* level by default

- New `hedge_level` parameter, default `"lstar"`: each name is hedged and its residual measured at its own L* level (`lstar_level`, 1–3). L* stops above a layer that adds no explanatory value, which is where negative incremental explained-risk shares come from. `"l1"`, `"l2"` and `"l3"` force one level for every name.
- `hedges` now carries `lstar` alongside `l1`/`l2`/`l3`, with `names_by_level`. Names with no usable L* fall back to the deepest level with complete data and are listed in `coverage.lstar_fallback`.
- On a 30-name sample of a real long/short book, L* needed 12 ETF legs and $1.99M of hedge trades against 28 legs and $3.18M at L3, for the same total risk.

## 2026-10-08 — `POST /portfolio/exposure`: long/short book exposure and L3 risk

- New endpoint for signed books: up to 1000 positions as dollar values (short < 0), netted by security and never normalised. The other portfolio endpoints take positive weights; this one takes signed dollar values so a long/short book can be sent as held.
- Returns L1 beta-dollars by sector, the ETF hedge trades at L1/L2/L3 (stock hedge, the book's own ETF holdings, and the total neutralising trade, reported separately), and an L3 risk split. Systematic risk uses the book's raw-ETF exposure with one aligned 252-day ETF covariance ending on the model date; residual risk is a labelled diagonal approximation. ETFs held in the book count as exposure to themselves.
- Every name is read at one model date (stale names are dropped and listed); missing L2/L3 hedge legs are filled from Zarr at that date. Coverage is reported per calculation against submitted gross.
- Priced per successful call (replaced the same day by size-based pricing, above); a book with no modelled names returns 422 and is not charged.
- Hedges go no deeper than L3. Size and value exposure is not modelled as a separate layer and stays in the residual.
- `SUPABASE_TABLES.md`: `stock_var` is the total 252-day daily variance, not stock-specific variance.

## 2026-10-08 — Correlation residual returns had the hedge sign reversed

- `GET /metrics/{ticker}/correlation` and `POST /correlation` with `return_type` `l1`, `l2` or `l3_residual` built the residual as `r - hr·r_etf`. An ERM3 hedge ratio is the ETF position per $1 long stock (`l1_mkt_hr ≈ -beta`), so that added the market back instead of removing it; NVDA's "L1 residual" variance came out about 3.7× its gross variance. The residual is now `r + Σ hr·r_etf`, matching the raw-ETF-returns pairing in the ETF factor returns docs. `gross` correlations were unaffected.

## 2026-10-08 — Batch: ETFs report an error, failed lookups are free

- `POST /batch/analyze` reports ETFs (including SPY and the sector / subsector hedge instruments) as `status: "error"` with `error_code: "no_risk_metrics"` when `full_metrics` or `hedge_ratios` are requested. They used to return `success` with every metric null.
- Each failed ticker carries an `error_code`: `symbol_not_found`, `no_risk_metrics` or `internal_error`.
- Batch billing counts only tickers that return data. A batch where every ticker fails costs nothing; the $0.03 minimum applies only when something was served. The billing middleware gains `context.setBillableItemCount()` for any per-item route.
- Docs: the `/decompose` `hedge` map is the layer `hr` itself (negative = short the ETF), not its negative; the OpenAPI spec and SEMANTIC_ALIASES.md now match the code and `docs/api.mdx`.
- Docs: incremental explained-risk shares (`l3_sec_er`, `l3_sub_er`) can be slightly negative; the residual is 1 minus the systematic shares, so the four still sum to 1.

## 2026-10-08 — Email links, top-up URL and batch pricing text

- Email links to docs, quickstart, key and usage pages always use riskmodels.app. They were built from `NEXT_PUBLIC_APP_URL`, which is riskmodels.net in production, so `/api-docs` and `/quickstart` returned 404.
- Account settings and support links in emails point at riskmodels.net, where those pages live. The low-balance email's default top-up link moves from `/settings/billing`, which exists on neither host, to `/get-key`.
- The 402 `top_up_url` / `X-Top-Up-URL` and the low-balance top-up link use riskmodels.app.
- The key-issued email names the `X-API-Cost-USD` header instead of a `_cost_usd` body field that responses never carried, and links `/openapi.json` and `/api/health` in place of `/schemas` and `/status`, which returned 404.
- `POST /batch/analyze` description now matches its `x-pricing`: $0.015/position, minimum $0.03/call.

## 2026-10-07 — Explicit PIT-lagged debt-cost proxy

- `GET /api/fundamentals/{ticker}` keeps strict reported-data `cost_of_debt` and `wacc` unchanged, and adds separately labeled `cost_of_debt_imputed` / `wacc_imputed` fields when trusted SEC debt is positive but reported interest expense cannot form a strict debt cost.
- The proxy adds the period-end point-in-time 10-year Treasury rate to a monthly `HQMCB10YR - GS10` spread. Treasury HQM covers the A/AA/AAA high-quality market; it is not issuer-specific. Provenance includes both inputs and the lagged reference month; month M becomes eligible on day 10 of M+1.
- The latest-period ERP × Treasury-tenor sensitivity grid now carries parallel `wacc_imputed` cells while preserving strict `wacc`. Public docs, MCP discovery, plugin guidance, and SDK handling distinguish the two paths.

## 2026-10-05 — Linked brokerage book on the RiskModels MCP

- `riskmodels_get_my_positions` reads the caller's synced book from riskmodels.net `GET /api/positions` (Alpaca Connect, Connect Trade, or Plaid) with the same API key the MCP session already holds.
- The payload includes `for_analysis` and `for_hedge` for `riskmodels_analyze_portfolio` and `riskmodels_hedge_portfolio`. The tool does not place orders.
- `/docs/alpaca` now treats one RiskModels server as the analysis path. Alpaca's own MCP remains optional order entry.

## 2026-09-14 — RMGraph cumulative stock return paths deployed

- Add `cumulative_return_paths@v1` using existing daily returns-decomposition data, with original RMGraph PNG/SVG exports and numerical JSON.
- Use a common first-close zero baseline; compound gross, combined-factor and residual daily series separately. Reject missing or misaligned observations. Date cutoffs refer to observed returns, not historical knowledge-time availability.
- Preserve existing artifact identities and reuse dated cached bytes. Production JSON, 300-DPI PNG and vector SVG passed for NVIDIA 3m/1y with exact zero starts and repeatable bytes; the stock capability is verified. ChatGPT display and the additional recording remain host checks.

## Pending — Original chart component for MCP hosts

- Link the hosted render tool to a self-contained MCP Apps component that displays original PNG content with its data date and receipt. Native image and text response shapes remain available to clients without UI support.
- The component uses no external network requests, storage or chart library, and clears prior images for errors and cancelled requests. ChatGPT compatibility uses its full tool-result envelope.
- A sandboxed browser check passed with the real production image at 600px chat width. Actual ChatGPT display and video capture remain release checks; the successful native image transport alone does not prove inline host display.

## 2026-09-13 — Signed RMGraph stock comparison deployed

- Serve `risk_comparison@v1` for explicit lists of 1–12 stocks using the existing decomposition loader, common-date alignment and artifact store.
- Preserve signed factor contributions and pass date-alignment or exclusion notes to the RMGraph layout. Comparison cache identities distinguish stock order and disclosure context; existing watchlist artifacts retain their identities.
- JSON, 300-DPI PNG and vector SVG passed production qualification for NVDA/MSFT/AAPL at 2026-09-11. All 12 source values, including three negatives, are preserved; repeated PNG bytes and receipt are stable. The stock capability is now verified.

## 2026-09-13 — Display artifact PNGs directly in MCP hosts

- Hosted `riskmodels_render_artifact` now returns PNG bytes as MCP image content, with the resolved data date, source, parameters and receipt in accompanying text.
- PNG bytes are no longer duplicated as base64 inside the text payload. Consumers should read the image content block. JSON, SVG and Plotly figure responses retain their existing shape; REST rendering is unchanged.
- Invalid PNG payloads return an explicit tool error. This delivery change does not migrate legacy chart renderers to RMGraph or establish a host recording.

## 2026-09-12 — Cumulative charts start at an actual close

- Fund daily/monthly charts emit the first observed close once at zero; later intervals compound over the same window as the layered contributions and waterfall.
- Cumulative artifacts validate unique ascending dates, finite observations and a common zero baseline, including maximum history. Invalid inputs return an explicit error.
- Corrected artifacts use a separate cache/receipt identity. Existing issued bytes are preserved. Filer images are regenerated from full numerical artifacts; image-only history remains unavailable until numerical data is published.
- Coordinated Cloud Run renderer release required; this change does not qualify fund/filer portfolio histories or alter the underlying data stores.


## 2026-09-09 — Canonical LSTAR and level-specific hedge dispatch

- Preserve omitted thresholds in single and batch LSTAR requests so the engine’s materialized
  selection is used. Explicit threshold overrides retain legacy marginal-ER behavior.
- Propagate materialized LSTAR to metrics, batch analysis, decomposition, portfolio, commentary,
  and hedge-basket recommendations. Keep the user-segment economic recommendation separate.
- Build hedge-basket legs from the final recommended level, including its own SPY hedge ratio;
  an L1/L2 recommendation no longer returns the L3 hedge vector.
- Regression coverage checks L1/L2/L3 SPY and finer legs, canonical/custom-threshold dispatch,
  missing recommendations, and economic downgrades.


All notable changes to the RiskModels API surface and public assets.


## [Unreleased]

### Changed

- **OpenBB `rm_model_scaffold` fileSelector** — `multi_file_viewer` widgets require a params entry with `roles: ["fileSelector"]`. Tearsheet already had it; Model Scaffold (Excel) did not, so Connect Backend failed validation. Same contract as `rm_tearsheet`: hidden `file` param + `widgets/model-scaffold-options`.

- **`/get-key` one-time reveal sits next to Generate** — the full secret used to render above Add credits, so clicking Generate at the bottom only showed the 16-character prefix list. The green copy box now appears in the Generate card and scrolls into view. The list is labeled as a prefix.

- **OpenBB Workspace CORS** — Adapter at `/openbb` echoes `https://pro.openbb.co`, `https://pro.openbb.dev`, and `http://localhost:1420` (trailing slashes and nested `*.openbb.co` hosts included). OPTIONS preflight is answered in middleware so it never waits on a cookie session. Widget routes also accept `?api_key=` in addition to `X-API-KEY` / `Authorization`.

- **Price book 2026-08-14** — Catalogue reprice (not a flat multiplier). Lookups $0.005; ticker-returns **$0.02 + $0.01/extra year**; `batch-lstar` **$0.015/position** (restores the advertised 25% discount vs `GET /lstar`); decision products (`lstar`, `residual-signal`) held at $0.02. Institutional licenses: Desk $50k / Firm $150k / Production $250k per year. Existing keys that recorded a paid call before 14 Aug 2026 keep prior rates through **31 Dec 2026**. Source: `lib/agent/capabilities.ts`; public page `/pricing`. Brief: `Futures/docs/PRICING_REPRICE_BRIEF.md`.

### Added

- **`GET /api/artifacts/as-of?slug=&subject_id=`** — Lists the pre-rendered vintages for one artifact subject: each date, the formats stored under it, and the object URI per format. render-svc error text had pointed callers at this path while nothing served it. Authenticated, free. 404 says whether the slug is unbuilt or the subject is unknown. Registered as capability `artifact-as-of`, so `riskmodels_list_endpoints` advertises it and `riskmodels_call_endpoint` may dispatch it. `GET /api/artifacts/capability` now carries a `discovery` block naming both routes and a per-pair `as_of_latest` (`loader` | `newest_prerendered` | `unsupported`).
- **Cohort artifacts accept `as_of=latest`** — `riskmodels_render_artifact` on a `BW-COHORT-*` subject resolves `latest` to the newest pre-rendered vintage (newest date holding the requested format). Previously a 400. Still 400 when the subject has no vintage at all; filers keep the explicit-date contract.

- **`GET /api/industry-panel?by=fact`** — Dual-shape reader for ERM3 `ds_erm3_industry_*` rekeyed `level` → `fact` (ERM3 #158; `panel_keying=fact`, 52 facts). Default `by=level` keeps one row per `(industry_code, level)` (n-weighted mean, law-of-total-variance, `n_facts`). `by=fact` emits per-fact cells. Multi-fact cells are historical (last L3 day `2021-06-22`, industry `4850` = IAI+IYG); latest teo is `n_facts=1` everywhere. `by=fact` is 409 only on a leftover level-keyed vintage.

- **Licensed (institutional) API keys** — `agent_accounts.billing_mode=licensed` skips prepaid 402/deduct; usage is `billing_events` telemetry with `metadata.list_price_usd`, `tickers`, and `key_id`. Response headers `X-Billing-Mode` and `X-License-Tier`. Admin monitor: BWMACRO `/admin/licensed-usage`. DDL: `BWMACRO/supabase/migrations/20260816010000_agent_accounts_licensed_billing.sql`.

- **J.21 first-touch attribution at sign-in** — `POST /api/agent-accounts/attribution` writes `gclid` / UTM / `channel` onto `agent_accounts.signup_attribution` when the user authenticates, not only at key mint. A $0 account row is created only when a paid marker is present or `/get-key` asks; starter credits are not granted on that insert. Stripe checkout start and card-added timestamps stamp the same jsonb.

- **MCP `instructions` + loaded first prompts** — After OAuth connect, Claude/Smithery were listing catalog tools and never calling priced data routes. Initialize now carries server `instructions`; paste-prompts name `riskmodels_compare` / `GET /api/metrics/AAPL`. SSOT: `lib/mcp/activation.ts`.
- **`GET /api/stocks/{ticker}/commentary-bundle`** — One pull for stock-commentary evidence: latest metrics + `hedge_levels`, trailing return-record summary (sums of daily gross/factor/residual + drawdown), cohort standing, peer variance shares, and residual leadership for the name. Replaces the consumer's multi-endpoint fan-out under the 60/min ceiling. Thin cohorts / short windows null the affected piece and list a reason in `refusals` (200, not 422 for the whole bundle). Billed under `cohorts`. OpenAPI path documented; contract tests cover the return-record summary rules.
- **`POST /api/chat` — `get_stock_commentary_bundle` tool** — Single-name risk notes call the commentary-bundle once (capability `cohorts`) instead of fanning `get_risk_metrics` + `get_ticker_returns` + `get_rankings`. Two or more names stay on `compare_tickers`. System-prompt Performance examples no longer tell the model to emit one `get_risk_metrics` per compared ticker.

- **`GET /api/cohorts/residual-leadership`** — Rank members of a peer cohort by cumulative L3 residual (stock-specific) return over a window (`?cohort=SMH&window=252d&level=subsector`). One `fetchBatchHistory` panel read replaces the consumer's per-member `/returns-decomposition` fan-out. Window dates come from the cohort ETF's own calendar (not the intersection of members); short-history names are dropped and counted in `n_short_history`. Values are **sums** of daily `l3_rr`, not compounded paths. Response always carries `dispersion.{best,worst,median,sd}` plus `n_ranked` / `n_members` — S10 refuses without them. Thin cohorts and windows under ~200 observations → **422**; unknown cohort → **404**. Billed under existing `cohorts` capability. Handoff: `docs/HANDOFF_COHORT_RESIDUAL_LEADERSHIP.md`.

- **`POST /api/chat` — workspace command-bus producer (G.36)** — Optional body flag `workspace_tools: true` offers two agent tools, `set_subject` and `set_window`, whose schemas are **generated** from `lib/chat/workspace-action-contract.mirror.json` — an explicit, versioned mirror of Risk_Models's `action-bus.ts` vocabulary (canonical: `riskmodels_net/src/lib/workspace/workspace-action-contract.json`; drift fails `workspace-action-contract-drift.yml`, the AGENTS_CROSS_REPO §1–3 mechanism reversed). Each successful call is emitted as a **new, distinct SSE frame** `event: action` carrying the typed `WorkspaceAction`; existing frames are unchanged and non-workspace consumers ignore the unknown type. Streaming-only by design (the frame is the sole delivery channel — the blocking JSON path never offers the tools), free of billing (`capabilityId: null` — no data fetch), and fail-closed downstream: the `.net` workspace client validates every action (`dispatchWorkspaceAction`) and surfaces typed refusals (`unknown_subject`, `invalid_window`, …) in the thread. Until Risk_Models Phase R (roster) lands, the client's known-subject set is a singleton, so `set_subject` can only confirm the subject already on screen.

- **Cohort statistics — `GET /api/cohorts`, `GET /api/cohorts/series`, `GET /api/cohorts/roster`** (ERM3 H.146) — First surface over `ds_erm3_cohorts`, ERM3's first artifact published at *cohort* level rather than per-stock: cross-sectional residual statistics at (teo × cohort) for the market and the 11 GICS sectors, over a 2000-01-03 → present panel. Variables: `residual_mean`, `residual_mean_cw`, `residual_sd`, `residual_skew`, `residual_p10`/`p90`, `mean_pairwise_corr`, `n_names`, `n_effective`, `weight_top1`, `membership_churn`, `linked_beta` (+`_se`/`_r2`/`_roll63`), `cohort_factor_return`, `cohort_residual_return`, `cohort_ER`, `factor_source`, and the per-day backing instrument via `include_proxy_source=true`. Cross-section $0.02/call, series $0.03/call; the roster discovery endpoint is free.

  **Why it matters: ERM3 residuals are not zero-mean.** The regressions are fitted *without an intercept*, deliberately, so each stock's residual retains its alpha — which leaves the cross-sectional mean non-zero, and until now no consumer could see it. `residual_mean` is that quantity: subtract it at the level your residual is defined against before building any relative-ranking signal. The contract text is read from the store's own `attrs.no_intercept_contract` and returned in every response's `disclosures` block, so it cannot drift from the data it describes. Drift figures are meaningless without their window — the sign is not stable across the sample — so no headline number is quoted anywhere in the surface.

  `residual_sd` exposes cross-sectional dispersion (how much selection opportunity a cohort holds) for the first time. It is documented throughout as a conditioning/allocation input, **not** an alpha source, and is always paired with `mean_pairwise_corr`. Thin cohorts are filterable via `min_names`, and `n_effective` (inverse-Herfindahl breadth) is recommended over `n_names` for breadth — the gap is large in practice.

  **Identity:** cohorts are addressed by ticker. The store's `cohort` coordinate is a `bw_sym_id` and stays internal — all twelve public cohort ids fall in the licensed-identifier-derived tail of that namespace, which `lib/dal/sym-id-scrub.ts` exists to keep out of responses (H.24). **IP boundary:** public scope is SPY + the 11 GICS sector SPDRs, derived from `ETF_FACTOR_REGISTRY` so the two surfaces cannot drift. The subsector cohort slate is proprietary; a request for one is rejected identically to a nonexistent ticker, so the roster cannot be enumerated by probing.
- **`POST /api/cohorts/pnl-decomposition` — selection vs drift** — Splits a book's realized residual return into **selection** (what it earned by holding names that beat their cohort's average residual) and **drift** (what it earned purely from net exposure to that average, which accrues on net weight regardless of any selection skill). $0.05/call.

  The split is an identity, not a fitted attribution: `R_t = Σ_i w_i·(ε_i,t − μ_c(i),t) + Σ_c W_c·μ_c,t`, so the two components sum to the total exactly — verified against an independently computed `Σ w·ε` to 10 decimal places. It answers *"was I paid for stock-picking, or for being net long the average stock?"*, a question that is only answerable because ERM3 fits without an intercept and the cohort store now exposes the non-zero mean. `level=sector` (default) demeans each name's sector-level residual against its sector cohort; `level=market` uses market-level residuals. Weights are treated as constant over the window and are **not** normalized — rescaling them would change the drift term. Positions that cannot be resolved or mapped to an addressable cohort are dropped and named in `coverage.dropped`, never silently omitted.
- **`/cohorts` on riskmodels.app — Dispersion & Opportunity** — Cross-section of residual dispersion by cohort with `mean_pairwise_corr` and `n_effective` always beside it (dispersion conflates idiosyncratic vol with cross-correlation, and effective breadth diverges sharply from headcount — the market cohort carries 2,776 names but ~81 of effective breadth). Thin cohorts are visually de-emphasised. History panel over 3y / 10y / full panel shades spans where the cohort factor ran on a substitute instrument, and a second panel accumulates each cohort's mean residual — the realized return of net exposure alone, i.e. the drift half of the decomposition above. Realized history only; no forecasts or recommendations anywhere on the surface.
- **Python SDK — `cohorts` module** — `fetch_cohort_series()` / `fetch_cohort_cross_section()` / `fetch_cohort_roster()`, plus `demean()`, which joins the cohort store to a user frame and subtracts `residual_mean` at a chosen level, and `decompose_selection_vs_drift()`. `demean()` exists so five consumers do not write five subtly different demeaning implementations; it leaves the subtracted quantity in a `cohort_residual_mean` column so the correction stays auditable, and returns null rather than an uncorrected value on days with no usable cohort mean.
- **MCP tools `riskmodels_get_cohorts` and `riskmodels_decompose_selection_vs_drift`** — cross-section or series (`series=true`) and the book decomposition, each carrying the demeaning, dispersion, and not-advice guidance in its description.
- **OpenAPI: nine previously-undocumented endpoints** — `POST /v4/decompose` (named-block decomposition), `GET /hedge-basket/{ticker}`, `GET /batch/latest-metrics`, `GET /metrics/{ticker}/snapshot.png` and `GET /snapshot/{entity_kind}` (both return image/PDF bytes, not JSON), `GET /funds/search`, and the OAuth trio `POST /oauth/register` · `POST /oauth/token` · `POST /oauth/revoke`. All existed and were callable; none appeared in the spec. Documented with real `x-pricing` from `lib/agent/capabilities.ts` and correct response content types.
- **Schemas** — `OAuthClientRegistrationRequest` / `OAuthClientRegistrationResponse` / `OAuth2RevokeRequest`; `OAuth2TokenRequest` / `OAuth2TokenResponse` / `OAuth2Error` rewritten for the grants that exist.
- **Per-IP rate limits on the unbilled public surface** — `GET /api/funds/search` and `GET /api/13f/filers/search` now enforce 60 req/min per IP (`FUND_SEARCH_IP_RPM`, `FILER_SEARCH_IP_RPM`) and cap `limit` at 100 rows (was 500, unthrottled). `publicRateLimitResponse` option selects a real `429` (default) vs the Shields.io 200-with-badge payload.
- **`GET /api/13f/filers/{bw_filer_id}/holdings` — filing identity** — The response root now identifies *which SEC submission* the returned panel came from, alongside the existing bi-temporal stamps: **`accession_number`** (EDGAR accession of the surviving submission for the selected quarter), **`filing_type`** (the SEC **form type** — `13F-HR` original, `13F-HR/A` amendment, `13F-NT` notice — deliberately *not* named `report_type`, which reads as the report quarter), and **`amendment_type`** (cover-page semantics: `ORIGINAL` / `RESTATEMENT` / `NEW_HOLDINGS` / `UNKNOWN`). Panel-level, not per holding row — one accession state per selected quarter — and under `as_of` they describe the *selected* accession, so knowledge-mode selection is unchanged. Reader precedence: schema-v2 `ds_ph.zarr` teo-axis coords first, then a keyed lookup in the sibling `ds_filing_vintages.zarr` for the two fields the compatibility view does not project onto `teo`; the second read fires only when an accession is known and a field is still unresolved. All three are **present-and-null** on panels published before the accession-vintage stores, and `amendment_type` is **never** inferred from a `/A` suffix — null means "not classified upstream", which is distinct from the `UNKNOWN` value. Mirrored on the Python SDK `get_filer_holdings()` and MCP `riskmodels_get_filer_holdings`; OpenAPI 200 body is now typed (was bare `type: object`). Reader: `readFilerHoldingsTopN` in [`lib/dal/funds-zarr-reader.ts`](lib/dal/funds-zarr-reader.ts) (snapshot cache key `v: 3`).
- **MCP Tool `riskmodels_get_openapi_spec`** — Added to `@riskmodels/mcp` to expose the OpenAPI 3.x specification, allowing agents to read actual API requests and query parameters directly instead of relying solely on `capabilities.json`.
- **`GET /api/snapshot/{entity_kind}/{id}/panels/{slug}`** — Stock panel drill-down (O.6): `l3_explained_risk_hbar`, `hedge_notionals_hbar`, `hedge_depth_retained`, `watchlist_er_stacked`, and `_full` (composed DD page). Thin alias onto Artifact Registry / render-svc. ADR: BWMACRO `docs/architecture/SNAPSHOT_CANONICAL_PROCESS_ADR.md`.
- **Python SDK — `snapshot_panel()`** — Fetches a single panel PNG/JSON/SVG via the product panel route.
- **render-svc** — Live stock `POST /decompose` loader for O.6 panels (`BW-STOCK-*` / watchlist).
- **render-svc `POST /artifacts/render` — render params** — Optional `params` object for per-slug render parameters: `top_n` (int 1–50, default 12) on `top_holdings_erm_stacked@v1` (threads the holdings adapters + module cap; echoed as `top_n_requested`) and `window` (`3m`/`6m`/`1y`/`2y`/`max`, default `max`) on `cumulative_return_strip@v1` (trailing date-cutoff slice — cadence-agnostic across daily fund + monthly filer series — rebased so the window's base point reads 0; echoed as `window_requested`). Unknown or slug-inapplicable params → 422; artifact modules declare honored params via `RENDER_PARAMS` (undeclared → 501 deploy-skew guard). Params fold into the render-once GCS key (`{as_of}.top_n-5.json`); empty params keep the legacy key. Requires the matching BWMACRO artifact modules (the render-svc image symlinks `bwmacro-src` — coordinated rebuild). TS client `renderArtifact()` accepts `params`.

### Fixed

- **render-svc `watchlist_er_stacked` — one real shared date instead of a synthesized one (BWMACRO `G.71`)** — `_resolve_stock_watchlist` fetched every ticker without `as_of`, so each member served its own latest close; when the members disagreed, the resolved `as_of` fell back to `datetime.now()`. That date reached the GCS render-once key and the `X-Artifact-Resolved-As-Of` header while the bars underneath were different vintages — a shared comparison axis labelled with a date no member reported. Reproduced against prod data on 2026-08-02: a three-name set with one member a week behind resolved to `2026-08-03` with rows at `2026-07-31` / `2026-07-24` / `2026-07-31`. The resolver now picks **one date the whole set can honour** — the minimum of the members' own latest, with an explicit `as_of` acting as a **ceiling rather than the label** — and re-fetches the newer members at that date through `/api/decompose`'s reality-mode `as_of` (`G.42`), so every bar is the same vintage. A member with no row at the resolved date is **excluded and disclosed**, never drawn stale or dropped in silence; a payload carrying no date at all is a `502` rather than a fallback. The JSON payload gains an **`as_of_alignment`** block (resolved date, `as_of_basis: "report_date"`, the rule applied, each member's own latest, anything pulled back or excluded), and figures carry the same disclosure on their face when there is something to disclose. Each aligned payload's `data_as_of` is set to the resolved date, because the artifact module prints that field as its provenance line and an explicit-`as_of` decompose response leaves it at the panel head. The peer-group mode (`G.43`) of the same slug carried the identical fallback and is fixed with it; its refusal of historical `as_of` (peer membership is not point-in-time) is unchanged, and a peer excluded by alignment leaves the `peer_group` membership block. A set whose members already agree — the state prod exhibits today across every ticker probed — pays no extra fetch, keys to the same object, and shows no note.

### Changed

- **`render_artifact` (chat) and `riskmodels_render_artifact` (MCP) — the watchlist date claim, moved (`G.71`)** — The `G.72` descriptions hedged at the wording layer, telling the model the watchlist was "a shared composition axis, NOT a date-aligned comparison". With the resolver fixed that hedge is false in the other direction. Both surfaces now state that the set resolves to **one shared date**, name `resolved_as_of` as where that date comes from, and point at `as_of_alignment.excluded` so a model does not assert completeness the render does not have. `tests/artifacts/render-stock-subject-visibility.test.ts` asserted the old disclaimer positively and is inverted in the same change — descriptions and resolver have to move together or the drift `G.72` closed reopens. **Deploy order: render-svc first.** The descriptions ship on the Next.js deploy and the alignment on a render-svc image rebuild; landing the descriptions first would advertise alignment against a render-svc that does not do it.

- **`render_artifact` (chat) and `riskmodels_render_artifact` (MCP) — stock subjects are now described** — Both tools accepted `BW-STOCK-{TICKER}` and `BW-STOCK-WATCHLIST` and neither said so: the tool description, the `subject_id` description, the slug examples, and the payload description named only `BW-FUND-` / `BW-FILER-` / `BW-PORTFOLIO-`, while `lib/agent/capabilities.ts` and the generated `mcp/data/capabilities.json` named the stock forms correctly. Descriptions now carry the stock prefix, the multi-ticker watchlist form (`subject_id=BW-STOCK-WATCHLIST` with `{"tickers":[…]}`, up to 12), and the four slugs verified for stock subjects (`l3_explained_risk_hbar`, `hedge_notionals_hbar`, `hedge_depth_retained`, `watchlist_er_stacked`). `narrative_profile`, which `ARTIFACT_RENDER_CAPABILITY` records as never having rendered, is no longer offered as an example. The watchlist form was initially described as a shared axis that was explicitly *not* date-aligned, because each ticker then resolved at its own latest close; `G.71` (above, same release) fixed that in the resolver and moved the wording with it. No behaviour change; the schemas already accepted these values. `tests/artifacts/render-stock-subject-visibility.test.ts` pins both surfaces against the capability table so the drift cannot silently recur.

- **`GET /api/snapshot/{ticker}`** — Implemented under `[entity_kind]/route.ts` (same dynamic segment as panels) so Next.js does not reject sibling `[ticker]` vs `[entity_kind]` folders. Reserved kinds (`stock`, `fund`, …) return 400 with the panel URL shape. Deprecation header still prefers `…/panels/_full`.

- **OpenAPI security scheme: `OAuth2ClientCredentials` → `OAuth2AuthorizationCode`** — The spec described a `client_credentials` grant the API does not implement. `POST /api/auth/token` (documented `tokenUrl`) returns **404**, and `/api/oauth/token` supports only `authorization_code` (PKCE S256) and `refresh_token`. The scheme now mirrors `/.well-known/oauth-authorization-server` verbatim; the `/auth/token` path is removed and 14 operation-level `security` entries updated to `OAuth2AuthorizationCode: [mcp:read]`. Scope is informational — the API records it for telemetry and authorises on key validity + balance, not scope.
- **`402` responses now carry a reachable top-up URL** — `top_up_url`, `_agent.top_up_url` and the `X-Top-Up-URL` header returned `/api/billing/top-up`, which does not exist. They now return `${APP_URL}/get-key`. `ERROR_SCHEMA.md` and `AUTHENTICATION_GUIDE.md` corrected to match; the guide's "Mode 2" section (212 lines documenting the non-existent grant, with copy-pasteable cURL/Python/TypeScript) is replaced with the real authorization-code + PKCE flow.
- **`500` responses no longer include exception text** — 18 sites across 16 routes echoed the caught error back to the caller, including Supabase admin-client errors from the provisioning endpoints. Detail is logged server-side; the `ERROR_SCHEMA.md` envelope is unchanged.
- **Rate limiters degrade instead of failing open** — the `/api/data/*` gateway limiter and the public per-IP limiter fall back to a per-instance ceiling when Upstash is unconfigured or erroring, logging `FAIL_OPEN`. Previously both allowed all traffic through, which silently voided the anti-bulk safeguard documented in `docs/legal/eodhd-data-license-safeguards.md`; that document is corrected to describe implemented behaviour.
- **`llms.txt`** — OpenAPI link pointed at `/openapi` (404); now `/openapi.json`.

### Removed

- **`GET /api/pdf/{symbol}/latest`** — Undocumented, no callers, and returned 1-hour signed URLs into the `reports` bucket with no key or billing while the documented `GET /api/metrics/{ticker}/snapshot.pdf` requires both. Use the latter.

### Breaking (clients)

- **Python SDK `riskmodels` 0.4.0** — `OAuthClientCredentialsAuth`, the `client_id`/`client_secret` constructor arguments, and `RISKMODELS_CLIENT_ID` / `RISKMODELS_CLIENT_SECRET` / `RISKMODELS_OAUTH_SCOPE` are removed. They drove the `client_credentials` grant against the 404 endpoint above, so that path never completed a request. Supplying them now raises with migration instructions. Use `api_key=` / `RISKMODELS_API_KEY`.
- **npm CLI `riskmodels` 3.0.0** — Same removal for the same reason (`cli/src/lib/oauth.ts` POSTed `client_credentials` to `{apiRoot}/auth/token`). `riskmodels config set clientId|clientSecret|oauthScope` are gone; use `apiKey`.

## [0.6.2] — 2026-06-30

### Added

- **`GET /api/etf/factor-returns`** — One-teo snapshot of close + trailing-window total returns (1d / 21d / 63d / 252d) for the **public-scope** factor ETF set: **SPY + the 11 GICS sector SPDR ETFs** (XLE / XLB / XLI / XLY / XLP / XLV / XLF / XLK / XLC / XLU / XLRE). The broader BWMACRO factor roster (subsector slates, style picks, macro buckets, broad-market coverage tier) is **intentionally not exposed** through this endpoint — that classification is proprietary curation IP. Tickers outside the public scope return 400 (never silently dropped). Pairs with `/industry-panel` for the daily "what's happening at the market and sector index level" read. Capability `etf-factor-returns` ($0.005/request); OpenAPI + MCP capabilities synced. Reader: `readEtfFactorReturnsSnapshot` in [`lib/dal/zarr-reader.ts`](lib/dal/zarr-reader.ts); classification mirror at [`lib/risk/etf-factor-classification.ts`](lib/risk/etf-factor-classification.ts) (single source = ERM3 `erm3/shared/etf_register.py`).
- **Python SDK — `get_etf_factor_returns()`** — Wraps `GET /etf/factor-returns`; returns the snapshot dict directly. Registered in `client.discover()` output.

## [0.6.1] — 2026-06-30

### Added

- **MCP `riskmodels_get_lstar` + `riskmodels_batch_lstar`** — Dedicated SDK-backed tools for `GET /lstar` and `POST /batch/lstar` (marginal-ER dispatch rule, dispatched HRs + residual return series). Unblocks agent discovery without routing through `returns-decomposition` or generic passthrough.
- **`capabilities.json` `lstar` entry** — Standalone capability mirroring `lib/agent/capabilities.ts` ($0.02/request, `lstar_v1`). Also fixes MCP passthrough allowlist for `/lstar`.

### Changed

- **Python SDK semantic map** — `lstar_rr` normalizes to `lstar_residual_return`; `COLUMN_AGENT_HINTS` documents `lstar_residual_return` and `lstar_level`.

## [0.6.0] — 2026-06-09

### Added

- **`/sitemap.xml`** — Generated sitemap covering the public marketing + docs surface (10 static routes + every `content/docs` MDX page, enumerated automatically). Auth/account/oauth, the print render-snapshot routes, and per-ticker dynamic pages are excluded. `robots.txt` now advertises it via a `Sitemap:` directive.
- **Landing "Compare" callout** — A buyer-facing band below the research-proof block linking to `/compare/barra-axioma` ("Evaluating against Barra or Axioma?"), giving the comparison page a higher-visibility entry point than the footer/audience-card links alone.

### Fixed

- **Canonical URLs resolve to the public `.app` domain** — Added `metadataBase` (and a shared `CANONICAL_SITE_URL` constant) so relative canonical/OG URLs resolve to `https://riskmodels.app` instead of the request host. The app also answers on `.net` (legacy/terms), and a per-host canonical split SEO signal. The sitemap and `robots.txt` `Sitemap:` directive use the same canonical, not `NEXT_PUBLIC_APP_URL` (which is `.net` in some envs).


## [0.5.0] — 2026-06-09

### Added

- **`/compare/barra-axioma` page** — Positioning page for buyers evaluating RiskModels against enterprise risk platforms. Framed as a three-tier spectrum (DIY/Fama-French ↔ RiskModels ↔ enterprise Barra/Axioma) rather than a head-to-head: claims describe what RiskModels does (API-native, pay-per-call, agent-callable, executable ETF hedge ratios, additive four-layer decomposition, published methodology), names the mid-market buyer (RIAs, family offices, allocators, emerging managers), and is honest about when an enterprise platform is the right call. Targets "Barra/Axioma alternative" search intent via title, H1, meta description, and canonical. Linked from the footer ("vs Barra / Axioma") for crawlability.

### Changed

- **Landing audience card** — The third "Built for three workflows" card is now "For RIAs, family offices & allocators" (was "For allocators & diligence"), leading with the wedge "Holdings-level risk without an enterprise platform" and pointing to the new comparison page.


## [0.4.0] — 2026-06-05

### Added

- **`GET /api/status`** — Public, aggregate, privacy-safe service reliability: measured latency percentiles (p50/p95/p99) and a 5xx-only success rate over a window (`?window_hours`, default 24, max 720), plus a per-capability breakdown. Aggregated from `billing_events` request telemetry (the same source `/api/health` uses); metered 4xx (auth/payment/rate-limit) are excluded from both latency and success_rate so a flood of fast 401s can't make the service look faster or less reliable than it is. No revenue or user fields exposed. Capability `status-metrics` (free). Distinct from `/api/metrics/{ticker}` (risk metrics) and `/api/health` (current up/degraded/down state).
- **`POST /api/feedback`** — Trust-loop endpoint: an agent or human flags a result by its `_agent.request_id` with `rating` (up/down), `category`, and/or a ≤4000-char `comment`. Authenticated, free (no metering). Writes to `public.feedback_events` (service-role). Returns `503` until the BWMACRO migration is applied; `201` once live. Capability `feedback` (free).
- **`/for-agents` page** — Human approval surface for risk/compliance teams evaluating the API for their agent fleets: discovery artifacts, onboarding/auth flow, pricing at a glance, and trust/compliance signals. Linked from the docs sidebar (Agents group).
- **Response `_agent.latency_ms` + `_agent.provenance`** — The billing middleware now injects the measured total latency (previously header-only) and a methodology/provenance URL into every JSON success body (non-JSON, errors, and arrays untouched). Many agent HTTP clients drop headers; the body is the durable carrier.
- **Enriched `/.well-known/agent-manifest.json`** — Added `reproducibility` (point-in-time from 2006, deterministic, live model_version/data_as_of/universe_size, methodology + validation-manifest URLs), `pricing` summary, `discovery` cross-links, `reliability` (→ `/api/status`), `onboarding`, and `feedback` blocks. Version stamped `3.0.0-agent`. `agentic-disclosure.json` gained `reproducibility` + `audit` blocks.
- **Agent integration docs — "Compose & chain"** — Worked decompose → hedge → portfolio-snapshot → execution flow, with the schema/citeability/idempotency properties that make chaining safe.
- **OpenAPI** — `/status` and `/feedback` added under the Utility tag (`x-pricing` cost 0); `public/openapi.json` + `mcp/data/openapi.json` regenerated.

### Fixed

- **Methodology/provenance URL** — `_metadata.wiki_uri` (and the new `_agent.provenance`) pointed at `riskmodels.net/docs/methodology` (404); corrected to `riskmodels.app/docs/methodology` (200). Single source of truth: `METHODOLOGY_URL` in `lib/constants.ts`.
- **Landing latency badge** — Softened the unbacked "Sub-120 ms" hero claim to "Low-latency" (no asserted SLA without a measured production p95).

### Cross-repo

- **BWMACRO** — `supabase/migrations/20260605120000_feedback_events.sql` (mirrored to `Risk_Models/riskmodels_com/supabase/migrations/`). Must be applied to the Supabase project before `POST /api/feedback` returns 201.
- **RM_ORG (riskmodels.org)** — `GET /.well-known/methodology.json` machine-readable methodology + validation manifest (verbatim published claims only); the API manifest's `reproducibility.validation_manifest_url` points at it.


## [0.3.9] — 2026-05-27

### Added

- **`POST /api/signals/residual-reversion/basket`** — User-defined ticker list aggregated to a single Phase D L3 residual-reversion signal. 1–500 tickers; equal-weight default + optional `weights[]` aligned to tickers + optional `signal_quality_min_quintile` (1–5) gate (Phase B: gross Sharpe lifts from ~0.79 universe-wide to ~1.28 within quintile 5). Returns weighted aggregate + decile / quality-quintile histograms + per-member rows. Trust contract: tickers absent from `ds_erm3_residual_signal` are silently dropped (upstream mask is SSOT); `coverage.missing_tickers` surfaces the gap. Capability `residual-signal-basket` ($0.02/request); OpenAPI + MCP capabilities synced.
- **`GET /api/universe/{name}/members`** — Active membership of a named universe (`uni_mc_50/500/1000/3000` or `uni_dv_*`) at one teo (latest by default). Active = monthly `universe_mask` AND daily `validity` gate — same dual-gate the ERM3 pipeline applies to produce its output zarrs. Path label validated against the `KNOWN_UNIVERSES` registry (mirror of `erm3.partitions.KNOWN_UNIVERSES`); unknown labels return 400. Response carries `members[{symbol, ticker}]` + `counts {active, in_universe_mask, inactive_from_validity}` + a `mask_as_of` month-end stamp (so callers can disambiguate mask-driven vs validity-driven membership changes). Capability `universe-members` ($0.005/request).
- **`POST /api/portfolio/risk-snapshot` — `lstar_variance_decomposition` block** — Parallel Lstar-aware attribution alongside the existing fixed-L3 `variance_decomposition`. For each holding, picks the ER at the cascade depth `lstar_level` dispatched to (L1 → market+residual; L2 → +sector; L3 → +subsector) and weights across the book. Names with `lstar_level=null` are dropped — `weight_covered` and `dropped_count` on the block surface the coverage gap. Per-row payloads now include `lstar_rr` + `lstar_level` columns. Same call shape; same billing; existing fixed-L3 block unchanged so existing callers don't break.
- **Python SDK — `get_residual_signal_basket()`** — Wraps `POST /signals/residual-reversion/basket`; returns the aggregate + coverage + per-member rows. `get_universe_members()` wraps `GET /universe/{name}/members`.
- **`SDK_VERSION` constant fix** — `sdk/riskmodels/capabilities.py` was stamping `0.3.0` in `client.discover()` output despite the package being at 0.3.7+ on disk. Now bumped to `0.3.9` to match `pyproject.toml`; future bumps should keep both in sync.


## [0.3.8] — 2026-05-27

### Added

- **`POST /api/rankings/screen`** — Cross-section filter on `ds_erm3_rankings_*` zarr: metric, cohort, window, optional `as_of`, percentile/decile/sector filters, and `limit`. Capability `rankings-screen` ($0.02/request); OpenAPI + MCP capabilities synced.
- **`POST /api/batch/lstar`** — Batch Lstar time series for many tickers (JSON map or long parquet/CSV). Parallel `getLstar()` per ticker; capability `batch-lstar` ($0.005/ticker, min $0.01). Python SDK: `batch_lstar()`, `batch_lstar_to_dataframes()`.
- **Python SDK — `screen_rankings()`** — Wraps `POST /rankings/screen`; normalizes ranking rows to semantic columns.

### Fixed

- **`GET /api/industry-panel`** — Response envelope now uses `buildMetadataBody(metadata, …)` + `_agent` (was passing three args to `buildMetadataBody`, breaking `next build`).
- **`returns-decomposition-service`** — Coerce undefined ER inputs to `null` before `pickLstar()` (strict TS on Vercel build).
- **`tsconfig.json`** — Exclude local `bwmacro-src` symlink from typecheck (render-svc Docker context only; not part of the portal build).

## [0.3.7] — 2026-05-27

### Added

- **V3 metric keys `lstar_rr` + `lstar_level`** — Direct access to the Lstar-dispatched residual return and the level Lstar picked, per (teo, symbol), at the canonical **1%** marginal-ER threshold. Reachable via `MetricsV3` (`GET /metrics/{ticker}`, `POST /batch/analyze`, V3 history fetches). `lstar_rr` reads `residual_return.sel(level='lstar')` from `ds_erm3_returns`; `lstar_level` reads the new uint8 `lstar_level` companion var with 0→null mapping at the API boundary (1/2/3 = L1/L2/L3, null = no recommendation). New `returnsFlat` zarr-spec role in [`lib/dal/zarr-metric-registry.ts`](lib/dal/zarr-metric-registry.ts); dispatch in [`lib/dal/zarr-reader.ts`](lib/dal/zarr-reader.ts); unit tests in [`tests/zarr-metric-registry.test.ts`](tests/zarr-metric-registry.test.ts). For a custom threshold continue to use `GET /lstar`.
- **`ds_erm3_returns` schema_version 2** (ERM3-side) — Returns zarr now carries a 4th level `'lstar'` plus a flat `lstar_level (teo, symbol) uint8` companion var, materialized at write time alongside hedge-weights by `erm3.shared.output_manager.materialize_lstar_level_in_returns_zarr`. Threshold pinned on `attrs["Lstar_threshold"]`. Schema upgrade path on first run; subsequent runs use an in-place `region`-write that touches only the `lstar` slice + `lstar_level` array (no rewrite of the ~1.5GB level-indexed cubes). Documented in [`docs/MACRO_STAT_ARB_ZARR_GUIDE.md`](../ERM3/docs/MACRO_STAT_ARB_ZARR_GUIDE.md).
- **Supabase `security_history_latest`: `lstar_rr` + `lstar_level` columns** — Migration `BWMACRO/supabase/migrations/20260527120000_security_history_latest_lstar.sql` adds the two columns; sync wired via `ERM3_RETURNS_DECOMP_SYNC_SPEC` + new `ERM3_RETURNS_FLAT_SYNC_SPEC` with sentinel-0 → null parity with the API mapping. (BWMACRO is the SSOT for Supabase migrations; the ERM3 `supabase/migrations/` dir holds only stale copies and should not be appended to.)
- **`GET /api/returns-decomposition`** — One-call daily gross + L1/L2/L3 factor, combined-factor, and residual return series from `ds_erm3_returns`. Query `include_lstar=true` or `dispatch=lstar` appends `lstar` + `lstar_residual_return` (prefers materialized zarr keys when present; else live marginal-ER dispatch at `threshold`, default 1%). Capability `returns-decomposition` ($0.02/request); OpenAPI + MCP capabilities synced.
- **`GET /api/industry-panel`** — Cross-section from `ds_erm3_industry` zarr: `beta_mean`, `beta_variance`, `n_companies`, and `total_log_mcap_weight` by EODHD industry code and cascade level. Capability `industry-panel` ($0.02/request); OpenAPI + MCP capabilities synced.
- **Python SDK — `RiskModelsClient.get_returns_decomposition()`** — Wraps `GET /returns-decomposition`; semantic return columns + optional Lstar dispatch. **`get_industry_panel()`** wraps `GET /industry-panel`.

### Removed

- **`ds_erm3_hedge_weights` `Lstar` object var + `ER` cube** — The `Lstar (teo, symbol)` object var was 100% None in production (object-dtype writer round-trip bug); deleted from the writer. The `ER (teo, symbol, hedge_level, factor)` cube was a redundant reshape of the named scalar `L*_*_ER` vars — also deleted. vBase 1d stamper updated to drop both from the keccak'd CSV (named scalars still stamped, no information lost; on-chain `object_cid` will differ for the first post-deploy stamp). Incremental rebuilds drop the orphan vars from prior zarrs on read to keep schema clean.
- **Hedge-shrinkage sidecar (`compute_shrinkage_dataset` / `compute_shrinkage` / `ds_erm3_hedge_shrinkage_*.zarr`)** — Architecture moved to in-pipeline adjusted-betas in PR #33 (commit 4916bcd); the sidecar shim was never deployed to GCS. `erm3/core/shrinkage.py` retains `compute_adjusted_betas_and_industry_dataset` (production), `_vasicek_shrinkage_factor` + vectorized variants. Sidecar tests + stale `output_subdir` / `gcs_staging_prefix` config keys removed.

## [0.3.6] — 2026-05-26

### Added

- **`GET /api/lstar` — `residual_return` series** — Parallel daily array of Lstar-dispatched residual returns (`l1_rr` / `l2_rr` / `l3_rr` by chosen level), aligned with existing `dates` and `lstar`. OpenAPI `LstarResponse` updated; unit tests in `tests/lstar-service.test.ts`.
- **Python SDK — `RiskModelsClient.get_lstar()`** — Wraps `GET /lstar`; returns a DataFrame with `date`, dispatched hedge ratios, `total_er`, and `residual_return`. Registered in `capabilities.py` discover output.

### Fixed

- **`GET /api/lstar` threshold default** — Omitted `?threshold=` no longer coerces to `0` via `z.coerce.number(null)`; server now applies the documented **1%** default (`threshold_used: 0.01`).

## [0.3.5] — 2026-05-26

### Added

- **Unified `hedge_levels` (L1/L2/L3)** — Shipped on **riskmodels.app** (PR #108): canonical `HedgeLevelsBlock` on `GET /metrics/{ticker}`, `POST /decompose`, `POST /batch/analyze` (per-ticker rows), `GET /hedge-basket`, ticker returns, portfolio snapshots, and chat hedge-basket tooling. MCP registers **`riskmodels_get_hedge_levels`**, **`riskmodels_analyze_portfolio`**, and **`riskmodels_hedge_portfolio`**. **`riskmodels-py 0.3.5`**: **`get_hedge_levels`**, **`extract_hedge_levels`**, portfolio aggregation in **`portfolio_math.py`** (including hedge-ratios-only batch rows without `full_metrics`). **`@riskmodels/sdk 0.1.2`**: **`getHedgeLevels`**, **`analyzePortfolio`**, **`hedgePortfolio`**. **`@riskmodels/mcp 1.0.4`**: stdio/hosted tool parity for the three portfolio/level tools. JSON Schema [`mcp/data/schemas/hedge-levels-v1.json`](mcp/data/schemas/hedge-levels-v1.json); OpenAPI **`HedgeLevelsBlock`**. Portal: [`content/docs/api.mdx`](content/docs/api.mdx). Prod smoke 2026-05-26: metrics, decompose, batch row, hedge-basket, SDK `get_hedge_levels` verified live.

### Removed

- **Snapshot canonicalization PR 3** — Curated stock-snapshot layouts moved to BWMACRO. Deleted from `sdk/riskmodels/snapshots/`: `r1_risk_profile.py`, `p1_stock_performance.py`, `stock_deep_dive.py`, `s1_forensic.py`, `s2_waterfall.py`, `product_tear_sheet.py`, `_base_template.py`, `_compare_waterfall.py`, `_mag7_dna.py`, `section2_alternatives.py`, `sec_profile_blurb.py`, `refine.py`. From `sdk/riskmodels/visuals/`: `_mag7.py`, `gallery.py`, `mag7_l3_er.py`, `mag7_l3_sigma_rr.py`, `smart_subheader.py`. Demo / zarr-vs-API diff scripts: `scripts/preview_l3_plotly.py`, `scripts/run_visuals_gallery.py`, `scripts/generate_sdk_visual_gallery.py`, `sdk/scripts/p1_zarr_vs_api_diff.py`, `sdk/scripts/mag7_dd_zarr_vs_api.py`. Institutional renderers continue to ship as private IP via [BWMACRO `bwmacro/snapshots/stock/`](../BWMACRO/src/bwmacro/snapshots/stock/).

### Changed

- **Public stock snapshots → canonical pipeline** — `bulk_dd_render.py` (the `rm_api_public` GCS bucket writer) now builds `CanonicalStockSnapshot` via `riskmodels.snapshots.canonical.from_components(p1, peer_comparison=…, peer_rankings=…)` and renders through `reference_renderer.render_canonical_to_pdf/png`. P1Data extracted to slim public module [`sdk/riskmodels/snapshots/_stock_data.py`](sdk/riskmodels/snapshots/_stock_data.py) (dataclass + builders only — no rendering). Hard rule: the public bucket pipeline never imports `bwmacro.*`.

- **Subsector swatch: slate (`#2a7fbf`) → institutional violet (`#6d28d9`)** — `Palette.slate` field renamed to `Palette.subsector` across `_theme.py`, `_charts.py`, `_plotly_charts.py`, `reference_renderer.py`. Snapshot cache key version bumped (`SNAPSHOT_CACHE_VERSION = "v2"` in [`app/api/snapshot/[ticker]/route.ts`](app/api/snapshot/[ticker]/route.ts)) so cached PDF/PNG bytes refresh on first read after deploy.

- **`from_dd_data` now structurally typed** — `riskmodels.snapshots.canonical.from_dd_data` no longer imports `DDData` (which moved to BWMACRO); typed as `Any` and delegates to the new `from_components(p1, …)` adapter. `interpretation.compute_features` / `derive_default_judgment` similarly typed `Any` — both already operated duck-typedly at runtime.

### Added

- **`agent_accounts.signup_attribution` (jsonb)** — Persists validated first-touch UTM payload from `/get-key` when `POST /api/agent-keys` includes `utm`; only fills when column is currently null (oldest qualifying row wins if duplicates exist). Supabase migration `20260524120000_add_agent_accounts_signup_attribution.sql` mirrored in Risk_Models and RiskModels_API.

- **AOM portfolio support — `riskmodels-py 0.3.3`** — The Analysis Object Model executor and compiler now accept `portfolio` subjects in both single-analyze and chain forms. Portfolio composition collapses to one `client.snapshot()` call against `POST /api/snapshot`; the response already carries variance decomposition, per-position hedge ratios, and attribution time series, so chains like `risk_decomposition → hedge_action` resolve in a single request rather than fanning out per-ticker. Stock subjects continue to compose normally. Compiler maps `date_range_preset` to `lookback_days` (`mtd`→21, `ytd`/`1y`→252, `3y`→756, `5y`→1260). New tests cover portfolio compile shape, mock execute, and lookback presets (16/16 in [`sdk/tests/test_aom.py`](sdk/tests/test_aom.py)). Live smoke: [`sdk/scripts/smoke_aom_portfolio_chain.py`](sdk/scripts/smoke_aom_portfolio_chain.py). Verified end-to-end against prod 2026-05-01 (warm latency ~3s).

- **`POST /api/snapshot`** — Canonical JSON-only portfolio snapshot (`type: "portfolio"`): L3 variance decomposition, hedge ratios, frozen-weight daily attribution (`returns_gross`, `l1_fr`–`l3_fr` strips + `l3_rr`), cumulative return and drawdown over `lookback_days`, concentration-style `risk_summary`. Weights-only or shares-only positions (converted via latest `price_close`). Reuses `runPortfolioRiskComputation` + `fetchBatchHistory`; bills as **`portfolio-risk-snapshot`** ($0.25). Route: [`app/api/snapshot/route.ts`](app/api/snapshot/route.ts), builder [`lib/portfolio/canonical-snapshot.ts`](lib/portfolio/canonical-snapshot.ts), Zod [`SnapshotRequestSchema`](lib/api/schemas.ts). OpenAPI `CanonicalSnapshotPortfolioRequest` / `CanonicalSnapshotResponse`, MCP schema [`mcp/data/schemas/canonical-snapshot-v1.json`](mcp/data/schemas/canonical-snapshot-v1.json). Coexists with GET [`/api/snapshot/{ticker}`](app/api/snapshot/[ticker]/route.ts) (DD assets).

- **`/ticker-returns` now accepts ETFs.** Previously the route was stocks-only and `/etf-returns` was a planned 404 route. Since the zarr reader already falls through to `ds_etf.zarr` for daily-role keys, the route now detects `asset_type === "etf"` and returns a slim payload (`date`, `returns_gross`, `price_close` only — L1/L2/L3 hedge/ER columns are **omitted** from ETF rows rather than returned as null, since ETFs are not factor-decomposed). Response now includes a top-level `asset_type` field so clients can branch. The deprecated SDK wrappers `get_returns()` and `get_etf_returns()` both forward to `get_ticker_returns()` with a `DeprecationWarning` (existing notebooks keep working); `asset_type` also flows through to `df.attrs`. CLI `returns stock` / `returns etf` subcommands are deprecated aliases that print a notice and route to `/ticker-returns`. `OPENAPI_SPEC.yaml` updated (+ regenerated `public/openapi.json` and `mcp/data/openapi.json`). One endpoint, two asset classes.

- **`POST /decompose` — agent-friendly four-bet wrapper over the metrics DAL.** Returns a simplified `exposure` object with four additive layers (`market`, `sector`, `subsector`, `residual`) — each tradable layer carrying its own `er`, `hr`, and `hedge_etf` (`SPY` / sector ETF / subsector ETF from `ticker_metadata`) — plus a top-level `hedge` map of ETF → dollar ratio (negative of the layer `hr`, with duplicate ETFs across layers summed). Same billing profile as `GET /metrics/{ticker}` ($0.001, `billing_code: metrics_v3`). Added: route at [`app/api/decompose/route.ts`](app/api/decompose/route.ts), capability `decompose-position` in [`lib/agent/capabilities.ts`](lib/agent/capabilities.ts), Zod schema `DecomposeRequestSchema` in [`lib/api/schemas.ts`](lib/api/schemas.ts), OpenAPI entry + `DecomposeRequest` / `DecomposeResponse` / `DecomposeLayer` components in [`OPENAPI_SPEC.yaml`](OPENAPI_SPEC.yaml), MCP schema [`mcp/data/schemas/decompose-v1.json`](mcp/data/schemas/decompose-v1.json) (+ `schema-paths.json`, `capabilities.json`, regenerated `openapi.json`), Python SDK method `RiskModelsClient.decompose()` in [`sdk/riskmodels/client.py`](sdk/riskmodels/client.py) + discover entry, examples `examples/python/decompose_nvda.py` and `decompose_nvda_vs_aapl.py`, unit tests `tests/decompose.test.ts` (Zod + hedge-map sign invariant) and `sdk/tests/test_decompose.py`. Cross-repo: schema copied to `Risk_Models/riskmodels_com/mcp-server/data/schemas/` and registered in its `schema-paths.json`.

- **API key expiry reminder emails** — Daily Vercel Cron (`vercel.json` → `GET /api/cron/notify-expiring-keys` with `CRON_SECRET`) sends at most three emails per key (14 / 7 / 1 day before `expires_at`), deduped via `agent_api_keys.expiry_notified_*_at`. New React Email template `key-expiring`; uses `lib/email-service` / Resend (same pipeline as low-balance). Migration `20260417180000_agent_api_keys_expiry_notification_flags.sql`.

- **CLI `riskmodels mcp`** — Runs the stdio MCP server (`mcp/dist/index.js`) with path resolution from `RISKMODELS_MCP_SERVER_PATH`, `--mcp-server-path`, cwd `mcp/dist/index.js`, or monorepo layout. [mcp/README.md](mcp/README.md) documents Claude Desktop pitfalls (`npx … mcp` / missing subcommand).

- **Hosted MCP — `GET/POST /api/mcp/sse`** — Streamable HTTP (stateless) over Next.js App Router (Node runtime, `maxDuration=60`). Shared factory at [`mcp/src/server.ts`](mcp/src/server.ts) reused by the stdio binary and the route at [`app/api/mcp/sse/route.ts`](app/api/mcp/sse/route.ts) via a Next-side copy at [`lib/mcp/server.ts`](lib/mcp/server.ts) (zod-v4 compatible; registers the same nine SDK-backed tools from `registerRiskModelsTools` + 5 resources). Auth in [`lib/mcp/auth.ts`](lib/mcp/auth.ts) accepts `Authorization: Bearer <key>` or `?api_key=<key>` query-param fallback (for `EventSource`). Tool calls bill per-invocation at the underlying REST endpoint (no double-charge at the MCP layer). OpenAPI `/mcp/sse` un-deprecated and updated to describe Streamable HTTP semantics.

- **Pure Zarr history path** — `fetchHistory` / `fetchBatchHistory` read consolidated GCS Zarr (`ds_daily`, `ds_erm3_returns_*`, `ds_erm3_hedge_weights_*` via `ZARR_GCS_PREFIX` / `ZARR_FACTOR_SET_ID`) for eligible daily V3 keys; Supabase remains for latest tables, rankings, monthly betas, and unknown keys. New modules [`lib/zarr-config.ts`](lib/zarr-config.ts), [`lib/dal/zarr-metric-registry.ts`](lib/dal/zarr-metric-registry.ts), [`lib/dal/zarr-reader.ts`](lib/dal/zarr-reader.ts) (`zarrita` + `@google-cloud/storage`, Upstash cache). `_metadata.data_source` + `_metadata.range` on `/ticker-returns`, `/l3-decomposition`, and data-plane security-history history responses; [`OPENAPI_SPEC.yaml`](OPENAPI_SPEC.yaml) `RiskMetadata` extended; [`RESPONSE_METADATA.md`](RESPONSE_METADATA.md); approved spec [`docs/API_HISTORY_SUPABASE_AND_ZARR.md`](docs/API_HISTORY_SUPABASE_AND_ZARR.md). Node.js runtime on affected routes.

- **V3 returns decomposition** — New optional metrics `l1_cfr`, `l1_rr`, `l2_cfr`, `l2_rr`, `l3_cfr`, `l3_rr` in `security_history` (from `ds_erm3_returns`) and optional `security_history_latest` wide columns via idempotent migration; sync state key `security_history_returns_decomp` on `erm3_sync_state_v3`. Wired through DAL, `GET /metrics/{ticker}`, data-plane `L123_METRIC_KEYS` backfill, OpenAPI `MetricsV3`, Python SDK `METRICS_V3_TO_SEMANTIC` + hints, [SEMANTIC_ALIASES.md](SEMANTIC_ALIASES.md), [SUPABASE_TABLES.md](SUPABASE_TABLES.md), portal [returns-decomposition-metrics](content/docs/returns-decomposition-metrics.mdx), and [README_API.md](README_API.md) (ERM3 `--returns-decomp-tickers` / `run_sync` pointer). Regenerated `public/openapi.json` and `mcp/data/openapi.json`.

### Changed

- **P1 waterfall — sign-coded bars for negative contributions** — `_make_cum_waterfall` (shared by R1 snapshot, Part 1 opening chart, and `_compare_waterfall.render_waterfall_compare`) now flips negative bars to `pal.red` with a diagonal-hatch pattern (Plotly `marker.pattern.shape="/"`) and places the per-bar value annotation **below** the bar's ending edge in the bar's own red, so a descending step is unambiguous. Residual bars specifically use pal.green for positives and pal.red-hatched for negatives (sign-coded α story). Systematic-layer bars (SPY / Sector / Subsector) keep their factor palette when positive and turn red-hatched when negative. Bar-value labels are now emitted as explicit annotations (previously `go.Bar(text=..., textposition=...)`), which is why downstream consumers that deep-copy the Bar trace no longer need to special-case `text`/`textposition` (it's gone); they do need to carry `marker.pattern.shape` through any trace rewriting.

- **P1 daily layer attribution uses CFR instead of variance-share × gross** — `P1Data.l3_er_series` (daily 4-tuple `(mkt, sec, sub, res)` consumed by Section I waterfall, Section II cumulative-attribution chart, `_make_cum_waterfall`, `_make_cum_chart`, and all article-side waterfall renderers) now sources per-layer daily returns from the CFR columns (`l1_combined_factor_return`, `l2_combined_factor_return`, `l3_combined_factor_return`) rather than from `l3_*_er × returns_gross`. This fixes a correctness bug where per-layer magnitudes reflected **variance-share slicing** (ER fractions are variance decompositions, not return attribution weights) and therefore did not reconcile with the CFR line terminals shown in the same chart. Telescoped waterfall bars now match `cum_spy / cum_sector / cum_subsector` by construction and sum to gross. Falls back to the legacy ER-based formula (with a `UserWarning`) when CFR columns are missing or sparse so old snapshots still render. Shipped R1 snapshots will re-generate with different per-layer numbers; the total gross is unchanged.

- **Vendor-neutral health + SDK paths** — `GET /api/health` `teo_coverage` renames the sparse latest-session boolean to `latest_session_returns_pending` and drops vendor naming from OpenAPI/schema copy. **Breaking:** `zarr_context` no longer infers a zarr root or vendor data paths under `ERM3_ROOT`; **`ERM3_ZARR_ROOT` is required** for default zarr resolution, and optional **`ERM3_SECURITY_MASTER_DB`** / **`ERM3_TICKER_LIST_CSV`** supply full paths for offline company names (see `docs/ERM3_ZARR_API_PARITY.md` — Local zarr paths). `default_erm3_zarr_path()` and bulk/mag7 scripts use the same rules.

- **Documentation precision** — [SEMANTIC_ALIASES.md](SEMANTIC_ALIASES.md) adds a short **hedge ratios vs classical betas** note (L2/L3 hierarchy, `dollar_ratio`). [OPENAPI_SPEC.yaml](OPENAPI_SPEC.yaml) `info.description` now describes Supabase **V3** tables (`security_history`, `security_history_latest`, `symbols`, supporting surfaces) and rankings from `security_history` metric keys (not legacy `erm3_betas` / `erm3_rankings`). [SUPABASE_TABLES.md](SUPABASE_TABLES.md) metric_key row no longer equates HR with betas without qualification. [README_API.md](README_API.md) endpoint table matches behavior (`/api/ticker-returns` is L3 HR/ER in the time series; `/api/metrics/{ticker}` omits Sharpe), and documents the `/api/data/*` data plane vs OpenAPI. [docs/SNAPSHOT_CONTENT_MAP.md](docs/SNAPSHOT_CONTENT_MAP.md) uses HR wording consistently. Regenerated `public/openapi.json` and `mcp/data/openapi.json` from the spec.

- **Portal & email copy** — Landing/pricing alignment: [components/UseCases.tsx](components/UseCases.tsx), [components/AgenticSection.tsx](components/AgenticSection.tsx), [components/TerminalShowcase.tsx](components/TerminalShowcase.tsx), [app/pricing/page.tsx](app/pricing/page.tsx), [emails/low-balance.tsx](emails/low-balance.tsx), [lib/chat/system-prompt.ts](lib/chat/system-prompt.ts). [README_API.md](README_API.md) quickstart examples use the nested `metrics` object and wire HR/ER keys. Removes incorrect **Sharpe** claim from the low-balance email; clarifies **L3** vs full snapshot on ticker returns.

- **OpenAPI MCP tool copy** — `analyze_portfolio` description no longer claims **Sharpe** (not returned by batch/metrics routes). Regenerated JSON; mirrored to **Risk_Models** `riskmodels_com/mcp-server/data/openapi.json`.

## [0.3.0] — 2026-04-07

### Added

- **Python SDK (`riskmodels-py` 0.3.0)** — 3D-style namespaces on `RiskModelsClient` (`.stock`, `.portfolio`, `.pri`, `.insights`) with `.current` / `.historical` facades; `PerformanceResult` for tabular + `.plot()` dispatch; `riskmodels.visuals` (Plotly) for L3 horizontal decomposition and portfolio risk/attribution cascades; optional **`pip install riskmodels-py[viz]`** (plotly, matplotlib, seaborn, kaleido); PDF transport helpers `get_metrics_snapshot_pdf` / `post_portfolio_risk_snapshot_pdf`; `positions_to_weights` accepts `{"ticker","weight"}` lists. See `sdk/README.md` and `sdk/pyproject.toml`.

- **Docs** — `docs/CHAT_MANUAL_QA.md` §8: manual QA checklist for the **Risk_Models** portal (`/chat` proxy, anonymous vs JWT, tier caps, streaming note).

- **POST /api/chat agentic tools** — OpenAI function calling with eight internal tools (DAL-backed): metrics snapshot, L3 decomposition, ticker returns, rankings, factor correlation, macro factors, free ticker search, portfolio risk index. Per-tool billing via `deductBalance`; response includes `tool_calls_summary` and `_agent.llm_cost_usd` / `tool_cost_usd` / `tool_calls`. New modules under `lib/chat/`; `lib/dal/ticker-search.ts` shared with `GET /api/tickers?search=`. Cost preflight: `POST /api/estimate` with `endpoint: "chat"` returns `available_tools` and an LLM-only token estimate.

- **Transactional email (developer portal)** — **`lib/email-service.ts`** sends via **Resend** + **React Email** (templates under **`emails/`**, aligned with Risk_Models). **`RESEND_API_KEY`** required; **`RESEND_FROM_EMAIL`** / **`RESEND_BCC_EMAIL`** optional (audit BCC defaults to **`resend@riskmodels.app`** per **`lib/resend-audit.ts`**). Low-balance alerts from **`lib/agent/billing.ts`** log to **`email_logs`** when **`userId`** is provided. Vercel allowlist updated in **`scripts/doppler-vercel-allowlist.txt`**.

- **Portfolio risk snapshot (Phase 7)** — **`POST /api/portfolio/risk-snapshot`** returns structured JSON or a one-page PDF (`format=pdf`); capability **`portfolio-risk-snapshot`** ($0.25, **`risk_snapshot_pdf_v1`**). **`GET /api/metrics/{ticker}/snapshot.pdf`** reuses the same capability for a single-name PDF. Responses are cached ~24h per user (Redis or in-memory); cache hits bill **`$0`** and set **`X-Cache: HIT`**. PNG export returns **501** until implemented. Shared computation lives in **`lib/portfolio/portfolio-risk-core.ts`**; PDF layout in **`lib/portfolio/risk-snapshot-pdf.ts`** (**`pdf-lib`**).

- **OpenAPI `x-pricing`** — Metered operations in **`OPENAPI_SPEC.yaml`** include `x-pricing` (`capability_id`, `tier`, `model`, `cost_usd`, `billing_code`, optional `min_charge` / per-token fields) aligned with **`lib/agent/capabilities.ts`**. Documented public **`GET /pricing`** in the spec (matches **`app/api/pricing/route.ts`**).

- **`GET /api/macro-factors`** — Read-only long-format daily macro factor returns from `macro_factors` (`factor_key`, `teo`, `return_gross`) with optional `start` / `end` / `factors`; capability **`macro-factor-series`**, OAuth scope **`macro-factor-series`**, JSON Schema **`mcp/data/schemas/macro-factors-series-v1.json`**. Python SDK **`get_macro_factor_series`**, CLI **`riskmodels macro-factors`**, portal doc **`content/docs/macro-factors.mdx`**.

- **CI** — Root **`npm test`** (Vitest) covers **`FactorCorrelationRequestSchema`** and **`parseMacroFactorsSeriesQuery`**.

- **Public Python SDK hints** — `GET /api/sdk/python` returns JSON (`package`, `min_version`, `upgrade_message`, `docs_url`) for notebooks and CLIs; no auth. Override copy with `RISKMODELS_PY_UPGRADE_MESSAGE` and minimum version with `RISKMODELS_PY_MIN_VERSION` (see `app/api/sdk/python/route.ts`).

- **Python SDK** — `format_metrics_snapshot(row)` for human-readable L3 metrics text from a `get_metrics` dict row; `examples/quickstart.py` CLI demo. See [packages/riskmodels/README.md](packages/riskmodels/README.md).

### Changed

- **Premium endpoint pricing (Phase 2)** — Raised `cost_usd` and bumped `billing_code` versions for: `risk-decomposition` / `l3-decomposition` ($0.02), `portfolio-risk-index` ($0.03), `batch-analysis` ($0.005/position, min $0.01), `portfolio-returns` ($0.004/position, min $0.01), `plaid-holdings` ($0.02). See `PREMIUM_TIER_DESIGN.md`. `OPENAPI_SPEC.yaml` billing copy and `mcp/data/capabilities.json` aligned with `lib/agent/capabilities.ts`.

- **`GET /api/sdk/python`** — Default `min_version` and bundled `upgrade_message` now target **`riskmodels-py` ≥ 0.3.0** and the editable path **`RiskModels_API/sdk`** (aligned with `sdk/pyproject.toml`).

- **MCP data sync** — Ran `sync-mcp-from-risk-models.sh`; `mcp-server/data/capabilities.json`, `schema-paths.json`, and `schemas/*.json` mirrored from Risk_Models `riskmodels_com` generator output.

### Added

- **Python SDK (`packages/riskmodels`)** — `riskmodels-py` on PyPI layout: `RiskModelsClient` (Bearer + OAuth2 client credentials, optional `httpx` injection for tests), batch portfolio weighted hedge ratios, Parquet/CSV tabular paths, optional `[xarray]` `get_dataset`, agent helpers (`discover` Markdown/JSON, `to_llm_context`, attrs + ERM3 legend, ticker alias map e.g. GOOGL→GOOG, `validate=warn|error|off`). See [packages/riskmodels/README.md](packages/riskmodels/README.md).

- **Agentic API landing page integration** — Homepage now features agentic-first messaging with new sections:
  - `AgenticSection` component with "Stop Querying. Start Delegating." value proposition
  - `UseCases` component highlighting four agentic patterns (Pre-Trade Risk Check, Drift Monitoring, Hedge Recommendations, Rebalance Triggers)
  - `ComparisonTable` component with competitive pricing vs MSCI Barra and Northfield
  - Updated `Hero` with "First Agentic Risk API" badge and new headline
  - Quickstart page now includes Agentic API examples (Python/TypeScript)
  - Cross-linking between traditional REST API and agentic delegation workflows

- **`GET /api/health` T coverage** — Response includes `teo_coverage` (`latest_teo`, `latest_teo_coverage_pct`, `non_null_returns_symbol_count`, `universe_stock_count`, plus a boolean for sparse latest-session gross returns) derived from `security_history` `returns_gross` vs `symbols` (stocks), using a 10% sparse threshold. `health-v1.json` schema updated; copy synced to Risk_Models.

### Changed

- **OpenAPI tabular exports** — Finalized Parquet/CSV documentation: `application/vnd.apache.parquet` (matches runtime `Content-Type`), shared `FormatQueryTabular` parameter, row schemas `GrossReturnDailyRow` and `BatchAnalyzeExportRow`, `TickerReturnsDailyRow.price_close`, batch export semantics (returns-only long table), CSV examples, and `build:openapi` now mirrors `mcp-server/data/openapi.json`.

## [0.2.0] — 2026-03-24

### Added

- **Developer portal** — Global search over documentation and primary routes (Fuse.js, ⌘K / Ctrl+K). Persistent **Live Demo** control in the top bar that opens a panel with the public demo API key (when `NEXT_PUBLIC_DEMO_API_KEY` is set), one-click copy, and a link to Quickstart; without the env var, Live Demo links to Quickstart. Navbar uses backdrop blur, subtle shadow, gradient primary CTA, and active-route highlighting for clearer hierarchy.

### Changed

- **`riskmodels-py` 0.2.0** (package `packages/riskmodels`) — Version and `__version__` bumped from 0.1.0. **`RiskModelsClient.analyze`** is a documented alias for **`analyze_portfolio`**. **`get_dataset`** (aliases **`get_cube`**, **`get_panel`**) returns an **`xarray.Dataset`** from batch Parquet/CSV long tables when the **`[xarray]`** extra is installed. PyPI trove classifier **Development Status :: 4 - Beta** (was Alpha).

## [2026-03-23] — Phase 2–4 migration: self-contained API

### Added

- **Full agent middleware stack** (`lib/agent/`) — billing, billing-middleware, api-keys, capabilities, cost-estimator, errors, free-tier, rate-limiter, response-utils, schemas, telemetry. All `createAdminClient` calls use `@/lib/supabase/admin`; module-scope singleton anti-patterns removed throughout.
- **DAL layer** (`lib/dal/`) — `risk-engine-v3`, `risk-metadata`, `response-headers`, `secmaster`; direct Supabase queries replacing former gateway HTTP calls.
- **Format response helper** (`lib/api/format-response.ts`) — JSON/Parquet/CSV output.
- **L3 service** (`lib/risk/l3-decomposition-service.ts`) — shared decomposition logic used by route and MCP tools.
- **Redis cache** (`lib/cache/redis.ts`) — Upstash Redis client with in-memory fallback.
- **13 API routes** — `/ticker-returns`, `/l3-decomposition`, `/batch/analyze`, `/metrics/[ticker]`, `/tickers`, `/estimate`, `/health`, `/balance`, `/telemetry`, `/cli/query`, `/auth/provision`, `/auth/provision-free`, `/auth/free-tier-status`.
- **OpenAPI spec** — server URL updated to `https://riskmodels.app/api`; added `/auth/provision-free`, `/auth/free-tier-status`, `/cli/query` path entries.

### Added

- **ERM3 zarr ↔ API ER/HR mapping** — [docs/ERM3_ZARR_API_PARITY.md](docs/ERM3_ZARR_API_PARITY.md) documents zarr-style `L*_ER` / `L*_HR` names vs `POST /batch/analyze` keys (`full_metrics` / `hedge_ratios`), `metrics` whitelist behavior, lineage headers, tolerances, and an example JSON. OpenAPI `BatchFullMetrics` / `BatchHedgeRatios` now describe the full L1/L2/L3 surface and zarr aliases; `BatchAnalyzeResponse` may include `_metadata`.
- **Developer Portal (riskmodels.app)** — Next.js site with auth (GitHub + magic link), Stripe Setup for $20 free credits, API key generation with one-time reveal, methodology docs with KaTeX, API reference, quickstart, examples. Get keys at riskmodels.app/get-key.
- **Vercel deployment** — `DEPLOYMENT.md` with env vars, Supabase/Stripe config; `vercel.json`, `.env.example`; `getAppUrl()` fallback to `VERCEL_URL` for preview deployments.
- **Parquet/CSV format support** — `?format=parquet` or `?format=csv` on `/ticker-returns`, `/returns`, `/etf-returns`; POST body `format` on `/batch/analyze`. Returns binary Parquet or text CSV for bulk export. (Note: `/returns` and `/etf-returns` were later deprecated — `/ticker-returns` now serves both stocks and ETFs. See the Unreleased section.)
- **Cost estimation endpoint** — `POST /api/estimate` returns predicted cost before a request. Authenticated, free.

### Changed

- **Lineage metadata** — All data responses include `_metadata` (model_version, data_as_of, factor_set_id, universe_size, wiki_uri, factors) and headers `X-Risk-Model-Version`, `X-Data-As-Of`, `X-Factor-Set-Id`, `X-Universe-Size`.
- **Billing** — Four previously unbilled endpoints now use `withBilling()`: `metrics/[ticker]` ($0.001), `l3-decomposition` ($0.005), `portfolio/returns` ($0.002/position), `portfolio/risk-index` ($0.005).
- **CORS** — ticker-returns and etf-returns now include CORS headers for browser requests.
- **ETag / 304** — ticker-returns supports `If-None-Match`; returns 304 Not Modified when cached data is fresh.
- **CLI** — `riskmodels estimate` subcommand for pre-flight cost estimates.
