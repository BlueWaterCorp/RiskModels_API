import { getCapabilityById, type PricingModel } from "@/lib/agent/capabilities";
import { STARTER_CREDIT_USD } from "@/lib/agent/billing-terms";

export const usd = (amount: number) => `$${amount.toFixed(2)}`;
export const dollars = (amount: number) => `$${amount.toLocaleString("en-US")}`;
export const rate = (amount: number) => amount === Number(amount.toFixed(2)) ? usd(amount) : `$${amount}`;

export function pricingDate(date: string) {
  return new Date(date).toLocaleDateString("en-GB", {
    day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
  });
}

export function capability(id: string) {
  const entry = getCapabilityById(id);
  if (!entry) throw new Error(`Unknown pricing capability: ${id}`);
  return entry;
}

function unitPrice(id: string): number {
  const cost = capability(id).pricing.cost_usd;
  if (typeof cost !== "number") throw new Error(`Missing unit price: ${id}`);
  return cost;
}

export function priceLabel(pricing: PricingModel): string {
  if (pricing.model === "per_token") {
    return `${rate(pricing.input_cost_per_1k!)} input / ${rate(pricing.output_cost_per_1k!)} output per 1,000 tokens`;
  }
  const { cost_usd: cost, cost_per_extra_year_usd: extra, min_charge: minimum, size_tiers: tiers } = pricing;
  if (cost === undefined) throw new Error(`Missing unit price: ${pricing.billing_code}`);
  if (!cost) return "Free";
  if (tiers?.length) {
    return [`${rate(cost)} (under ${tiers[0].min_items} positions)`,
      ...tiers.map((tier) => `${rate(tier.cost_usd)} (from ${tier.min_items} positions)`)].join(" / ");
  }
  const unit = pricing.model === "per_position" ? "/position" : "";
  return rate(cost) + unit
    + (extra === undefined ? "" : ` + ${rate(extra)}${unit}/extra year`)
    + (minimum === undefined ? "" : ` (${rate(minimum)} minimum)`);
}

function priceRow(id: string, endpoint: string) {
  const { pricing } = capability(id);
  const counts = [pricing.cost_usd, ...(pricing.size_tiers ?? []).map((tier) => tier.cost_usd)];
  const callsPerCredit = pricing.model !== "per_request" || !pricing.cost_usd
    ? "varies"
    : counts.map((cost) => Math.floor(STARTER_CREDIT_USD / cost!).toLocaleString("en-US")).join(" / ");
  return { id, endpoint, cost: priceLabel(pricing), callsPerCredit };
}

export const baselineRows = [
  priceRow("metrics", "Risk metrics"),
  priceRow("rankings", "Rankings"),
  priceRow("ticker-search", "Ticker search"),
  priceRow("macro-factor-series", "Macro factors"),
  priceRow("factor-correlation", "Factor correlations"),
  priceRow("cli-query", "CLI query"),
  priceRow("ticker-returns", "Ticker returns"),
];

export const premiumRows = [
  priceRow("lstar", "Recommended hedge level"),
  priceRow("batch-lstar", "Recommended hedge level, batch"),
  priceRow("l3-decomposition", "L3 risk decomposition"),
  priceRow("plaid-holdings", "Brokerage holdings sync"),
  priceRow("portfolio-risk-index", "Portfolio Risk Index"),
  priceRow("portfolio-exposure", "Long/short portfolio exposure"),
  priceRow("portfolio-exposure-history", "Exposure history feed, month-end"),
  priceRow("portfolio-exposure-history-daily", "Exposure history feed, daily"),
  priceRow("batch-analysis", "Batch portfolio analysis"),
  priceRow("chat-risk-analyst", "AI risk analyst (chat)"),
  priceRow("portfolio-risk-snapshot", "PDF risk snapshot"),
];

export const ANNUAL_LICENSE_PRICES = [50_000, 150_000, 250_000] as const;
export const PROOF_OF_CONCEPT_USD = 25_000;

export const licenseRows: Array<[string, string, string, string]> = [
  ["Price per year", ...ANNUAL_LICENSE_PRICES.map(dollars) as [string, string, string]],
  ["Use", "One team, one strategy", "Unlimited internal use across the firm", "Systematic production dependency"],
  ["Universe", "Standard universe: US stocks selected by market capitalization, with dated membership for any past trading day", "Full published universe", "Full published universe"],
  ["Support", "Named contact; onboarding for the desk workflow", "Named contact; onboarding for research systems", "Incident contact; onboarding for production pipelines and entitlement review"],
  ["Availability", "Higher request limits than pay-per-request", "SLA on availability of the public API", "Contracted SLA"],
  ["Model versions", "Notice of scheduled deprecations", "Deprecation policy with a stated notice window", "Version pinning of model vintages; minimum notice window"],
];

export const licenseContacts = [
  ["Desk", "mailto:service@riskmodels.app?subject=Desk%20license"],
  ["Firm", "mailto:service@riskmodels.app?subject=Firm%20license"],
  ["Production", "mailto:service@riskmodels.app?subject=Production%20license"],
] as const;

export const TRADING_DAYS = 21;

// Illustrative monthly usage.
export function monthlyExamples() {
  const metrics = unitPrice("metrics");
  const exposure = unitPrice("portfolio-exposure");
  const returns = unitPrice("ticker-returns");
  const snapshot = unitPrice("portfolio-risk-snapshot");
  return [
    {
      name: "Watch list",
      usage: `Latest metrics for 50 stocks, once each trading day`,
      sum: `50 × ${TRADING_DAYS} × $${metrics}`,
      total: 50 * TRADING_DAYS * metrics,
    },
    {
      name: "One long/short book",
      usage: `Exposure of a book of up to ${capability("portfolio-exposure").pricing.size_tiers![0].min_items - 1} names each trading day, and one PDF snapshot a week`,
      sum: `${TRADING_DAYS} × ${rate(exposure)} + 4 × ${rate(snapshot)}`,
      total: TRADING_DAYS * exposure + 4 * snapshot,
    },
    {
      name: "Research pull",
      usage: `One year of daily returns for 500 stocks, once, plus latest metrics for the same 500 each trading day`,
      sum: `500 × ${rate(returns)} + 500 × ${TRADING_DAYS} × $${metrics}`,
      total: 500 * returns + 500 * TRADING_DAYS * metrics,
    },
  ];
}

