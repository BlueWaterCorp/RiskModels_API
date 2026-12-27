/**
 * Per-Request Billing Middleware
 *
 * Wraps API handlers to enforce per-request billing:
 * - Checks balance before processing
 * - Deducts cost after successful request
 * - Returns HTTP 402 if insufficient balance
 * - Logs billing events for telemetry
 */

import { NextRequest, NextResponse } from "next/server";
import { getCapability, calculateEstimatedCost } from "./capabilities";
import { keyAllowsCapability } from "./key-scopes";
import { billableCostUsd } from "./billable-cost";
import {
  checkBalance,
  deductBalance,
  ensureMinimumBalanceForUserKeyHolder,
  ensureStarterCredits,
  getUserBalance,
  isGrandfathered,
} from "./billing";
import { createPaymentRequiredResponse, createMonthlyCapExceededResponse } from "./errors";
import { generateRequestId, logTelemetry } from "./telemetry";
import { extractApiKey, validateApiKey } from "./api-keys";
import {
  isInternalAccount,
  loadLicenseAccount,
  licensedTelemetryMetadata,
  responseErrorMessage,
  shouldSkipCharge,
  type BillingMode,
  type LicenseAccount,
} from "./licensed-billing";
import {
  extractRequestFacetsFromRequest,
  type RequestFacets,
} from "./request-facets";
import {
  OrgChargeError,
  checkOrgDailySpendCap,
  deductOrgBalance,
  getOrgBalance,
  loadOrg,
  orgDailyCap,
  orgDailySpendToday,
  orgLicense,
} from "./orgs";
import { isPublicSampleKey, rawFieldsServedTo } from "@/lib/data-license";
import { authenticateRequest } from "@/lib/supabase/auth-helper";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { isUpstashRedisConfigured } from "@/lib/upstash-redis-config";
import { checkFreeTierLimit, incrementFreeTierUsage, nextUtcMidnight, type FreeTierStatus } from "./free-tier";
import { PROVISION_AUTH_HINT } from "./provision-hints";
import { checkMemoryRateLimit } from "@/lib/ratelimit/memory-fallback";
import { rateLimitKeyId } from "./rate-limiter";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  getIdempotentResponse,
  idempotencyFingerprint,
  idempotencyTarget,
  setIdempotentResponse,
  toStoredResponse,
} from "./idempotency-cache";
import { getCorsHeaders } from "@/lib/cors";
import { keepOutOfSharedCaches } from "@/lib/api/cache-control";
import { METHODOLOGY_URL } from "@/lib/constants";

/**
 * Inject agent-facing meta into a JSON success body: the measured total
 * `latency_ms` (only known here, after the handler returns), a `provenance`
 * link, and `request_id` if the route didn't already set one.
 *
 * Header values (X-Response-Latency-Ms etc.) are also set, but many agent
 * HTTP clients drop headers — the body is the durable carrier. No-ops for
 * non-JSON (PDF/PNG/CSV/SSE), errors (status >= 400), and non-object bodies.
 */
export async function injectAgentMeta(
  response: NextResponse,
  opts: { latencyMs: number; requestId?: string },
): Promise<NextResponse> {
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json") || response.status >= 400) {
    return response;
  }

  let parsed: unknown;
  try {
    parsed = await response.clone().json();
  } catch {
    return response;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return response;
  }

  const body = parsed as Record<string, unknown>;
  const existingAgent =
    body._agent && typeof body._agent === "object" && !Array.isArray(body._agent)
      ? (body._agent as Record<string, unknown>)
      : {};

  body._agent = {
    ...existingAgent,
    ...(existingAgent.request_id === undefined && opts.requestId
      ? { request_id: opts.requestId }
      : {}),
    latency_ms: opts.latencyMs,
    ...(existingAgent.provenance === undefined
      ? { provenance: METHODOLOGY_URL }
      : {}),
  };

  // Body length changed — let the platform recompute Content-Length.
  const headers = new Headers(response.headers);
  headers.delete("content-length");

  return new NextResponse(JSON.stringify(body), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Check if user has exceeded their monthly spend cap
 */
async function checkMonthlySpendCap(
  userId: string,
  requestedCost: number
): Promise<{
  exceeded: boolean;
  currentSpend: number;
  cap: number | null;
  resetAt: Date;
}> {
  try {
    const supabase = createAdminClient();

    // Call the RPC to check and potentially reset monthly spend
    await supabase.rpc("check_reset_monthly_spend", { p_user_id: userId });

    // Get current spend and cap
    const { data: account } = await supabase
      .from("agent_accounts")
      .select("monthly_spend_cap, monthly_spend_usd, monthly_spend_reset_at")
      .eq("user_id", userId)
      .single();

    if (!account || account.monthly_spend_cap === null) {
      // No cap set, allow unlimited
      return {
        exceeded: false,
        currentSpend: account?.monthly_spend_usd ? parseFloat(account.monthly_spend_usd) : 0,
        cap: null,
        resetAt: account?.monthly_spend_reset_at ? new Date(account.monthly_spend_reset_at) : new Date(),
      };
    }

    const cap = parseFloat(account.monthly_spend_cap);
    const currentSpend = parseFloat(account.monthly_spend_usd);
    const projectedSpend = currentSpend + requestedCost;

    return {
      exceeded: projectedSpend > cap,
      currentSpend,
      cap,
      resetAt: new Date(account.monthly_spend_reset_at),
    };
  } catch (error) {
    console.error("[Billing] Error checking monthly spend cap:", error);
    // Fail open (allow request) if we can't check the cap
    return {
      exceeded: false,
      currentSpend: 0,
      cap: null,
      resetAt: new Date(),
    };
  }
}

/**
 * Check if user has exceeded their daily spend cap (UTC day).
 * Primary defense against runaway agent loops hammering the API.
 */
async function checkDailySpendCap(
  userId: string,
  requestedCost: number,
): Promise<{
  exceeded: boolean;
  currentSpend: number;
  cap: number | null;
}> {
  try {
    const supabase = createAdminClient();
    await supabase.rpc("check_reset_daily_spend", { p_user_id: userId });
    const { data: account } = await supabase
      .from("agent_accounts")
      .select("daily_spend_cap, daily_spend_usd")
      .eq("user_id", userId)
      .single();

    if (!account || account.daily_spend_cap === null) {
      return {
        exceeded: false,
        currentSpend: account?.daily_spend_usd ? parseFloat(account.daily_spend_usd) : 0,
        cap: null,
      };
    }

    const cap = parseFloat(account.daily_spend_cap);
    const currentSpend = parseFloat(account.daily_spend_usd);
    return {
      exceeded: currentSpend + requestedCost > cap,
      currentSpend,
      cap,
    };
  } catch (error) {
    console.error("[Billing] Error checking daily spend cap:", error);
    return { exceeded: false, currentSpend: 0, cap: null };
  }
}

/** 402 for an org whose org-wide daily cap would be exceeded. */
function orgDailyCapResponse(
  currentSpend: number,
  cap: number,
  costUsd: number,
  keyScope: string | null,
): NextResponse {
  const remaining = Math.max(0, cap - currentSpend);
  return NextResponse.json(
    {
      error: "Daily spend cap exceeded",
      message: `Daily spend cap of $${cap.toFixed(2)} (org) reached. $${remaining.toFixed(4)} remaining today; resets at 00:00 UTC.`,
      _agent: {
        action: "wait_or_raise_cap",
        current_daily_spend_usd: currentSpend,
        daily_cap_usd: cap,
        request_cost_usd: costUsd,
        cap_source: "org",
        key_scope: keyScope,
        resets_at: "next 00:00 UTC",
      },
    },
    {
      status: 402,
      headers: {
        "X-Daily-Spend-Cap-USD": cap.toFixed(2),
        "X-Current-Daily-Spend-USD": currentSpend.toFixed(2),
        "X-Daily-Cap-Source": "org",
      },
    },
  );
}

// Lazy singleton — only initialised when Upstash env vars are present
let _redis: Redis | null = null;
function getRedis(): Redis | null {
  if (_redis) return _redis;
  if (isUpstashRedisConfigured()) {
    _redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL!,
      token: process.env.UPSTASH_REDIS_REST_TOKEN!,
    });
  }
  return _redis;
}

