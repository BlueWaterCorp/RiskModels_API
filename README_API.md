# RiskModels API Documentation

[![Live Docs](https://img.shields.io/badge/Live%20Docs-riskmodels.net%2Fdocs%2Fapi-6366f1)](https://riskmodels.net/docs/api/erm3)
[![OpenAPI](https://img.shields.io/badge/OpenAPI-3.0.3-85ea2d)](OPENAPI_SPEC.yaml)

This repository is the **authoritative public API reference** for the [RiskModels](https://riskmodels.net) equity risk model API.

- **Live interactive docs:** [riskmodels.net/docs/api/erm3](https://riskmodels.net/docs/api/erm3)
- **Issues & feature requests:** [Open an issue](https://github.com/BlueWaterCorp/RiskModels_API/issues)

---

## Overview

The RiskModels API provides institutional-grade equity risk analysis for AI agents and quantitative applications:

- **Daily factor decompositions** — market, sector, and subsector explained-risk fractions for ~3,000 US equities
- **Hedge ratios** — dollar-denominated ETF hedge amounts at three precision levels (L1 market-only, L2 market+sector, L3 full three-ETF)
- **Historical time series** — split- and dividend-adjusted daily returns plus rolling hedge ratios going back to 2000
- **AI-agent ready** — machine-readable manifest at `/.well-known/agent-manifest`, per-request billing via prepaid balance

**Data coverage:** Universe `uni_mc_3000` (~3,000 top US stocks), date range 2000 to present (deep panel; stock-specific skill series from ~2001), updated daily.

---

## Why The Engine Is Different

RiskModels is not built on a naive ticker-snapshot pipeline. The ERM3 engine is designed around a few choices that matter for quantitative users:

- **Time-safe construction** — the engine is built to avoid common forms of forward contamination, including recycled tickers, snapshot shares, and retroactive universe contraction
- **Security Master discipline** — ticker-level outputs sit on top of a point-in-time identity layer designed for symbol changes, identifier continuity, classification lookup, and historically defensible shares data
- **Hierarchical structure** — the model explicitly separates market, sector, and subsector risk rather than flattening everything into a single omnibus factor view
- **Executable hedge outputs** — the published hedge ratios are intended to be used directly with liquid raw ETFs at trade time, even though hierarchical estimation happens under the hood
- **Adjusted return series** — split- and dividend-adjusted returns improve economic consistency across long horizons and corporate actions

These choices do not eliminate model risk, but they make the API better suited for backtests, neutralization workflows, and portfolio diagnostics where identity continuity and tradeable hedges matter.

---

## Quick Start

### TypeScript (Browser / Node.js)

```typescript
const resp = await fetch("https://riskmodels.app/api/metrics/NVDA", {
  headers: { Authorization: "Bearer rm_agent_live_..." },
});
const m = await resp.json();
const met = m.metrics;

// L3 hedge: ETF notionals per $1 of stock (wire keys: l3_*_hr / l3_*_er)
console.log("SPY hedge:    ", met.l3_mkt_hr);   // e.g. 1.28
console.log("Sector hedge: ", met.l3_sec_hr); // e.g. 0.24
console.log("Residual ER:  ", met.l3_res_er); // e.g. 0.54 (54% idiosyncratic)
```

### Python (Jupyter / Backend)

```python
import requests

API_KEY  = "rm_agent_live_..."
HEADERS  = {"Authorization": f"Bearer {API_KEY}"}

# Get latest metrics for NVDA (HR/ER live under `metrics`; wire keys use l3_*_hr / l3_*_er)
m = requests.get("https://riskmodels.app/api/metrics/NVDA", headers=HEADERS).json()
met = m["metrics"]
print(f"Residual Risk:  {met['l3_res_er']:.1%}")   # idiosyncratic share (example)
print(f"Market Hedge:   {met['l3_mkt_hr']:.2f}")   # SPY notional per $1 stock (dollar_ratio)
print(f"Vol (23d):      {met['vol_23d']}")         # see SEMANTIC_ALIASES.md for units
```

### cURL

```bash
curl -X GET "https://riskmodels.app/api/metrics/NVDA" \
  -H "Authorization: Bearer rm_agent_live_..."
```

---

## Core Endpoints

| Endpoint | Method | Description | Cost |
|---|---|---|---|
| `/api/ticker-returns` | GET | Daily returns, price, and **L3** hedge ratios + explained risk (rolling), up to 15y; for L1/L2 **history** use `/api/l3-decomposition` or `/api/data/security-history/...` (see OpenAPI) | $0.005/call |
| `/api/metrics/{ticker}` | GET | Latest snapshot: L1/L2/L3 HR/ER, optional returns-decomposition fields `l1_cfr`…`l3_rr` when synced, `vol_23d`, price, market cap, `stock_var`; sector/subsector ETFs in `meta` | $0.005/call |
| `/api/l3-decomposition` | GET | Monthly historical HR/ER time series | $0.005/call |
| `/api/correlation` / `/api/metrics/{ticker}/correlation` | POST / GET | Macro factor correlation (VIX, Bitcoin, Gold, Oil, DXY, UST 10y–2y); see [SEMANTIC_ALIASES.md](SEMANTIC_ALIASES.md) | $0.002–$0.005/call |
| `/api/batch/analyze` | POST | Multi-ticker batch up to 100, 25% cheaper per position | $0.002/position |
| `/api/tickers` | GET | Ticker universe search, MAG7 shortcut (whole universe with `include_metadata=true` needs a key or a signed-in session) | Free |
| `/api/balance` | GET | Account balance and rate limits | Free |
| `/api/invoices` | GET | Invoice history and spend summary | Free |
| `/api/health` | GET | Service health | Free |
| `/.well-known/agent-manifest` | GET | AI agent discovery manifest | Free |

Pricing model: prepaid balance (Stripe). Cached responses are free. Minimum top-up: $10.

### Data plane (`/api/data/*`)

Extra **read** routes under `/api/data/` expose the V3 Supabase shape directly (e.g. `symbols`, long-form `security_history` by metric key, `security_history_latest`, `trading_calendar`, landing cache). They are **not** fully mirrored in [OPENAPI_SPEC.yaml](OPENAPI_SPEC.yaml). Public reads work with **no** `Authorization` header. User API keys (`rm_agent_*` / `rm_user_*`) may be sent on these routes without affecting access. When `RISKMODELS_API_SERVICE_KEY` is set, matching `Authorization: Bearer <service key>` is reserved for future gateway-only behaviors; see [lib/gateway-auth.ts](lib/gateway-auth.ts).

---

## Key Concepts

### RR — Residual Risk

**Definition:** Unexplained variance after hedging all three factors (market, sector, subsector).

**Formula:** `RR = 1 - (l3_market_er + l3_sector_er + l3_subsector_er)`

**Use cases:**
- Screen for high RR (> 0.5) to identify alpha opportunities
- Risk budgeting: allocate capital to stocks with sufficient idiosyncratic capacity
- Portfolio construction: balance factor exposure vs. stock-specific risk

### HR — Hedge Ratio

**Definition:** Dollar amount of factor ETF to short per $1 of stock position.

**Example:** `l3_market_hr = 1.28` means short $1.28 of SPY for every $1.00 long in the stock.

**Use cases:**
- Construct market-neutral or factor-neutral portfolios
- Calculate hedge notionals: `hedge_notional = position_size_usd × hr_field`

### ER — Explained Risk

**Definition:** Fraction of stock variance explained by the factor regression (R-squared).

**Hierarchy:**
- **L1**: Market-only (SPY) — 1 hedge trade
- **L2**: Market + GICS sector ETF — 2 hedge trades
- **L3**: Market + sector + GICS subsector ETF — 3 hedge trades, maximum granularity

### Returns decomposition (`l*_cfr` / `l*_rr`)

Optional **daily simple return** metrics (`l1_cfr`, `l1_rr`, …, `l3_rr`) may appear under `metrics` when the ERM3 pipeline has synced **returns decomposition** from `ds_erm3_returns_*` into Supabase. They are **not** hedge ratios and **not** explained-risk fractions (`l*_res_er`). The Python SDK maps them to names like `l1_combined_factor_return` and `l3_residual_return` (see [SEMANTIC_ALIASES.md](SEMANTIC_ALIASES.md)). Portal: [Returns decomposition metrics](https://riskmodels.net/docs/returns-decomposition-metrics).

**ERM3 sync (source repo, not this package):** use dataset coverage that includes **`returns_decomp`**, CLI **`--returns-decomp-tickers`** (`mag7`, `all`, or explicit tickers), or Python **`run_sync(..., returns_decomp_tickers=...)`**. See [docs/planning/ERM3_V3_RETURNS_DECOMP_SUPABASE_PROPAGATION.md](docs/planning/ERM3_V3_RETURNS_DECOMP_SUPABASE_PROPAGATION.md).

---

## Documentation

| Document | Description |
|---|---|
| [OPENAPI_SPEC.yaml](OPENAPI_SPEC.yaml) | Complete OpenAPI 3.0.3 contract with request/response schemas |
| [SEMANTIC_ALIASES.md](SEMANTIC_ALIASES.md) | Field definitions, units, formulas, dataset coverage, returns decomposition (`l*_cfr` / `l*_rr`) |
| [AUTHENTICATION_GUIDE.md](AUTHENTICATION_GUIDE.md) | Bearer token, Supabase JWT, AI agent provisioning flow |
| [RESPONSE_METADATA.md](RESPONSE_METADATA.md) | `_agent` block schema, response headers, pricing table, cache behaviour |
| [ERROR_SCHEMA.md](ERROR_SCHEMA.md) | All error codes, HTTP statuses, and recovery patterns |
| [VALIDATION_HELPERS.md](VALIDATION_HELPERS.md) | Python + TypeScript data quality checks |

---

## Examples

**Python** (`examples/python/`):
- [`quickstart.py`](examples/python/quickstart.py) — Hedge a single stock: fetch and display latest hedge ratios
- [`hedge_portfolio.py`](examples/python/hedge_portfolio.py) — Hedge a portfolio: batch endpoint, weighted portfolio ratios
- [`factor_risk_table.py`](examples/python/factor_risk_table.py) — Factor risk attribution table (L3 decomposition)
- [`precision_hedge_chart.py`](examples/python/precision_hedge_chart.py) — Cumulative return chart: stock vs. hedge layers
- [`ai_risk_analyst.py`](examples/python/ai_risk_analyst.py) — GPT-4o + live factor data: AI risk Q&A

**TypeScript** (`examples/typescript/`):
- [`quickstart.ts`](examples/typescript/quickstart.ts) — Single stock hedge ratios and notional calculator
- [`hedge_portfolio.ts`](examples/typescript/hedge_portfolio.ts) — Portfolio batch analysis with notional hedge amounts

---

## Authentication

All data endpoints require:
```
Authorization: Bearer rm_agent_live_<random>_<checksum>
```

Get your key at [riskmodels.net/settings](https://riskmodels.net/settings) → API Keys, or provision programmatically via `POST /api/auth/provision` (JSON body `agent_name`, `agent_id`, `contact_email`; free-tier limits until the contact email is confirmed). See [AUTHENTICATION_GUIDE.md](AUTHENTICATION_GUIDE.md) for full details including the AI agent provisioning flow.

---

## Deployment (operators)

- **GCS Zarr + API (GCP step 1–2, Doppler/Vercel, smoke tests):** [docs/DEPLOY_ZARR_GCS_API.md](docs/DEPLOY_ZARR_GCS_API.md) — links bucket layout, read-only SA, env vars, and shipping the Next.js app. Architecture: [docs/API_HISTORY_SUPABASE_AND_ZARR.md](docs/API_HISTORY_SUPABASE_AND_ZARR.md).

---

## Support

- **Issues & feature requests:** [github.com/BlueWaterCorp/RiskModels_API/issues](https://github.com/BlueWaterCorp/RiskModels_API/issues)
- **API support email:** [service@riskmodels.app](mailto:service@riskmodels.app)
- **Interactive docs:** [riskmodels.net/docs/api/erm3](https://riskmodels.net/docs/api/erm3)
- **Status:** [riskmodels.net/status](https://riskmodels.net/status) · API metrics [riskmodels.app/api/status](https://riskmodels.app/api/status)
