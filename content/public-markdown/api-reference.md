---
title: "API reference"
---

# API reference

Endpoints, parameters, response fields and the price of each request. The machine-readable contract is [openapi.json](https://riskmodels.app/openapi.json).

## Core Outputs You Actually Care About

The RiskModels API’s primary value is a clean, additive, hierarchical decomposition of risk and return.

Hedge Ratios (HR)

Dollar-notional ratios. “How many dollars of SPY (or XLK, or SMH) do I need to trade to neutralize this layer?”

`l3_mkt_hr, l3_sec_hr, l3_sub_hr`

Explained Risk (ER)

Variance fractions. How much of the stock’s risk is coming from each layer. They add to ~100%.

`l3_mkt_er, l3_sec_er, l3_sub_er, l3_res_er`

Residual Component

What remains after stripping market, sector, and subsector. This is the closest thing the model has to “stock-specific” or manager-driven return/risk. Look for `l3_res_er` (explained) and residual returns in the time-series endpoints.

Best Residual — Lstar Dispatch

For some stocks the subsector ETF explains little variance. **Lstar** is the recommended cascade depth ERM3 publishes per stock and date — L3 only when subsector hedging earns its place, L2 when only sector does, L1 otherwise. An explicit threshold applies the legacy {{LSTAR_THRESHOLD}} marginal-ER rule.

`lstar_rr` returns the residual *at the level the model actually picked*; `lstar_level` (1/2/3/null) tells you which level. Prefer these over a blind `l3_rr` for panel queries — fixed-L3 overstates residual cleanness when subsector signal is weak.

Industry peer β

Vasicek peer-β cross-section by industry × cascade level — what the model thinks an industry’s typical β is, plus how dispersed its members are.

`GET /api/industry-panel` — the macro / sector-rotation surface.

Universe rank screen

Server-side percentile / decile / sector filters over the full ranking cross-section. The stat-arb cross-section in one call.

`POST /api/rankings/screen` — rows sorted by `rank_ordinal`.

Panel Lstar history

Per-ticker daily Lstar level + dispatched residual return for multiple tickers in one request. The history companion to `lstar_rr` in MetricsV3.

`POST /api/batch/lstar` — {{BATCH_LSTAR_PRICE}}.

Best endpoints for these outputs: **/metrics/{ticker}**, **/ticker-returns**, **/returns-decomposition**, **/industry-panel**, **/rankings/screen**, and **/batch/lstar**.

## Fastest way to get started with agents

Paste one line into any AI chat (Claude, ChatGPT, Grok, Gemini web, Cursor). The agent reads riskmodels.app, makes a live metrics call, and quotes residual explained-risk from the JSON. It runs in the chat window.

**Paste this into a fresh chat (copy & paste)**

Fetch https://riskmodels.app/llms.txt. Then GET https://riskmodels.app/api/metrics/AAPL and GET https://riskmodels.app/api/metrics/NVDA using the Bearer key from that file (or POST /api/auth/provision-free). Quote l3 residual explained-risk and the L3 hedge ratios from the JSON. Do not answer from training data.

Want it permanently in Claude or Cursor? Settings → Connectors → Add custom connector → paste `https://riskmodels.app/api/mcp/sse` and Connect — sign in, no key needed. ChatGPT Plus: Developer mode under Apps & Connectors. Grok: `grok.com/connectors` → Custom. Gemini: CLI or Enterprise (consumer web uses REST only). Details in the [agent integration guide](<https://riskmodels.app/docs/agent-integration>).

[Install + MCP guide](<https://riskmodels.app/installation>)

Example prompt starters

“I want to understand how much of my portfolio's risk is truly residual vs coming from sector and subsector bets.”

“Help me generate dynamic ETF hedges for my top 20 long positions using L3 decomposition.”

“I'm looking at several 13F filers — decompose their recent filings into market, thematic, and stock-specific risk.”

“For my concentrated healthcare book, show me names where residual risk is high but the market is pricing in a lot of sector beta.”

Common high-value agent use cases: portfolio residual analysis, dynamic hedging, 13F decomposition, manager skill attribution, and pre-trade risk screening.

Python SDK highlights

CLI — fastest for terminal/agents

```
riskmodels metrics NVDA
riskmodels l3 NVDA
riskmodels returns ticker NVDA --years 3
```

Python SDK (nice names + DataFrames)

```python
from riskmodels import RiskModelsClient
client = RiskModelsClient.from_env()
print(client.metrics("NVDA").l3_res_er)
df = client.ticker_returns("NVDA", years=3)
```

CLI: `npx -y riskmodels@latest install` registers MCP and the five playbook skills. SDK renames fields (l3_mkt_hr → l3_market_hr) with semantic metadata.

[Full Python SDK docs →](<https://riskmodels.app/installation>)

Full OpenAPI 3.0.3 specification available for download and tooling integration. [OpenAPI JSON](https://riskmodels.app/openapi.json) · [Browser reference](https://riskmodels.app/api-docs.html)

{{ENDPOINT_REFERENCE}}
