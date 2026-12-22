import { NextRequest } from "next/server";
import { extractApiKey, validateApiKey } from "@/lib/agent/api-keys";
import { authenticateRequest } from "@/lib/supabase/auth-helper";
import { isPublicSampleKey } from "@/lib/data-license";

/**
 * Resolve user id the same way as billing middleware (API key first, then session).
 * `rawFieldsPermitted` matches BillingContext.rawFieldsPermitted, so a route can key
 * its cache on it before withBilling runs.
 */
export async function getBillingUserId(
  request: NextRequest,
): Promise<{ userId: string; rawFieldsPermitted: boolean } | null> {
  const extractedKey = extractApiKey(request);
  if (extractedKey) {
    const validation = await validateApiKey(extractedKey);
    if (validation.valid && validation.userId) {
      return { userId: validation.userId, rawFieldsPermitted: !isPublicSampleKey(extractedKey) };
    }
  }
  const { user } = await authenticateRequest(request);
  if (user) {
    // authenticateRequest can also accept the bearer key; the published sample
    // key stays derived-only whichever path authenticated it.
    return { userId: user.id, rawFieldsPermitted: !isPublicSampleKey(extractedKey) };
  }
  return null;
}
