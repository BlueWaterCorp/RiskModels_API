---
title: "Quickstart"
---

Quickstart

# Make a first request

Every route below returns the same data: the risk decomposition and ETF hedge ratios for one stock. Each needs an API key, and the request costs {{METRICS_PRICE}} against the {{STARTER_CREDIT}} of credit a new key carries.

[Get an API key](<https://riskmodels.app/get-key>) · [Read the reference](<https://riskmodels.app/api-reference>)

The examples on this page were run against production on {{EXAMPLES_DATE}}.

01 · HTTP

## curl

Set `RISKMODELS_API_KEY` in the shell, then send one request. The response is JSON; the fields are defined in the [API reference](<https://riskmodels.app/api-reference>).

```
export RISKMODELS_API_KEY=rm_agent_...
```

```bash
curl https://riskmodels.app/api/metrics/NVDA \
  -H "Authorization: Bearer $RISKMODELS_API_KEY"
```

02 · Python

## Python SDK

The SDK returns one row with readable field names: `l3_residual_er` is the residual share of variance and `l3_market_hr` the market hedge ratio.

```
python3 -m pip install "{{SDK_PIP_SPEC}}"   # Python 3.10+
export RISKMODELS_API_KEY=rm_agent_...
```

```python
from riskmodels import RiskModelsClient

client = RiskModelsClient.from_env()   # reads RISKMODELS_API_KEY
row = client.get_metrics("NVDA")
print(row["l3_residual_er"], row["l3_market_hr"])
```

Printed {{PYTHON_FIRST_CALL_OUTPUT}} on {{EXAMPLES_DATE}}.

03 · Command line

## Command line

`riskmodels doctor` checks Node, the key and the assistant configuration on the machine. `decompose` prints the four layers as JSON. More commands are on the [command line page](<https://riskmodels.app/cli>).

```
npm install -g riskmodels@latest
export RISKMODELS_API_KEY=rm_agent_...
riskmodels doctor
```

```
riskmodels decompose NVDA
```

04 · Assistants

## AI assistant

The hosted connector needs no key: sign in once in the browser. For a local setup with a key, the installer writes the server entry into the assistant configurations it finds.

1. In Claude, open Settings, then Connectors, then Add custom connector, and paste this address. `https://riskmodels.app/api/mcp/sse`
2. Choose Connect, sign in once and approve. No API key is pasted; the tools load after approval.
3. Send a first prompt that calls the data tools. Call riskmodels_compare with tickers ["AAPL","NVDA"]. Then call riskmodels_decompose on AAPL and on NVDA. Quote the market share and residual share of risk for each stock from the tool results. Do not answer from training data.

```
RISKMODELS_API_KEY=rm_agent_... npx -y riskmodels@latest install --dry-run
# prints the planned changes; rerun without --dry-run to write them
```

Other clients and addresses are on the [connector setup page](<https://riskmodels.app/docs/agent-integration>). Machine-readable instructions for agents are in [llms.txt](<https://riskmodels.app/llms.txt>).
