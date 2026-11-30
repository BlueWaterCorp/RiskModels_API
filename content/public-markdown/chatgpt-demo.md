---
title: "RiskModels in ChatGPT — Demo"
---

ChatGPT app demo

# A long/short book, decomposed in ChatGPT

The RiskModels app reads a linked sample brokerage book of {{DEMO_LONGS}} longs and {{DEMO_SHORTS}} shorts, then breaks its risk into market, sector, subsector and stock-specific parts and lists the ETF trades that would neutralize the modeled exposures.

Unedited screen recording ({{DEMO_DURATION}}). Sample portfolio data; no personal account information. [Video]({{DEMO_VIDEO_SRC}}). [Read a shared ChatGPT conversation with the same prompts](<{{DEMO_SHARE_URL}}>).

## Prompts in the recording

1. Show my linked sample brokerage positions, including longs and shorts.
2. Summarize the total long exposure, short exposure, net exposure, and gross exposure.
3. Which positions are the largest by absolute market value?
4. Use RiskModels to break down the portfolio's exposure by sector.
5. Identify the positions contributing the most systematic and residual risk.
6. What ETF trades would neutralize the portfolio at the recommended hedge level?
7. Explain the results in plain English for an investor.

The integration is read-only. It reads positions and returns analytics; it does not place, modify or cancel orders.
