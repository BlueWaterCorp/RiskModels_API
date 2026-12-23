import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { createMcpServer as createHostedServer } from "@/lib/mcp/server";
import { createMcpServer as createNpmServer } from "../mcp/src/server";
import {
  HOSTED_ONLY_TOOL_NAMES,
  INCLUDE_HISTORY_MONTHS,
  RISKMODELS_TOOL_NAMES,
  compactFundSnapshot,
  compactAttribution,
  compactReturns,
  historyStartDate,
  includeFailure,
  registerRiskModelsTools,
} from "@/lib/mcp/tools/riskmodels-tools";
import { RiskModelsClient } from "../packages/riskmodels-sdk/src/client";

/**
 * MCP tool set 2.0: one registry for all three surfaces.
 * - npm stdio (`mcp/src/server.ts`): the 24 shared tools;
 * - hosted `/api/mcp/sse`, `/api/mcp/openai`, and `/api/mcp`
 *   (`lib/mcp/server.ts`): the
 *   same 24 plus riskmodels_render_artifact.
 * The routing test drives every shared tool through a real RiskModelsClient
 * with a stubbed fetch and pins the REST method + path each one calls.
 */

const NVDA_ATTRIBUTION = {
  "ticker": "NVDA",
  "dates": [
    "2025-12-22",
    "2025-12-23",
    "2025-12-24"
  ],
  "gross_return": [
    0.014917892403900623,
    0.030050767585635185,
    -0.0031712434720247984
  ],
  "l1_factor_return": [
    0.01125573180615902,
    0.008257390931248665,
    0.00635523023083806
  ],
  "l2_factor_return": [
    -0.005536555778235197,
    -0.0011962009593844414,
    -0.004378152079880238
  ],
  "l3_factor_return": [
    0.00030411314219236374,
    0.0001903376542031765,
    -0.00020178104750812054
  ],
  "l1_combined_factor_return": [
    0.01125573180615902,
    0.008257390931248665,
    0.00635523023083806
  ],
  "l2_combined_factor_return": [
    0.005719176027923822,
    0.0070611899718642235,
    0.001977078150957823
  ],
  "l3_combined_factor_return": [
    0.006023289170116186,
    0.0072515276260674,
    0.0017752971034497023
  ],
  "l1_residual_return": [
    0.003662160597741604,
    0.02179337665438652,
    -0.009526473470032215
  ],
  "l2_residual_return": [
    0.009198715910315514,
    0.022989576682448387,
    -0.0051483213901519775
  ],
  "l3_residual_return": [
    0.00889460276812315,
    null,
    -0.004946540575474501
  ],
  "market_factor_etf": "SPY",
  "universe": "US_EQUITY",
  "data_source": "zarr",
  "lstar": [
    "L3",
    "L3",
    "L3"
  ],
  "lstar_residual_return": [
    0.00889460276812315,
    0.022799238562583923,
    -0.004946540575474501
  ],
  "threshold_used": 0.01
};

const NPM_TOOLS = [
  "riskmodels_analyze_portfolio",
  "riskmodels_compare",
  "riskmodels_decompose",
  "riskmodels_decompose_selection_vs_drift",
  "riskmodels_get_benchmark_fit",
  "riskmodels_get_cohorts",
  "riskmodels_get_etf",
  "riskmodels_get_factor_returns",
  "riskmodels_get_filer",
  "riskmodels_get_fund",
  "riskmodels_get_fundamentals",
  "riskmodels_get_macro_correlation",
  "riskmodels_get_my_positions",
  "riskmodels_get_peers",
  "riskmodels_get_portfolio_risk_snapshot",
  "riskmodels_get_rankings",
  "riskmodels_get_residual_returns",
  "riskmodels_get_residual_signal",
  "riskmodels_get_return_attribution",
  "riskmodels_get_returns",
  "riskmodels_get_stock_snapshot",
  "riskmodels_hedge",
  "riskmodels_portfolio_exposure",
  "riskmodels_resolve_security_identity",
  "riskmodels_screen_rankings",
  "riskmodels_search",
];

const HOSTED_TOOLS = [...NPM_TOOLS, "riskmodels_render_artifact"].sort();

function toolNames(server: unknown): string[] {
  return Object.keys((server as { _registeredTools: Record<string, unknown> })._registeredTools).sort();
}

