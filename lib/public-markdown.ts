import { readFile } from "node:fs/promises";
import path from "node:path";
import matter from "gray-matter";
import { AI_USE_PRIVACY, DATA_LICENSING_EMAIL } from "@/lib/ai-use-policy.mjs";
import { FEED_TERMS_VERSION } from "@/lib/feed-waitlist";
import { MACRO_SLEEVE_FACTORS, STYLE_SLEEVE_FACTORS } from "@/lib/risk/macro-factor-keys";
import { ENDPOINT_GROUPS } from "@/lib/api-reference-data";
import { calculateRequestCost, CAPABILITIES, PRICE_BOOK } from "@/lib/agent/capabilities";
import { DEFAULT_REFILL_THRESHOLD_USD, REFILL_AMOUNTS_USD, STARTER_CREDIT_USD } from "@/lib/agent/billing-terms";
import { SERVED_HISTORY_START } from "@/lib/dal/served-history";
import { COHORT_COVERAGE } from "@/lib/risk/cohort-service";
import { ACCESS_TOKEN_TTL_S, AUTH_CODE_TTL_MS, REFRESH_TOKEN_TTL_MS } from "@/lib/oauth/server";
import {
  DEMO_DURATION, DEMO_LONGS, DEMO_SHARE_URL, DEMO_SHORTS, DEMO_VIDEO_SRC,
  EXECUTED_ON, PYTHON_FIRST_CALL_OUTPUT, SDK_PIP_SPEC, UNIVERSE_CALL, UNIVERSE_EXAMPLE_NOTE,
} from "@/lib/site/examples";
import { baselineRows, capability, dollars, licenseContacts, licenseRows, monthlyExamples, premiumRows, priceLabel, pricingDate, PROOF_OF_CONCEPT_USD, rate, TRADING_DAYS, usd } from "@/lib/site/pricing";
import { PRODUCTS } from "@/lib/site/products";
import { CANONICAL_SITE_URL } from "@/lib/constants";
import { exportMdx } from "@/lib/markdown-export";
import { getDocBySlug } from "@/lib/mdx";
import { isPublicPage, PUBLIC_PAGE_PATHS, STATIC_PUBLIC_PAGES } from "@/lib/public-content";
import { getFeedSample, getHealth, getHedgeEtfCoverage, getMetricsExhibit, type FeedEvent, type Health } from "@/lib/site/live";

export type PublicDocument = { title: string; canonical: string; body: string };

function dateValue(value: unknown): string | undefined {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}

function table(headers: string[], rows: (string | number)[][]): string {
  const row = (cells: (string | number)[]) => `| ${cells.map((cell) => String(cell).replaceAll("|", "\\|").replaceAll("\n", " ")).join(" | ")} |`;
  return [row(headers), row(headers.map(() => "---")), ...rows.map(row)].join("\n");
}

function fenced(code: string, language: string): string {
  return ["\x60\x60\x60" + language, code, "\x60\x60\x60"].join("\n");
}

function endpointReference(): string {
  return ENDPOINT_GROUPS.filter((group) => group.name !== "Core Concepts").map((group) => {
    const endpoints = group.endpoints.map((endpoint) => {
      const path = `/api${endpoint.path}`;
      const method = endpoint.method.toUpperCase();
      const entry = CAPABILITIES.find((cap) => cap.endpoint === path && cap.method === method);
      const example = entry?.examples?.[0];
      return [
        `### ${endpoint.summary}`,
        `\`${method} ${CANONICAL_SITE_URL}${path}\``,
        endpoint.description.replace(/ Cost: .*$/, ""),
        ...(entry ? [`Price: ${priceLabel(entry.pricing)}`] : []),
        ...(endpoint.params.length ? [
          endpoint.params.some((param) => param.in === "body") ? "#### Request Body" : "#### Parameters",
          table(["Param", "Type", "Description", "Required", "Default"], endpoint.params.map((param) => [
            `\`${param.name}\``, param.type, param.description, param.required ? "Yes" : "No", param.default ?? "—",
          ])),
        ] : []),
        "#### Response Codes",
        table(["Status", "Description"], endpoint.responses.map(({ status, description }) => [status, description])),
        ...(endpoint.requestBody?.example ? ["#### Request", fenced(endpoint.requestBody.example, "json")] :
          example?.request ? ["#### Request", fenced(JSON.stringify(example.request, null, 2), "json")] : []),
        ...(example?.response ? ["#### Response", fenced(JSON.stringify(example.response, null, 2), "json")] : []),
      ].join("\n\n");
    });
    return [`## ${group.name}`, group.description, ...endpoints].filter(Boolean).join("\n\n");
  }).join("\n\n");
}

