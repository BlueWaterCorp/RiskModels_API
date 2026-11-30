---
title: "Command line"
---

Command line

# The API from a terminal

One npm package wraps the REST endpoints. Output is JSON, so it pipes into other tools.

01 · Install

## Install and check

Needs Node and an [API key](<https://riskmodels.app/get-key>).

```
npm install -g riskmodels@latest
export RISKMODELS_API_KEY=rm_agent_...
riskmodels doctor
```

02 · Commands

## Commands

Each command below was run against production on {{EXAMPLES_DATE}}. `riskmodels --help` lists the rest.

| Command | Returns |
| --- | --- |
| riskmodels doctor | Checks Node, the key and assistant configuration. No request is billed. |
| riskmodels health | Service status from /api/health. Needs no key. |
| riskmodels decompose NVDA | The four risk layers and the ETF hedge for one stock, as JSON. |
| riskmodels agent decompose --tickers AAPL,NVDA | The same for several stocks in one batch request, charged per position. |
| riskmodels estimate --endpoint ticker-returns --params-json '{"ticker":"NVDA","years":5}' | The price of a request before it is sent. The current estimate for this request is {{FIVE_YEAR_RETURNS_PRICE}}. |
| riskmodels balance | Remaining credit on the account that owns the key. |
| riskmodels manifest --format anthropic | Tool definitions for an agent framework (also openai, zed). |
