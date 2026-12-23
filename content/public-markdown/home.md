---
title: "RiskModels API — US equity risk decomposition and ETF hedge ratios"
---

Equity risk data · API

# Daily risk decomposition and ETF hedge ratios for a US equity universe, by API

Each stock is split into market, sector, subsector and residual risk, with the ETF trade that offsets each layer. Delivered by REST, a Python SDK, a command line and a hosted connector for AI assistants.

[Get an API key](<https://riskmodels.app/get-key>) · [Try in Claude or Cursor, no key required](<https://riskmodels.app/#assistant>)

The universe is a dated membership list, so a backtest and a live program can use the same eligible stocks on each date. A key comes with {{STARTER_CREDIT}} of credit and needs no card. End-of-day historical data; not investment advice.

{{METRICS_EXHIBIT}}

Hedge ratio is dollars of the ETF per dollar of stock. Negative is a short and positive is a long.

**How to read this**

Each layer is measured after the ones above it, which is why a hedge ratio can be positive. Share of variance is the share that layer’s hedge removed over the estimation window. The four shares sum to 100%, and a share falls slightly below zero when that hedge added variance. The response states the model version and data date; the estimation window is described in the [methodology](<https://riskmodels.app/docs/methodology>).

A key comes with {{STARTER_CREDIT}} of credit and needs no card. End-of-day historical data; not investment advice.

01 · First call

## One request, one response

The request below returns the table above. The response is printed as returned, cut to the three-ETF hedge and the model metadata.

**Request**

**curl**

```bash
curl https://riskmodels.app/api/metrics/NVDA \
  -H "Authorization: Bearer $RISKMODELS_API_KEY"
```

Needs an API key. Costs {{METRICS_PRICE}} per request.

**Python**

```python
# pip install "{{SDK_PIP_SPEC}}"
from riskmodels import RiskModelsClient

client = RiskModelsClient.from_env()   # reads RISKMODELS_API_KEY
row = client.get_metrics("NVDA")
print(row["l3_residual_er"], row["l3_market_hr"])
```

The SDK returns the same fields under short names.

**Command line**

```bash
npm install -g riskmodels@latest
riskmodels decompose NVDA
```

Needs Node.js 18 or later and RISKMODELS_API_KEY.

{{METRICS_RESPONSE}}

{{HOME_COVERAGE}}

- [{{HEDGE_ETF_COVERAGE}}](https://riskmodels.app/api/data/etf/universe?cascade=true)
- {{METRICS_PRICE}} per request for one stock’s metrics. [Pricing](https://riskmodels.app/pricing)

02 · Products

## What the API returns

{{PRODUCTS}}

Prices are read from the same price list the API bills from. Every endpoint, with parameters and response fields, is in the [API reference](<https://riskmodels.app/api-reference>); the machine-readable file is [openapi.json](<https://riskmodels.app/openapi.json>).

### The universe is a dated membership list

Membership is a market-capitalization rank, set at each month-end and applied to the following month, with a daily check that the stock had a usable price. The list for any past trading day can be requested, and it includes companies that have since delisted. A program that takes its stocks from this list on each date researches and trades the same eligible set, and a backtest holds only the stocks that were members on each date. The current count is in /api/health.

Described in the [universe members guide](<https://riskmodels.app/docs/universe-members>).

**Members on a past date**

```bash
{{UNIVERSE_CALL}}
```

{{UNIVERSE_EXAMPLE_NOTE}}

03 · Assistants

## Connect an AI assistant

The hosted connector gives an assistant the same data as tools. Sign-in is in the browser; calls are billed to the signed-in account at the prices above.

1. In Claude, open Settings, then Connectors, then Add custom connector, and paste this address. `https://riskmodels.app/api/mcp/sse`
2. Choose Connect, sign in once and approve. No API key is pasted; the tools load after approval.
3. Send a first prompt that calls the data tools. Call riskmodels_compare with tickers ["AAPL","NVDA"]. Then call riskmodels_decompose on AAPL and on NVDA. Quote the market share and residual share of risk for each stock from the tool results. Do not answer from training data.

| Client | Address or command |
| --- | --- |
| Claude | riskmodels.app/api/mcp/sse |
| ChatGPT | riskmodels.app/api/mcp/openai |
| Other clients | riskmodels.app/api/mcp |
| Local, with a key | npx -y riskmodels@latest install |

[Connector setup](<https://riskmodels.app/docs/agent-integration>) · [For agents](<https://riskmodels.app/for-agents>) · [llms.txt](<https://riskmodels.app/llms.txt>)

04 · Event feed

## Identity and listing events, each cited to a filing

A separate daily record of ticker and name changes, delistings, mergers and splits for US equities. The rows below are the current public sample; approved subscribers receive current events by email and private RSS.

{{FEED_ROWS}}

The current public sample is served at [/security-master-feed/latest.json](https://riskmodels.app/security-master-feed/latest.json).

[Request feed access](<https://riskmodels.app/security-master-feed/access>)

05 · Method

## Method and evidence

The four shares of variance sum to one by construction, which is an accounting identity. Evidence on accuracy is in the published papers, which state what has been tested and how.

- [Model design](<https://riskmodels.org/methodology?utm_source=riskmodels-app&utm_medium=site&utm_campaign=cross-site>) Factor definitions, the order of the regressions and how hedge ratios are built. On riskmodels.org.
- [One position, four bets](<https://riskmodels.org/research/part-1-hidden-concentration?utm_source=riskmodels-app&utm_medium=site&utm_campaign=cross-site>) Worked decompositions of paired large-capitalization stocks. On riskmodels.org.
- [Risk structure in 13F filings](<https://riskmodels.org/research/part-2-risk-structure-13f-filings?utm_source=riskmodels-app&utm_medium=site&utm_campaign=cross-site>) The same decomposition applied to reported institutional books. On riskmodels.org.
- [Field definitions](<https://riskmodels.app/docs/methodology>) What each returned field means and how it is computed.

06 · Pricing

## Pay per request; licenses for firms

A new account receives {{STARTER_CREDIT}} of credit at sign-in, with no card. After that, requests draw on prepaid credit at the listed prices. Firms that need redistribution or internal-use terms take an annual license.

[See prices and licenses](<https://riskmodels.app/pricing>)

07 · Operations

## Status and records

See [GET /api/health](https://riskmodels.app/api/health) for service status, database latency and coverage. Per-endpoint latency and success rates are on the [status page](https://riskmodels.app/status).

- [Changelog](<https://riskmodels.app/docs/changelog>)
- [OpenAPI file](<https://riskmodels.app/openapi.json>)
- [Terms and disclosures](<https://riskmodels.app/legal>)
- [service@riskmodels.app](<mailto:service@riskmodels.app>)
