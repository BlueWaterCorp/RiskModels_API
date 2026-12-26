/**
 * Claude connector announcement to account holders. Operator-run, never scheduled.
 *
 *   doppler run -p erm3 -c prd -- npx tsx scripts/send-account-announcement.ts              # counts only
 *   … --test <email>                  one copy to an address that has an account
 *   … --send --limit 30 --expect 30   send to the next 30; stops unless exactly 30 would receive it
 *
 * Each account is recorded in email_logs before its email is sent, so a rerun never
 * emails the same account twice, even after a crash. Prints totals, never addresses.
 */
import { parseArgs } from "node:util";
import * as React from "react";
import { render } from "@react-email/render";
import { Resend } from "resend";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  accountUnsubscribeHeaders,
  accountUnsubscribePageUrl,
  selectAnnouncementRecipients,
  type AnnouncementRecipient,
  type AnnouncementUser,
  type EngagementState,
} from "@/lib/account-announcement";
import { STARTER_CREDIT_USD } from "@/lib/agent/billing-terms";
import {
  CLAUDE_CONNECTOR_SUBJECT,
  ClaudeConnectorAnnouncementEmail,
  type AnnouncementCredit,
} from "@/emails/claude-connector-announcement";

const CAMPAIGN = "announcement-claude-connector";
const MAX_FAILURES = 3;
/** The three-stock comparison suggested in the email costs $0.045. */
const MIN_BALANCE_USD = 0.05;
/** email_logs.status allows only sent, failed, bounced and delivered; a row starts as failed until Resend accepts the email. */
const ATTEMPTING = { status: "failed", metadata: { error: "send not confirmed" } };

const { values: args } = parseArgs({
  options: {
    test: { type: "string" },
    send: { type: "boolean", default: false },
    limit: { type: "string" },
    expect: { type: "string" },
    /** Skip accounts created in [from, to), e.g. 2026-11-03,2026-11-22: a sign-up wave whose addresses bounce (RMAPI-56). */
    "skip-created": { type: "string" },
    /** Send only to accounts with at least one billing_events row (have used the API). On Dec 21 these bounced 3% vs 17% for the rest (RMAPI-56). */
    "api-users-only": { type: "boolean", default: false },
  },
});

process.env.NEXT_PUBLIC_SUPABASE_URL ??= process.env.SUPABASE_URL;
const admin = createAdminClient();

async function allRows<T>(table: string, columns: string, eq?: [string, string]): Promise<T[]> {
  const out: T[] = [];
  for (;;) {
    let q = admin.from(table).select(columns).range(out.length, out.length + 999);
    if (eq) q = q.eq(eq[0], eq[1]);
    const { data, error } = await q;
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...((data ?? []) as T[]));
    if ((data ?? []).length < 1000) return out;
  }
}

async function allUsers(): Promise<AnnouncementUser[]> {
  const out: AnnouncementUser[] = [];
  for (let page = 1; ; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(`users: ${error.message}`);
    out.push(...(data.users as AnnouncementUser[]));
    if (data.users.length < 1000) return out;
  }
}

/** Read just before each send. An account with no billing row gets the starter credit when it connects. */
async function creditFor(userId: string): Promise<AnnouncementCredit> {
  const { data, error } = await admin.from("agent_accounts").select("balance_usd").eq("user_id", userId).maybeSingle();
  if (error) throw new Error(`balance: ${error.message}`);
  return data ? { kind: "balance", usd: Number(data.balance_usd ?? 0) } : { kind: "on_connect", usd: STARTER_CREDIT_USD };
}

async function sendOne(resend: Resend, to: AnnouncementRecipient, idempotencyKey: string): Promise<string> {
  const email = React.createElement(ClaudeConnectorAnnouncementEmail, {
    unsubscribeUrl: accountUnsubscribePageUrl(to.id),
    credit: await creditFor(to.id),
  });
  const result = await resend.emails.send(
    {
      from: "Conrad at RiskModels <service@riskmodels.app>",
      to: to.email,
      replyTo: "conrad@bwmacro.com",
      subject: CLAUDE_CONNECTOR_SUBJECT,
      html: await render(email),
      text: await render(email, { plainText: true }),
      headers: accountUnsubscribeHeaders(to.id),
      tags: [{ name: "category", value: CAMPAIGN }],
    },
    { idempotencyKey },
  );
  if (result.error || !result.data?.id) throw new Error(result.error?.name ?? "no message id");
  return result.data.id;
}

