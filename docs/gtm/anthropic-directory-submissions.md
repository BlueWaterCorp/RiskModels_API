# Anthropic directory submissions — RiskModels

**Date:** 2026-09-02 · **Backlog:** E.24 (Connectors) · E.30 (plugin packaging)  
**Status:** Code ready for CEO/ops submit. Do **not** wait on [financial-services#289](https://github.com/anthropics/financial-services/pull/289).

Two separate Anthropic products. Submit both.

---

## 1. Claude plugin directory (skills / Cowork / Claude Code)

| Field | Value |
| --- | --- |
| Form | https://platform.claude.com/plugins/submit (or claude.ai Team/Enterprise Directory) |
| Public GitHub URL | **https://github.com/BlueWaterCorp/riskmodels-plugin** |
| Marketplace name | `riskmodels` |
| Plugin id | `riskmodels@riskmodels` |
| Version | `0.2.0` |
| Tagline (≤55 chars) | Equity risk, PIT fundamentals, ETF hedges via MCP |
| Description | L1/L2/L3 equity risk decomposition with tradeable hedge ratios, residual (Lstar) signal, cross-sectional rankings, and point-in-time quarterly fundamentals with a CAPM cost-of-capital layer. Wraps the hosted RiskModels MCP at riskmodels.app. Realized/historical data only; not investment advice. |
| Categories | finance, analytics |
| Homepage | https://riskmodels.app |
| Docs | https://riskmodels.app/docs/agent-integration |
| Privacy | https://riskmodels.app/privacy → https://riskmodels.net/privacy |
| License | Apache-2.0 |
| Validate (local) | `claude plugin validate` on `plugins/riskmodels` and marketplace root — **passed 2026-09-02** |

Install smoke (already verified locally):

```bash
claude plugin marketplace add BlueWaterCorp/riskmodels-plugin
claude plugin install riskmodels@riskmodels
```

SSOT edits: `RiskModels_API/claude-plugin/`. Publish: `scripts/sync-claude-plugin.sh` then push `riskmodels-plugin`.

---

## 2. Connectors directory (hosted MCP — E.24)

| Field | Value |
| --- | --- |
| Portal | Claude.ai → Organization settings → Directory (Team/Enterprise Owner) |
| Server URL | **https://riskmodels.app/api/mcp/sse** |
| Transport | Streamable HTTP (SSE path; clients use Streamable HTTP) |
| Auth | **OAuth with DCR** (`POST /api/oauth/register`, PKCE S256) — E.20 complete |
| Docs | https://riskmodels.app/docs/agent-integration |
| Privacy | https://riskmodels.app/privacy (or https://riskmodels.net/privacy) |
| Support | support contact = CEO / ops email used on OpenBB listing |
| Icon | Same square as OpenBB listing (`Logos/RiskModels_Square` / openbb listing assets) |
| Categories | finance / analytics |
| Escalation | mcp-review@anthropic.com |

### Pre-submit checklist

- [x] Tool `title` + `readOnlyHint` on hosted MCP tools (audited 2026-09-02 — no missing titles)
- [x] OAuth AS + protected-resource well-knowns live (`/.well-known/oauth-authorization-server` 200)
- [x] Custom connector path CEO-verified historically (E.20)
- [x] Every tool executed via MCP Inspector CLI against the hosted server: 37/37 succeeded 2026-10-10, re-run after #426, with failure cases flagged isError ([record](./mcp-tool-test-2026-10-10.md))
- [x] Generic reader GET-only; descriptions factual (no presentation commands or tool-invocation instructions); docs URL in reader description (#426)
- [x] Logging/telemetry audit: no tool arguments logged by the MCP route; POST bodies not stored (see record, Data handling)
- [x] `/privacy` on `.app` redirects to `.net` (next.config — deploy with this change)
- [ ] CEO: Team/Enterprise org + Directory permission
- [ ] CEO: populated reviewer account (MAG7 or paid key) + Connect → tools load
- [ ] CEO: submit + track dashboard; close E.24 when listed

### Listing copy (portal)

Rewritten 2026-12-19 from the 26 live tools and resubmitted for review the same day. The description matches the
portal's count of 1,939 characters. Portal limits: name 100 characters, one-liner 200, description 2,000, at
least three example prompts (https://claude.com/docs/connectors/building/submission, directory policy 3.E).

**Name:** RiskModels

**One-liner:** US equity factor risk, ETF hedge ratios, portfolio exposure, and fund, 13F and ETF holdings. Read-only, end-of-day data.

**Description:**

```text
RiskModels gives Claude read-only access to US equity risk data from the ERM3 factor model. It separates each stock's risk into market, sector, subsector and stock-specific parts and gives the ETF hedge ratios for each layer.
- Stocks: see risk by layer, compare up to 100 tickers, get daily returns split into factor and stock-specific parts, and size an ETF hedge for a position.
- Portfolios: measure the risk of a long-only or long/short book, find the ETF trades that would offset its market, sector and subsector exposure, and separate stock selection from drift in past results.
- Funds and managers: look up mutual funds, 13F filers and ETFs, with holdings, concentration, history and active share against style benchmarks.
- Markets: rank and screen stocks, find peers, and pull macro factor and sector ETF returns.
- Fundamentals: point-in-time quarterly ratios and cost of capital, using only filings available on the date you choose.

If you link a brokerage account on riskmodels.net, Claude can also read those positions. The connector cannot place trades, move money or change your account.

You sign in with a RiskModels account. New accounts receive $20 of credit with no card required. Most tools charge per call from that credit; current prices are at riskmodels.app/pricing.

Data is historical and updated at end of day. Fund and 13F holdings follow the latest filings, so they lag the market. Results are model estimates for research and information. They are not forecasts or investment advice.

Try asking:
- Break down NVDA's risk into market, sector, subsector and stock-specific parts, and show the ETF hedge for a $100,000 position.
- Compare the risk of AAPL, MSFT and NVDA side by side.
- I am long $50,000 of NVDA and short $30,000 of AMD. What is my market exposure, and which ETF trades would offset it?
- Show Fidelity Contrafund's largest holdings and Berkshire Hathaway's largest reported 13F positions.
```

**Use cases (shown to reviewers only, three at most):** analyze single-stock risk; analyze portfolio risk; research
point-in-time fundamentals. The public example prompts are in the description.

**Prerequisites (text proposed for the portal; the submitted wording was not recorded):** A RiskModels account, which users can create when they connect. New accounts receive $20 of credit with no card required, and most tools charge per call from that credit. Users connect to the hosted MCP server and approve access through OAuth. No local installation or manually entered API key is required. Linking a brokerage account on riskmodels.net is optional and only needed to read the user's own positions.

**Tool list:** synced from the server 2026-12-19 (26 tools, 5 prompts). Sync again after any change to tool or prompt names. `riskmodels_hedge` was added 2026-12-22 (27 tools): sync pending.

**Reads or writes:** reads only.

**Data handling:** first-party API (riskmodels.app). The connector can return the signed-in user's own linked brokerage positions. No health data, no sponsored content, no financial transactions.

---

## CEO actions (cannot be done from agent session)

1. ~~Push `BlueWaterCorp/riskmodels-plugin`~~ — done 2026-09-02 (`75739e1` v0.2.0 on `main`).
2. Submit plugin GitHub URL to plugin directory.
3. Submit MCP URL to Connectors directory with OAuth DCR.
4. Deploy RiskModels_API so live `/privacy` redirect + `/llms.txt` plugin block ship.
5. Update `MASTER_BACKLOG.md` E.24 when dashboard shows submitted/listed.