function currentStatus(health: Health | null): string {
  if (!health) {
    return `Data unavailable. The request to the health endpoint failed when this page was built. Query it directly at [/api/health](${CANONICAL_SITE_URL}/api/health) or write to [service@riskmodels.app](mailto:service@riskmodels.app).`;
  }
  const fmt = (n: number) => n.toLocaleString("en-US");
  const coverage = health.teo_coverage;
  const macro = health.macro_factors;
  const service = table(["Service", "State"], [
    ["Overall", health.status],
    ...Object.entries(health.services).map(([name, s]) => [
      name === "api" ? "API" : name,
      s.status + (name !== "api" && s.latency_ms != null ? ` · ${s.latency_ms} ms` : ""),
    ]),
    ["API version", health.version],
    ["Checked", `${health.timestamp.slice(0, 19).replace("T", " ")} UTC`],
  ]);
  const data = coverage && table(["Data", "Value"], [
    ["Latest trading day in the data", coverage.latest_teo],
    ["Stocks in the model universe", fmt(coverage.universe_stock_count)],
    ["Stocks with a return on that day", `${fmt(coverage.non_null_returns_symbol_count)} (${coverage.latest_teo_coverage_pct.toFixed(1)}%)`],
    ["Latest session still loading", coverage.latest_session_returns_pending ? "yes" : "no"],
    ...(macro ? [["Macro factor series", macro.status + (macro.newest_teo ? ` · through ${macro.newest_teo}` : "")]] : []),
  ]);
  const groups = Object.entries(health.capabilities).sort(([a], [b]) => a.localeCompare(b));
  const endpoints = table(["Group", "State", "Mean latency", "Success rate"], groups.map(([id, c]) => [
    id, c.status,
    c.avg_latency_ms_24h != null ? `${fmt(Math.round(c.avg_latency_ms_24h))} ms` : "—",
    c.success_rate_24h != null ? `${(c.success_rate_24h * 100).toFixed(1)}%` : "—",
  ]));
  return [
    "## Service", service,
    ...(data ? ["## Data", data, "Data is end-of-day. A stock in the universe can lack a return on a given day, for example on a day with no trades."] : []),
    "## Endpoint groups, last 24 hours", endpoints,
    "Only groups that received requests in the window are listed. Latency is measured at the server and includes model computation; portfolio endpoints are the slowest because they process every position.",
  ].join("\n\n");
}

function sampleTable(events: FeedEvent[]): string {
  return table(["Known", "Effective", "Company", "Event", "SEC filing"], events.map((event) => [
    event.known_date ?? "—",
    event.effective_date ?? "—",
    event.company ?? event.ticker ?? "—",
    event.event,
    event.source_url ? `[${event.source_label ?? "filing"}](<${event.source_url}>)` : event.source_label ?? "—",
  ]));
}

function feedFields(page: string, sample: Awaited<ReturnType<typeof getFeedSample>>) {
  return {
    FEED_NOTE: sample?.sample_note ?? "The public sample holds a small number of recent events; approved subscribers receive current events.",
    FEED_ROWS: sample ? sampleTable(page === "/" ? sample.events.slice(0, 5) : sample.events) : "",
    FEED_RECORD: sample ? [
      `latest.json · events[0] · generated ${sample.generated_at.slice(0, 10)}`,
      fenced(JSON.stringify(sample.events[0], null, 2), "json"),
    ].join("\n\n") : "",
  };
}

