---
title: "Pricing"
---

Pricing

# Pay per request. Annual licenses for firms.

A new account receives {{STARTER_CREDIT}} of credit at sign-in, with no card. After that, each successful request draws on prepaid credit at the prices below. There is no subscription and no seat fee.

[Get an API key](<https://riskmodels.app/get-key>) · [Annual licenses](<https://riskmodels.app/pricing#licenses>)

01 · Self-serve API · request prices

## What each request costs

Only successful requests are billed. A cached response is free.

{{BASELINE_PRICES}}

{{PREMIUM_PRICES}}

Keys that recorded a paid request before {{PRICE_EFFECTIVE}} keep their earlier prices through {{PRICE_GRANDFATHER_UNTIL}}. See the [complete API price list](https://riskmodels.app/api/pricing).

{{MONTHLY_EXAMPLES}}

These are illustrations at {{TRADING_DAYS}} trading days a month. Repeat requests served from cache would lower each figure.

02 · Self-serve API · credit

## Credit, top-ups and limits

The {{STARTER_CREDIT}} of sign-in credit stays on the account until it is spent. Refill amounts are {{REFILL_AMOUNTS}}. Automatic refill is off until you turn it on; when on, the card is charged for the chosen amount when the balance falls below a threshold (default {{REFILL_THRESHOLD}}). With refill off, a request made on an empty balance returns `402`.

For higher limits, email [service@riskmodels.app](mailto:service@riskmodels.app).

03 · Institutional · annual licenses

## Desk, Firm and Production

Annual licenses are for teams that need a named contact, a service level, or a fixed model version. Service levels and usage rights are defined in the signed agreement.

{{ANNUAL_LICENSES}}

A scoped proof of concept on public data is typically {{PROOF_OF_CONCEPT}} and is credited toward a Desk or Firm license. Manager-research work on holdings is scoped on top of a license. RiskModels provides analytics and research tooling, not investment advice or manager recommendations. [Ask about scope](<mailto:service@riskmodels.app?subject=Institutional%20engagement>).

04 · Questions

## Billing questions

**I already have a key. Do my rates change?**

Keys that recorded a paid call before {{PRICE_EFFECTIVE}} keep the prior per-endpoint rates through {{PRICE_GRANDFATHER_UNTIL}}. After that date every key bills the current schedule. New keys are billed at the current schedule from the first call. Cached responses remain free.

**Do my free credits expire?**

Your {{STARTER_CREDIT}} in free credits stay on the account until spent. Your API key requires at least one call every 90 days to stay active. After 90 days of complete inactivity the key is automatically deactivated for security and stays on the account. You can reactivate instantly from your dashboard or by making any API call.

**What happens when I run out of credits?**

Auto-refill is off by default when you add a card. With it off, you top up manually and API calls return 402 Payment Required if your balance is too low. If you turn auto-refill on, you pick a refill tier ({{REFILL_AMOUNTS}}); when your balance falls below your threshold (default {{REFILL_THRESHOLD}}), your card is charged for that tier and your API balance is credited. You can disable auto-refill or change tier anytime via your billing settings or PATCH /api/user/billing-config.

**Can I set a monthly spend cap?**

Yes. Set a hard cap in your developer dashboard. Once hit, API calls are paused until the next billing cycle and you receive an email notification. You can raise the cap at any time. This prevents surprise bills from runaway scripts or unexpected traffic spikes.

**Is my API data encrypted?**

Yes, in transit (TLS) and at rest. API keys and connector tokens are stored only as SHA-256 hashes, checked with timing-safe comparison. Holdings you send to the API are used to compute the response and are not stored in our database; some responses are cached for up to 24 hours. Portfolios you save in your RiskModels account are encrypted per portfolio with data keys wrapped by Google Cloud KMS. Details are in the privacy policy at /privacy.
