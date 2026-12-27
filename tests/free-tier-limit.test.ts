/**
 * Free tier daily limit: 100 billed queries a UTC day. The stored row is never reset by a
 * schedule, so the check and the count must start a new day themselves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  usage: null as Record<string, unknown> | null,
  writes: [] as Array<{ op: string; row: Record<string, unknown> }>,
  tier: "free",
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const read = async () => {
        if (table === "agent_accounts") return { data: { tier: h.tier, rate_limit_per_minute: 10 }, error: null };
        if (table === "free_tier_usage") return { data: h.usage && { ...h.usage }, error: null };
        return { data: null, error: null };
      };
      const chain = { select: () => chain, eq: () => chain, single: read, maybeSingle: read };
      return {
        ...chain,
        insert: async (row: Row) => {
          if (h.usage) return { error: { code: "23505", message: "duplicate key" } };
          h.writes.push({ op: "insert", row });
          h.usage = { ...row };
          return { error: null };
        },
        // Applies only when every filter still matches the stored row, as the database does.
        update: (row: Row) => {
          const filters: Array<[string, unknown]> = [];
          const write = {
            eq: (column: string, value: unknown) => {
              if (column !== "user_id") filters.push([column, value]);
              return write;
            },
            is: (column: string, value: unknown) => write.eq(column, value),
            select: async () => {
              if (!h.usage || filters.some(([c, v]) => h.usage![c] !== v)) return { data: [], error: null };
              h.writes.push({ op: "update", row });
              h.usage = { ...h.usage, ...row };
              return { data: [{ user_id: "user-free" }], error: null };
            },
          };
          return write;
        },
      };
    },
  }),
}));

vi.mock("@/lib/agent/api-keys", () => ({
  extractApiKey: () => "rm_agent_free_test_key",
  validateApiKey: vi.fn(async () => ({
    valid: true,
    userId: "user-free",
    keyId: "key-1",
    keyPrefix: "rm_agent_free_ab",
    rateLimit: 60,
    keyScope: null,
    dailySpendCapUsd: null,
  })),
}));
vi.mock("@/lib/agent/billing", () => ({
  checkBalance: vi.fn(),
  deductBalance: vi.fn(async () => undefined),
  ensureMinimumBalanceForUserKeyHolder: vi.fn(async () => undefined),
  ensureStarterCredits: vi.fn(async () => undefined),
  getUserBalance: vi.fn(async () => 20),
  isGrandfathered: vi.fn(async () => false),
}));
vi.mock("@/lib/agent/licensed-billing", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/agent/licensed-billing")>();
  return { ...real, loadLicenseAccount: vi.fn(async () => ({ billingMode: "prepaid", licenseTier: null })) };
});
vi.mock("@/lib/agent/telemetry", () => ({
  generateRequestId: () => "req_test",
  logTelemetry: vi.fn(async () => undefined),
}));
vi.mock("@/lib/supabase/auth-helper", () => ({
  authenticateRequest: vi.fn(async () => ({ user: null, error: "none" })),
}));

import { NextRequest, NextResponse } from "next/server";
import { withBilling } from "@/lib/agent/billing-middleware";
import { checkFreeTierLimit, currentFreeTierUsage, incrementFreeTierUsage } from "@/lib/agent/free-tier";

const TODAY = "2026-12-26T15:00:00.000Z";
const MIDNIGHT = "2026-12-27T00:00:00.000Z";
const handler = vi.fn(async () => NextResponse.json({ ok: true }));
const call = () =>
  withBilling(handler, { capabilityId: "ticker-returns" })(
    new NextRequest("http://x/api/ticker-returns?ticker=NVDA", {
      headers: { authorization: "Bearer rm_agent_free_test_key" },
    }),
  );
const row = (today: number, month: number, reset: string, last: string) => ({
  queries_today: today,
  queries_this_month: month,
  reset_date: reset,
  last_query_at: last,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TODAY));
  h.usage = null;
  h.writes = [];
  h.tier = "free";
  handler.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("the counts in force", () => {
  it("keeps today's count and starts again on the next UTC day", () => {
    expect(currentFreeTierUsage(row(40, 60, MIDNIGHT, TODAY))).toEqual({
      queriesToday: 40,
      queriesThisMonth: 60,
      resetAt: MIDNIGHT,
    });
    expect(currentFreeTierUsage(row(40, 60, "2026-12-26T00:00:00+00:00", "2026-12-25T10:00:00Z"))).toEqual({
      queriesToday: 0,
      queriesThisMonth: 60,
      resetAt: MIDNIGHT,
    });
  });

  it("starts the month again in a new UTC month", () => {
    expect(currentFreeTierUsage(row(28, 28, "2026-10-15T00:00:00Z", "2026-10-14T12:00:00Z")).queriesThisMonth).toBe(0);
  });

  it("ignores a stored reset time later than the next UTC midnight", () => {
    expect(currentFreeTierUsage(row(100, 100, "2026-12-26T18:00:00Z", "2026-12-25T23:00:00+00:00")).queriesToday).toBe(0);
  });

  it("counts from zero when the last query time is missing or unreadable", () => {
    for (const last_query_at of [null, "infinity"]) {
      expect(currentFreeTierUsage({ ...row(100, 100, MIDNIGHT, TODAY), last_query_at })).toMatchObject({
        queriesToday: 0,
        queriesThisMonth: 0,
      });
    }
    expect(currentFreeTierUsage(null)).toEqual({ queriesToday: 0, queriesThisMonth: 0, resetAt: MIDNIGHT });
  });
});

describe("a request on a free key", () => {
  it("over today's limit gets 429 with the limit and the reset time, and does not run", async () => {
    h.usage = row(100, 100, MIDNIGHT, TODAY);
    const res = await call();
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body._agent).toMatchObject({ current_usage: 100, daily_limit: 100, reset_at: MIDNIGHT });
    expect(body.message).toContain(MIDNIGHT);
    expect(res.headers.get("Retry-After")).toBe(String(9 * 3600));
    expect(handler).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
  });

  it("that used 100 on an earlier day is served, and counts as the first of today", async () => {
    h.usage = row(100, 100, "2026-12-26T00:00:00Z", "2026-12-25T20:00:00Z");
    const res = await call();
    expect(res.status).toBe(200);
    expect(h.writes).toEqual([
      {
        op: "update",
        row: { queries_today: 1, queries_this_month: 101, last_query_at: TODAY, reset_date: MIDNIGHT },
      },
    ]);
  });

  it("with 99 used today is served the 100th", async () => {
    h.usage = row(99, 99, MIDNIGHT, TODAY);
    expect((await call()).status).toBe(200);
    expect(h.writes[0].row).toMatchObject({ queries_today: 100, reset_date: MIDNIGHT });
  });
});

describe("the usage row", () => {
  it("is created with the next UTC midnight when there is none", async () => {
    expect(await checkFreeTierLimit("user-free")).toMatchObject({
      can_proceed: true,
      remaining_today: 100,
      reset_at: MIDNIGHT,
    });
    await incrementFreeTierUsage("user-free");
    expect(h.writes.map((w) => [w.op, w.row.queries_today, w.row.reset_date])).toEqual([
      ["insert", 0, MIDNIGHT],
      ["update", 1, MIDNIGHT],
    ]);
  });

  it("counts every one of several queries that finish together", async () => {
    h.usage = row(80, 80, MIDNIGHT, "2026-12-26T14:00:00.000Z");
    const done = await Promise.all(Array.from({ length: 20 }, () => incrementFreeTierUsage("user-free")));
    expect(done.every((d) => d.success)).toBe(true);
    expect(h.usage).toMatchObject({ queries_today: 100, queries_this_month: 100 });
  });

  it("counts together across a new day and when no row exists yet", async () => {
    h.usage = row(1, 1, "2026-12-26T00:00:00Z", "2026-12-25T10:00:00Z");
    await Promise.all([incrementFreeTierUsage("user-free"), incrementFreeTierUsage("user-free")]);
    expect(h.usage).toMatchObject({ queries_today: 2, queries_this_month: 3 });
    h.usage = null;
    await Promise.all([incrementFreeTierUsage("user-free"), incrementFreeTierUsage("user-free")]);
    expect(h.usage).toMatchObject({ queries_today: 2, queries_this_month: 2 });
  });

  it("is not read for a paid account", async () => {
    h.tier = "paid";
    h.usage = row(500, 500, MIDNIGHT, TODAY);
    expect(await checkFreeTierLimit("user-free")).toMatchObject({ tier: "paid", can_proceed: true });
  });
});