describe("MCP tool set 2.0 surfaces", () => {
  // One table: each surface's exact sorted tool list. The npm row loads the
  // stdio factory from mcp/src/server.ts, so CI covers the published package.
  it.each([
    ["npm stdio (mcp/src/server.ts)", () => createNpmServer({ apiKey: "rm_agent_live_test", apiBase: "https://riskmodels.test" }), NPM_TOOLS],
    ["hosted /api/mcp/sse", () => createHostedServer({ apiKey: "rm_agent_live_test", surface: "default" }), HOSTED_TOOLS],
    ["hosted /api/mcp/openai", () => createHostedServer({ apiKey: "rm_agent_live_test", surface: "openai" }), HOSTED_TOOLS],
    ["hosted /api/mcp", () => createHostedServer({ apiKey: "rm_agent_live_test", surface: "openai" }), HOSTED_TOOLS],
  ] as const)("%s registers exactly its pinned tool list", (_surface, make, expected) => {
    expect(toolNames(make())).toEqual([...expected]);
  });

  it("pinned counts: 26 npm, 27 hosted", () => {
    expect(NPM_TOOLS).toHaveLength(26);
    expect(HOSTED_TOOLS).toHaveLength(27);
  });

  it("the exported name lists match the registrations", () => {
    expect([...RISKMODELS_TOOL_NAMES].sort()).toEqual(NPM_TOOLS);
    expect([...HOSTED_ONLY_TOOL_NAMES]).toEqual(["riskmodels_render_artifact"]);
  });

  it("the OpenAI surface states prices in its instructions, not in tool descriptions", () => {
    type T = { description?: string; annotations?: unknown; inputSchema?: { shape?: Record<string, unknown> } };
    const tools = (s: unknown) => (s as { _registeredTools: Record<string, T> })._registeredTools;
    const openai = tools(createHostedServer({ apiKey: "k", surface: "openai" }));
    const sse = tools(createHostedServer({ apiKey: "k", surface: "default" }));
    let priced = 0;
    for (const name of HOSTED_TOOLS) {
      expect(openai[name]!.description, name).not.toMatch(/Price:/);
      if (/Price:/.test(sse[name]!.description ?? "")) priced++;
      expect(sse[name]!.description!.startsWith(openai[name]!.description!), name).toBe(true);
      expect(openai[name]!.annotations, name).toEqual(sse[name]!.annotations);
      expect(Object.keys(openai[name]!.inputSchema?.shape ?? {}), name).toEqual(Object.keys(sse[name]!.inputSchema?.shape ?? {}));
    }
    expect(priced).toBeGreaterThan(20);
  });

  it("points partial exposure readers to both coverage lists", () => {
    const { _registeredTools: tools } = createHostedServer({ apiKey: "k" }) as unknown as {
      _registeredTools: Record<string, { description: string }>;
    };
    const spec = JSON.parse(readFileSync("mcp/data/openapi.json", "utf8"));
    const partial = spec.paths["/portfolio/exposure"].post.responses["200"]
      .content["application/json"].schema.properties.partial;
    const capabilities = JSON.parse(readFileSync("mcp/data/capabilities.json", "utf8"));
    const capability = capabilities.find((entry: { id: string }) => entry.id === "portfolio-exposure");
    for (const description of [tools.riskmodels_portfolio_exposure.description, partial.description, capability.description]) {
      expect(description).toMatch(/coverage\.dropped[^.]*?(?:coverage\.)?excluded_from_lstar/);
    }
  });

  it("npm and hosted servers share titles, descriptions and input schemas", () => {
    type T = { title?: string; description?: string; inputSchema?: { shape?: Record<string, unknown> } };
    const npm = (createNpmServer({ apiKey: "k", apiBase: "https://riskmodels.test" }) as unknown as {
      _registeredTools: Record<string, T>;
    })._registeredTools;
    const hosted = (createHostedServer({ apiKey: "k" }) as unknown as { _registeredTools: Record<string, T> })
      ._registeredTools;
    for (const name of NPM_TOOLS) {
      expect(npm[name]!.title, name).toBe(hosted[name]!.title);
      expect(npm[name]!.description, name).toBe(hosted[name]!.description);
      expect(Object.keys(npm[name]!.inputSchema?.shape ?? {}), name).toEqual(
        Object.keys(hosted[name]!.inputSchema?.shape ?? {}),
      );
    }
  });
});

