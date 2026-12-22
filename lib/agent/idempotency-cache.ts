/**
 * Best-effort idempotency for billed POSTs (requires Upstash Redis).
 * Keyed by user + fingerprint of (idempotency header + capability + target +
 * body + price permission). Only successful responses are stored: errors are
 * not billed, so a retry after one runs again.
 */

import { createHash } from "crypto";
import { Redis } from "@upstash/redis";
import { isUpstashRedisConfigured } from "@/lib/upstash-redis-config";

const TTL_SEC = 24 * 60 * 60;
const PREFIX = "idemp:v2";

let _redis: Redis | null = null;
function redis(): Redis | null {
  if (_redis) return _redis;
  if (!isUpstashRedisConfigured()) return null;
  _redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL!,
    token: process.env.UPSTASH_REDIS_REST_TOKEN!,
  });
  return _redis;
}

/**
 * What the caller asked for besides the body: path and query (`?format=csv`,
 * a ticker in the path) and the headers that change the response's shape.
 */
export function idempotencyTarget(req: Request): string {
  const url = new URL(req.url);
  return JSON.stringify([
    url.pathname,
    url.search,
    req.headers.get("accept") ?? "",
    req.headers.get("prefer") ?? "",
  ]);
}

export function idempotencyFingerprint(input: {
  idempotencyKey: string;
  capabilityId: string;
  /** Who pays and how: a replay never crosses a user's org and personal keys. */
  payer: string;
  /** idempotencyTarget(req) */
  target: string;
  bodyText: string;
  /** rawFieldsServedTo(...) for this caller: a replay never crosses price permissions. */
  rawFieldsServed: boolean;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.idempotencyKey,
        input.capabilityId,
        input.payer,
        input.target,
        input.rawFieldsServed,
        input.bodyText,
      ]),
    )
    .digest("hex");
}

export type CachedIdempotentResponse = {
  status: number;
  body: string;
  /** base64 for PDF, PNG and Parquet, so the bytes survive the JSON round trip. */
  encoding: "utf8" | "base64";
  headers: Record<string, string>;
};

/** Headers describing one call or the account at that moment, wrong on a later replay. */
const PER_CALL_HEADER =
  /^x-(ratelimit-|balance-|billed-to|billing-mode|license-tier|current-|days-until-|.*-cap-|.*-reset|.*-remaining|.*latency-ms$)/;
const STORED_HEADERS = new Set(["content-type", "content-disposition", "cache-control"]);
const TEXT_BODY = /^(text\/|application\/(json|.*\+json))/i;

/** Snapshot a response for replay; null when it must not be replayed. */
export async function toStoredResponse(res: Response): Promise<CachedIdempotentResponse | null> {
  if (res.status !== 200) return null;
  // clone().arrayBuffer() would drain a stream inside the middleware.
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) return null;
  const headers: Record<string, string> = {};
  res.headers.forEach((v, name) => {
    const k = name.toLowerCase();
    if (STORED_HEADERS.has(k) || (k.startsWith("x-") && !PER_CALL_HEADER.test(k))) headers[k] = v;
  });
  // The replay itself is free; the body keeps the original call's cost.
  if (headers["x-api-cost-usd"] !== undefined) headers["x-api-cost-usd"] = "0";
  if (headers["x-tokens-consumed"] !== undefined) headers["x-tokens-consumed"] = "0";
  const encoding = TEXT_BODY.test(contentType) ? "utf8" : "base64";
  return {
    status: res.status,
    body: Buffer.from(await res.clone().arrayBuffer()).toString(encoding),
    encoding,
    headers,
  };
}

export async function getIdempotentResponse(
  userId: string,
  fingerprint: string,
): Promise<CachedIdempotentResponse | null> {
  const r = redis();
  if (!r) return null;
  try {
    // The Upstash client parses stored JSON, so this is already an object.
    const stored = await r.get<CachedIdempotentResponse>(`${PREFIX}:${userId}:${fingerprint}`);
    return typeof stored?.body === "string" && stored.encoding ? stored : null;
  } catch (e) {
    console.error("[Idempotency] cache get failed (non-fatal):", e);
    return null;
  }
}

export async function setIdempotentResponse(
  userId: string,
  fingerprint: string,
  payload: CachedIdempotentResponse,
): Promise<void> {
  const r = redis();
  if (!r) return;
  try {
    await r.set(`${PREFIX}:${userId}:${fingerprint}`, JSON.stringify(payload), {
      ex: TTL_SEC,
    });
  } catch (e) {
    console.error("[Idempotency] cache set failed (non-fatal):", e);
  }
}
