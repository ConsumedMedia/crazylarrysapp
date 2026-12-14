// Mutation proofs for the 10-minute Quo backfill, the manual catch-up and the
// "last checked" status (code side; the migration has its own runner,
// scripts/mutate-quo-sync-status-sql.mjs).
//
//   node scripts/mutate-quo-sync-backfill.mjs        (repo root; unit tests only: no Quo, no database)
//
// Each mutation replaces ONE exact snippet (it must occur exactly once), runs
// the named test files, and must make them FAIL. Every mutated file is hashed
// (sha256) before the run; it is restored in a finally block and its bytes
// must match afterwards, or the runner stops.
import fs from "node:fs";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const SS = "lib/call-log/sync-status.ts";
const SR = "lib/call-log/sync-status-server.ts";
const CR = "app/api/cron/quo-backfill/route.ts";
const WH = "app/api/webhooks/quo/route.ts";
const DY = "app/api/cron/daily/route.ts";
const VJ = "vercel.json";
const CF = "lib/call-log/config.ts";
const BF = "lib/call-log/backfill.ts";
const BS = "lib/call-log/backfill-service.ts";
const CU = "lib/call-log/catchup.ts";
const UI = "app/(admin)/call-log/_sync/QuoSyncStatusLine.tsx";
const T = {
  ss: ["lib/call-log/sync-status.test.ts"],
  sr: ["lib/call-log/sync-status-server.test.ts"],
  cr: ["app/api/cron/quo-backfill/route.test.ts"],
  wh: ["app/api/webhooks/quo/route.test.ts"],
  dy: ["app/api/cron/daily/route.test.ts"],
  vj: ["lib/cron/vercel-crons.test.ts"],
  bf: ["lib/call-log/backfill.test.ts"],
  bs: ["lib/cron/quo-backfill-cron.test.ts"],
  cu: ["lib/call-log/catchup.test.ts"],
  ui: ["app/(admin)/call-log/_sync/QuoSyncStatusLine.test.tsx"],
};

