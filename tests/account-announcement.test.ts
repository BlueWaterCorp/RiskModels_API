import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ op: string; value: Record<string, unknown>; where?: [string, string] }> = [];
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({
      upsert: async (value: Record<string, unknown>) => {
        calls.push({ op: "upsert", value });
        return { error: null };
      },
      update: (value: Record<string, unknown>) => ({
        eq: async (column: string, v: string) => {
          calls.push({ op: "update", value, where: [column, v] });
          return { error: null };
        },
      }),
    }),
  }),
}));

import { POST } from "@/app/api/email-preferences/route";
import { creditAmount } from "@/emails/claude-connector-announcement";
import {
  accountUnsubscribeHeaders,
  accountUnsubscribeToken,
  selectAnnouncementRecipients,
  verifyAccountUnsubscribeToken,
} from "@/lib/account-announcement";

const ID = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";
const URL_ = "https://riskmodels.app/api/email-preferences";

beforeEach(() => {
  calls.length = 0;
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-key");
});

describe("unsubscribe token", () => {
  it("names its own account and rejects any change", () => {
    const token = accountUnsubscribeToken(ID);
    expect(verifyAccountUnsubscribeToken(token)).toBe(ID);
    expect(verifyAccountUnsubscribeToken(token.replace(ID, OTHER))).toBeNull();
    expect(verifyAccountUnsubscribeToken(token.slice(0, -1) + (token.endsWith("0") ? "1" : "0"))).toBeNull();
    expect(verifyAccountUnsubscribeToken(ID)).toBeNull();
    expect(verifyAccountUnsubscribeToken("")).toBeNull();
  });
});

describe("POST /api/email-preferences", () => {
  it("one-click: the header URL unsubscribes an account with no engagement row", async () => {
    const url = /<(https[^>]+)>/.exec(accountUnsubscribeHeaders(ID)["List-Unsubscribe"]!)![1]!;
    const res = await POST(
      new NextRequest(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      }),
    );
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.op)).toEqual(["upsert", "update"]);
    expect(calls[0]!.value).toMatchObject({ user_id: ID, pause_reason: "unsubscribed" });
    expect(calls[1]).toMatchObject({ value: { pause_reason: "unsubscribed" }, where: ["user_id", ID] });
    expect(calls[1]!.value).not.toHaveProperty("started_at");
  });

  it("still accepts the stored token from setup follow-ups", async () => {
    const res = await POST(new NextRequest(URL_, { method: "POST", body: JSON.stringify({ token: OTHER }) }));
    expect(res.status).toBe(200);
    expect(calls).toMatchObject([{ op: "update", where: ["unsubscribe_token", OTHER] }]);
  });

  it("rejects a forged or missing token without writing", async () => {
    for (const token of [`u.${ID}.${"0".repeat(64)}`, "", "x"]) {
      const res = await POST(new NextRequest(URL_, { method: "POST", body: JSON.stringify({ token }) }));
      expect(res.status).toBe(400);
    }
    expect(calls).toEqual([]);
  });
});

describe("selectAnnouncementRecipients", () => {
  const user = (id: string, email: string, extra = {}) => ({
    id, email, email_confirmed_at: "2026-01-01T00:00:00Z", last_sign_in_at: "2026-06-01T00:00:00Z", ...extra,
  });

  it("skips everyone who must not receive it, and puts recent sign-ins first", () => {
    const { recipients, skipped } = selectAnnouncementRecipients(
      [
        user("ok-old", "a@firm.com", { last_sign_in_at: null }),
        user("ok-new", "B@firm.com"),
        user("dup", "b@firm.com", { last_sign_in_at: "2026-02-01T00:00:00Z" }),
        user("unconfirmed", "c@firm.com", { email_confirmed_at: null }),
        user("internal", "x+test@bwmacro.com"),
        user("excluded", "d@firm.com"),
        user("paused", "e@firm.com"),
        user("feed-unsub", "F@firm.com"),
        user("banned", "g@firm.com", { banned_until: "2027-01-01T00:00:00Z" }),
        user("sent", "h@firm.com"),
        user("broke", "i@firm.com"),
        user("wave", "j@firm.com"),
      ],
      new Map([
        ["excluded", { excluded: true, paused_at: null }],
        ["paused", { excluded: false, paused_at: "2026-05-01T00:00:00Z" }],
      ]),
      new Set(["f@firm.com"]),
      new Set(["sent"]),
      new Set(["broke"]),
      new Set(["wave"]),
    );
    expect(recipients).toEqual([{ id: "ok-new", email: "b@firm.com" }, { id: "ok-old", email: "a@firm.com" }]);
    expect(skipped).toEqual({ duplicate: 1, unconfirmed: 1, internal: 2, opted_out: 2, banned: 1, already_attempted: 1, out_of_credit: 1, signup_wave: 1 });
  });
});

describe("creditAmount", () => {
  it("states the amount to the penny, never rounds up, and is silent under $1", () => {
    expect(creditAmount({ kind: "on_connect", usd: 20 })).toBe("$20.00");
    expect(creditAmount({ kind: "balance", usd: 4860 })).toBe("$4860.00");
    expect(creditAmount({ kind: "balance", usd: 19.979 })).toBe("$19.97");
    expect(creditAmount({ kind: "balance", usd: 19.99 })).toBe("$19.99");
    for (const usd of [0.99, 0, -3]) expect(creditAmount({ kind: "balance", usd })).toBeNull();
  });
});
