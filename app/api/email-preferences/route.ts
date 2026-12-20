/**
 * POST /api/email-preferences: stop product updates and setup follow-ups for an account.
 *   - The /email-preferences page posts JSON { token }.
 *   - Mail clients post a form body to ?token=… (RFC 8058 one-click).
 * Two token forms: the stored uuid in setup follow-ups, and the signed token in
 * account announcements (lib/account-announcement.ts). GET is not supported, so a
 * link scanner cannot unsubscribe anyone.
 */
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { verifyAccountUnsubscribeToken } from '@/lib/account-announcement';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readToken(request: NextRequest): Promise<string> {
  const fromQuery = request.nextUrl.searchParams.get('token');
  if (fromQuery) return fromQuery.trim();
  const body = await request.json().catch(() => null);
  return typeof body?.token === 'string' ? body.token.trim() : '';
}

export async function POST(request: NextRequest) {
  const token = await readToken(request);
  const stored = UUID_RE.test(token);
  const userId = stored ? null : verifyAccountUnsubscribeToken(token);
  if (!stored && !userId) return NextResponse.json({ error: 'Invalid preference link.' }, { status: 400 });

  const table = createAdminClient().from('api_email_engagement');
  const now = new Date().toISOString();
  const paused = { paused_at: now, pause_reason: 'unsubscribed' };
  let error;
  if (userId) {
    // Create the row if the account has none; never change started_at on one that exists.
    ({ error } = await table.upsert({ user_id: userId, started_at: now, ...paused }, { onConflict: 'user_id', ignoreDuplicates: true }));
    if (!error) ({ error } = await table.update(paused).eq('user_id', userId));
  } else {
    ({ error } = await table.update(paused).eq('unsubscribe_token', token));
  }
  if (error) return NextResponse.json({ error: 'Could not save. Please reply to the email for help.' }, { status: 500 });
  return NextResponse.json({ ok: true });
}
