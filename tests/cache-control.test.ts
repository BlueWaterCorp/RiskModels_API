import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { openbbCors } from "@/app/openbb/_lib/cors";
import { describe, expect, it } from "vitest";
import { PRIVATE_REVALIDATE, keepOutOfSharedCaches } from "@/lib/api/cache-control";

describe("keepOutOfSharedCaches", () => {
  it.each([
    ["public, max-age=300, s-maxage=600", "private, max-age=300"],
    ["public, s-maxage=300, stale-while-revalidate=600", "private"],
    ["max-age=60", "private, max-age=60"],
    ["private, no-store", "private, no-store"],
    ["no-store", "private, no-store"],
    ["no-cache, no-transform", "private, no-cache, no-transform"],
    ['private="X-Request-ID, X-Other", max-age=5', "private, max-age=5"],
    [null, PRIVATE_REVALIDATE],
  ])("%s becomes %s", (before, after) => {
    const headers = new Headers(before ? { "Cache-Control": before } : {});
    keepOutOfSharedCaches(headers);
    expect(headers.get("cache-control")).toBe(after);
  });

  it("removes CDN-specific headers", () => {
    const headers = new Headers({ "CDN-Cache-Control": "max-age=60", "Vercel-CDN-Cache-Control": "max-age=60" });
    keepOutOfSharedCaches(headers);
    expect([...headers.keys()]).toEqual(["cache-control"]);
  });
});

/** Routes that answer keyed callers must not name a shared cache lifetime, on any path. */
describe("authenticated routes", () => {
  const routes = (readdirSync(join(process.cwd(), "app/api"), { recursive: true }) as string[])
    .filter((f) => f.endsWith("route.ts"))
    .map((f) => ({ f, src: readFileSync(join(process.cwd(), "app/api", f), "utf-8") }))
    .filter(({ src }) => /getBillingUserId\(|withBilling\(/.test(src) && !/skipBilling: true/.test(src));

  it("finds them", () => expect(routes.length).toBeGreaterThan(20));
  it("none names a shared lifetime", () => {
    expect(routes.filter(({ src }) => /s-maxage|["'`]public,/i.test(src)).map(({ f }) => f)).toEqual([]);
  });
  it("every cached report answered before billing is private", () => {
    const hits = routes.filter(({ src }) => src.includes('"X-Cache": "HIT"'));
    expect(hits.length).toBeGreaterThanOrEqual(7);
    for (const { f, src } of hits) {
      const n = (re: RegExp) => (src.match(re) ?? []).length;
      expect(n(/"Cache-Control": ("private|PRIVATE_REVALIDATE)/g), f).toBeGreaterThanOrEqual(n(/"X-Cache": "HIT"/g));
    }
  });
});

describe("openbbCors", () => {
  const cache = (headers: Record<string, string>) =>
    openbbCors(new Request("http://x/openbb/widgets.json", { headers }))["Cache-Control"];
  it("is private for a keyed request and unset without a key", () => {
    expect(cache({ "X-API-KEY": "k" })).toBe(PRIVATE_REVALIDATE);
    expect(cache({ Authorization: "Bearer k" })).toBe(PRIVATE_REVALIDATE);
    expect(cache({})).toBeUndefined();
  });
});
