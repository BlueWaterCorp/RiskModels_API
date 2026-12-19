import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: null } }) } }),
}));
vi.mock("@/lib/oauth/server", () => ({
  OAUTH_SCOPE: "mcp:read",
  appOrigin: async () => "https://riskmodels.app",
  getClient: async () => ({ client_id: "c1", client_name: "Claude", redirect_uris: [] }),
  redirectUriRegistered: () => true,
}));

// vitest compiles .tsx with the classic JSX runtime, which needs React in scope.
vi.stubGlobal("React", React);

import AuthorizePage from "@/app/oauth/authorize/page";

const PARAMS = {
  response_type: "code",
  client_id: "c1",
  redirect_uri: "https://claude.ai/api/mcp/auth_callback",
  code_challenge: "abc",
  code_challenge_method: "S256",
  scope: "mcp:read",
  state: "st&1",
};

describe("connector sign-in page, signed out", () => {
  it("offers account creation that returns to the same authorize request", async () => {
    const html = renderToStaticMarkup(
      React.createElement("div", null, await AuthorizePage({ searchParams: Promise.resolve(PARAMS) })),
    );
    const tag = html.match(/<a[^>]*data-testid="oauth-create-account"[^>]*>/)?.[0] ?? "";
    const href = tag.match(/href="([^"]+)"/)![1]!.replace(/&amp;/g, "&");
    const signIn = new URL(href, "https://riskmodels.app");
    expect(signIn.pathname).toBe("/get-key");
    const back = new URL(signIn.searchParams.get("next")!, "https://riskmodels.app");
    expect(back.pathname).toBe("/oauth/authorize");
    expect(Object.fromEntries(back.searchParams)).toEqual(PARAMS);
    expect(html).toContain("Create an account");
    expect(html).toContain("$20 of credit");
  });

  it("keeps the password form for issued accounts", async () => {
    const html = renderToStaticMarkup(
      React.createElement("div", null, await AuthorizePage({ searchParams: Promise.resolve(PARAMS) })),
    );
    expect(html).toContain('action="/api/oauth/authorize/password"');
    expect(html).toContain('name="password"');
  });
});