const MUTATIONS = [
  // the line
  ["stale after 60 min, not 30", SS, "export const QUO_STALE_AFTER_MINUTES = 30;", "export const QUO_STALE_AFTER_MINUTES = 60;", T.ss],
  ["exactly 30 min counts as stale", SS, "age > QUO_STALE_AFTER_MINUTES * 60_000", "age >= QUO_STALE_AFTER_MINUTES * 60_000", T.ss],
  ["failed check not warned", SS, "if (status.last_backfill_ok === false) {", "if (false) {", T.ss],
  ["flag off not warned", SS, "if (!backfillEnabled) {", "if (false) {", T.ss],
  ["never checked not warned", SS, "if (!status.last_backfill_at) {\n    return", "if (false) {\n    return", T.ss],
  ["bad stored time not warned", SS, "!Number.isFinite(age) || ", "", T.ss],
  ["unreadable status shown as fine", SS, "warning: \"Can't tell when Quo was last checked. New calls may be missing.\"", "warning: null", T.ss],
  ["ago: hours from 30 min", SS, "if (min < 60) return", "if (min < 30) return", T.ss],
  ["ago: future time shown as negative", SS, "!Number.isFinite(ms) || ms < 60_000", "!Number.isFinite(ms) || (ms >= 0 && ms < 60_000)", T.ss],
  // the writers
  ["flag-off run recorded", SS, "  if (!r.enabled) return null;\n", "", T.ss],
  ["error code not cleaned", SS, "/^[a-z0-9_]{1,64}$/.test(code) ? code : \"unknown\"", "r.error ?? \"unknown\"", T.ss],
  ["webhook writer can throw", SS, "    const { error } = await rpc(\"record_quo_webhook_heard\");\n    return !error;\n  } catch {\n    return false;\n  }", "    const { error } = await rpc(\"record_quo_webhook_heard\");\n    return !error;\n  } finally {\n  }", T.ss],
  ["backfill writer reports a failed write as recorded", SS, "return error ? \"failed\" : \"recorded\";", "return \"recorded\";", T.ss],
  // the cron route
  ["cron: no auth", CR, "if (!secret || auth !== `Bearer ${secret}`) {", "if (false) {", T.cr],
  ["cron: missing secret accepted", CR, "if (!secret || auth !== `Bearer ${secret}`) {", "if (auth !== `Bearer ${secret}`) {", T.cr],
  ["cron: flag-off run stamps the status", CR, "  if (result.enabled) {", "  if (true) {", T.cr],
  ["cron: status write can crash the run", CR, "    } catch {\n      status = \"failed\";\n    }", "    } finally {\n    }", T.cr],
  ["cron: 60 s cut-off", CR, "export const maxDuration = 120;", "export const maxDuration = 60;", T.cr],
  // the webhook
  ["webhook: any outcome stamps", WH, "if (result.log.outcome === \"stored\") {", "if (result.log.outcome !== \"disabled\") {", T.wh],
  ["webhook: ignored test samples stamp", WH, "if (result.log.outcome === \"stored\") {", "if (result.log.outcome === \"stored\" || result.log.outcome === \"ignored\") {", T.wh],
  ["webhook: status write can change the answer", WH, "    } catch {\n      console.error(\"quo-webhook status write failed\");\n    }", "    } finally {\n    }", T.wh],
  ["webhook: no stamp at all", WH, "      if (!(await recordWebhookHeard((name, args) => service.rpc(name, args)))) console.error(\"quo-webhook status write failed\");\n", "", T.wh],
  // daily + schedule
  ["daily still runs the backfill", DY, "    [\"sms_review_purge\", runSmsReviewTextPurge],\n", "    [\"sms_review_purge\", runSmsReviewTextPurge],\n    [\"quo_backfill\", (await import(\"@/lib/cron/jobs\")).runQuoBackfill],\n", T.dy],
  ["schedule hourly", VJ, "\"*/10 * * * *\"", "\"0 * * * *\"", T.vj],
  ["schedule dropped", VJ, ",\n    { \"path\": \"/api/cron/quo-backfill\", \"schedule\": \"*/10 * * * *\" }", "", T.vj],
  // window
  ["settle back to 30 min", CF, "export const QUO_BACKFILL_SETTLE_MINUTES = 10;", "export const QUO_BACKFILL_SETTLE_MINUTES = 30;", T.bf],
  ["lookback 10 days for the cron", CF, "export const QUO_BACKFILL_LOOKBACK_DAYS = 3;", "export const QUO_BACKFILL_LOOKBACK_DAYS = 10;", T.bf],
  ["lookback option ignored by the window", BF, "const from = Math.max(nowMs - lookbackDays * DAY_MS,", "const from = Math.max(nowMs - QUO_BACKFILL_LOOKBACK_DAYS * DAY_MS,", T.bf],
  ["lookback option not passed", BF, "out.window = backfillWindow(started, opts.lookbackDays, await backfillRetentionDays(deps));", "out.window = backfillWindow(started, undefined, await backfillRetentionDays(deps));", T.bf],
  ["catch-up may reach past retention", BF, "const from = Math.max(nowMs - lookbackDays * DAY_MS, nowMs - (retentionDays - 1) * DAY_MS);", "const from = nowMs - lookbackDays * DAY_MS;", T.bf],
  // shared deps
  ["deps write as webhook source", BS, "p_source: \"backfill\",", "p_source: \"webhook\",", T.bs],
  ["deps lose the request cap", BS, "maxRequests: BACKFILL_MAX_REQUESTS,", "maxRequests: 10_000,", T.bs],
  // catch-up
  ["dry run writes", CU, "      if (mode === \"write\") await real.ingest(callId, runId, event);", "      await real.ingest(callId, runId, event);", T.cu],
  ["write run never writes", CU, "      if (mode === \"write\") await real.ingest(callId, runId, event);", "      if (mode === \"dry-run\") await real.ingest(callId, runId, event);", T.cu],
  ["both modes allowed", CU, "if (modes.size !== 1) return", "if (modes.size === 0) return", T.cu],
  ["no mode defaults to write", CU, "if (modes.size !== 1) return { error: \"give exactly one of --dry-run or --write\" };", "if (modes.size === 0) modes.add(\"write\");", T.cu],
  ["no upper day limit", CU, "n < 1 || n > QUO_CATCHUP_MAX_DAYS", "n < 1", T.cu],
  ["zero days allowed", CU, "n < 1 || n > QUO_CATCHUP_MAX_DAYS", "n < 0 || n > QUO_CATCHUP_MAX_DAYS", T.cu],
  ["fractional days allowed", CU, "if (!/^\\d+$/.test(days)) return", "if (!Number.isFinite(Number(days))) return", T.cu],
  ["unknown arguments ignored", CU, "    } else return { error: `unknown argument: ${a}` };", "    }", T.cu],
  ["every write called a new row", CU, "newRow: !existing.has(callId),", "newRow: true,", T.cu],
  ["failed write still listed", CU, "      if (mode === \"write\") await real.ingest(callId, runId, event);\n      writes.push({", "      writes.push({", T.cu],
  // the reader + view
  ["reader skips the staff check", SR, "  await requireStaff();\n", "", T.sr],
  ["reader errors not caught", SR, "  } catch {\n    return null;\n  }", "  } finally {\n  }", T.sr],
  ["reader returns an errored read", SR, "    if (error || !data) return null;", "    if (!data) return null;", T.sr],
  ["warning never shown", UI, "      {line.warning && (", "      {false && line.warning && (", T.ui],
  ["flag ignored on the page", UI, "readCallLogStage2Flags().backfill", "true", T.ui],
];

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const files = [...new Set(MUTATIONS.map((m) => m[1]))];
const before = Object.fromEntries(files.map((f) => [f, sha(fs.readFileSync(f))]));

const only = process.argv[2];
let survived = 0;
let caught = 0;
for (const [label, file, from, to, tests] of MUTATIONS) {
  if (only && !label.includes(only)) continue;
  const original = fs.readFileSync(file);
  const text = original.toString("utf8").replace(/\r\n/g, "\n");
  const n = text.split(from).length - 1;
  if (n !== 1) {
    console.log(`BAD       ${label}: snippet matched ${n} times in ${file}`);
    survived++;
    continue;
  }
  try {
    fs.writeFileSync(file, text.replace(from, () => to));
    const r = spawnSync("npx", ["vitest", "run", ...tests.map((t) => `"${t}"`)], { encoding: "utf8", shell: true });
    const failed = r.status !== 0;
    console.log(`${failed ? "CAUGHT  " : "SURVIVED"}  ${label}`);
    if (failed) caught++;
    else survived++;
  } finally {
    fs.writeFileSync(file, original);
  }
  if (!fs.readFileSync(file).equals(original)) {
    console.log(`!! ${file} not restored`);
    process.exit(2);
  }
}
for (const f of files) {
  const now = sha(fs.readFileSync(f));
  console.log(`${now === before[f] ? "RESTORED" : "CHANGED!"}  ${f}  sha256 ${now.slice(0, 16)}`);
  if (now !== before[f]) process.exit(2);
}
console.log(`\n${caught} caught, ${survived} survived or bad`);
process.exit(survived ? 1 : 0);