async function main() {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) throw new Error("RESEND_API_KEY is not configured.");
  const resend = new Resend(apiKey);
  const users = await allUsers();

  if (args.test) {
    if (args.send) throw new Error("Use --test or --send, not both.");
    const to = users.find((u) => u.email?.toLowerCase() === args.test!.toLowerCase());
    if (!to?.email) throw new Error("No account has that address.");
    console.log("test sent", await sendOne(resend, { id: to.id, email: to.email }, `${CAMPAIGN}/test/${Date.now()}`));
    return;
  }

  const [engagement, feed, logged, accounts] = await Promise.all([
    allRows<EngagementState & { user_id: string }>("api_email_engagement", "user_id,excluded,paused_at"),
    allRows<{ email: string; unsubscribed_at: string | null }>("feed_waitlist", "email,unsubscribed_at"),
    allRows<{ user_id: string }>("email_logs", "user_id", ["email_type", CAMPAIGN]),
    allRows<{ user_id: string; balance_usd: number | string | null }>("agent_accounts", "user_id,balance_usd"),
  ]);
  const [skipFrom, skipTo] = (args["skip-created"] ?? "").split(",");
  if (args["skip-created"] && !(skipFrom && skipTo && skipFrom < skipTo)) throw new Error("--skip-created needs <from>,<to> dates.");
  const wave = new Set(
    skipFrom ? users.filter((u) => (u.created_at ?? "") >= skipFrom && (u.created_at ?? "") < skipTo!).map((u) => u.id) : [],
  );
  const selected = selectAnnouncementRecipients(
    users,
    new Map(engagement.map((e) => [e.user_id, e])),
    new Set(feed.filter((f) => f.unsubscribed_at).map((f) => f.email.toLowerCase())),
    new Set(logged.map((l) => l.user_id)),
    new Set(accounts.filter((a) => Number(a.balance_usd ?? 0) < MIN_BALANCE_USD).map((a) => a.user_id)),
    wave,
  );
  const { skipped } = selected;
  let { recipients } = selected;
  if (args["api-users-only"]) {
    const used = new Set<string>();
    for (let i = 0; i < recipients.length; i += 10) {
      await Promise.all(
        recipients.slice(i, i + 10).map(async (r) => {
          const { data, error } = await admin.from("billing_events").select("id").eq("user_id", r.id).limit(1);
          if (error) throw new Error(`billing_events: ${error.message}`);
          if (data?.length) used.add(r.id);
        }),
      );
    }
    skipped.no_api_use = recipients.filter((r) => !used.has(r.id)).length;
    recipients = recipients.filter((r) => used.has(r.id));
  }
  console.log(JSON.stringify({ accounts: users.length, skipped, eligible: recipients.length }));
  if (!args.send) return;

  const limit = Number(args.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new Error("--send needs --limit <n>.");
  const batch = recipients.slice(0, limit);
  if (Number(args.expect) !== batch.length) throw new Error(`--expect does not match: ${batch.length} would receive it.`);

  let sent = 0;
  let failed = 0;
  for (const to of batch) {
    const { data: log, error } = await admin
      .from("email_logs")
      .insert({ user_id: to.id, email_type: CAMPAIGN, recipient_email: to.email, subject: CLAUDE_CONNECTOR_SUBJECT, ...ATTEMPTING })
      .select("id")
      .single();
    if (error) throw new Error(`Stopped after ${sent} sent; the send log could not be written: ${error.message}`);
    let update: Record<string, unknown>;
    try {
      update = { status: "sent", provider_message_id: await sendOne(resend, to, `${CAMPAIGN}/${to.id}`), metadata: {} };
      sent++;
    } catch (e) {
      update = { status: "failed", metadata: { error: e instanceof Error ? e.message : "send failed" } };
      failed++;
    }
    const saved = await admin.from("email_logs").update(update).eq("id", log.id);
    if (saved.error) throw new Error(`Stopped after ${sent} sent; the send log could not be updated: ${saved.error.message}`);
    if (failed >= MAX_FAILURES) throw new Error(`Stopped: ${failed} failures, ${sent} sent.`);
    await new Promise((r) => setTimeout(r, 600));
  }
  console.log(JSON.stringify({ sent, failed, remaining: recipients.length - batch.length }));
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : "failed");
  process.exit(1);
});
