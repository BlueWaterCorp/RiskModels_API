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
  reset_date: string | null;
  last_query_at: string | null;
}

/** The next 00:00 UTC after `now`. */
export function nextUtcMidnight(now: Date = new Date()): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  ).toISOString();
}

/**
 * The counts in force at `now`. Nothing resets the stored row on a schedule, so a row
 * whose reset time has passed counts as zero for today, and a row last used in an
 * earlier UTC month counts as zero for this month.
 */
export function currentFreeTierUsage(
  row: FreeTierUsageRow | null | undefined,
  now: Date = new Date(),
): { queriesToday: number; queriesThisMonth: number; resetAt: string } {
  const resetMs = row?.reset_date ? Date.parse(row.reset_date) : NaN;
  const dayOpen = resetMs > now.getTime();
  const sameMonth =
    !!row?.last_query_at &&
    new Date(row.last_query_at).toISOString().slice(0, 7) === now.toISOString().slice(0, 7);
  return {
    queriesToday: dayOpen ? row?.queries_today || 0 : 0, // allow-default: counter - no stored count means no queries recorded
    queriesThisMonth: sameMonth ? row?.queries_this_month || 0 : 0, // allow-default: counter - no stored count means no queries recorded
    resetAt: dayOpen ? new Date(resetMs).toISOString() : nextUtcMidnight(now),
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
      .select("queries_today, queries_this_month, reset_date, last_query_at")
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
 * Count one query against the free tier, starting a new day or month when the stored
 * one has ended.
 */
export async function incrementFreeTierUsage(
  userId: string,
): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = createAdminClient();

    // Check if record exists
    const { data: existing, error: selectError } = await supabase
      .from("free_tier_usage")
      .select("queries_today, queries_this_month, reset_date, last_query_at")
      .eq("user_id", userId)
      .single();

    const nowDate = new Date();
    const now = nowDate.toISOString();

    if (!existing || selectError) {
      // Create new record
      const { error: insertError } = await supabase
        .from("free_tier_usage")
        .insert({
          user_id: userId,
          queries_today: 1,
          queries_this_month: 1,
          last_query_at: now,
          reset_date: nextUtcMidnight(nowDate),
        });

      if (insertError) {
        console.error("[FreeTier] Error creating usage record:", insertError);
        return { success: false, error: insertError.message };
      }

      return { success: true };
    }

    // Update existing record
    const current = currentFreeTierUsage(existing, nowDate);

    const { error: updateError } = await supabase
      .from("free_tier_usage")
      .update({
        queries_today: current.queriesToday + 1,
        queries_this_month: current.queriesThisMonth + 1,
        last_query_at: now,
        reset_date: current.resetAt,
      })
      .eq("user_id", userId);

    if (updateError) {
      console.error("[FreeTier] Error updating usage record:", updateError);
      return { success: false, error: updateError.message };
    }

    return { success: true };
  } catch (error) {
    console.error("[FreeTier] Error counting usage:", error);
    // Fail silently - don't block request if tracking fails
    return {
      success: true,
      error: "Failed to track usage (request still allowed)",
    };
  }
}