// Cache Ratelimit instances keyed by limit value so we re-use the same limiter
// for keys with the same rate limit setting.
const _limiters = new Map<number, Ratelimit>();
/** One-shot guard so the public-throttle fallback logs once per instance. */
let _warnedPublicRlFallback = false;
function getRatelimiter(requestsPerMinute: number): Ratelimit | null {
  const redis = getRedis();
  if (!redis) return null; // Fall back gracefully when Redis is not configured
  if (!_limiters.has(requestsPerMinute)) {
    _limiters.set(
      requestsPerMinute,
      new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(requestsPerMinute, "60 s"),
        prefix: "rl:billing",
      }),
    );
  }
  return _limiters.get(requestsPerMinute)!;
}

type RatelimitResult = Awaited<ReturnType<Ratelimit["limit"]>>;

/** Upstash may reject requests (wrong token, outage). Never take the whole API down — skip RL. */
async function tryRatelimit(
  limiter: Ratelimit,
  key: string,
): Promise<RatelimitResult | null> {
  try {
    return await limiter.limit(key);
  } catch (err) {
    console.error("[Billing] Rate limiter error (fail open):", err);
    return null;
  }
}

export interface BillingOptions {
  capabilityId: string;
  /**
   * Runs after a 200 response's charge succeeded (or none was due). Write
   * route caches here, not in the handler, so an unpaid response is not
   * cached. Receives the handler's response; clone it before reading the body.
   * Not called with skipBilling or deferBillingToHandler.
   */
  onSettled?: (response: NextResponse, context: BillingContext) => Promise<void>;
  itemCount?: number;
  /** Resolve item count from request (e.g. for batch endpoints). Uses cloned request to avoid consuming body. */
  getItemCount?: (req: NextRequest) => Promise<number | undefined> | number | undefined;
  /** Resolve years from request (GET query or POST body). Used when cost_per_extra_year_usd is set. */
  getYears?: (req: NextRequest) => Promise<number | undefined> | number | undefined;
  getTokenEstimates?: (
    req: NextRequest,
  ) => Promise<{ inputTokens?: number; outputTokens?: number } | undefined>;
  inputTokens?: number;
  outputTokens?: number;
  /**
   * Skip billing — and, importantly, **skip authentication**.
   *
   * The `skipBilling` branch below returns before key validation and calls the
   * handler with `userId: ""`. A route wrapped this way is reachable by anyone
   * on the internet; it is not "authenticated but free". Reading it as the
   * latter is how `/api/funds/search` and `/api/13f/filers/search` shipped
   * unauthenticated, unthrottled, and bulk-readable.
   *
   * If you set this, do one of:
   *   - public by design → also set `publicIpRateLimitPerMinute`, and document
   *     the limit on the endpoint in `OPENAPI_SPEC.yaml`; or
   *   - it should require a key → authenticate inside the handler with
   *     `authenticateOrRespond` (see `app/api/plaid/link-token/route.ts`), or
   *     drop `skipBilling` and keep `cost_usd: 0` so the key is still checked.
   *
   * Enforced by `tests/skip-billing-public-guard.test.ts`.
   */
  skipBilling?: boolean;
  /**
   * When `skipBilling` is true, optionally still rate-limit by caller IP (Upstash Redis).
   * Use for public JSON intended for Shields.io or README embeds so traffic does not bypass all limits.
   */
  publicIpRateLimitPerMinute?: number;
  /**
   * Shape of the throttled response for `publicIpRateLimitPerMinute`.
   *
   * - `"json"` (default) — a normal `429` with an `{ error, message }` body.
   * - `"badge"` — a Shields.io Endpoint payload at HTTP **200**, so a README
   *   badge renders a grey "rate limited" pill instead of a broken image.
   *   Only correct for badge endpoints; a JSON API must not 200 on throttle.
   */
  publicRateLimitResponse?: "json" | "badge";
  /**
   * Streaming routes (SSE): run every pre-flight check (auth, rate limit,
   * caps, balance) as usual, but defer deduction + free-tier increment +
   * telemetry to the handler via `context.settleBilling(success)`. A streaming
   * handler returns its Response at stream START, so wrapper-side deduction
   * would bill before the work ran; the handler settles at its terminal event
   * instead, keeping "deduct only on success, after completion" semantics
   * identical to blocking routes.
   */
  deferBillingToHandler?: boolean;
}

export interface BillingContext {
  userId: string;
  requestId: string;
  capabilityId: string;
  costUsd: number;
  startTime: number;
  apiKey?: string;
  /**
   * Exhibit B(e) condition (1). False when the caller presented the SHARED demo
   * key published in /llms.txt — a credential anyone can copy out of a public
   * text file is not an authenticated environment, so raw close/market cap are
   * withheld from it. Required (not optional) so every construction site has to
   * decide rather than defaulting open.
   */
  rawFieldsPermitted: boolean;
  tier?: "free" | "paid" | "enterprise";
  freeTierStatus?: any;
  /** First-party gateway traffic — unlimited internal allowance (no 402/deduct). */
  internalUnlimited?: boolean;
  /** Institutional license: skip deduct/402; meter via telemetry list_price_usd. */
  billingMode?: BillingMode;
  licenseTier?: string | null;
  keyId?: string | null;
  keyPrefix?: string | null;
  /**
   * Org that pays for this request (org keys only). When set, balance, daily
   * cap and charges apply to the org; `userId` is still the member who called.
   */
  orgId?: string | null;
  /**
   * Present only with `deferBillingToHandler`: the handler MUST call this once
   * when the request outcome is known (e.g. at the SSE `final`/`error` event).
   * Idempotent; deducts + increments free tier + logs telemetry on success.
   */
  settleBilling?: (success: boolean) => Promise<void>;
  /**
   * Per-item routes (`getItemCount`): lower the charge to the items that
   * actually returned data, e.g. a batch where some tickers failed. Call before
   * reading `costUsd` for the response body. The charge never rises above the
   * pre-flight estimate, and zero billable items cost nothing (no minimum).
   */
  setBillableItemCount?: (count: number) => void;
}

