// Manual Quo call-log catch-up: fills calls the webhook and the 10-minute
// backfill never stored, looking back further than the cron's 3 days.
//
//   $env:NODE_OPTIONS = "--use-system-ca"
//   npx vite-node -c vitest.config.ts scripts/quo-backfill-catchup.ts --days 10 --dry-run
//   npx vite-node -c vitest.config.ts scripts/quo-backfill-catchup.ts --days 10 --write
//
// Repo root. Reads NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and
// QUO_API_KEY from .env.local (local dev shares the production database, so a
// --write run writes to production). Not a cron: started by a person only.
//
// --dry-run  GET requests to Quo and one select per page; writes nothing; lists
//            each call it would write, with field names and line counts.
// --write    the same, then ONE ingest_quo_call_event(..., 'backfill') per
//            call: fill-only, so it never overwrites what the webhook stored,
//            and a second run finds nothing to do.
// Neither    refused.
//
// Same code as the cron (lib/call-log/backfill.ts): same window rules (never
// past retention), caps (100 calls, 300 Quo requests, 60 s), webhook mapper
// and card-number redaction. Prints call ids, counts and field names only:
// never phone numbers, call text or keys. Does not touch quo_sync_status.
import { createClient } from "@supabase/supabase-js";
import { backfillOnce } from "@/lib/call-log/backfill";
import { serviceBackfillDeps } from "@/lib/call-log/backfill-service";
import { CATCHUP_USAGE, catchupDeps, describeWrite, parseCatchupArgs } from "@/lib/call-log/catchup";
import { readQuoApiKey } from "@/lib/call-log/config";

const args = parseCatchupArgs(process.argv.slice(2));
if ("error" in args) {
  console.error(`${args.error}\n${CATCHUP_USAGE}`);
  process.exit(2);
}

process.loadEnvFile(".env.local");
const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const quoKey = readQuoApiKey();
const missing = [!url && "NEXT_PUBLIC_SUPABASE_URL", !serviceKey && "SUPABASE_SERVICE_ROLE_KEY", !quoKey && "QUO_API_KEY"].filter(Boolean);
if (missing.length) {
  console.error(`missing in .env.local: ${missing.join(", ")}`);
  process.exit(2);
}

const service = createClient(url as string, serviceKey as string, { auth: { persistSession: false, autoRefreshToken: false } });
const { deps, writes } = catchupDeps(serviceBackfillDeps(service, quoKey as string), args.mode);

async function main(days: number, mode: "dry-run" | "write"): Promise<number> {
  console.log(`Quo catch-up: ${mode === "write" ? "WRITE" : "DRY RUN (nothing is written)"}, ${days} day(s)`);
  const r = await backfillOnce(deps, { lookbackDays: days });
  console.log(`window ${r.window?.from} -> ${r.window?.to}`);
  console.log(mode === "write" ? `written (${writes.length}):` : `would write (${writes.length}):`);
  for (const w of writes) console.log(`  ${describeWrite(w)}`);
  console.log(
    `calls seen ${r.calls_seen}, already complete ${r.already_complete}, not final ${r.skipped_not_final}, ` +
      `purged ${r.skipped_purged}, transcripts fetched ${r.transcripts_fetched} (still processing ${r.transcripts_pending}), ` +
      `Quo requests ${r.requests}, stopped: ${r.stopped ?? "-"}${r.left ? ` (left in page ${r.left.calls_in_page}, more pages ${r.left.more_pages})` : ""}`,
  );
  if (!r.ok) {
    console.error(`FAILED: ${r.error}. Calls listed above were ${mode === "write" ? "written" : "planned"} before the stop; re-running is safe.`);
    return 1;
  }
  if (r.stopped !== "done") console.log("Stopped at a cap; run it again to continue (safe).");
  return 0;
}

main(args.days, args.mode).then(
  (code) => process.exit(code),
  () => {
    console.error("FAILED: unexpected error (no details printed). Re-running is safe.");
    process.exit(1);
  },
);
