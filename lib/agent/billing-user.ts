import { NextRequest } from "next/server";
import { extractApiKey, validateApiKey } from "@/lib/agent/api-keys";
import { keyAllowsCapability } from "@/lib/agent/key-scopes";
import { authenticateRequest } from "@/lib/supabase/auth-helper";
import { isPublicSampleKey } from "@/lib/data-license";

/**
 * Resolve user id the same way as billing middleware (API key first, then session).
 * `rawFieldsPermitted` matches BillingContext.rawFieldsPermitted, so a route can key
 * its cache on it before withBilling runs. `capabilityAllowed` is false when the key is
 * not scoped for `capabilityId`: skip the cache then, and let withBilling answer 403.
 */
export async function getBillingUserId(
  request: NextRequest,
  capabilityId?: string,
): Promise<{ userId: string; rawFieldsPermitted: boolean; capabilityAllowed: boolean } | null> {
  const extractedKey = extractApiKey(request);
  if (extractedKey) {
    const validation = await validateApiKey(extractedKey);
    if (validation.valid && validation.userId) {
      return {
        userId: validation.userId,
        rawFieldsPermitted: !isPublicSampleKey(extractedKey),
        capabilityAllowed: !capabilityId || keyAllowsCapability(validation.scopes, capabilityId),
      };
    }
  }
  const { user } = await authenticateRequest(request);
  if (user) {
    // authenticateRequest can also accept the bearer key; the published sample
    // key stays derived-only whichever path authenticated it.
    return {
      userId: user.id,
      rawFieldsPermitted: !isPublicSampleKey(extractedKey),
      // An API key accepted here has unknown scopes; a session token has none to check.
      capabilityAllowed: !extractedKey?.startsWith("rm_"),
    };
  }
  return null;
}
