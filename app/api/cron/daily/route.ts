import { NextResponse, type NextRequest } from "next/server";
import {
  runOverdue,
  runReminders,
  runPayLinks,
  runQuickbooksRefresh,
  runQuickbooksSync,
  runCallTranscriptPurge,
  runSmsReviewTextPurge,
} from "@/lib/cron/jobs";

export const dynamic = "force-dynamic";

/**
 * The once-a-day jobs, run in sequence by one Vercel Cron entry (vercel.json,
 * 12:00 UTC), each isolated in its own try/catch so one failing job (e.g.
 * QuickBooks down) doesn't stop the customer-facing ones (overdue notices,
 * reminders) from running. The project is on Vercel Pro, so more frequent
 * work gets its own cron entry instead: the Quo call-log backfill runs every
 * 10 minutes from /api/cron/quo-backfill and is not part of this route.
 *
 * Order: overdue -> reminders -> pay_links -> quickbooks-refresh -> quickbooks-sync
 *        -> call_transcript_purge -> sms_review_purge.
 * sms_review_purge (no flag) blanks flagged inbound-text bodies resolved more than 30 days ago.
 * pay_links does nothing but purge old rate-limit rows while the feature is off.
 * call_transcript_purge does nothing unless CL_CALL_TRANSCRIPT_PURGE_ENABLED=1.
 * Customer-facing jobs run first so they're not starved by a slow QB call.
 *
 * The individual /api/cron/{overdue,reminders,quickbooks-refresh,quickbooks-sync}
 * routes still exist and share this same lib/cron/jobs.ts logic — useful for
 * manual/curl testing one job in isolation.
 *
 *   GET /api/cron/daily   Authorization: Bearer $CL_CRON_SECRET
 *
 * Vercel Cron sends Authorization: Bearer $CRON_SECRET, which is set in
 * Vercel to the same value as CL_CRON_SECRET.
 */
export async function GET(request: NextRequest) {
  const secret = process.env.CL_CRON_SECRET;
  const auth = request.headers.get("authorization");
  if (!secret || auth !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const jobs: Array<[string, () => Promise<unknown>]> = [
    ["overdue", runOverdue],
    ["reminders", runReminders],
    ["pay_links", runPayLinks],
    ["quickbooks_refresh", runQuickbooksRefresh],
    ["quickbooks_sync", runQuickbooksSync],
    ["call_transcript_purge", runCallTranscriptPurge],
    ["sms_review_purge", runSmsReviewTextPurge],
  ];

  const results: Record<string, { ok: boolean; result?: unknown; error?: string }> = {};
  for (const [name, run] of jobs) {
    try {
      const result = await run();
      // runQuickbooksRefresh/runQuickbooksSync report failure via a returned
      // {ok:false} rather than throwing — surface that at this level too.
      const ok = typeof result === "object" && result !== null && "ok" in result
        ? (result as { ok: boolean }).ok
        : true;
      results[name] = ok ? { ok: true, result } : { ok: false, error: (result as { error?: string }).error, result };
    } catch (e) {
      const message = (e as Error).message;
      console.error(`[cron/daily] ${name} failed:`, message);
      results[name] = { ok: false, error: message };
    }
  }

  const ok = Object.values(results).every((r) => r.ok);
  return NextResponse.json({ ok, ranAt: new Date().toISOString(), jobs: results });
}
