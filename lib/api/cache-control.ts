/** Vercel's CDN reads these ahead of Cache-Control. */
const CDN_HEADERS = ["cdn-cache-control", "vercel-cdn-cache-control"];
const SHARED_ONLY = /^(public|s-maxage|stale-while-revalidate|stale-if-error|private)\b/i;

/** For an authenticated response that names no policy of its own. */
export const PRIVATE_REVALIDATE = "private, max-age=0, must-revalidate";

/**
 * Make a response private: the caller may reuse it, a shared cache (the CDN)
 * may not. Other directives (max-age, no-cache, no-transform) are kept.
 */
export function keepOutOfSharedCaches(headers: Headers): void {
  for (const name of CDN_HEADERS) headers.delete(name);
  const current = headers.get("cache-control");
  if (!current) {
    headers.set("Cache-Control", PRIVATE_REVALIDATE);
    return;
  }
  // Directives are comma separated; a quoted list (private="a, b") is one directive.
  const directives = (current.match(/(?:[^,"]|"[^"]*")+/g) ?? []).map((d) => d.trim()).filter(Boolean);
  headers.set("Cache-Control", ["private", ...directives.filter((d) => !SHARED_ONLY.test(d))].join(", "));
}
