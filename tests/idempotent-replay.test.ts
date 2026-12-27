/**
 * RMAPI-66: a billed POST retried with the same Idempotency-Key replays the
 * stored response and is not billed again. The real Upstash client runs over an
 * in-memory transport, so its own JSON parsing is exercised.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  sessionUser: null as null | { id: string },
  validation: {} as Record<string, unknown>,
  userBalance: 100,
  orgBalance: 100,
  orgDaily: { exceeded: false, currentSpend: 0, cap: null as number | null },
  deductOrgImpl: null as null | (() => Promise<unknown>),
}));

vi.mock("@/lib/agent/api-keys", () => ({
  extractApiKey: (req: Request) =>
    req.headers.get("authorization")?.replace("Bearer ", "") ?? null,
  validateApiKey: vi.fn(async () => h.validation),
}));

vi.mock("@/lib/agent/billing", () => ({
  checkBalance: vi.fn(),
  deductBalance: vi.fn(async () => undefined),
  ensureMinimumBalanceForUserKeyHolder: vi.fn(async () => undefined),
  ensureStarterCredits: vi.fn(async () => undefined),
  getUserBalance: vi.fn(async () => h.userBalance),
  isGrandfathered: vi.fn(async () => false),
}));

vi.mock("@/lib/agent/orgs", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/agent/orgs")>();
  return {
    ...real,
    loadOrg: vi.fn(async (id: string) => ({
      id,
      slug: "examplequant",
      name: "Example Quant",
      status: "active",
      billing_mode: "prepaid",
      license_tier: null,
      balance_usd: h.orgBalance,
      daily_spend_cap_usd: h.orgDaily.cap,
      daily_spend_usd: h.orgDaily.currentSpend,
      daily_spend_reset_at: new Date().toISOString(),
      expires_at: null,
      allowed_email_domains: ["examplequant.com"],
      seat_limit: null,
      key_rate_limit_per_minute: 60,
    })),
    getOrgBalance: vi.fn(async () => h.orgBalance),
    checkOrgDailySpendCap: vi.fn(async () => h.orgDaily),
    deductOrgBalance: vi.fn(async () =>
      h.deductOrgImpl ? h.deductOrgImpl() : { balanceAfterUsd: h.orgBalance },
    ),
  };
});

vi.mock("@/lib/agent/licensed-billing", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/agent/licensed-billing")>();
  return { ...real, loadLicenseAccount: vi.fn(async () => ({ billingMode: "prepaid", licenseTier: null })) };
});

vi.mock("@/lib/agent/free-tier", () => ({
  checkFreeTierLimit: vi.fn(async () => ({ tier: "paid", can_proceed: true })),
  incrementFreeTierUsage: vi.fn(async () => undefined),
  nextUtcMidnight: () => "2099-01-01T00:00:00.000Z",
}));

vi.mock("@/lib/agent/telemetry", () => ({
  generateRequestId: () => "req_test",
  logTelemetry: vi.fn(async () => undefined),
}));

vi.mock("@/lib/supabase/auth-helper", () => ({
  authenticateRequest: vi.fn(async () => (h.sessionUser ? { user: h.sessionUser } : { user: null, error: "none" })),
}));

vi.mock("@/lib/supabase/admin", () => {
  const chain: any = {
    select: () => chain,
    eq: () => chain,
    single: async () => ({ data: { monthly_spend_cap: null, daily_spend_cap: null, daily_spend_usd: 0 } }),
  };
  return { createAdminClient: () => ({ rpc: async () => ({ data: null }), from: () => chain }) };
});

import { NextRequest, NextResponse } from "next/server";
import { withBilling } from "@/lib/agent/billing-middleware";
import * as billing from "@/lib/agent/billing";
import * as orgs from "@/lib/agent/orgs";


const store = new Map<string, string>();
vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.test");
vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "test-token");
vi.stubEnv("LLMS_TXT_PUBLIC_AGENT_KEY", "rm_agent_live_publishedkey123");
vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
  const b64 = (v: string) => Buffer.from(v).toString("base64");
  const run = ([cmd, key, value]: string[]) => {
    if (cmd.toLowerCase() === "set") {
      store.set(key, value);
      return { result: b64("OK") };
    }
    const hit = cmd.toLowerCase() === "get" ? store.get(key) : undefined;
    return { result: hit === undefined ? null : b64(hit) };
  };
  const body = JSON.parse(String(init.body));
  return Response.json(Array.isArray(body[0]) ? body.map(run) : run(body));
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x80]);
let runs = 0;
let respond: () => Response = () => NextResponse.json({ run: runs });
const permitted: boolean[] = [];
const route = withBilling(
  async (_req, context) => {
    runs += 1;
    permitted.push(context.rawFieldsPermitted);
    return respond() as NextResponse;
  },
  { capabilityId: "ticker-returns" },
);
function post(o: { key?: string; idem?: string; body?: unknown; path?: string; accept?: string } = {}) {
  return route(
    new NextRequest(`http://x${o.path ?? "/api/portfolio/risk-index"}`, {
      method: "POST",
      body: JSON.stringify(o.body ?? { a: 1 }),
      headers: {
        authorization: `Bearer ${o.key ?? "rm_agent_live_own"}`,
        "idempotency-key": o.idem ?? "retry-1",
        ...(o.accept ? { accept: o.accept } : {}),
      },
    }),
  );
}

describe("Idempotency-Key replay", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
    runs = 0;
    permitted.length = 0;
    respond = () => NextResponse.json({ run: runs });
    h.sessionUser = null;
    h.validation = { valid: true, userId: "user-1", keyId: "key-1", keyPrefix: "rm", rateLimit: null, keyScope: null, dailySpendCapUsd: null };
  });

  it("replays the same body, runs the handler once and bills once", async () => {
    const first = await post();
    const second = await post();
    expect(first.headers.get("x-idempotent-replayed")).toBeNull();
    expect(second.headers.get("x-idempotent-replayed")).toBe("true");
    expect(await second.text()).toBe(await first.text());
    expect(runs).toBe(1);
    expect(billing.deductBalance).toHaveBeenCalledTimes(1);
    expect(Number(first.headers.get("x-api-cost-usd"))).toBeGreaterThan(0);
    expect(second.headers.get("x-api-cost-usd")).toBe("0");
    expect(second.headers.get("x-balance-remaining")).toBeNull();
    expect(second.headers.get("access-control-allow-origin")).toBeTruthy();
    expect(second.headers.get("cache-control")).toContain("private");
  });

  it("makes an older stored entry private on replay", async () => {
    await post();
    const [[key, value]] = [...store];
    const entry = JSON.parse(value);
    entry.headers["cache-control"] = "public, s-maxage=300";
    store.set(key, JSON.stringify(entry));
    const res = await post();
    expect(res.headers.get("x-idempotent-replayed")).toBe("true");
    expect(res.headers.get("cache-control")).toBe("private");
  });

  it("replays a binary body byte for byte", async () => {
    respond = () =>
      new NextResponse(PDF, {
        headers: { "Content-Type": "application/pdf", "Content-Disposition": 'inline; filename="a.pdf"' },
      });
    await post();
    const second = await post();
    expect(second.headers.get("x-idempotent-replayed")).toBe("true");
    expect(second.headers.get("content-type")).toBe("application/pdf");
    expect(second.headers.get("content-disposition")).toContain("a.pdf");
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(PDF);
  });

  it.each([
    ["key", { idem: "retry-2" }],
    ["body", { body: { a: 2 } }],
    ["path", { path: "/api/portfolio/risk-snapshot" }],
    ["query", { path: "/api/portfolio/risk-index?format=csv" }],
    ["Accept header", { accept: "text/csv" }],
  ])("a different %s runs again", async (_what, change) => {
    await post();
    const res = await post(change);
    expect(res.headers.get("x-idempotent-replayed")).toBeNull();
    expect(runs).toBe(2);
  });

  it("does not store an error, so the retry runs", async () => {
    respond = () => NextResponse.json({ error: "x" }, { status: 404 });
    await post();
    respond = () => NextResponse.json({ ok: true });
    const res = await post();
    expect(res.status).toBe(200);
    expect(runs).toBe(2);
  });

  it("does not replay an org-paid answer to the same user's personal key, or the reverse", async () => {
    const personal = h.validation;
    h.validation = { ...personal, orgId: "org-1" };
    await post();
    expect(orgs.deductOrgBalance).toHaveBeenCalledTimes(1);
    h.validation = personal;
    const res = await post();
    expect(res.headers.get("x-idempotent-replayed")).toBeNull();
    expect(billing.deductBalance).toHaveBeenCalledTimes(1);
    expect(runs).toBe(2);
  });

  it("neither reads nor writes the store for a key accepted only by the session fallback", async () => {
    await post();
    expect(store.size).toBe(1);
    h.validation = { valid: false };
    h.sessionUser = { id: "user-1" };
    const same = await post();
    expect(same.headers.get("x-idempotent-replayed")).toBeNull();
    await post({ idem: "retry-2" });
    expect(runs).toBe(3);
    expect(store.size).toBe(1);
  });

  it.each(["personal", "org"])("does not store a response whose %s charge failed", async (payer) => {
    if (payer === "org") {
      h.validation = { ...h.validation, orgId: "org-1" };
      h.deductOrgImpl = async () => Promise.reject(new Error("db down"));
    } else {
      vi.mocked(billing.deductBalance).mockRejectedValueOnce(new Error("db down"));
    }
    expect((await post()).status).toBe(200);
    h.deductOrgImpl = null;
    const retry = await post();
    expect(retry.headers.get("x-idempotent-replayed")).toBeNull();
    expect(runs).toBe(2);
    expect((await post()).headers.get("x-idempotent-replayed")).toBe("true");
  });

  it("does not store a stream", async () => {
    respond = () => new NextResponse("data: x\n\n", { headers: { "Content-Type": "text/event-stream" } });
    await post();
    await post();
    expect(runs).toBe(2);
  });

  it("does not replay across price permissions, including a sample key accepted by the session fallback", async () => {
    await post();
    h.validation = { valid: false };
    h.sessionUser = { id: "user-1" };
    const res = await post({ key: "rm_agent_live_publishedkey123" });
    expect(res.headers.get("x-idempotent-replayed")).toBeNull();
    expect(permitted).toEqual([true, false]);
  });
});
