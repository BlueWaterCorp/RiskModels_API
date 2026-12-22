import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { keepOutOfSharedCaches } from "@/lib/api/cache-control";

describe("keepOutOfSharedCaches", () => {
  it.each([
    ["public, max-age=300, s-maxage=600", "private, max-age=300"],
    ["public, s-maxage=300, stale-while-revalidate=600", "private"],
    ["max-age=60", "private, max-age=60"],
    ["private, no-store", "private, no-store"],
    ["no-store", "no-store"],
    [null, null],
  ])("%s becomes %s", (before, after) => {
    const headers = new Headers(before ? { "Cache-Control": before } : {});
    keepOutOfSharedCaches(headers);
    expect(headers.get("cache-control")).toBe(after);
  });
});

/** Routes that answer keyed callers must not name a shared cache lifetime, on any path. */
describe("authenticated routes", () => {
  const routes = (readdirSync(join(process.cwd(), "app/api"), { recursive: true }) as string[])
    .filter((f) => f.endsWith("route.ts"))
    .map((f) => ({ f, src: readFileSync(join(process.cwd(), "app/api", f), "utf-8") }))
    .filter(({ src }) => /getBillingUserId\(|withBilling\(/.test(src) && !/skipBilling: true/.test(src));

  it("finds them", () => expect(routes.length).toBeGreaterThan(20));
  it("none sets s-maxage", () => {
    expect(routes.filter(({ src }) => src.includes("s-maxage")).map(({ f }) => f)).toEqual([]);
  });
});
