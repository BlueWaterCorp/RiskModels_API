import { NextRequest, NextResponse } from 'next/server';
import { authorized } from '@/lib/engagement-auth';
import { engagementQueue, sendEngagementDigest, autoSendEngagement, replySyncFresh, sendEngagementReport } from '@/lib/email-engagement';
import { nextEngagement } from '@/emails/engagement-content';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;
export async function GET(request: NextRequest) {
  if (!authorized(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (process.env.EMAIL_ENGAGEMENT_ENABLED !== 'true') return NextResponse.json({ enabled: false, mode: 'review' });
  const dryRun = request.nextUrl.searchParams.get('dry_run') === 'true';
  try {
    const accounts = await engagementQueue();
    const ready = accounts.filter(a => nextEngagement(a));
    if (process.env.EMAIL_ENGAGEMENT_AUTO_SEND !== 'true') {
      const digest = dryRun ? null : await sendEngagementDigest(accounts);
      return NextResponse.json({ enabled: true, mode: 'review', accounts: accounts.length, ready: ready.length, customer_emails_sent: 0, digest });
    }
    const sync = await replySyncFresh();
    if (dryRun) return NextResponse.json({ enabled: true, mode: 'auto', dry_run: true, accounts: accounts.length,
      ready: ready.map(a => ({ email: a.email, kind: nextEngagement(a) })), reply_sync: sync });
    const run = sync.fresh ? await autoSendEngagement(accounts) : { results: [], deferred: 0 };
    // Re-read so the report reflects the sends just made.
    const after = run.results.length ? await engagementQueue() : accounts;
    const report = await sendEngagementReport(after, { auto: sync.fresh, held: sync.fresh ? undefined : sync.reason, ...run });
    return NextResponse.json({ enabled: true, mode: 'auto', accounts: accounts.length, ready: ready.length,
      customer_emails_sent: run.results.filter(r => r.ok).length, failed: run.results.filter(r => !r.ok).length,
      held: sync.fresh ? null : sync.reason, report });
  } catch (error) {
    console.error('[email-engagement] run failed', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Engagement run failed.' }, { status: 500 });
  }
}
