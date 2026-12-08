# Social post kit

This example builds a review-ready social package from live RiskModels return decompositions. It is intended for interns, research assistants, and community contributors posting from their own accounts.

The command produces four files:

- `chart.png`: 1200×675 factor-versus-residual comparison.
- `x.txt`: one X post, capped at 280 characters.
- `linkedin.txt`: a longer explanation with the full stock table and methodology.
- `evidence.json`: the dates, returns, classifications, historical rank, and inputs behind the copy.

The kit does not publish, schedule, or store social credentials. The author reviews the files and attaches the chart manually.

X drafts end with up to three cashtags selected from the most consequential names in the comparison (`$NVDA`, not `#NVDA`). LinkedIn copy uses ticker names in prose and does not add ticker hashtags.

## Setup

```bash
python -m venv .venv
source .venv/bin/activate
pip install "riskmodels-py>=0.5.0"
export RISKMODELS_API_KEY=rm_user_...
```

Create or retrieve a key at [riskmodels.app/get-key](https://riskmodels.app/get-key).

## Generate a bundle

From the RiskModels API repository:

```bash
python examples/python/social_post_kit/generate.py \
  --tickers NVDA,AMD,AVGO,INTC,PLTR,MSFT,GOOGL,AMZN,META \
  --label "AI stock selloff" \
  --window-sessions 18 \
  --history-years 10 \
  --output-dir ./social-post-bundle
```

The historical comparison uses the common dates available for every requested ticker. A recently listed stock can shorten the common history. `evidence.json` records the actual start and end dates, so the post never claims a longer sample than the data support.

## Credit and top-up behavior

RiskModels requests use prepaid API credits. When the API returns HTTP 402, the kit prints the `top_up_url` supplied by the API. Its fallback is [riskmodels.app/get-key](https://riskmodels.app/get-key), where the contributor can add credits to the same account balance used by all of their keys.

The kit never accepts an administrator key and never changes another user’s balance. An internal sponsor can grant starter credit through the existing support workflow; subsequent top-ups remain attached to the contributor’s account.

## Review checklist

1. Open `chart.png` at its final feed size and check labels and dates.
2. Compare every numerical sentence with `evidence.json`.
3. Keep the historical qualifier. A percentile describes the sample and does not forecast the next return.
4. Remove unsupported causal language, recommendations, targets, and guarantees.
5. Post from the contributor’s own account. Brand-account publication requires the separate approval workflow.

The generated LinkedIn copy ends with a historical-analysis disclaimer. The X copy uses neutral decomposition language and stays within one post.
