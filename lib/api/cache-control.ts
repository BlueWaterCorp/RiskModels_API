/**
 * Make a Cache-Control header private: the caller may reuse the response, a
 * shared cache (the CDN) may not. Keeps the browser max-age. A response with no
 * header, or one already private or no-store, is left as it is.
 */
export function keepOutOfSharedCaches(headers: Headers): void {
  const current = headers.get("cache-control");
  if (!current || /\b(private|no-store)\b/i.test(current)) return;
  const maxAge = /(?:^|[\s,])max-age=(\d+)/i.exec(current)?.[1];
  headers.set("Cache-Control", maxAge ? `private, max-age=${maxAge}` : "private");
}
