---
description: Decompose a US stock into market / sector / subsector / residual risk (ERM3)
argument-hint: "<ticker e.g. NVDA>"
---

# Risk decompose

Decompose `$ARGUMENTS` using the **risk-decompose** skill and the hosted RiskModels MCP.

1. Resolve the symbol if needed (`riskmodels_search`).
2. Call `riskmodels_decompose`.
3. Answer with each layer's share of risk. Leave out ETFs and hedge ratios unless the user asks how to hedge; then use `riskmodels_hedge`.

Realized/historical only — not investment advice.
