/**
 * RMAPI-63: getBillingUserId's price permission must match the billed handler's
 * on every auth path, so snapshot cache lookups key on the same rule.
 */
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const auth = { keyValid: true, sessionUser: null as { id: string } | null };
vi.mock("@/lib/agent/api-keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent/api-keys")>()),
  validateApiKey: vi.fn(async () => (auth.keyValid ? { valid: true, userId: "u1" } : { valid: false })),
}));
vi.mock("@/lib/supabase/auth-helper", () => ({
  authenticateRequest: vi.fn(async () => ({ user: auth.sessionUser })),
}));

import { getBillingUserId } from "@/lib/agent/billing-user";
import { rawFieldsServedTo } from "@/lib/data-license";

const SAMPLE = "rm_agent_live_publishedkey123";
const OWN = "rm_agent_live_someuserskey456";
const req = (key?: string) =>
  new NextRequest("http://x/api/portfolio/risk-snapshot", {
    headers: key ? { authorization: `Bearer ${key}` } : {},
  });

describe("getBillingUserId rawFieldsPermitted", () => {
  const ORIG = process.env.LLMS_TXT_PUBLIC_AGENT_KEY;
  beforeEach(() => {
    process.env.LLMS_TXT_PUBLIC_AGENT_KEY = SAMPLE;
    auth.keyValid = true;
    auth.sessionUser = null;
  });
  afterEach(() => {
    if (ORIG === undefined) delete process.env.LLMS_TXT_PUBLIC_AGENT_KEY;
    else process.env.LLMS_TXT_PUBLIC_AGENT_KEY = ORIG;
  });

  it("is true for a caller's own key and false for the published sample key", async () => {
    expect(await getBillingUserId(req(OWN))).toEqual({ userId: "u1", rawFieldsPermitted: true });
    expect(await getBillingUserId(req(SAMPLE))).toEqual({ userId: "u1", rawFieldsPermitted: false });
  });

  it("stays false for the sample key when the session fallback authenticates it", async () => {
    auth.keyValid = false;
    auth.sessionUser = { id: "u1" };
    expect(await getBillingUserId(req(SAMPLE))).toEqual({ userId: "u1", rawFieldsPermitted: false });
  });

  it("is true for a browser session with no key", async () => {
    auth.sessionUser = { id: "u2" };
    expect(await getBillingUserId(req())).toEqual({ userId: "u2", rawFieldsPermitted: true });
  });
});

describe("rawFieldsServedTo", () => {
  const ORIG = process.env.DATA_LICENSE_MODE;
  afterEach(() => {
    if (ORIG === undefined) delete process.env.DATA_LICENSE_MODE;
    else process.env.DATA_LICENSE_MODE = ORIG;
  });

  it("follows the caller's permission in standard mode and is false in license_free mode", () => {
    delete process.env.DATA_LICENSE_MODE;
    expect(rawFieldsServedTo(true)).toBe(true);
    expect(rawFieldsServedTo(false)).toBe(false);
    process.env.DATA_LICENSE_MODE = "license_free";
    expect(rawFieldsServedTo(true)).toBe(false);
  });
});
