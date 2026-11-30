import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import matter from "gray-matter";
import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { middleware } from "@/middleware";
import { GET as getMarkdown } from "@/app/markdown-export/[[...path]]/route";
import { GET as getIndex } from "@/app/llms.txt/route";
import { GET as getCorpus, revalidate } from "@/app/llms-full.txt/route";
import { GET as getPricing } from "@/app/api/pricing/route";
import { GET as getRobots } from "@/app/robots.txt/route";
import sitemap from "@/app/sitemap";
import nextConfig from "@/next.config.mjs";
import vercelConfig from "@/vercel.json";
import { STARTER_CREDIT_USD, DEFAULT_REFILL_THRESHOLD_USD, REFILL_AMOUNTS_USD } from "@/lib/agent/billing-terms";
import { ANNUAL_LICENSE_PRICES, baselineRows, premiumRows, PROOF_OF_CONCEPT_USD, TRADING_DAYS } from "@/lib/site/pricing";
import { CONTENT_SIGNAL } from "@/lib/ai-use-policy.mjs";
import { CANONICAL_SITE_URL } from "@/lib/constants";
import { getAllDocSlugs } from "@/lib/mdx";
import { getFeedSample, getHealth, getHedgeEtfCoverage, type Health } from "@/lib/site/live";
import { exportMdx } from "@/lib/markdown-export";
import { PUBLIC_PAGE_PATHS, isPublicPage, markdownPath, publicAlternates } from "@/lib/public-content";

vi.mock("@/lib/dal/coverage-facts", () => ({ getCoverageFacts: async () => null }));
vi.mock("@/lib/site/live", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/site/live")>(),
  getHealth: vi.fn(async () => null),
  getHedgeEtfCoverage: vi.fn(async () => null),
  getFeedSample: vi.fn(async () => null),
}));
const { createServerClient, getUser } = vi.hoisted(() => ({ createServerClient: vi.fn(), getUser: vi.fn() }));
vi.mock("@supabase/ssr", () => ({ createServerClient }));

const ORIGIN = CANONICAL_SITE_URL;
const privatePaths = [
  "/account/usage", "/admin", "/api/keys", "/auth/callback", "/billing", "/get-key",
  "/oauth/authorize", "/render-snapshot", "/security-master-feed/private/feed.xml",
  "/security-master-feed/access", "/workspace", "/docs/unpublished",
];

function request(path: string, accept = "text/html", method = "GET") {
  return new NextRequest(`${ORIGIN}${path}`, { method, headers: { Accept: accept } });
}

async function routeResponse(path: string) {
  const params = Promise.resolve({ path: path.slice(1).split("/").filter(Boolean) });
  return getMarkdown(request(path), { params });
}