async function resolveYearsFromRequest(
  req: NextRequest,
  options: BillingOptions,
): Promise<number | undefined> {
  if (options.getYears) {
    try {
      const resolved = await options.getYears(req);
      if (resolved !== undefined) return resolved;
    } catch {
      // Fall through to query / body
    }
  }
  const q = new URL(req.url).searchParams.get("years");
  if (q != null && q !== "") {
    const n = Number(q);
    if (Number.isFinite(n)) return n;
  }
  try {
    const body = await req.clone().json();
    if (body && typeof body.years === "number") return body.years;
    if (body && typeof body.years === "string") {
      const n = Number(body.years);
      if (Number.isFinite(n)) return n;
    }
  } catch {
    // Not JSON or already consumed — ignore
  }
  return undefined;
}

/**
 * Middleware to enforce per-request billing
 *
 * Usage:
 * ```typescript
 * export const GET = withBilling(
 *   async (req, context) => {
 *     // Your handler logic
 *     return NextResponse.json(data);
 *   },
 *   { capabilityId: 'ticker-returns' }
 * );
 * ```
 */
export function withBilling(
  handler: (req: NextRequest, context: BillingContext) => Promise<NextResponse>,
  options: BillingOptions,
) {
  return async (req: NextRequest): Promise<NextResponse> => {
    const startTime = Date.now();
    const requestId = generateRequestId();

    // Skip billing if configured (for free endpoints)
    if (options.skipBilling) {
      const rpm = options.publicIpRateLimitPerMinute;
      if (rpm != null && rpm > 0) {
        const forwarded = req.headers.get("x-forwarded-for");
        const ipRaw =
          forwarded?.split(",")[0]?.trim() ||
          req.headers.get("x-real-ip") ||
          req.headers.get("cf-connecting-ip") ||
          "unknown";
        const ip = ipRaw.slice(0, 128);
        const bucketKey = `public:${options.capabilityId}:${ip}`;

        // These routes are unauthenticated, so this per-IP cap is the ONLY
        // control on them — for /funds/search and /13f/filers/search it is the
        // EODHD Exhibit B(g) safeguard. It must degrade rather than vanish when
        // Redis is unavailable, otherwise the rate limit documented in
        // OPENAPI_SPEC.yaml silently stops being true. Same posture as
        // lib/ratelimit/data-gateway-rate-limit.ts.
        const limiter = getRatelimiter(rpm);
        const redisResult = limiter ? await tryRatelimit(limiter, bucketKey) : null;
        if (!limiter || redisResult === null) {
          if (!_warnedPublicRlFallback) {
            _warnedPublicRlFallback = true;
            console.error(
              `[Billing] FAIL_OPEN reason=${limiter ? "upstash_error" : "unconfigured"} ` +
                `capability=${options.capabilityId} — degrading public IP limit to per-instance memory`,
            );
          }
        }

        const rl =
          redisResult ??
          (() => {
            const m = checkMemoryRateLimit(bucketKey, rpm, 60_000);
            return {
              success: m.ok,
              limit: rpm,
              remaining: m.remaining,
              reset: m.resetAt,
            } as RatelimitResult;
          })();

        {
          if (rl && !rl.success) {
            const { limit, remaining, reset } = rl;
            const retryAfterSecs = Math.ceil((reset - Date.now()) / 1000);
            const rlHeaders = {
              "Content-Type": "application/json",
              "Retry-After": String(retryAfterSecs),
              "X-RateLimit-Limit": String(limit),
              "X-RateLimit-Remaining": String(remaining),
              "X-RateLimit-Reset": String(reset),
            };
            // Badge endpoints answer 200 so Shields.io renders a grey "rate limited"
            // pill rather than a broken image. Every other public JSON route must
            // return a real 429 — a 200 would look like a successful empty result.
            if (options.publicRateLimitResponse === "badge") {
              return new NextResponse(
                JSON.stringify({
                  schemaVersion: 1,
                  isError: true,
                  label: "riskmodels",
                  message: "rate limited",
                }),
                { status: 200, headers: rlHeaders },
              );
            }
            return new NextResponse(
              JSON.stringify({
                error: "RATE_LIMIT_EXCEEDED",
                message: `Rate limit exceeded. Retry after ${retryAfterSecs}s.`,
                code: 429,
              }),
              { status: 429, headers: rlHeaders },
            );
          }
        }
      }

      const context: BillingContext = {
        userId: "",
        requestId,
        capabilityId: options.capabilityId,
        costUsd: 0,
        startTime,
        // Free/unmetered endpoints (search, badge, Plaid link) serve derived
        // data only; none reads a raw field. Fail closed.
        rawFieldsPermitted: false,
      };

      const response = await handler(req, context);

      // Add telemetry headers even for free requests
      response.headers.set("X-Request-ID", requestId);
      response.headers.set(
        "X-Response-Latency-Ms",
        String(Date.now() - startTime),
      );
      response.headers.set("X-API-Cost-USD", "0");
      const skipCapability = getCapability(options.capabilityId);
      if (skipCapability) {
        response.headers.set("X-Pricing-Tier", skipCapability.pricing.tier);
      }

      return response;
    }

    try {
      // 1. Authenticate the request (try API key first, then session)
      let userId: string | undefined;
      let apiKey: string | undefined;
      /** Fingerprint for Idempotency-Key replay (POST only, when Redis configured). */
      let idempotencyFingerprintVal: string | null = null;
      /** A response whose charge failed is served once but never stored for replay. */
      let chargeFailed = false;

      // Try API key authentication first
      const extractedKey = extractApiKey(req);
      let apiKeyRateLimit: number | undefined;
      let apiKeyDailyCapOverride: number | null = null;
      let apiKeyScope: string | null = null;
      let apiKeyId: string | null = null;
      let apiKeyPrefix: string | null = null;
      /** Org keys only: the org that pays. Null keeps every step below on the personal path. */
      let apiKeyOrgId: string | null = null;

      const serviceKeyEnv = process.env.RISKMODELS_API_SERVICE_KEY?.trim();
      const isTrustedServiceGateway = Boolean(
        extractedKey &&
          serviceKeyEnv &&
          extractedKey === serviceKeyEnv,
      );

      // Trusted gateway (.net landing / BFF): Authorization stays the service key;
      // optional end-user JWT is forwarded as X-RiskModels-User-Authorization.
      if (isTrustedServiceGateway) {
        const fwd =
          req.headers.get("x-riskmodels-user-authorization")?.trim() ?? "";
        const forwardJwt =
          fwd.toLowerCase().startsWith("bearer ")
            ? fwd.slice(7).trim()
            : "";
        if (forwardJwt) {
          try {
            const supabaseAdmin = createAdminClient();
            const {
              data: { user: fwdUser },
              error: fwdErr,
            } = await supabaseAdmin.auth.getUser(forwardJwt);
            if (fwdUser?.id && !fwdErr) {
              userId = fwdUser.id;
            }
          } catch {
            // Ignore invalid JWT — fall through to gateway billing fallback.
          }
        }
        if (!userId) {
          const gatewayUid =
            process.env.RISKMODELS_GATEWAY_BILLING_USER_ID?.trim();
          if (gatewayUid) {
            userId = gatewayUid;
          }
        }
      }

      if (isTrustedServiceGateway && !userId) {
        return NextResponse.json(
          {
            error: "Service gateway misconfigured",
            message:
              "Anonymous gateway snapshot requires RISKMODELS_GATEWAY_BILLING_USER_ID on the API, or forward a signed-in user JWT via X-RiskModels-User-Authorization.",
            _agent: {
              action: "contact_support",
              support: "service@riskmodels.app",
            },
          },
          { status: 503 },
        );
      }

      // First-party gateway traffic (our own portal via the service key) gets an
      // UNLIMITED internal allowance — it must never 402 or route through Stripe.
      // Applies when the trusted service key bills the anonymous gateway fallback
      // user, or whenever RISKMODELS_GATEWAY_UNLIMITED=true (blanket exemption).
      const gatewayBillingUid =
        process.env.RISKMODELS_GATEWAY_BILLING_USER_ID?.trim();
      let internalUnlimited =
        isTrustedServiceGateway &&
        (process.env.RISKMODELS_GATEWAY_UNLIMITED === "true" ||
          (!!gatewayBillingUid && userId === gatewayBillingUid));

      if (!userId && extractedKey && !isTrustedServiceGateway) {
        const validation = await validateApiKey(extractedKey);
        if (validation.valid && validation.userId && !keyAllowsCapability(validation.scopes, options.capabilityId)) {
          return NextResponse.json(
            {
              error: "INSUFFICIENT_SCOPE",
              message: `This API key is not scoped for '${options.capabilityId}'. Its scopes: ${(validation.scopes ?? []).join(", ")}.`,
              _agent: { action: "use_another_key", help_url: "https://riskmodels.app/get-key" },
            },
            { status: 403 },
          );
        }
        if (validation.valid && validation.userId) {
          userId = validation.userId;
          apiKey = extractedKey;
          apiKeyRateLimit = validation.rateLimit ?? undefined;
          apiKeyDailyCapOverride = validation.dailySpendCapUsd ?? null;
          apiKeyScope = validation.keyScope ?? null;
          apiKeyId = validation.keyId ?? null;
          apiKeyPrefix = validation.keyPrefix ?? null;
          apiKeyOrgId = validation.orgId ?? null;
        }
      }

      // Fall back to session authentication
      if (!userId) {
        const { user, error: authError, serverError } = await authenticateRequest(req);
        if (serverError) {
          return NextResponse.json(
            {
              error: "Server configuration error",
              error_code: "SERVER_SCHEMA_ERROR",
              message:
                "Authentication could not be completed due to a server-side schema mismatch. This usually indicates a missed database migration; your key is not at fault.",
              detail: authError ?? undefined,
              _agent: { action: "contact_support", support: "service@riskmodels.app" },
            },
            { status: 500 },
          );
        }
        if (!user || authError) {
          const hadBearer = !!req.headers.get("authorization")?.startsWith("Bearer ");
          return NextResponse.json(
            {
              error: "Unauthorized",
              message: "Valid API key or authentication required",
              _agent: hadBearer
                ? { action: "check_key", help_url: "https://riskmodels.app/get-key" }
                : PROVISION_AUTH_HINT,
            },
            { status: 401 },
          );
        }
        userId = user.id;
      }

      // Our own accounts (CI test user, operators) are never charged, whether
      // they call with a key or through the portal gateway.
      if (!internalUnlimited && isInternalAccount(userId)) {
        internalUnlimited = true;
      }

      // Org keys take billing mode / license tier from the org row.
      const license: LicenseAccount = apiKeyOrgId
        ? await loadOrg(apiKeyOrgId).then((org) =>
            org ? orgLicense(org) : { billingMode: "prepaid", licenseTier: null },
          )
        : await loadLicenseAccount(userId);
      const skipCharge = shouldSkipCharge({
        internalUnlimited,
        billingMode: license.billingMode,
      });
      const requestFacets: RequestFacets = await extractRequestFacetsFromRequest(req);

      // 1b. Enforce per-key rate limit (API key requests only).
      // Capture rl result for later success-path headers so agents can self-throttle.
      let rateLimitResult: RatelimitResult | null = null;
      if (apiKey && apiKeyRateLimit && apiKeyRateLimit > 0) {
        const limiter = getRatelimiter(apiKeyRateLimit);
        if (limiter) {
          const rl = await tryRatelimit(limiter, rateLimitKeyId(apiKey));
          rateLimitResult = rl;
          if (rl && !rl.success) {
            const { limit, remaining, reset } = rl;
            const retryAfterSecs = Math.ceil((reset - Date.now()) / 1000);
            return new NextResponse(
              JSON.stringify({
                error: "Too Many Requests",
                message: `Rate limit of ${limit} requests/minute exceeded. Retry after ${retryAfterSecs}s.`,
              }),
              {
                status: 429,
                headers: {
                  "Content-Type": "application/json",
                  "Retry-After": String(retryAfterSecs),
                  "X-RateLimit-Limit": String(limit),
                  "X-RateLimit-Remaining": String(remaining),
                  "X-RateLimit-Reset": String(reset),
                },
              },
            );
          }
        }
      }

      // 1c. Idempotent replay (POST + Idempotency-Key); avoids double billing on identical body.
      const idemHeader = req.headers.get("idempotency-key")?.trim();
      // A key accepted only by the session fallback has no payer or scopes
      // here, so its request neither reads nor writes the replay store.
      const callerFullyResolved = !extractedKey || Boolean(apiKey) || isTrustedServiceGateway;
      if (
        callerFullyResolved &&
        idemHeader &&
        idemHeader.length <= 256 &&
        req.method === "POST" &&
        userId
      ) {
        try {
          const bodyText = await req.clone().text();
          idempotencyFingerprintVal = idempotencyFingerprint({
            idempotencyKey: idemHeader,
            capabilityId: options.capabilityId,
            payer: JSON.stringify([apiKeyOrgId, license.billingMode, skipCharge]),
            target: idempotencyTarget(req),
            bodyText,
            rawFieldsServed: rawFieldsServedTo(!isPublicSampleKey(extractedKey)),
          });
          const cached = await getIdempotentResponse(userId, idempotencyFingerprintVal);
          if (cached) {
            const headers = new Headers({
              ...getCorsHeaders(req.headers.get("origin")),
              ...cached.headers,
              "X-Idempotent-Replayed": "true",
            });
            if (!headers.has("X-Request-ID")) headers.set("X-Request-ID", requestId);
            keepOutOfSharedCaches(headers);
            return new NextResponse(Buffer.from(cached.body, cached.encoding), {
              status: cached.status,
              headers,
            });
          }
        } catch (e) {
          console.error("[Billing] Idempotency lookup failed:", e);
        }
      }

      // 2. Calculate expected cost
      const capability = getCapability(options.capabilityId);
      if (!capability) {
        return NextResponse.json(
          {
            error: "Unknown capability",
            message: `Capability '${options.capabilityId}' not found`,
            _agent: {
              action: "contact_support",
            },
          },
          { status: 400 },
        );
      }

      let itemCount = options.itemCount;
      if (options.getItemCount) {
        const resolved = await options.getItemCount(req);
        if (resolved !== undefined) itemCount = resolved;
      }

      let inputTokens = options.inputTokens;
      let outputTokens = options.outputTokens;
      if (options.getTokenEstimates) {
        try {
          const est = await options.getTokenEstimates(req);
          if (est?.inputTokens !== undefined) inputTokens = est.inputTokens;
          if (est?.outputTokens !== undefined) outputTokens = est.outputTokens;
        } catch {
          // Fall back to static options / zero
        }
      }

      const needsYears = !!capability.pricing.cost_per_extra_year_usd;
      const years = needsYears ? await resolveYearsFromRequest(req, options) : undefined;
      const grandfathered = await isGrandfathered(userId);

      let costUsd = calculateEstimatedCost(options.capabilityId, {
        itemCount,
        inputTokens,
        outputTokens,
        years,
        grandfathered,
      });

      // Empty portfolio probe (e.g. Plaid sync not finished): no charge.
      if (options.capabilityId === "portfolio-risk-index" && itemCount === 0) {
        costUsd = 0;
      }

      // 3. Check free tier limits (if tier is free)
      let freeTierCheck: FreeTierStatus | null = null;
      if (costUsd > 0 && !skipCharge) {
        freeTierCheck = await checkFreeTierLimit(userId);

        if (freeTierCheck.tier === "free" && !freeTierCheck.can_proceed) {
          const resetAt = freeTierCheck.reset_at ?? nextUtcMidnight();
          return NextResponse.json(
            {
              error: "Free tier limit exceeded",
              message: freeTierCheck.reason || "Daily query limit reached",
              _agent: {
                action: "upgrade",
                upgrade_url: "/settings",
                current_usage: freeTierCheck.queries_today,
                daily_limit: freeTierCheck.daily_limit,
                reset_at: resetAt,
              },
            },
            {
              status: 429, // Too Many Requests
              headers: {
                "Retry-After": String(
                  Math.max(1, Math.ceil((Date.parse(resetAt) - Date.now()) / 1000)),
                ),
              },
            },
          );
        }
      }

      // 3.5. Ensure starter credits for first-time users (before balance check).
      // Org keys draw on the org balance, so no personal credit is granted here.
      if (costUsd > 0 && !skipCharge && !apiKeyOrgId) {
        await ensureStarterCredits(userId).catch(() => {});
        await ensureMinimumBalanceForUserKeyHolder(userId).catch(() => {});
      }

      // 4. Check balance and monthly spend cap (if cost > 0 and not free tier)
      // Early balance check — cheap read to give a fast 402 before running
      // the handler. The definitive atomic check happens at deduction time
      // below, so this is a best-effort short-circuit only.
      if (costUsd > 0 && freeTierCheck?.tier !== "free" && !skipCharge && apiKeyOrgId) {
        // Org key: org balance and org-wide daily cap. Per-key and monthly
        // account caps belong to personal accounts and do not apply.
        const orgBalance = await getOrgBalance(apiKeyOrgId);
        if (orgBalance < 0 || orgBalance < costUsd) {
          const payRes = createPaymentRequiredResponse(costUsd, Math.max(0, orgBalance));
          payRes.headers.set("X-Pricing-Tier", capability.pricing.tier);
          payRes.headers.set("X-Billed-To", "org");
          return payRes;
        }
        const orgDaily = await checkOrgDailySpendCap(apiKeyOrgId, costUsd);
        if (orgDaily.exceeded && orgDaily.cap != null) {
          return orgDailyCapResponse(orgDaily.currentSpend, orgDaily.cap, costUsd, apiKeyScope);
        }
      } else if (costUsd > 0 && freeTierCheck?.tier !== "free" && !skipCharge) {
        const currentBalance = await getUserBalance(userId);
        // Block if balance is negative (user is in debt) or insufficient
        if (currentBalance < 0 || currentBalance < costUsd) {
          const payRes = createPaymentRequiredResponse(
            costUsd,
            Math.max(0, currentBalance),
          );
          payRes.headers.set("X-Pricing-Tier", capability.pricing.tier);
          return payRes;
        }

        // Check daily spend cap first (tighter loop protection), then monthly.
        // Per-key daily cap override (e.g. rm_agent_mcp_*) takes precedence over account-level.
        const accountDaily = await checkDailySpendCap(userId, costUsd);
        const effectiveDailyCap =
          apiKeyDailyCapOverride != null && apiKeyDailyCapOverride > 0
            ? apiKeyDailyCapOverride
            : accountDaily.cap;
        const effectiveDailyExceeded =
          effectiveDailyCap != null &&
          accountDaily.currentSpend + costUsd > effectiveDailyCap;
        if (effectiveDailyExceeded && effectiveDailyCap != null) {
          const remaining = Math.max(
            0,
            effectiveDailyCap - accountDaily.currentSpend,
          );
          const capSource =
            apiKeyDailyCapOverride != null && apiKeyDailyCapOverride > 0
              ? "per_key"
              : "account";
          return NextResponse.json(
            {
              error: "Daily spend cap exceeded",
              message: `Daily spend cap of $${effectiveDailyCap.toFixed(2)} (${capSource}) reached. $${remaining.toFixed(4)} remaining today; resets at 00:00 UTC.`,
              _agent: {
                action: "wait_or_raise_cap",
                current_daily_spend_usd: accountDaily.currentSpend,
                daily_cap_usd: effectiveDailyCap,
                cap_source: capSource,
                key_scope: apiKeyScope,
                resets_at: "next 00:00 UTC",
                raise_cap_url: "/settings/billing",
              },
            },
            {
              status: 402,
              headers: {
                "X-Daily-Spend-Cap-USD": effectiveDailyCap.toFixed(2),
                "X-Current-Daily-Spend-USD": accountDaily.currentSpend.toFixed(2),
                "X-Daily-Cap-Source": capSource,
              },
            },
          );
        }

        // Check monthly spend cap
        const monthlyCapCheck = await checkMonthlySpendCap(userId, costUsd);
        if (monthlyCapCheck.exceeded && monthlyCapCheck.cap != null) {
          return createMonthlyCapExceededResponse(
            monthlyCapCheck.currentSpend,
            monthlyCapCheck.cap,
            monthlyCapCheck.resetAt
          );
        }
      }

      // 4. Create billing context
      const context: BillingContext = {
        userId,
        requestId,
        capabilityId: options.capabilityId,
        costUsd,
        startTime,
        apiKey,
        // The published /llms.txt demo key authenticates in form only — anyone
        // can lift it from a public file — so it serves derived data only.
        // Read from the presented key, not `apiKey`: a session fallback can
        // accept the same bearer after key validation fails.
        rawFieldsPermitted: !isPublicSampleKey(extractedKey),
        tier: freeTierCheck?.tier,
        freeTierStatus: freeTierCheck,
        internalUnlimited,
        billingMode: license.billingMode,
        licenseTier: license.licenseTier,
        keyId: apiKeyId,
        keyPrefix: apiKeyPrefix,
        ...(apiKeyOrgId ? { orgId: apiKeyOrgId } : {}),
      };

      if (options.getItemCount || options.itemCount !== undefined) {
        context.setBillableItemCount = (count: number) => {
          costUsd = billableCostUsd({
            capabilityId: options.capabilityId,
            preflightCostUsd: costUsd,
            billableItems: count,
            inputTokens,
            outputTokens,
            years,
            grandfathered,
          });
          context.costUsd = costUsd;
        };
      }

      // 4.5. Deferred billing (streaming handlers): expose a one-shot settle
      // callback instead of deducting at handler-return (see BillingOptions).
      if (options.deferBillingToHandler) {
        const settleUserId = userId;
        let settled = false;
        context.settleBilling = async (settleSuccess: boolean) => {
          if (settled) return;
          settled = true;
          if (costUsd > 0 && settleSuccess && !skipCharge) {
            try {
              const deductMeta = {
                original_url: req.url,
                user_agent: req.headers.get("user-agent"),
                ip_address: req.headers.get("x-forwarded-for") || "unknown",
              };
              if (apiKeyOrgId) {
                await deductOrgBalance(
                  apiKeyOrgId,
                  settleUserId,
                  costUsd,
                  requestId,
                  options.capabilityId,
                  deductMeta,
                );
              } else {
                await deductBalance(
                  settleUserId,
                  costUsd,
                  requestId,
                  options.capabilityId,
                  deductMeta,
                );
              }
            } catch (deductError) {
              // Mid-stream there is no way to return 402 — pre-flight balance
              // check above is the gate; log and continue.
              chargeFailed = true;
              console.error("[Billing] Deferred deduction failed:", deductError);
            }
          }
          if (costUsd > 0 && settleSuccess && context.tier === "free") {
            await incrementFreeTierUsage(settleUserId).catch(console.error);
          }
          await logTelemetry({
            request_id: requestId,
            capability_id: options.capabilityId,
            user_id: settleUserId,
            ...(apiKeyOrgId ? { org_id: apiKeyOrgId } : {}),
            latency_ms: Date.now() - startTime,
            status_code: settleSuccess ? 200 : 502,
            success: settleSuccess,
            cost_usd: settleSuccess ? costUsd : 0,
            timestamp: new Date().toISOString(),
            metadata: licensedTelemetryMetadata({
              billingMode: license.billingMode,
              licenseTier: license.licenseTier,
              listPriceUsd: settleSuccess ? costUsd : 0,
              keyId: apiKeyId,
              keyPrefix: apiKeyPrefix,
              originalUrl: req.url,
              facets: requestFacets,
            }),
          }).catch(console.error);
        };
      }

      // 5. Process the request
      const handlerStart = Date.now();
      const response = await handler(req, context);
      const latencyMs = Date.now() - startTime;
      const fetchLatencyMs = Number(response.headers.get("X-Data-Fetch-Latency-Ms")) || (Date.now() - handlerStart);
      const agentDecisionLatencyMs = latencyMs - fetchLatencyMs;
      const success = response.status < 400;
      const errorMessage = await responseErrorMessage(response);

      // 6. Atomically deduct balance on success (only if cost > 0).
      //    The deduct_balance RPC uses FOR UPDATE — immune to race conditions.
      //    (Deferred mode: the handler settles via context.settleBilling.)
      if (
        costUsd > 0 &&
        success &&
        !skipCharge &&
        !options.deferBillingToHandler &&
        apiKeyOrgId
      ) {
        try {
          await deductOrgBalance(apiKeyOrgId, userId, costUsd, requestId, options.capabilityId, {
            original_url: req.url,
            user_agent: req.headers.get("user-agent"),
            ip_address: req.headers.get("x-forwarded-for") || "unknown",
          });
        } catch (deductError) {
          if (deductError instanceof OrgChargeError) {
            // Exhausted or capped by a concurrent member call, or access ended
            // mid-request: same answers as the pre-flight checks.
            if (deductError.reason === "daily_cap") {
              return orgDailyCapResponse(
                deductError.detail.dailySpendUsd ?? 0,
                deductError.detail.dailyCapUsd ?? 0,
                costUsd,
                apiKeyScope,
              );
            }
            if (deductError.reason === "org_inactive" || deductError.reason === "org_not_found") {
              return NextResponse.json(
                {
                  error: "Organization access has ended",
                  message: "This key's organization is no longer active.",
                  _agent: { action: "contact_org_admin" },
                },
                { status: 403 },
              );
            }
            const payRes = createPaymentRequiredResponse(
              costUsd,
              Math.max(0, deductError.detail.balanceUsd ?? 0),
            );
            payRes.headers.set("X-Pricing-Tier", capability.pricing.tier);
            payRes.headers.set("X-Billed-To", "org");
            return payRes;
          }
          chargeFailed = true;
          console.error("[Billing] Failed to deduct org balance:", deductError);
        }
      } else if (costUsd > 0 && success && !skipCharge && !options.deferBillingToHandler) {
        try {
          await deductBalance(
            userId,
            costUsd,
            requestId,
            options.capabilityId,
            {
              original_url: req.url,
              user_agent: req.headers.get("user-agent"),
              ip_address: req.headers.get("x-forwarded-for") || "unknown",
            },
          );
        } catch (deductError) {
          if (
            deductError instanceof Error &&
            deductError.message === "Insufficient balance"
          ) {
            // Balance exhausted by a concurrent request — return 402
            const currentBalance = await getUserBalance(userId);
            const payRes = createPaymentRequiredResponse(costUsd, currentBalance);
            payRes.headers.set("X-Pricing-Tier", capability.pricing.tier);
            return payRes;
          }
          chargeFailed = true;
          console.error("[Billing] Failed to deduct balance:", deductError);
        }
      }

      // 6.5. Increment free tier usage (for free tier accounts)
      if (costUsd > 0 && success && context.tier === "free" && !options.deferBillingToHandler) {
        await incrementFreeTierUsage(userId);
      }

      if (options.onSettled && response.status === 200 && !chargeFailed && !options.deferBillingToHandler) {
        try {
          await options.onSettled(response, context);
        } catch (e) {
          console.error("[Billing] onSettled failed (non-fatal):", e);
        }
      }

      // 7. Log telemetry (deferred mode logs at settle time instead)
      if (!options.deferBillingToHandler) {
        await logTelemetry({
          request_id: requestId,
          capability_id: options.capabilityId,
          user_id: userId,
          ...(apiKeyOrgId ? { org_id: apiKeyOrgId } : {}),
          latency_ms: latencyMs,
          status_code: response.status,
          success,
          cost_usd: success ? costUsd : 0, // Only charge on success
          timestamp: new Date().toISOString(),
          metadata: licensedTelemetryMetadata({
            billingMode: license.billingMode,
            licenseTier: license.licenseTier,
            listPriceUsd: success ? costUsd : 0,
            keyId: apiKeyId,
            keyPrefix: apiKeyPrefix,
            originalUrl: req.url,
            facets: requestFacets,
            extra: {
              fetch_latency_ms: fetchLatencyMs,
              agent_decision_latency_ms: agentDecisionLatencyMs,
              ...(!success
                ? { method: req.method, ...(errorMessage ? { error: errorMessage } : {}) }
                : {}),
            },
          }),
        }).catch(console.error);
      }

      // An authenticated response is for this caller only, whatever the handler set.
      keepOutOfSharedCaches(response.headers);

      // 8. Add billing headers to response
      response.headers.set("X-Request-ID", requestId);
      response.headers.set("X-Response-Latency-Ms", String(latencyMs));
      response.headers.set("X-Agent-Decision-Latency-Ms", String(agentDecisionLatencyMs));
      response.headers.set("X-Data-Fetch-Latency-Ms", String(fetchLatencyMs));
      response.headers.set("X-API-Cost-USD", String(success ? costUsd : 0));
      response.headers.set("X-API-Cost-Currency", "USD");
      response.headers.set(
        "X-API-Billing-Code",
        capability.pricing.billing_code,
      );
      response.headers.set("X-Pricing-Tier", capability.pricing.tier);
      response.headers.set("X-Billing-Mode", license.billingMode);
      if (license.billingMode === "licensed" && license.licenseTier) {
        response.headers.set("X-License-Tier", license.licenseTier);
      }

      // 8.1. Rate-limit headers on success so agents can self-throttle before 429.
      if (rateLimitResult) {
        response.headers.set("X-RateLimit-Limit", String(rateLimitResult.limit));
        response.headers.set("X-RateLimit-Remaining", String(rateLimitResult.remaining));
        response.headers.set("X-RateLimit-Reset", String(rateLimitResult.reset));
      }

      // 8.5. Add token bucket headers ($20 = 1M tokens, so 1 token = $0.00002)
      const TOKEN_PRICE_USD = 0.00002;
      const tokensConsumed = Math.ceil(costUsd / TOKEN_PRICE_USD);
      response.headers.set("X-Tokens-Consumed", String(tokensConsumed));
      if (apiKeyOrgId) {
        response.headers.set("X-Billed-To", "org");
      }
      if (license.billingMode === "licensed") {
        response.headers.set("X-Balance-Remaining", "unlimited");
      } else {
        try {
          const balanceRemaining = apiKeyOrgId
            ? await getOrgBalance(apiKeyOrgId)
            : await getUserBalance(userId);
          const tokensRemaining = Math.floor(balanceRemaining / TOKEN_PRICE_USD);
          response.headers.set("X-Balance-Remaining", String(tokensRemaining));
        } catch (balanceHeaderErr) {
          // Never fail the response after a successful handler — balance read is best-effort for headers only
          console.error("[Billing] Failed to read balance for response headers:", balanceHeaderErr);
        }
      }

      // 8.6. Add monthly + daily spend cap headers (if user has caps set).
      // Org keys report the org-wide daily cap instead.
      if (apiKeyOrgId) {
        try {
          const org = await loadOrg(apiKeyOrgId);
          const orgCap = org ? orgDailyCap(org) : null;
          if (org && orgCap != null) {
            response.headers.set("X-Daily-Spend-Cap-USD", orgCap.toFixed(2));
            response.headers.set(
              "X-Current-Daily-Spend-USD",
              orgDailySpendToday(org).toFixed(2),
            );
            response.headers.set("X-Daily-Cap-Source", "org");
          }
        } catch {
          // Best-effort headers only
        }
      } else {
        try {
          const supabase = createAdminClient();
          const { data: account } = await supabase
            .from("agent_accounts")
            .select(
              "monthly_spend_cap, monthly_spend_usd, monthly_spend_reset_at, daily_spend_cap, daily_spend_usd",
            )
            .eq("user_id", userId)
            .single();

          if (account != null && account.monthly_spend_cap != null) {
            const cap = parseFloat(String(account.monthly_spend_cap));
            const currentSpend = parseFloat(String(account.monthly_spend_usd ?? 0));
            const resetAt = new Date(account.monthly_spend_reset_at ?? Date.now());

            // Calculate next reset
            const nextReset = new Date(resetAt);
            nextReset.setMonth(nextReset.getMonth() + 1);
            nextReset.setDate(1);

            const now = new Date();
            const daysUntilReset = Math.max(0, Math.ceil((nextReset.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)));

            response.headers.set("X-Monthly-Spend-Cap-USD", cap.toFixed(2));
            response.headers.set("X-Current-Monthly-Spend-USD", currentSpend.toFixed(2));
            response.headers.set("X-Monthly-Cap-Reset-At", nextReset.toISOString());
            response.headers.set("X-Days-Until-Reset", String(daysUntilReset));
          }

          if (account != null && account.daily_spend_cap != null) {
            const dailyCap = parseFloat(String(account.daily_spend_cap));
            const dailyCurrent = parseFloat(String(account.daily_spend_usd ?? 0));
            response.headers.set("X-Daily-Spend-Cap-USD", dailyCap.toFixed(2));
            response.headers.set("X-Current-Daily-Spend-USD", dailyCurrent.toFixed(2));
          }
        } catch {
          // Silently skip if we can't fetch spend cap data
        }
      }

      // Inject measured latency / provenance into the JSON body. Done before
      // the idempotency store so replays return the identical enriched body.
      const finalResponse = await injectAgentMeta(response, { latencyMs, requestId });

      if (idempotencyFingerprintVal && userId && !chargeFailed) {
        try {
          const stored = await toStoredResponse(finalResponse);
          if (stored) await setIdempotentResponse(userId, idempotencyFingerprintVal, stored);
        } catch (e) {
          console.error("[Billing] Idempotency store failed:", e);
        }
      }

      return finalResponse;
    } catch (error) {
      const latencyMs = Date.now() - startTime;

      // Log error telemetry
      await logTelemetry({
        request_id: requestId,
        capability_id: options.capabilityId,
        latency_ms: latencyMs,
        status_code: 500,
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
        timestamp: new Date().toISOString(),
      }).catch(console.error);

      throw error;
    }
  };
}