type Call = { method: string; path: string; query: Record<string, string>; body?: unknown };

/** `fail` maps a REST path to the HTTP status and error body that path answers with. */
function harness(fail: Record<string, [number, string]> = {}) {
  const calls: Call[] = [];
  const stubFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.origin === "https://portal.test" ? `portal:${url.pathname}` : url.pathname.replace(/^\/api/, "");
    calls.push({
      method: (init?.method ?? "GET").toUpperCase(),
      path,
      query: Object.fromEntries(url.searchParams.entries()),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const failure = fail[path];
    if (failure) {
      return new Response(JSON.stringify({ error: failure[1] }), {
        status: failure[0],
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ticker: "NVDA", results: {}, positions: [], end_teo: "2026-09-30" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const sdk = new RiskModelsClient({ apiKey: "rm_agent_live_test", baseUrl: "https://rm.test/api", fetch: stubFetch });
  const handlers = new Map<string, (args: any) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>>();
  registerRiskModelsTools(
    sdk,
    {
      registerTool: (name: string, _config: unknown, handler: any) => handlers.set(name, handler),
      registerResource: () => undefined,
    } as never,
    { apiKey: "rm_agent_live_test", portalBase: "https://portal.test", fetchPositions: stubFetch as typeof fetch },
  );
  const run = async (tool: string, args: Record<string, unknown>): Promise<Call[]> => {
    const before = calls.length;
    const handler = handlers.get(tool);
    if (!handler) throw new Error(`no tool ${tool}`);
    const result = await handler(args);
    expect(result.isError, `${tool} ${result.content[0]?.text ?? ""}`).toBeFalsy();
    return calls.slice(before);
  };
  return { run, handlers, calls };
}

const routes = (cs: Call[]) => cs.map((c) => `${c.method} ${c.path}`);

describe("MCP tool routing (method + REST path)", () => {
  const { run, handlers } = harness();
  const exercised = new Set<string>();
  const r = async (tool: string, args: Record<string, unknown>) => {
    exercised.add(tool);
    return run(tool, args);
  };

  it("single-stock tools", async () => {
    expect(routes(await r("riskmodels_get_stock_snapshot", { ticker: "nvda" }))).toEqual(["GET /metrics/NVDA"]);

    const dec = await r("riskmodels_decompose", { ticker: "nvda" });
    expect(routes(dec)).toEqual(["POST /decompose"]);
    expect(dec[0]!.body).toEqual({ ticker: "NVDA" });
    const hedge = await r("riskmodels_decompose", { ticker: "nvda", dollars: 10000 });
    expect(routes(hedge)).toEqual(["POST /decompose"]);
    expect(hedge[0]!.body).toEqual({ ticker: "NVDA" });
    const plan = await r("riskmodels_hedge", { ticker: "nvda", dollars: 10000 });
    expect(routes(plan)).toEqual(["POST /decompose"]);
    expect(plan[0]!.body).toEqual({ ticker: "NVDA" });

    const cmp = await r("riskmodels_compare", { tickers: ["AAPL", "NVDA"] });
    expect(routes(cmp)).toEqual(["POST /batch/analyze"]);
    expect(cmp[0]!.body).toMatchObject({ tickers: ["AAPL", "NVDA"], metrics: ["full_metrics", "hedge_ratios"] });

    expect(routes(await r("riskmodels_get_returns", { ticker: "AAPL", years: 2 }))).toEqual(["GET /ticker-returns"]);

    expect(routes(await r("riskmodels_get_return_attribution", { ticker: "AAPL", include_lstar: true }))).toEqual([
      "GET /returns-decomposition",
    ]);
    expect(routes(await r("riskmodels_get_residual_signal", { tickers: ["aapl", "msft"] }))).toEqual([
      "POST /signals/residual-reversion/basket",
    ]);
    expect(routes(await r("riskmodels_get_macro_correlation", { ticker: "nvda" }))).toEqual(["POST /correlation"]);
    expect(routes(await r("riskmodels_get_fundamentals", { ticker: "aapl", periods: 4 }))).toEqual([
      "GET /fundamentals/AAPL",
    ]);
  });

  it("residual returns: one ticker uses GET /lstar, 2-100 use POST /batch/lstar", async () => {
    const one = await r("riskmodels_get_residual_returns", { tickers: ["nvda"], years: 2 });
    expect(routes(one)).toEqual(["GET /lstar"]);
    expect(one[0]!.query).toEqual({ ticker: "NVDA", years: "2" });

    const many = await r("riskmodels_get_residual_returns", { tickers: ["aapl", "msft"], years: 3 });
    expect(routes(many)).toEqual(["POST /batch/lstar"]);
    expect(many[0]!.body).toEqual({ tickers: ["AAPL", "MSFT"], years: 3 });
  });

  it("portfolio tools", async () => {
    const weights = await r("riskmodels_analyze_portfolio", {
      positions: [
        { ticker: "AAPL", weight: 0.6 },
        { ticker: "NVDA", weight: 0.4 },
      ],
    });
    expect(routes(weights)).toEqual(["POST /batch/analyze"]);
    const dollars = await r("riskmodels_analyze_portfolio", {
      positions: [
        { ticker: "AAPL", dollars: 60000 },
        { ticker: "NVDA", dollars: 40000 },
      ],
      level: "L2",
    });
    expect(routes(dollars)).toEqual(["POST /batch/analyze"]);
    // Same request body either way: the hedge view is computed from the same response.
    expect(dollars[0]!.body).toEqual(weights[0]!.body);
    expect(weights[0]!.body).toEqual({ tickers: ["AAPL", "NVDA"], metrics: ["hedge_ratios"], years: 1, format: "json" });

    const snap = await r("riskmodels_get_portfolio_risk_snapshot", {
      positions: [
        { ticker: "aapl", weight: 0.4 },
        { ticker: "NVDA", dollars: 35 },
      ],
    });
    expect(routes(snap)).toEqual(["POST /snapshot"]);
    expect(snap[0]!.body).toEqual({
      type: "portfolio",
      portfolio: [
        { ticker: "AAPL", weight: 0.4 },
        { ticker: "NVDA", weight: 35 },
      ],
      lookback_days: 252,
    });
    const shares = await r("riskmodels_get_portfolio_risk_snapshot", {
      positions: [{ ticker: "AAPL", shares: 10 }],
      lookback_days: 504,
      benchmark: "SPY",
    });
    expect(routes(shares)).toEqual(["POST /snapshot"]);
    expect(shares[0]!.body).toEqual({
      type: "portfolio",
      portfolio: [{ ticker: "AAPL", shares: 10 }],
      lookback_days: 504,
      benchmark: "SPY",
    });

    expect(
      routes(await r("riskmodels_portfolio_exposure", { positions: [{ ticker: "tsla", value: -5000 }] })),
    ).toEqual(["POST /portfolio/exposure"]);
    // ERM3-73: a dated book reaches the route's transition step.
    const dated = await r("riskmodels_portfolio_exposure", {
      positions: [{ ticker: "spcx", value: 10000 }],
      positions_as_of: "2026-03-31",
    });
    expect(dated[0]!.body).toEqual({ positions: [{ ticker: "SPCX", value: 10000 }], positions_as_of: "2026-03-31" });
    expect(
      routes(
        await r("riskmodels_decompose_selection_vs_drift", { positions: [{ ticker: "MSFT", weight: 0.1 }] }),
      ),
    ).toEqual(["POST /cohorts/pnl-decomposition"]);
    expect(routes(await r("riskmodels_get_my_positions", {}))).toEqual(["GET portal:/api/positions"]);
  });

  it("rejects a position with both a weight and shares", async () => {
    const h = handlers.get("riskmodels_get_portfolio_risk_snapshot")!;
    expect((await h({ positions: [{ ticker: "AAPL", weight: 1, shares: 10 }] })).isError).toBe(true);
  });

  it("cross-section tools", async () => {
    expect(routes(await r("riskmodels_get_rankings", { ticker: "nvda", metric: "er_l3" }))).toEqual([
      "GET /rankings/NVDA",
    ]);
    expect(
      routes(await r("riskmodels_screen_rankings", { metric: "er_l3", cohort: "universe", window: "21d" })),
    ).toEqual(["POST /rankings/screen"]);
    expect(routes(await r("riskmodels_get_cohorts", {}))).toEqual(["GET /cohorts"]);
    expect(routes(await r("riskmodels_get_cohorts", { series: true }))).toEqual(["GET /cohorts/series"]);
    expect(routes(await r("riskmodels_get_peers", { ticker: "nvda", limit: 5 }))).toEqual(["GET /peers"]);
  });

  it("search dispatches by type", async () => {
    const stock = await r("riskmodels_search", { q: "nvidia" });
    expect(routes(stock)).toEqual(["GET /tickers"]);
    expect(stock[0]!.query).toEqual({ search: "nvidia" });
    expect(routes(await r("riskmodels_search", { type: "etf", q: "SMH" }))).toEqual(["GET /data/etf/search"]);
    expect(routes(await r("riskmodels_search", { type: "fund", q: "contrafund" }))).toEqual(["GET /funds/search"]);
    expect(routes(await r("riskmodels_search", { type: "filer", q: "berkshire" }))).toEqual([
      "GET /13f/filers/search",
    ]);
    expect((await handlers.get("riskmodels_search")!({ type: "filer" })).isError).toBe(true);
  });

  it("identity resolve passes its query through", async () => {
    const calls = await r("riskmodels_resolve_security_identity", {
      identifier: "BBBY",
      acquired_on: "2020-01-02",
      as_of: "2026-10-18",
      quantity: "100",
    });
    expect(routes(calls)).toEqual(["GET /identity/resolve"]);
    expect(calls[0]!.query).toEqual({ identifier: "BBBY", acquired_on: "2020-01-02", as_of: "2026-10-18", quantity: "100" });
  });

  it("entity tools add the holdings route only when asked", async () => {
    expect(routes(await r("riskmodels_get_filer", { bw_filer_id: "BW-FILER-CIK0001067983" }))).toEqual([
      "GET /13f/filers/BW-FILER-CIK0001067983/snapshot",
    ]);
    const filer = await r("riskmodels_get_filer", { bw_filer_id: "BW-FILER-CIK0001067983", holdings_top: 10 });
    expect(routes(filer)).toEqual([
      "GET /13f/filers/BW-FILER-CIK0001067983/snapshot",
      "GET /13f/filers/BW-FILER-CIK0001067983/holdings",
    ]);
    // The holdings route reads `limit`; holdings_top maps onto it.
    expect(filer[1]!.query).toEqual({ limit: "10" });

    expect(routes(await r("riskmodels_get_fund", { bw_fund_id: "BW-FUND-S000019457" }))).toEqual([
      "GET /funds/snapshot/BW-FUND-S000019457",
    ]);
    const fund = await r("riskmodels_get_fund", { bw_fund_id: "BW-FUND-S000019457", holdings_limit: 50 });
    expect(routes(fund)).toEqual(["GET /funds/snapshot/BW-FUND-S000019457", "GET /funds/BW-FUND-S000019457/holdings"]);
    expect(fund[1]!.query).toEqual({ limit: "50" });

    expect(routes(await r("riskmodels_get_etf", { ticker: "smh" }))).toEqual(["GET /data/etf/SMH"]);
    expect(routes(await r("riskmodels_get_etf", { ticker: "smh", holdings_top: 5 }))).toEqual([
      "GET /data/etf/SMH",
      "GET /data/etf/SMH/holdings",
    ]);

    expect(
      routes(await r("riskmodels_get_benchmark_fit", { subject: "BW-FUND-S000019457", benchmark: "ff_own" })),
    ).toEqual(["GET /data/benchmark-fit"]);
  });

  it("each fund include value adds one GET after the snapshot", async () => {
    const id = "BW-FUND-S000019457";
    const cases: Array<[string, string, boolean]> = [
      ["hedge", `GET /funds/${id}/hedge`, false],
      ["nav_history", `GET /funds/${id}/nav`, true],
      ["portfolio_history", `GET /funds/${id}/portfolio`, true],
      ["attribution_history", `GET /funds/${id}/attribution-history`, true],
      ["metrics", `GET /funds/${id}`, false],
    ];
    for (const [value, route, windowed] of cases) {
      const calls = await r("riskmodels_get_fund", { bw_fund_id: id, include: [value] });
      expect(routes(calls), value).toEqual([`GET /funds/snapshot/${id}`, route]);
      if (windowed) {
        expect(Object.keys(calls[1]!.query), value).toEqual(["start_date"]);
        expect(calls[1]!.query.start_date, value).toBe(historyStartDate(INCLUDE_HISTORY_MONTHS));
      } else {
        expect(calls[1]!.query, value).toEqual({});
      }
    }
    const months = await r("riskmodels_get_fund", { bw_fund_id: id, include: ["nav_history"], history_months: 6 });
    expect(months[1]!.query).toEqual({ start_date: historyStartDate(6) });
    const dated = await r("riskmodels_get_fund", {
      bw_fund_id: id,
      snapshot: false,
      include: ["attribution_history", "nav_history"],
      start_date: "2021-05-24",
      end_date: "2026-05-29",
      lag_basis: "available_at",
    });
    expect(dated.map((c) => c.query)).toEqual([
      { start_date: "2021-05-24", end_date: "2026-05-29", lag_basis: "available_at" },
      { start_date: "2021-05-24", end_date: "2026-05-29" },
    ]);
  });

  it("each filer include value adds one GET after the snapshot", async () => {
    const id = "BW-FILER-CIK0001067983";
    const cases: Array<[string, string, boolean]> = [
      ["concentration", `GET /13f/filers/${id}/concentration`, true],
      ["portfolio_history", `GET /13f/filers/${id}/portfolio`, true],
      ["attribution_history", `GET /13f/filers/${id}/attribution-history`, true],
      ["metrics", `GET /13f/filers/${id}`, false],
    ];
    for (const [value, route, windowed] of cases) {
      const calls = await r("riskmodels_get_filer", { bw_filer_id: id, include: [value] });
      expect(routes(calls), value).toEqual([`GET /13f/filers/${id}/snapshot`, route]);
      expect(calls[1]!.query, value).toEqual(windowed ? { start_date: historyStartDate(INCLUDE_HISTORY_MONTHS) } : {});
    }
  });

  it("snapshot=false fetches only holdings and include values", async () => {
    const fund = await r("riskmodels_get_fund", {
      bw_fund_id: "BW-FUND-S000019457",
      snapshot: false,
      holdings_limit: 5000,
    });
    expect(routes(fund)).toEqual(["GET /funds/BW-FUND-S000019457/holdings"]);
    expect(
      routes(await r("riskmodels_get_fund", { bw_fund_id: "BW-FUND-S000019457", snapshot: false, include: ["hedge"] })),
    ).toEqual(["GET /funds/BW-FUND-S000019457/hedge"]);
    expect(
      routes(
        await r("riskmodels_get_filer", { bw_filer_id: "BW-FILER-CIK0001067983", snapshot: false, holdings_top: 20 }),
      ),
    ).toEqual(["GET /13f/filers/BW-FILER-CIK0001067983/holdings"]);
    expect(routes(await r("riskmodels_get_etf", { ticker: "smh", snapshot: false, holdings_top: 5 }))).toEqual([
      "GET /data/etf/SMH/holdings",
    ]);

    for (const [tool, args] of [
      ["riskmodels_get_fund", { bw_fund_id: "BW-FUND-S000019457", snapshot: false }],
      ["riskmodels_get_filer", { bw_filer_id: "BW-FILER-CIK0001067983", snapshot: false }],
      ["riskmodels_get_etf", { ticker: "smh", snapshot: false }],
    ] as const) {
      const res = await handlers.get(tool)!(args);
      expect(res.isError, tool).toBe(true);
      expect(JSON.parse(res.content[0]!.text!).error, tool).toMatch(/snapshot=false needs/);
    }
  });

  it("factor returns dispatch by kind", async () => {
    expect(routes(await r("riskmodels_get_factor_returns", { kind: "macro", factors: "oil" }))).toEqual([
      "GET /macro-factors",
    ]);
    expect(routes(await r("riskmodels_get_factor_returns", { kind: "sector_etf", sleeve: "sector" }))).toEqual([
      "GET /etf/factor-returns",
    ]);
  });

  it("every shared tool was routed above", () => {
    expect([...exercised].sort()).toEqual(NPM_TOOLS);
  });
});

describe("entity include values: response shape and billing", () => {
  const parse = (res: { content: Array<{ text?: string }> }) => JSON.parse(res.content[0]!.text!);
  const FUND = "BW-FUND-S000019457";

  it("a failed include is reported in its block; the result stays a success and bills only what succeeded", async () => {
    const { handlers } = harness({ [`/funds/${FUND}/nav`]: [404, "No NAV history for fund"] });
    const res = await handlers.get("riskmodels_get_fund")!({
      bw_fund_id: FUND,
      holdings_limit: 25,
      include: ["hedge", "nav_history", "hedge"],
    });
    expect(res.isError).toBeFalsy();
    const body = parse(res);
    expect(Object.keys(body)).toEqual(["snapshot", "holdings", "includes", "billing"]);
    expect(Object.keys(body.includes)).toEqual(["hedge", "nav_history"]);
    expect(body.includes.hedge.end_teo).toBe("2026-09-30");
    expect(body.includes.nav_history).toEqual({ ok: false, status: 404, error: "No NAV history for fund" });
    expect(body.billing).toEqual({ base_usd: 0.07, includes_usd: { hedge: 0.02, nav_history: 0 }, total_usd: 0.09 });
  });

  it("every include ok: billing totals the snapshot plus each include", async () => {
    const { handlers } = harness();
    const body = parse(
      await handlers.get("riskmodels_get_filer")!({
        bw_filer_id: "BW-FILER-CIK0001067983",
        include: ["concentration", "portfolio_history", "metrics"],
      }),
    );
    expect(body.holdings).toBeUndefined();
    expect(body.billing).toEqual({
      base_usd: 0.05,
      includes_usd: { concentration: 0.02, portfolio_history: 0.02, metrics: 0.02 },
      total_usd: 0.11,
    });
    const bare = parse(await handlers.get("riskmodels_get_fund")!({ bw_fund_id: FUND }));
    expect(bare.includes).toEqual({});
    expect(bare.billing).toEqual({ base_usd: 0.05, includes_usd: {}, total_usd: 0.05 });
  });

  it("a failed snapshot is a tool error and fires no include", async () => {
    const { handlers, calls } = harness({ [`/funds/snapshot/${FUND}`]: [404, "Fund not found"] });
    const res = await handlers.get("riskmodels_get_fund")!({ bw_fund_id: FUND, include: ["hedge", "metrics"] });
    expect(res.isError).toBe(true);
    expect(parse(res).error).toContain("HTTP 404");
    expect(routes(calls)).toEqual([`GET /funds/snapshot/${FUND}`]);
  });

  it("includeFailure parses the SDK error; historyStartDate counts back whole months", () => {
    expect(includeFailure(new Error("RiskModels API HTTP 503: upstream timeout"))).toEqual({
      ok: false,
      status: 503,
      error: "upstream timeout",
    });
    expect(includeFailure(new Error("RiskModels API request failed with HTTP 500"))).toEqual({
      ok: false,
      status: 500,
      error: "RiskModels API request failed with HTTP 500",
    });
    expect(includeFailure(new Error("fetch failed"))).toEqual({ ok: false, status: null, error: "fetch failed" });
    expect(historyStartDate(24, new Date("2026-10-15T12:00:00Z"))).toBe("2024-10-15");
  });
});

describe("default response size", () => {
  const parse = (res: { content: Array<{ text?: string }> }) => JSON.parse(res.content[0]!.text!);
  const day = { date: "2026-12-18", returns_gross: 0.025, price_close: 141.22 };
  const risk = { l1_cfr: 0.01, l3_mkt_hr: -0.84, l3_res_er: 0.44 };
  const stock = { ticker: "NVDA", data: [{ ...day, ...risk }], api_call: { path: "/ticker-returns" } };
  const sdk = (over: Record<string, unknown>) => {
    const handlers = new Map<string, (args: any) => Promise<any>>();
    registerRiskModelsTools(over as never, {
      registerTool: (name, _config, handler) => void handlers.set(name, handler),
      registerResource: () => {},
    });
    return handlers;
  };

  it("returns keep date, return and price, name the omitted columns, and restore them on request", async () => {
    const get = sdk({ getReturns: async () => stock }).get("riskmodels_get_returns")!;
    const body = parse(await get({ ticker: "NVDA" }));
    expect(body.data).toEqual([day]);
    expect(body.omitted.columns).toEqual(Object.keys(risk));
    expect(body.omitted.how_to_include).toContain("include_hedge_ratios");
    expect(body.api_call).toEqual(stock.api_call);
    expect(parse(await get({ ticker: "NVDA", include_hedge_ratios: true }))).toEqual(stock);
  });

  it("returns with nothing to omit (ETFs, empty or unexpected payloads) pass through unchanged", () => {
    for (const payload of [{ data: [day] }, { data: [], reason: "etf_outside_priced_universe" }, { error: "x" }]) {
      expect(compactReturns(payload)).toBe(payload);
    }
  });

  it("return attribution gives totals that add up, and the days on request", async () => {
    // First three days of GET /returns-decomposition for NVDA, production, 2026-12-20; day 2's residual blanked.
    const payload = NVDA_ATTRIBUTION;
    const get = sdk({ getReturnAttribution: async () => payload }).get("riskmodels_get_return_attribution")!;
    const body = parse(await get({ ticker: "NVDA" }));
    expect(body.ticker).toBe("NVDA");
    expect(body.dates).toBeUndefined();
    const { gross_return, attribution, lstar_residual } = body.summary;
    expect(attribution).toMatchObject({ n_days: 2, first_date: payload.dates[0], last_date: payload.dates[2] });
    const sum = attribution.sum_of_daily_returns;
    expect(sum.l1_factor_return + sum.l2_factor_return + sum.l3_factor_return + sum.l3_residual_return).toBeCloseTo(sum.gross_return, 5);
    // The day without a residual still counts in the stock's own return.
    expect(gross_return.n_days).toBe(3);
    expect(gross_return.compounded).toBeCloseTo(payload.gross_return.reduce((a, r) => a * (1 + r), 1) - 1, 5);
    expect(lstar_residual.n_days).toBe(3);
    expect(body.omitted.daily_arrays).toContain("lstar");
    expect(parse(await get({ ticker: "NVDA", include_daily: true }))).toEqual(payload);
  });

  it("return attribution stays short when no day has every layer", () => {
    const { summary, ...rest } = compactAttribution({ ...NVDA_ATTRIBUTION, l3_residual_return: [null, null, null] }) as {
      summary: { gross_return: { n_days: number }; attribution: { n_days: number; sum_of_daily_returns: Record<string, unknown> } };
    } & Record<string, unknown>;
    expect(rest.dates).toBeUndefined();
    expect(summary.gross_return.n_days).toBe(3);
    expect(summary.attribution.n_days).toBe(0);
    expect(summary.attribution.sum_of_daily_returns.gross_return).toBeNull();
  });

  it("return attribution leaves an unexpected body alone", () => {
    const failed = { error: "x" };
    expect(compactAttribution(failed)).toBe(failed);
  });

  it("return attribution for a window with no rows still has a summary, and keeps the reason", () => {
    const out = compactAttribution({ dates: [], gross_return: [], l3_residual_return: [], history_starts: "2025-03-28" });
    expect(out).toMatchObject({
      history_starts: "2025-03-28",
      summary: { gross_return: { n_days: 0, compounded: null }, attribution: { n_days: 0, sum_of_daily_returns: { gross_return: null } } },
    });
  });

  it("fund snapshot summarizes the daily series, keeps the rest, and restores the rows on request", async () => {
    const rows = [{ teo: "2025-05-30" }, { teo: "2026-06-30" }];
    const snapshot = { fund_name: "F", portfolio_daily: { n_periods: 2, rows }, portfolio_history: { rows } };
    const get = sdk({ call: async () => snapshot }).get("riskmodels_get_fund")!;
    const body = parse(await get({ bw_fund_id: "BW-FUND-S000019457" }));
    expect(body.snapshot.portfolio_daily).toMatchObject({
      n_periods: 2,
      first_teo: "2025-05-30",
      last_teo: "2026-06-30",
      rows_omitted: 2,
    });
    expect(body.snapshot.portfolio_daily.rows).toBeUndefined();
    expect(body.snapshot.portfolio_history).toEqual({ rows });
    expect(body.billing.total_usd).toBe(0.05);
    expect(parse(await get({ bw_fund_id: "BW-FUND-S000019457", include_daily: true })).snapshot).toEqual(snapshot);
    for (const b of [{ includes: {} }, { snapshot: { portfolio_daily: null } }]) expect(compactFundSnapshot(b)).toBe(b);
  });
});
