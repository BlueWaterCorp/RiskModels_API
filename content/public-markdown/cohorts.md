---
title: "Cohort Dispersion — RiskModels"
---

# Dispersion & Opportunity

How much cross-sectional spread there is inside each cohort — a measure of how much there is to select from, not a view on what to select. The current trading date, universe and market factor are shown on the [cohort page](https://riskmodels.app/cohorts).

## Residuals are not zero-mean

ERM3 residuals are estimated without an intercept and therefore retain each stock's alpha. The cross-sectional mean is not zero.

The mean drifts, and its sign is not stable across the sample — a drift figure quoted without its window is meaningless. The current cohort means are in the [cross-section](https://riskmodels.app/cohorts). Fetch the series from [/api/cohorts/series](https://riskmodels.app/api/cohorts/series) to demean over your own window.

## Dispersion cross-section

| Cohort | Residual dispersion | Mean pairwise corr | Effective breadth | Members | Residual mean |
| --- | --- | --- | --- | --- | --- |

`residual_sd` measures how much cross-sectional opportunity exists within a cohort. It is a conditioning and allocation variable, not an alpha source — it multiplies skill and cannot create it. Read it alongside `mean_pairwise_corr`, which separates idiosyncratic dispersion from common movement.

Statistics on a cohort with few members are noise. Filter with `min_names`, and prefer `n_effective` over `n_names` for anything breadth- or power-related — inverse-Herfindahl breadth is far below the headcount when one constituent dominates.

## Dispersion history

[Dispersion chart](https://riskmodels.app/cohorts?window=3y) · [10 years](https://riskmodels.app/cohorts?window=10y) · [Full panel](https://riskmodels.app/cohorts?window=max)

Shaded spans mark days when the cohort factor was computed from a substitute instrument rather than its own. Over long windows this is not a footnote — some cohorts are majority-proxied, and the series there describes a partly different basket.

## What net exposure alone would have earned

Because residuals are not zero-mean, simply being net long a cohort earns its average residual — whether or not anything was selected well. The [drift chart](https://riskmodels.app/cohorts) accumulates each cohort's mean residual over the window: the realized return of a unit of net exposure, before any stock-picking. It is the “drift” half of the question *am I paid for picking stocks, or for being net long the average stock?*

To split your own book's realized residual return into selection and drift, post its positions to `/api/cohorts/pnl-decomposition`. The two components sum to the total exactly — it is an identity, not a fitted attribution.

## Coverage and caveats

- {{COHORT_COVERAGE}}
- Mean pairwise correlation is an identity-based estimator derived from the portfolio-variance relation, not a full pairwise correlation matrix. It is the right quantity but it is an estimate — read it to one or two decimals, no further.
- `cohort_ER` is an incremental attribution (`er_level` minus `er_prev`), not an R-squared share. It can be slightly negative and does not sum to 1. It is the mean member's explained risk at this level, which is a different quantity from `linked_beta_r2` (the cohort factor's fit on its parent).

Realized historical statistics only. Nothing here is a forecast, a rating, or a recommendation to buy or sell any security. Public cohort scope is the market factor plus the sector ETFs in the [public roster](https://riskmodels.app/docs/cohorts).