/**
 * Simpler middleware that just adds billing headers without enforcement
 *
 * For use with existing subscription-based billing that doesn't need
 * per-request balance checking.
 */
export function withBillingHeaders(
  handler: (req: NextRequest) => Promise<NextResponse>,
  capabilityId: string,
) {
  return async (req: NextRequest): Promise<NextResponse> => {
    const startTime = Date.now();
    const requestId = generateRequestId();

    try {
      const capability = getCapability(capabilityId);
      const costUsd = calculateEstimatedCost(capabilityId);

      const response = await handler(req);
      const latencyMs = Date.now() - startTime;

      // Add billing headers
      response.headers.set("X-Request-ID", requestId);
      response.headers.set("X-Response-Latency-Ms", String(latencyMs));

      if (capability) {
        response.headers.set("X-API-Cost-USD", String(costUsd));
        response.headers.set("X-API-Cost-Currency", "USD");
        response.headers.set(
          "X-API-Billing-Code",
          capability.pricing.billing_code,
        );
        response.headers.set("X-Pricing-Tier", capability.pricing.tier);
      }

      return await injectAgentMeta(response, { latencyMs, requestId });
    } catch (error) {
      throw error;
    }
  };
}

/**
 * Create a billing context for use within handlers
 *
 * Useful when you need to do billing calculations inside the handler
 * based on the actual response (e.g., per-token billing for AI).
 */
