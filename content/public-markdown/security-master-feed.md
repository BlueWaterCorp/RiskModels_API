---
title: "Security Master Change Feed — Early Access"
---

Security master change feed · Early access

# A daily, filing-cited record of US equity identity changes

Ticker and name changes, listing status, mergers and reorganizations, and splits, each tied to the SEC filing that supports it. Corrections to earlier editions are published in the open.

[Request free access](<https://riskmodels.app/security-master-feed#join>) · [See a record](<https://riskmodels.app/security-master-feed#format>)

Free for verified investment, research, risk and data professionals. Approved subscribers read current events by email and [private RSS](<https://riskmodels.app/security-master-feed/access>). All data is end-of-day and historical.

01 · Public sample

## The current public sample

{{FEED_NOTE}}

{{FEED_ROWS}}

The feed sample is served at [/security-master-feed/latest.json](<https://riskmodels.app/security-master-feed/latest.json>). A longer dated sample is at [riskmodels.org/events](https://www.riskmodels.org/events).

02 · Contents

## One edition with each daily data release

**Identity and status events**

Ticker and name changes, listing status (Form 25 and 8-K Item 3.01), mergers and reorganizations, and splits.

**A filing behind every event**

Each event carries its effective date and a citation to the SEC filing that supports it.

**Corrections in the open**

Each edition lists changes to facts published in earlier editions: the old value, the new value, the edition it first appeared in, and the reason.

**Point-in-time known-as-of dates**

Every fact carries the edition date on which it became known, so you can reconstruct what was known on any past day.

**Open keys**

FIGI, SEC CIK, the RiskModels security id, and ticker. No identifiers from licensed data feeds.

**Outside scope**

Dividends, tender offers and holder elections; Price and model-value corrections (these go in the full RiskModels release notes); Non-US listings.

Event types are limited to what SEC filings support. The feed is the identity part of each RiskModels data release, the same record the [RiskModels API](<https://riskmodels.app/docs/api>) uses to resolve historical tickers.

03 · Format

## One record, as served

The first event of the public sample, printed as the file returns it. Field names may change during early access; subscribers are told first.

{{FEED_RECORD}}

See `events[0]` in the [public sample](https://riskmodels.app/security-master-feed/latest.json).

04 · Early access

## Request access

- Free to early clients for about the first year
- For investment, research, risk and data professionals; a person reviews each request
- Approved subscribers get email editions and a private RSS address
- A say in the delivery format: email digest, API, or webhook

You confirm your email, then we review the request and email you the decision. Work and academic addresses with a complete profile are ordinarily approved. Personal addresses are reviewed by hand; a firm website or LinkedIn profile helps.

Already approved? [Create your private RSS address](<https://riskmodels.app/security-master-feed/access>). Questions: [service@riskmodels.app](<mailto:service@riskmodels.app>)
