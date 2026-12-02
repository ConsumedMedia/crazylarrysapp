import { NextResponse, type NextRequest } from "next/server";
import { runQuoBackfill } from "@/lib/cron/jobs";
import { recordBackfillRun } from "@/lib/call-log/sync-status";
import { createServiceClient } from "@/lib/supabase/service";

export const dynamic = "force-dynamic";
// The run stops itself at 60 s (BACKFILL_MAX_MS); this leaves room for the status write.
export const maxDuration = 120;

/**
 * Quo call-log backfill, every 10 minutes (vercel.json). Does nothing unless
 * CL_QUO_BACKFILL_ENABLED=1. Reads recent yard-line calls from Quo
 * (read-only) and fills what the webhook missed; see lib/call-log/backfill.ts.
 *
 * Each run that happened (flag on) is stored in quo_sync_status for the
 * "last checked" line on /call-log. A failed status write never fails the run.
 *
 *   GET /api/cron/quo-backfill   Authorization: Bearer $CL_CRON_SECRET
 */
export async function GET(request: NextRequest) {
  const secret = process.env.CL_CRON_SECRET;
  const auth = request.headers.get("authorization");
  if (!secret || auth !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const result = await runQuoBackfill();
  let status: "recorded" | "skipped" | "failed" = "skipped";
  if (result.enabled) {
    try {
      const service = createServiceClient();
      status = await recordBackfillRun((name, args) => service.rpc(name, args), result);
    } catch {
      status = "failed";
    }
  }
  if (!result.ok) console.error(`[cron/quo-backfill] ${result.error ?? "failed"}`);
  if (status === "failed") console.error("[cron/quo-backfill] status write failed");

  return NextResponse.json({ ok: result.ok, ranAt: new Date().toISOString(), status, result });
}
