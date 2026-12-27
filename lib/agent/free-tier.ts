/**
 * Free Tier Management
 *
 * Helpers for checking and updating free tier usage limits
 */

import { createAdminClient } from "@/lib/supabase/admin";
import { hasComplimentaryProfessionalAccess } from "@/lib/subscription-comp";

export interface FreeTierLimits {
  queries_per_day: number;
  queries_per_minute: number;
}

export const DEFAULT_FREE_LIMITS: FreeTierLimits = {
  queries_per_day: 100,
  queries_per_minute: 10,
};

export interface FreeTierStatus {
  user_id: string;
  tier: "free" | "paid" | "enterprise";
  queries_today: number;
  queries_this_month: number;
  remaining_today: number;
  rate_limit_per_minute: number;
  can_proceed: boolean;
  reason?: string;
  /** Daily limit the check applied (free tier only). */
  daily_limit?: number;
  /** When the daily count next returns to zero (free tier only). */
  reset_at?: string;
}

export interface FreeTierUsageRow {
  queries_today: number | null;
  queries_this_month: number | null;
  last_query_at: string | null;
}

/** The next 00:00 UTC after `now`. */
export function nextUtcMidnight(now: Date = new Date()): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  ).toISOString();
}

/**
 * The counts in force at `now`. Nothing resets the stored row on a schedule, so the UTC
 * date of the last counted query says which day and month the stored counts belong to.
 */
export function currentFreeTierUsage(
  row: FreeTierUsageRow | null | undefined,
  now: Date = new Date(),
): { queriesToday: number; queriesThisMonth: number; resetAt: string } {
  const lastMs = row?.last_query_at ? Date.parse(row.last_query_at) : NaN;
  const last = Number.isNaN(lastMs) ? "" : new Date(lastMs).toISOString();
  const today = now.toISOString();
  const sameDay = last.slice(0, 10) === today.slice(0, 10);
  const sameMonth = last.slice(0, 7) === today.slice(0, 7);
  return {
    queriesToday: sameDay ? row?.queries_today || 0 : 0, // allow-default: counter - no stored count means no queries recorded
    queriesThisMonth: sameMonth ? row?.queries_this_month || 0 : 0, // allow-default: counter - no stored count means no queries recorded
    resetAt: nextUtcMidnight(now),
  };
}

/**
 * Check if user can proceed with a query based on free tier limits
 */
async function hasComplimentaryBypass(userId: string): Promise<boolean> {
  try {
    const supabase = createAdminClient();
    const { data: profile } = await supabase
      .from("profiles")
      .select("email, complimentary_professional, complimentary_professional_until")
      .eq("id", userId)
      .maybeSingle();

    return hasComplimentaryProfessionalAccess(
      profile?.email,
      profile?.complimentary_professional,
      profile?.complimentary_professional_until,
    );
  } catch {
    return false;
  }
}