export async function createBillingContext(
  req: NextRequest,
  capabilityId: string,
): Promise<{ context: BillingContext; error?: NextResponse }> {
  const startTime = Date.now();
  const requestId = generateRequestId();

  // Authenticate
  let userId: string | undefined;
  let orgId: string | null = null;

  const extractedKey = extractApiKey(req);
  if (extractedKey) {
    const validation = await validateApiKey(extractedKey);
    if (validation.valid && validation.userId) {
      userId = validation.userId;
      orgId = validation.orgId ?? null;
    }
  }

  if (!userId) {
    const { user, error: authError, serverError } = await authenticateRequest(req);
    if (serverError) {
      return {
        context: {} as BillingContext,
        error: NextResponse.json(
          {
            error: "Server configuration error",
            error_code: "SERVER_SCHEMA_ERROR",
            detail: authError ?? undefined,
            _agent: { action: "contact_support", support: "service@riskmodels.app" },
          },
          { status: 500 },
        ),
      };
    }
    if (!user) {
      const hadBearer = !!req.headers.get("authorization")?.startsWith("Bearer ");
      return {
        context: {} as BillingContext,
        error: NextResponse.json(
          {
            error: "Unauthorized",
            _agent: hadBearer
              ? { action: "check_key", help_url: "https://riskmodels.app/get-key" }
              : PROVISION_AUTH_HINT,
          },
          { status: 401 },
        ),
      };
    }
    userId = user.id;
  }

  const capability = getCapability(capabilityId);
  const costUsd = calculateEstimatedCost(capabilityId);

  return {
    context: {
      userId,
      requestId,
      capabilityId,
      costUsd,
      startTime,
      rawFieldsPermitted: !isPublicSampleKey(extractedKey),
      ...(orgId ? { orgId } : {}),
    },
  };
}