describe("public Markdown", () => {
  beforeEach(() => {
    vi.stubEnv("LLMS_TXT_PUBLIC_AGENT_KEY", "");
    createServerClient.mockReset().mockReturnValue({ auth: { getUser } });
    getUser.mockReset().mockResolvedValue({ data: { user: null } });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("serves every listed page with Markdown headers and canonical front matter", async () => {
    expect(PUBLIC_PAGE_PATHS.filter((path) => path.startsWith("/docs/")).sort())
      .toEqual(getAllDocSlugs().map((slug) => `/docs/${slug}`).sort());
    expect(sitemap().map(({ url }) => url)).toContain(`${ORIGIN}/compare/barra-axioma`);
    expect(isPublicPage("/compare")).toBe(false);

    for (const page of PUBLIC_PAGE_PATHS) {
      const metadata = publicAlternates(page);
      const direct = await middleware(request(markdownPath(page)));
      expect(direct.headers.get("x-middleware-rewrite"), page).toContain("/markdown-export");
      expect(metadata.types["text/markdown"]).toBe(`${ORIGIN}${markdownPath(page)}`);

      const response = await routeResponse(page);
      expect(response.status, page).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
      expect(response.headers.get("Vary")).toContain("Accept");
      const { data, content } = matter(await response.text());
      expect(data.canonical_url, page).toBe(metadata.canonical);
      expect(data.title, page).toEqual(expect.any(String));
      expect(content, page).toMatch(/^# /m);
      expect(content, page).not.toMatch(/\{\{[A-Z_]+\}\}/);
    }
    expect(matter(await (await routeResponse("/privacy")).text()).data.updated).toBe("2026-11-30");
  });

  it("negotiates GET and HEAD, varies HTML, and honors Accept quality", async () => {
    for (const method of ["GET", "HEAD"]) {
      const res = await middleware(request("/docs/methodology", "text/markdown, text/html;q=0.5", method));
      expect(res.headers.get("x-middleware-rewrite")).toBe(`${ORIGIN}/markdown-export/docs/methodology`);
      expect(res.headers.get("Vary")).toContain("Accept");
    }
    for (const accept of ["text/html", "*/*", "text/markdown;q=0", "text/markdown;q=0.4, text/html;q=0.8"]) {
      const res = await middleware(request("/docs/methodology", accept));
      expect(res.headers.get("x-middleware-rewrite")).toBeNull();
      expect(res.headers.get("Vary")).toContain("Accept");
    }
    expect((await middleware(request("/docs/methodology", "text/markdown", "POST"))).headers.get("x-middleware-rewrite")).toBeNull();
    expect((await middleware(request("/?code=example", "text/markdown"))).headers.get("location")).toContain("/get-key?");
  });

  it("appends Accept at Vercel's response layer for both representations", () => {
    const route = vercelConfig.routes.find(({ transforms }) => transforms.some(({ target }) => target.key === "Vary"))!;
    const matches = new RegExp(route.src);
    expect(route).toMatchObject({
      continue: true,
      methods: ["GET", "HEAD"],
      transforms: [{ type: "response.headers", op: "append", target: { key: "Vary" }, args: "Accept" }],
    });
    for (const page of PUBLIC_PAGE_PATHS) {
      expect(matches.test(page), page).toBe(true);
      expect(matches.test(markdownPath(page)), page).toBe(true);
    }
    for (const page of ["/account/usage", "/account/usage.md", "/api/pricing", "/pricing/other"]) {
      expect(matches.test(page), page).toBe(false);
    }
  });

  it("redirects signed-out account requests with their return path and preserves session cookies", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "test-key");
    createServerClient.mockImplementation((_url, _key, { cookies }) => ({
      auth: { getUser: async () => {
        cookies.setAll([{ name: "session", value: "", options: { path: "/", maxAge: 0 } }]);
        return getUser();
      } },
    }));

    for (const path of ["/account", "/account/usage?period=month", "/account/future/nested"]) {
      const response = await middleware(request(path));
      expect(response.status).toBe(307);
      const login = new URL(response.headers.get("location")!);
      expect(login.pathname).toBe("/get-key");
      expect(login.searchParams.get("next")).toBe(path);
      expect(response.cookies.get("session")?.maxAge).toBe(0);
    }

    getUser.mockResolvedValue({ data: { user: { id: "signed-in" } } });
    const signedIn = await middleware(request("/account/usage"));
    expect(signedIn.headers.get("x-middleware-next")).toBe("1");
    expect(signedIn.headers.get("location")).toBeNull();

    for (const path of ["/account.md", "/account/usage.md", "/account/future/nested.md"]) {
      expect((await middleware(request(path))).status).toBe(404);
    }
  });

  it("does not route or serve private and unknown paths as Markdown", async () => {
    expect((await middleware(request("/markdown-export/docs/api"))).status).toBe(404);
    for (const page of privatePaths) {
      expect(isPublicPage(page)).toBe(false);
      expect((await middleware(request(page, "text/markdown"))).headers.get("x-middleware-rewrite")).toBeNull();
      expect((await middleware(request(markdownPath(page)))).headers.get("x-middleware-rewrite")).toBeNull();
      expect((await routeResponse(page)).status).toBe(404);
    }
  });

  it("preserves MDX formulas, tables, and fenced examples while rewriting links and images", () => {
    const code = '```bash\ncurl "/relative(a)"\n# example\n```';
    const table = "| Field | Value |\n| ----- | ----- |\n| beta | $x^2$ |";
    const source = [
      "# Title", code, table,
      "[Guide](/docs/api#fields) and [Section](#fields).",
      "![Hedge chart](/snapshots/NVDA_dd.png \"Example hedge caption\")",
      '<a href="/quickstart" className="link">Install</a>',
    ].join("\n\n");
    const body = exportMdx(source, "/docs/methodology");
    expect(body).toContain(code);
    expect(body).toContain(table);
    expect(body).toContain(`[Guide](${ORIGIN}/docs/api#fields)`);
    expect(body).toContain(`[Section](${ORIGIN}/docs/methodology#fields)`);
    expect(body).toContain(`Example hedge caption — Hedge chart — [Image](<${ORIGIN}/snapshots/NVDA_dd.png>)`);
    expect(body).toContain(`<a href="${ORIGIN}/quickstart">Install</a>`);
  });

  it("extends both discovery files and builds a daily corpus from public pages only", async () => {
    const index = await (await getIndex()).text();
    const corpus = await (await getCorpus()).text();
    expect(revalidate).toBe(86400);
    expect(getHealth).toHaveBeenCalledWith(86400);
    expect(getFeedSample).toHaveBeenCalledWith(86400);
    expect(index).toContain("## Hosted MCP");
    expect(index).toContain(`${ORIGIN}/llms-full.txt`);
    expect(corpus).toContain("## Panel / batch endpoints");
    expect(corpus).toContain("## Keys in chats");
    for (const text of [index, corpus]) expect(text).toContain("Training AI models on this content is not permitted without a licence");
    for (const page of PUBLIC_PAGE_PATHS) expect(index).toContain(`${ORIGIN}${markdownPath(page)})`);
    const canonicals = [...corpus.matchAll(/^canonical_url: "([^"]+)"$/gm)].map((match) => match[1]);
    expect(canonicals).toEqual(PUBLIC_PAGE_PATHS.map((page) => `${ORIGIN}${page}`));
    for (const canonical of canonicals) expect(corpus).toContain(`\n${canonical}\n\n---\n`);
    for (const page of privatePaths) expect(index).not.toContain(`${ORIGIN}${markdownPath(page)})`);
  });

  it("uses Next redirects and serves the comparison companion at the canonical path", async () => {
    for (const [path, destination, status] of [
      ["/quickstart?ref=example", "/installation?ref=example", 308],
      ["/compare", "/compare/barra-axioma", 307],
      ["/terms", "/legal", 307],
    ] as const) {
      const redirect = await unstable_getResponseFromNextConfig({ url: `${ORIGIN}${path}`, nextConfig });
      expect(redirect.status).toBe(status);
      expect(redirect.headers.get("location")).toBe(`${ORIGIN}${destination}`);
      expect(redirect.headers.get("Content-Signal")).toBe(CONTENT_SIGNAL);
    }
    const comparison = await middleware(request("/compare/barra-axioma.md"));
    expect(comparison.headers.get("x-middleware-rewrite"))
      .toBe(`${ORIGIN}/markdown-export/compare/barra-axioma`);
    expect((await routeResponse("/compare")).status).toBe(404);
  });

  it("fills coverage figures for each Markdown request", async () => {
    const health: Health = {
      status: "healthy", timestamp: "2026-11-30T12:00:00Z", version: "1", services: {}, capabilities: {},
      coverage: {
        history_starts: {
          returns: "2007-01-03", hedge_ratio: "2010-12-08", explained_risk: "2011-12-07",
          residual_share: "2011-12-07", lstar: "2013-01-01",
        },
        universe: { label: "uni_mc_3000", as_of: "2026-11-27", member_count: 3101 },
        stock_records: 7913,
      },
    };
    vi.mocked(getHealth).mockResolvedValueOnce(health);
    vi.mocked(getHedgeEtfCoverage).mockResolvedValueOnce({
      total: 58, market: 1, sector: 11, subsector: 46, builtOn: "2026-11-30",
    });
    const body = await (await routeResponse("/")).text();
    expect(body).toContain("3,101 active universe members as of 2026-11-27");
    expect(body).toContain("7,913 US stocks with a record");
    expect(body).toContain("Daily adjusted returns start 2007-01-03");
    expect(body).toContain("58 hedge ETFs (1 market, 11 sector, 46 subsector) as of 2026-11-30");
    expect(await (await routeResponse("/")).text()).not.toContain("3,101 active universe members");
  });

  it("publishes every Markdown price from the API or shared pricing terms", async () => {
    const rewritten = await middleware(request("/pricing.md"));
    expect(rewritten.headers.get("x-middleware-rewrite")).toBe(`${ORIGIN}/markdown-export/pricing`);
    const body = await (await routeResponse("/pricing")).text();
    const { endpoints } = await (await getPricing()).json() as { endpoints: Array<{
      id: string;
      cost_usd: number | null;
      cost_per_extra_year_usd: number | null;
      min_charge: number | null;
      input_cost_per_1k: number | null;
      output_cost_per_1k: number | null;
      size_tiers: Array<{ cost_usd: number }> | null;
    }> };
    const amounts = (text: string) => (text.match(/\$[\d,]+(?:\.\d+)?/g) ?? [])
      .map((price) => Number(price.slice(1).replaceAll(",", "")));
    const rows = body.split("\n").map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
    const prices = new Map(rows.map(([label, price, ...cells]) => [label, [price, ...cells]]));
    const expectedAmounts = new Set<number>([
      STARTER_CREDIT_USD, DEFAULT_REFILL_THRESHOLD_USD, ...REFILL_AMOUNTS_USD,
      ...ANNUAL_LICENSE_PRICES, PROOF_OF_CONCEPT_USD,
    ]);
    const priceRows = [...baselineRows, ...premiumRows];
    for (const { id, endpoint } of priceRows) {
      const source = endpoints.find((price) => price.id === id)!;
      const [cell] = prices.get(endpoint)!;
      const expected = [
        source.cost_usd, ...source.size_tiers?.map((tier) => tier.cost_usd) ?? [],
        source.cost_per_extra_year_usd, source.min_charge, source.input_cost_per_1k, source.output_cost_per_1k,
      ].filter((price): price is number => price !== null && price !== 0);
      expect(amounts(cell), endpoint).toEqual(expected);
      if (source.cost_usd === 0) expect(cell).toBe("Free");
      expected.forEach((price) => expectedAmounts.add(price));
    }
    const unit = (id: string) => endpoints.find((endpoint) => endpoint.id === id)!.cost_usd!;
    const metrics = unit("metrics");
    const exposure = unit("portfolio-exposure");
    const snapshot = unit("portfolio-risk-snapshot");
    const returns = unit("ticker-returns");
    for (const [name, rates, total] of [
      ["Watch list", [metrics], 50 * TRADING_DAYS * metrics],
      ["One long/short book", [exposure, snapshot], TRADING_DAYS * exposure + 4 * snapshot],
      ["Research pull", [returns, metrics], 500 * returns + 500 * TRADING_DAYS * metrics],
    ] as const) {
      const [, arithmetic, month] = prices.get(name)!;
      expect(amounts(arithmetic), name).toEqual(rates);
      const rounded = Number(total.toFixed(2));
      expect(amounts(month), name).toEqual([rounded]);
      expectedAmounts.add(rounded);
    }
    expect(prices.get("Price per year")?.flatMap(amounts)).toEqual([...ANNUAL_LICENSE_PRICES]);
    expect(body).toContain(`typically $${PROOF_OF_CONCEPT_USD.toLocaleString("en-US")}`);
    expect(body).toContain(`receives $${STARTER_CREDIT_USD} of credit`);
    expect(body).toContain(`Refill amounts are ${REFILL_AMOUNTS_USD.map((price) => `$${price}`).join(", ")}`);
    expect(body).toContain(`(default $${DEFAULT_REFILL_THRESHOLD_USD})`);
    expect(new Set(amounts(body))).toEqual(expectedAmounts);
  });

  it("publishes the licence and crawler directives", async () => {
    const robots = await (await getRobots()).text();
    expect(robots).toContain(`Content-Signal: ${CONTENT_SIGNAL}`);
    expect(robots).toContain("# AI training is not permitted without a licence from Blue Water Macro. Requests: data-licensing@bwmacro.com");
    expect(robots).toContain("Allow: /api-docs.html$");
    expect(robots).toContain("Allow: /api/health$");
    expect(robots).toContain("Disallow: /api/");
    expect(robots).toContain("Disallow: /account");
    expect(robots).toContain("Disallow: /security-master-feed/private");
    expect(robots).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`);
  });
});
