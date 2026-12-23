---
name: risk-decompose
description: >
  Decompose a US stock's risk into market, sector, subsector, and stock-specific
  (residual/idiosyncratic) components using the RiskModels ERM3 cascade (L1/L2/L3),
  with the tradeable ETF hedge ratios each layer implies. Use when asked what is
  driving a name's risk, how idiosyncratic it is, or what an ETF hedge of a given
  leg would mechanically neutralize.
argument-hint: "[ticker]"
---

# Risk decomposition (ERM3 L1/L2/L3)

Decompose the risk of a single US equity into a nested cascade and report the ETF
hedge ratios it implies. This skill is a thin wrapper over the hosted RiskModels
MCP — it calls live tools and reports their outputs. It computes nothing itself.

## What to call

Resolve the symbol first if the user gave a company name (`riskmodels_search`),
then:

- **`riskmodels_decompose`** — the share of risk from the market, sector, subsector and
  residual for one name. Best for "what is driving this stock's risk?"
- **`riskmodels_get_stock_snapshot`** — volatility, market beta, close and market cap, with
  the same shares. Best for "how volatile is it?" and "how much does it move with the market?"
- **`riskmodels_hedge`** — the ETF positions at L1, L2 and L3 and the risk left at each.
  Only when the user asks about hedging or ETF legs; the first two return no hedge data.

## How to read the outputs

- **Shares of risk (`risk_shares`)** are percentages of trailing-year variance that sum to
  about 100. Use these, not ETF positions, to say where variance lives. The market share is
  the stock's total market share. Residual is what no layer explains.
- **Market beta** is how much the stock tends to move per 1% market move. It is not the
  market's share of risk.
- **ETF positions (`hedge_levels` in `riskmodels_hedge`)** are model outputs, as a percent of
  the stock position. Report them as math, e.g. "a SPY short worth 62% of the position".
- **The SPY position at L2/L3 is not the stock's market risk.** The sector and subsector ETFs
  already carry market exposure; the SPY position is what is left after them.

## Boundary

You are an analyst, not an investment adviser. Report the decomposition and what each
hedge leg would mechanically neutralize; never recommend a trade, rebalance, or
assess whether the position is suitable. Always call the tools before stating any
number — never invent figures.

## Example prompts

- `/risk-decompose NVDA`
- "How idiosyncratic is PLTR — how much of its risk is stock-specific?"
- "Show me the L1 vs L2 vs L3 decomposition for XOM and what each ETF leg hedges."
