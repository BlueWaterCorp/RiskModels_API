/**
 * RMAPI-63: getBillingUserId's price permission must match the billed handler's
 * on every auth path, so snapshot cache lookups key on the same rule.
 */
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const auth = { scopes: null as string[] | null, keyValid: true, sessionUser: null as { id: string } | null };
vi.mock("@/lib/agent/api-keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent/api-keys")>()),
  validateApiKey: vi.fn(async () => (auth.keyValid ? { valid: true, userId: "u1", scopes: auth.scopes } : { valid: false })),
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
    auth.scopes = null;
    auth.sessionUser = null;
  });
  afterEach(() => {
    if (ORIG === undefined) delete process.env.LLMS_TXT_PUBLIC_AGENT_KEY;
    else process.env.LLMS_TXT_PUBLIC_AGENT_KEY = ORIG;
  });

  it("is true for a caller's own key and false for the published sample key", async () => {
    expect(await getBillingUserId(req(OWN))).toMatchObject({ userId: "u1", rawFieldsPermitted: true });
    expect(await getBillingUserId(req(SAMPLE))).toMatchObject({ userId: "u1", rawFieldsPermitted: false });
  });

  it("stays false for the sample key when the session fallback authenticates it", async () => {
    auth.keyValid = false;
    auth.sessionUser = { id: "u1" };
    expect(await getBillingUserId(req(SAMPLE))).toMatchObject({ userId: "u1", rawFieldsPermitted: false });
  });

  it("reports whether the key may use the capability", async () => {
    const allowed = async (key?: string) =>
      (await getBillingUserId(req(key), "portfolio-risk-snapshot"))?.capabilityAllowed;
    expect(await allowed(OWN)).toBe(true);
    auth.scopes = ["portfolio-risk-snapshot"];
    expect(await allowed(OWN)).toBe(true);
    auth.scopes = ["ticker-returns"];
    expect(await allowed(OWN)).toBe(false);
    // Fallback: an API key's scopes are unknown; a session or its token has none.
    auth.keyValid = false;
    auth.sessionUser = { id: "u1" };
    expect(await allowed(OWN)).toBe(false);
    expect(await allowed("eyJ.session.jwt")).toBe(true);
    expect(await allowed()).toBe(true);
  });

  it("is true for a browser session with no key", async () => {
    auth.sessionUser = { id: "u2" };
    expect(await getBillingUserId(req())).toMatchObject({ userId: "u2", rawFieldsPermitted: true });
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