function pricingFields() {
  const priceTable = (rows: typeof baselineRows) => table(
    ["Request", "Price", `Requests per ${dollars(STARTER_CREDIT_USD)}`],
    rows.map(({ endpoint, cost, callsPerCredit }) => [endpoint, cost, callsPerCredit]),
  );
  return {
    BASELINE_PRICES: priceTable(baselineRows),
    PREMIUM_PRICES: priceTable(premiumRows),
    PRICE_EFFECTIVE: pricingDate(PRICE_BOOK.effective),
    PRICE_GRANDFATHER_UNTIL: pricingDate(PRICE_BOOK.grandfather_until),
    MONTHLY_EXAMPLES: table(["Example", "Requests", "Arithmetic", "Month"], monthlyExamples().map(
      ({ name, usage, sum, total }) => [name, usage, sum, usd(total)],
    )),
    TRADING_DAYS: String(TRADING_DAYS),
    REFILL_AMOUNTS: REFILL_AMOUNTS_USD.map(dollars).join(", "),
    REFILL_THRESHOLD: dollars(DEFAULT_REFILL_THRESHOLD_USD),
    ANNUAL_LICENSES: table(["", ...licenseContacts.map(([name]) => name)], [
      ...licenseRows,
      ["Enquire", ...licenseContacts.map(([name, href]) => `[Email about ${name}](<${href}>)`)],
    ]),
    PROOF_OF_CONCEPT: dollars(PROOF_OF_CONCEPT_USD),
  };
}

async function homeFields(revalidate?: number) {
  const [metrics, health, sample, etfs] = await Promise.all([
    getMetricsExhibit(), getHealth(revalidate), getFeedSample(revalidate), getHedgeEtfCoverage(revalidate),
  ]);
  const { l3, metadata, ticker, teo, obtained, source } = metrics;
  const number = (value: number | null, decimals: number, scale = 1, suffix = "") =>
    value == null ? "—" : `${(value * scale).toFixed(decimals)}${suffix}`;
  const exhibit = table(["Layer", "ETF", "Hedge ratio", "Share of variance"], [
    ["Market", l3.hedge_etfs.market ?? "—", number(l3.market_hr, 2), number(l3.market_er, 1, 100, "%")],
    ["Sector", l3.hedge_etfs.sector ?? "—", number(l3.sector_hr, 2), number(l3.sector_er, 1, 100, "%")],
    ["Subsector", l3.hedge_etfs.subsector ?? "—", number(l3.subsector_hr, 2), number(l3.subsector_er, 1, 100, "%")],
    ["Residual", "—", "—", number(l3.residual_er, 1, 100, "%")],
  ]);
  const facts = health?.coverage;
  const universe = facts?.universe;
  const coverage = [
    ...(universe ? [`- ${universe.member_count.toLocaleString("en-US")} active universe members as of ${universe.as_of}.`] : []),
    ...(facts?.stock_records != null ? [`- ${facts.stock_records.toLocaleString("en-US")} US stocks with a record, including delisted names.`] : []),
    ...(facts ? [`- Daily adjusted returns start ${facts.history_starts.returns}.`] : []),
    ...(health?.teo_coverage?.latest_teo ? [`- Latest trading day in the data: ${health.teo_coverage.latest_teo}.`] : []),
    `- [Current coverage](${CANONICAL_SITE_URL}/api/health)`,
  ];
  const products = PRODUCTS.map(({ what, capability: id }) => {
    const { method, endpoint, pricing } = capability(id);
    return [what, `\`${method} ${endpoint}\``, priceLabel(pricing)];
  });
  return {
    METRICS_EXHIBIT: `${ticker} · data date ${teo} · model ${metadata.model_version}\n\n${exhibit}`,
    METRICS_RESPONSE: [
      `**Response · abridged · ${source === "recorded" ? "recorded" : "retrieved"} ${obtained}**`,
      fenced(JSON.stringify({ ticker, teo, hedge_levels: { L3: l3 }, _metadata: metadata }, null, 2), "json"),
    ].join("\n\n"),
    UNIVERSE_CALL,
    UNIVERSE_EXAMPLE_NOTE,
    HOME_COVERAGE: coverage.join("\n"),
    HEDGE_ETF_COVERAGE: etfs
      ? `${etfs.total} hedge ETFs (${etfs.market} market, ${etfs.sector} sector, ${etfs.subsector} subsector) as of ${etfs.builtOn}`
      : "Hedge ETF universe",
    PRODUCTS: table(["Data", "Endpoint", "Price"], products),
    ...feedFields("/", sample),
  };
}