export async function checkFreeTierLimit(
  userId: string,
  limits: FreeTierLimits = DEFAULT_FREE_LIMITS,
): Promise<FreeTierStatus> {
  try {
    const supabase = createAdminClient();

    if (await hasComplimentaryBypass(userId)) {
      return {
        user_id: userId,
        tier: "paid",
        queries_today: 0,
        queries_this_month: 0,
        remaining_today: Infinity,
        rate_limit_per_minute: 60,
        can_proceed: true,
      };
    }

    // Get account tier
    const { data: account } = await supabase
      .from("agent_accounts")
      .select("tier, rate_limit_per_minute")
      .eq("user_id", userId)
      .single();

    const tier = account?.tier || "paid";
    const rateLimit = account?.rate_limit_per_minute || 60;

    // If not free tier, allow unlimited
    if (tier !== "free") {
      return {
        user_id: userId,
        tier: tier as "free" | "paid" | "enterprise",
        queries_today: 0,
        queries_this_month: 0,
        remaining_today: Infinity,
        rate_limit_per_minute: rateLimit,
        can_proceed: true,
      };
    }

    // Get or create usage record
    const { data: usage, error } = await supabase
      .from("free_tier_usage")
      .select("queries_today, queries_this_month, last_query_at")
      .eq("user_id", userId)
      .single();

    if (error || !usage) {
      // No usage record exists, create one
      const resetDate = nextUtcMidnight();

      await supabase.from("free_tier_usage").insert({
        user_id: userId,
        queries_today: 0,
        queries_this_month: 0,
        reset_date: resetDate,
      });

      return {
        user_id: userId,
        tier: "free",
        queries_today: 0,
        queries_this_month: 0,
        remaining_today: limits.queries_per_day,
        rate_limit_per_minute: rateLimit,
        can_proceed: true,
        daily_limit: limits.queries_per_day,
        reset_at: resetDate,
      };
    }

    // Check if daily limit reached
    const { queriesToday, queriesThisMonth, resetAt } = currentFreeTierUsage(usage);
    const remaining = limits.queries_per_day - queriesToday;

    if (remaining <= 0) {
      return {
        user_id: userId,
        tier: "free",
        queries_today: queriesToday,
        queries_this_month: queriesThisMonth,
        remaining_today: 0,
        rate_limit_per_minute: rateLimit,
        can_proceed: false,
        daily_limit: limits.queries_per_day,
        reset_at: resetAt,
        reason: `Daily limit reached: ${queriesToday}/${limits.queries_per_day} queries used. Limit resets at ${resetAt}.`,
      };
    }

    return {
      user_id: userId,
      tier: "free",
      queries_today: queriesToday,
      queries_this_month: queriesThisMonth,
      remaining_today: remaining,
      rate_limit_per_minute: rateLimit,
      can_proceed: true,
      daily_limit: limits.queries_per_day,
      reset_at: resetAt,
    };
  } catch (error) {
    console.error("[FreeTier] Error checking limits:", error);
    // Fail open - allow request if we can't check
    return {
      user_id: userId,
      tier: "free",
      queries_today: 0,
      queries_this_month: 0,
      remaining_today: DEFAULT_FREE_LIMITS.queries_per_day,
      rate_limit_per_minute: 10,
      can_proceed: true,
      reason: "Error checking limits, allowing request",
    };
  }
}

/**
 * Attempts before giving up when other requests keep changing the same row. Each round of
 * simultaneous writes lets one through, so this exceeds the largest burst a free key can send.
 */
const INCREMENT_ATTEMPTS = 25;

/**
 * Count one query against the free tier, starting a new day or month when the stored
 * one has ended. The write applies only to the row as it was read; when another request
 * changed it in between, read again, so concurrent queries are each counted.
 */
export async function incrementFreeTierUsage(
  userId: string,
): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = createAdminClient();
    let lastError = "row kept changing";

    for (let attempt = 0; attempt < INCREMENT_ATTEMPTS; attempt++) {
      const { data: existing, error: selectError } = await supabase
        .from("free_tier_usage")
        .select("queries_today, queries_this_month, last_query_at")
        .eq("user_id", userId)
        .maybeSingle();
      if (selectError) {
        lastError = selectError.message;
        break;
      }

      const now = new Date();
      const current = currentFreeTierUsage(existing, now);
      const next = {
        queries_today: current.queriesToday + 1,
        queries_this_month: current.queriesThisMonth + 1,
        last_query_at: now.toISOString(),
        reset_date: current.resetAt,
      };

      if (!existing) {
        const { error } = await supabase
          .from("free_tier_usage")
          .insert({ user_id: userId, ...next });
        if (!error) return { success: true };
        // Another request created the row first: read it and count on top of it.
        lastError = error.message;
        if (error.code === "23505") continue;
        break;
      }

      let write = supabase.from("free_tier_usage").update(next).eq("user_id", userId);
      write =
        existing.queries_today === null
          ? write.is("queries_today", null)
          : write.eq("queries_today", existing.queries_today);
      write =
        existing.last_query_at === null
          ? write.is("last_query_at", null)
          : write.eq("last_query_at", existing.last_query_at);
      const { data: written, error } = await write.select("user_id");
      if (error) {
        lastError = error.message;
        break;
      }
      if (written && written.length > 0) return { success: true };
    }

    console.error("[FreeTier] Query not counted:", lastError);
    return { success: false, error: lastError };
  } catch (error) {
    console.error("[FreeTier] Error counting usage:", error);
    // Do not fail the request when counting fails.
    return {
      success: true,
      error: "Failed to track usage (request still allowed)",
    };
  }
}