/**
 * Finalize billing after handler completes
 *
 * Call this at the end of your handler to:
 * - Deduct balance
 * - Log telemetry
 * - Add headers
 */
export async function finalizeBilling(
  req: NextRequest,
  res: NextResponse,
  context: BillingContext,
  actualCostUsd?: number,
): Promise<NextResponse> {
  const latencyMs = Date.now() - context.startTime;
  const costUsd = actualCostUsd ?? context.costUsd;
  const success = res.status < 400;
  const errorMessage = await responseErrorMessage(res);

  // Deduct balance on success (skip for first-party unlimited and licensed accounts)
  if (
    costUsd > 0 &&
    success &&
    !shouldSkipCharge({
      internalUnlimited: context.internalUnlimited,
      billingMode: context.billingMode,
    })
  ) {
    try {
      const meta = {
        response_status: res.status,
        actual_cost: actualCostUsd !== undefined,
      };
      if (context.orgId) {
        await deductOrgBalance(
          context.orgId,
          context.userId,
          costUsd,
          context.requestId,
          context.capabilityId,
          meta,
        );
      } else {
        await deductBalance(
          context.userId,
          costUsd,
          context.requestId,
          context.capabilityId,
          meta,
        );
      }
    } catch (error) {
      console.error("[Billing] Failed to deduct balance:", error);
    }
  }

  // Log telemetry
  await logTelemetry({
    request_id: context.requestId,
    capability_id: context.capabilityId,
    user_id: context.userId,
    ...(context.orgId ? { org_id: context.orgId } : {}),
    latency_ms: latencyMs,
    status_code: res.status,
    success,
    cost_usd: success ? costUsd : 0,
    timestamp: new Date().toISOString(),
    metadata: licensedTelemetryMetadata({
      billingMode: context.billingMode ?? "prepaid",
      licenseTier: context.licenseTier ?? null,
      listPriceUsd: success ? costUsd : 0,
      keyId: context.keyId,
      keyPrefix: context.keyPrefix,
      originalUrl: req.url,
      facets: await extractRequestFacetsFromRequest(req),
      ...(!success
        ? { extra: { method: req.method, ...(errorMessage ? { error: errorMessage } : {}) } }
        : {}),
    }),
  }).catch(console.error);

  // Add headers
  res.headers.set("X-Request-ID", context.requestId);
  res.headers.set("X-Response-Latency-Ms", String(latencyMs));
  res.headers.set("X-API-Cost-USD", String(success ? costUsd : 0));
  if (context.billingMode) {
    res.headers.set("X-Billing-Mode", context.billingMode);
  }
  if (context.billingMode === "licensed" && context.licenseTier) {
    res.headers.set("X-License-Tier", context.licenseTier);
  }
  const capMeta = getCapability(context.capabilityId);
  if (capMeta) {
    res.headers.set("X-Pricing-Tier", capMeta.pricing.tier);
  }

  return await injectAgentMeta(res, { latencyMs, requestId: context.requestId });
}