async function loadSource(page: string, revalidate?: number) {
  if (page.startsWith("/docs/")) {
    const doc = await getDocBySlug(page.slice("/docs/".length));
    if (!doc) return null;
    return { title: doc.meta.title, updated: dateValue(doc.meta.updated), body: exportMdx(doc.content, page) };
  }

  const filename = STATIC_PUBLIC_PAGES[page as keyof typeof STATIC_PUBLIC_PAGES];
  const source = await readFile(path.join(process.cwd(), "content/public-markdown", `${filename}.md`), "utf8");
  const { content, data } = matter(source);
  if (typeof data.title !== "string" || !data.title) throw new Error(`Missing Markdown title for ${page}`);

  const fields: Record<string, string> = {
    STARTER_CREDIT: dollars(STARTER_CREDIT_USD),
    METRICS_PRICE: rate(capability("metrics").pricing.cost_usd!),
    HEDGE_RATIO_START: SERVED_HISTORY_START.hedge_ratio,
    EXPLAINED_RISK_START: SERVED_HISTORY_START.explained_risk,
    EXAMPLES_DATE: EXECUTED_ON,
    SDK_PIP_SPEC,
    PYTHON_FIRST_CALL_OUTPUT,
  };
  switch (page) {
    case "/":
      Object.assign(fields, await homeFields(revalidate));
      break;
    case "/pricing":
      Object.assign(fields, pricingFields());
      break;
    case "/cli":
      fields.FIVE_YEAR_RETURNS_PRICE = usd(calculateRequestCost("ticker-returns", undefined, undefined, undefined, 5));
      break;
    case "/api-reference":
      fields.ENDPOINT_REFERENCE = endpointReference();
      fields.LSTAR_THRESHOLD = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 3 })
        .format(Number(capability("lstar").parameters.threshold.default));
      fields.BATCH_LSTAR_PRICE = priceLabel(capability("batch-lstar").pricing);
      break;
    case "/status":
      fields.CURRENT_STATUS = currentStatus(await getHealth(revalidate));
      break;
    case "/security-master-feed":
      Object.assign(fields, feedFields(page, await getFeedSample(revalidate)));
      break;
    case "/docs":
      fields.MACRO_FACTOR_COUNT = String(MACRO_SLEEVE_FACTORS.length);
      fields.STYLE_FACTOR_COUNT = String(STYLE_SLEEVE_FACTORS.length);
      break;
    case "/demo/chatgpt":
      Object.assign(fields, {
        DEMO_DURATION, DEMO_LONGS: String(DEMO_LONGS), DEMO_SHORTS: String(DEMO_SHORTS), DEMO_SHARE_URL, DEMO_VIDEO_SRC,
      });
      break;
    case "/privacy":
      fields.AUTH_CODE_MINUTES = String(AUTH_CODE_TTL_MS / 60_000);
      fields.ACCESS_TOKEN_HOURS = String(ACCESS_TOKEN_TTL_S / 3600);
      fields.REFRESH_TOKEN_DAYS = String(REFRESH_TOKEN_TTL_MS / 86_400_000);
      fields.AI_USE_PRIVACY = AI_USE_PRIVACY;
      fields.DATA_LICENSING_EMAIL = DATA_LICENSING_EMAIL;
      break;
    case "/legal/feed-terms":
      fields.FEED_TERMS_VERSION = FEED_TERMS_VERSION;
      break;
    case "/cohorts":
      fields.COHORT_COVERAGE = COHORT_COVERAGE;
      break;
  }
  const body = content.replace(/\{\{([A-Z_]+)\}\}/g, (_, key: string) => {
    if (!Object.hasOwn(fields, key)) throw new Error(`Unknown Markdown field ${key} for ${page}`);
    return fields[key];
  });
  return { title: data.title, updated: dateValue(page === "/legal/feed-terms" ? FEED_TERMS_VERSION : data.updated), body };
}

export async function publicMarkdown(page: string, revalidate?: number): Promise<PublicDocument | null> {
  if (!isPublicPage(page)) return null;
  const source = await loadSource(page, revalidate);
  if (!source) return null;

  const { title, updated } = source;
  const canonical = `${CANONICAL_SITE_URL}${page}`;
  const fields = [
    `title: ${JSON.stringify(title)}`,
    `canonical_url: ${JSON.stringify(canonical)}`,
    ...(updated ? [`updated: ${JSON.stringify(updated)}`] : []),
  ];
  return { title, canonical, body: `---\n${fields.join("\n")}\n---\n\n${source.body.trim()}\n` };
}

export async function markdownCorpus(revalidate: number): Promise<PublicDocument[]> {
  return Promise.all(PUBLIC_PAGE_PATHS.map(async (page) => {
    const document = await publicMarkdown(page, revalidate);
    if (!document) throw new Error(`Missing public Markdown source for ${page}`);
    return document;
  }));
}
