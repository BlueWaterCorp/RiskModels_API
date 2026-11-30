---
title: "For AI agents"
---

For AI agents

# What an agent needs to find, call and cite RiskModels.

The API returns a four-layer risk decomposition and ETF hedge ratios as JSON. Each response states the model version and data date it came from and the price of the call, so an answer built on it can be cited and reconciled to a bill.

[Get an API key](<https://riskmodels.app/get-key>) · [Connector setup](<https://riskmodels.app/docs/agent-integration>)

01 · Discovery

## Machine-readable entry points

None of these needs a key.

| Document | Path | Contents |
| --- | --- | --- |
| Capability manifest | [/.well-known/agent-manifest.json](<https://riskmodels.app/.well-known/agent-manifest.json>) | Capabilities, prices and links to the other documents. |
| OpenAPI specification | [/openapi.json](<https://riskmodels.app/openapi.json>) | The REST contract, with a price on each endpoint. |
| MCP manifest | [/.well-known/mcp.json](<https://riskmodels.app/.well-known/mcp.json>) | Hosted connector endpoints, tools and sign-in. |
| llms.txt | [/llms.txt](<https://riskmodels.app/llms.txt>) | A short index of links; the full reference is /llms-full.txt. |
| Data handling disclosure | [/.well-known/agentic-disclosure.json](<https://riskmodels.app/.well-known/agentic-disclosure.json>) | Retention, storage and training policy. |

02 · First call

## One request with a key

Keys are Bearer tokens. A person gets one at [/get-key](<https://riskmodels.app/get-key>); an agent can register itself with `POST /api/auth/provision`, described in the [integration guide](<https://riskmodels.app/docs/agent-integration>).

**Decompose one stock**

```bash
curl --fail-with-body -X POST "https://riskmodels.app/api/decompose" \
  -H "Authorization: Bearer $RISKMODELS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"ticker":"NVDA"}'
```

Returned 200 with exposure, hedge and hedge_levels blocks when run on {{EXAMPLES_DATE}}.

**Tool definitions**

```bash
npm install -g riskmodels@latest
riskmodels manifest --format anthropic   # or: openai | zed
```

Prints tool definitions for the named framework. Run on {{EXAMPLES_DATE}}.

03 · Provenance

## What every response states

Read from the headers and body of a `POST /api/decompose` response on {{EXAMPLES_DATE}}. History is served from {{HEDGE_RATIO_START}} for hedge ratios and from {{EXPLAINED_RISK_START}} for variance shares; the [methodology](<https://riskmodels.app/docs/methodology>) describes the model.

**Model version**

x-risk-model-version header and _metadata.model_version

**Data date**

x-data-as-of header and _metadata.data_as_of

**Factor set**

x-factor-set-id header and _metadata.factor_set_id

**Price of the call**

x-api-cost-usd header

**Request id**

x-request-id header and _agent.request_id

**Rate limit**

x-ratelimit-limit and x-ratelimit-remaining headers

A request with too little credit returns 402. Prices are on the [pricing page](<https://riskmodels.app/pricing>) and service health on the [status page](<https://riskmodels.app/status>).
