/**
 * Product-update email to account holders: who receives it, and the unsubscribe link.
 * Sent only by an operator (scripts/send-account-announcement.ts), never by a cron.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { CANONICAL_SITE_URL } from "@/lib/constants";
import { SUPPORT_EMAIL } from "@/emails/constants";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const TOKEN_RE = new RegExp(`^u\\.(${UUID})\\.([0-9a-f]{64})$`);

/**
 * Most accounts have no api_email_engagement row, so no stored token. The link is
 * signed instead. Rotating the service-role key invalidates links already sent; the
 * mailto address in the header and replies still work.
 */
function sign(userId: string): string {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not configured.");
  return createHmac("sha256", key).update(`account-email-unsubscribe:v1:${userId}`).digest("hex");
}

export function accountUnsubscribeToken(userId: string): string {
  const id = userId.toLowerCase();
  return `u.${id}.${sign(id)}`;
}

/** The account id a valid token names, else null. */
export function verifyAccountUnsubscribeToken(token: string): string | null {
  const m = TOKEN_RE.exec(token);
  if (!m) return null;
  const given = Buffer.from(m[2]!, "hex");
  const expected = Buffer.from(sign(m[1]!), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected) ? m[1]! : null;
}

/** Page with a confirm button, so a link scanner cannot unsubscribe anyone. */
export function accountUnsubscribePageUrl(userId: string): string {
  return `${CANONICAL_SITE_URL}/email-preferences?token=${accountUnsubscribeToken(userId)}`;
}

/** RFC 8058 one-click headers for mail clients. */
export function accountUnsubscribeHeaders(userId: string): Record<string, string> {
  return {
    "List-Unsubscribe": `<${CANONICAL_SITE_URL}/api/email-preferences?token=${accountUnsubscribeToken(userId)}>, <mailto:${SUPPORT_EMAIL}?subject=unsubscribe>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

export interface AnnouncementUser {
  id: string;
  email?: string | null;
  email_confirmed_at?: string | null;
  created_at?: string;
  last_sign_in_at?: string | null;
  banned_until?: string | null;
}
export interface EngagementState {
  excluded: boolean;
  paused_at: string | null;
}
export interface AnnouncementRecipient {
  id: string;
  email: string;
}

const INTERNAL_RE =
  /@(bwmacro\.com|riskmodels\.(app|net|org)|noreply\.riskmodels\.app|example\.com|validemail\.com|vbase\.com|designbureausf\.com)$/;

/** Confirmed external accounts that have not opted out, most recent sign-in first, one per address. */
export function selectAnnouncementRecipients(
  users: AnnouncementUser[],
  engagement: Map<string, EngagementState>,
  feedUnsubscribed: Set<string>,
  alreadyAttempted: Set<string>,
  /** Accounts whose balance cannot pay for a first question. */
  outOfCredit: Set<string> = new Set(),
  /** Accounts from a sign-up wave whose addresses bounce (RMAPI-56). */
  signupWave: Set<string> = new Set(),
): { recipients: AnnouncementRecipient[]; skipped: Record<string, number> } {
  const skipped: Record<string, number> = {};
  const recipients: AnnouncementRecipient[] = [];
  const seen = new Set<string>();
  const sorted = [...users].sort((a, b) => (b.last_sign_in_at ?? "").localeCompare(a.last_sign_in_at ?? ""));
  for (const u of sorted) {
    const email = u.email?.trim().toLowerCase() ?? "";
    const state = engagement.get(u.id);
    const reason =
      !email || !u.email_confirmed_at ? "unconfirmed"
      : INTERNAL_RE.test(email) || state?.excluded ? "internal"
      : state?.paused_at || feedUnsubscribed.has(email) ? "opted_out"
      : u.banned_until ? "banned"
      : alreadyAttempted.has(u.id) ? "already_attempted"
      : outOfCredit.has(u.id) ? "out_of_credit"
      : signupWave.has(u.id) ? "signup_wave"
      : seen.has(email) ? "duplicate"
      : null;
    if (reason) {
      skipped[reason] = (skipped[reason] ?? 0) + 1;
      continue;
    }
    seen.add(email);
    recipients.push({ id: u.id, email });
  }
  return { recipients, skipped };
}
