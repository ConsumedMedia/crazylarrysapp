// Mutation proofs for the app side of call transcript retention (migration
// 20261211000000): the batched purge, the backfill and catch-up limit, the
// Listen refusal, Settings → Call transcripts, and the call log.
//
//   node scripts/mutate-call-retention.mjs [label filter]     (repo root; unit tests only: no Quo, no database)
//
// Each mutation replaces ONE exact snippet (it must occur exactly once), runs
// the named test files, and must make them FAIL. Every mutated file is hashed
// (sha256) before the run; it is restored in a finally block and its bytes
// must match afterwards, or the runner stops. Nothing here reads or sets
// CL_CALL_TRANSCRIPT_PURGE_ENABLED.
import fs from "node:fs";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const PU = "lib/call-log/purge.ts";
const RS = "lib/call-log/retention-shared.ts";
const BF = "lib/call-log/backfill.ts";
const BS = "lib/call-log/backfill-service.ts";
const CU = "lib/call-log/catchup.ts";
const RC = "lib/call-log/recordings.ts";
const RV = "lib/call-log/recordings-server.ts";
const SS = "lib/call-log/retention-settings-shared.ts";
const SV = "lib/call-log/retention-settings.ts";
const AC = "app/(admin)/settings/actions.ts";
const UI = "app/(admin)/settings/_components/CallRetentionSettings.tsx";
const SP = "app/(admin)/settings/page.tsx";
const DS = "lib/call-log/display.ts";
const QY = "lib/call-log/queries.ts";
const PG = "app/(admin)/call-log/page.tsx";
const T = {
  purge: ["lib/call-log/purge.test.ts"],
  shared: ["lib/call-log/retention-shared.test.ts", "lib/call-log/quo-rest.test.ts"],
  bf: ["lib/call-log/backfill.test.ts", "lib/call-log/catchup.test.ts", "lib/call-log/backfill-service.test.ts", "lib/cron/quo-backfill-cron.test.ts"],
  rec: ["lib/call-log/recordings.test.ts", "app/(admin)/call-log/[id]/recording-routes.test.ts", "lib/call-log/recordings-server.test.ts"],
  sset: ["lib/call-log/retention-settings-shared.test.ts", "app/(admin)/settings/_components/CallRetentionSettings.markup.test.tsx"],
  sv: ["lib/call-log/retention-settings.test.ts"],
  ac: ["app/(admin)/settings/call-retention-action.test.ts"],
  ui: ["app/(admin)/settings/_components/CallRetentionSettings.markup.test.tsx", "app/(admin)/settings/page.test.tsx"],
  page: ["app/(admin)/call-log/page.test.tsx", "lib/call-log/display.test.ts", "lib/call-log/queries.test.ts"],
};

const MUTATIONS = [
  // the batched purge
  ["purge: flag ignored", PU, "  if (!readCallLogStage2Flags(env).purge) return out;\n", "", T.purge],
  ["purge: batches of 1000", PU, "export const PURGE_BATCH_SIZE = 500;", "export const PURGE_BATCH_SIZE = 1000;", T.purge],
  ["purge: 50 batches a run", PU, "export const PURGE_MAX_BATCHES = 20;", "export const PURGE_MAX_BATCHES = 50;", T.purge],
  ["purge: stops after one batch", PU, "    if (!r.more || r.purged === 0) break;", "    break;", T.purge],
  ["purge: spins when nothing could be purged", PU, "    if (!r.more || r.purged === 0) break;", "    if (!r.more) break;", T.purge],
  ["purge: a batch over the limit accepted", PU, " || r.purged > PURGE_BATCH_SIZE) return null;", ") return null;", T.purge],
  ["purge: retention days not checked", PU, "  if (!isValidRetentionDays(r.retention_days)) return null;\n", "", T.purge],
  ["purge: database message leaked", PU, "error: `purge_failed ${res.error.code ?? \"unknown\"}`", "error: `purge_failed ${res.error.message}`", T.purge],
  ["purge: app passes a number of days", PU, "rpc(\"purge_call_transcripts_due\", { p_limit: PURGE_BATCH_SIZE })", "rpc(\"purge_call_transcripts_due\", { p_limit: PURGE_BATCH_SIZE, p_days: 180 } as never)", T.purge],
  ["purge: earlier batches dropped on an error", PU, "if (res.error) return { ...out, ok: false,", "if (res.error) return { ok: false, enabled: true, retention_days: null, purged: 0, batches: 0, more: false,", T.purge],
  // the shared rules
  ["shared: lower limit 1", RS, "v >= MIN_TRANSCRIPT_RETENTION_DAYS", "v >= 1", T.shared],
  ["shared: upper limit 7300", RS, "v <= MAX_TRANSCRIPT_RETENTION_DAYS", "v <= 7300", T.shared],
  ["shared: fractions accepted", RS, "Number.isInteger(v) && ", "", T.shared],
  ["shared: falls back to 30, not 180", RS, "isValidRetentionDays(v) ? v : DEFAULT_TRANSCRIPT_RETENTION_DAYS", "isValidRetentionDays(v) ? v : MIN_TRANSCRIPT_RETENTION_DAYS", T.shared],
  ["shared: past retention fails open", RS, "return v !== false;", "return v === true;", T.shared],
  ["shared: default 90", RS, "export const DEFAULT_TRANSCRIPT_RETENTION_DAYS = 180;", "export const DEFAULT_TRANSCRIPT_RETENTION_DAYS = 90;", T.shared],
  ["shared: max 7300", RS, "export const MAX_TRANSCRIPT_RETENTION_DAYS = 730;", "export const MAX_TRANSCRIPT_RETENTION_DAYS = 7300;", T.shared],
  // backfill and catch-up
  ["backfill: window ignores the setting", BF, "nowMs - (retentionDays - 1) * DAY_MS", "nowMs - (DEFAULT_TRANSCRIPT_RETENTION_DAYS - 1) * DAY_MS", T.bf],
  ["backfill: setting never read", BF, "out.window = backfillWindow(started, opts.lookbackDays, await backfillRetentionDays(deps));", "out.window = backfillWindow(started, opts.lookbackDays);", T.bf],
  ["backfill: unreadable setting -> 180, not 30", BF, "  } catch {\n    return MIN_TRANSCRIPT_RETENTION_DAYS;\n  }", "  } catch {\n    return DEFAULT_TRANSCRIPT_RETENTION_DAYS;\n  }", T.bf],
  ["backfill: invalid setting used as is", BF, "return isValidRetentionDays(d) ? d : MIN_TRANSCRIPT_RETENTION_DAYS;", "return d;", T.bf],
  ["backfill service: wrong function", BS, "service.rpc(\"call_transcript_retention_days\")", "service.rpc(\"call_transcript_retention_preview\")", T.bf],
  ["backfill service: error ignored", BS, "      if (error) throw new BackfillDbError(error.code ?? \"retention_failed\");\n", "", T.bf],
  ["catch-up: drops the setting reader", CU, "    retentionDays: real.retentionDays,\n", "", T.bf],
  // Listen
  ["listen: past retention not refused", RC, "  if (call.pastRetention) throw new RecordingError(\"past_retention\", 410);\n", "", T.rec],
  ["listen: Quo key read before the refusal", RC, "  if (call.pastRetention) throw new RecordingError(\"past_retention\", 410);\n  const callId = call.quoCallId;\n  const key = deps.quoKey();\n", "  const callId = call.quoCallId;\n  const key = deps.quoKey();\n  if (call.pastRetention) throw new RecordingError(\"past_retention\", 410);\n", T.rec],
  ["listen: generic message", RC, "      return \"This call is older than the transcript retention period, so it can't be played here.\";\n", "", T.rec],
  ["listen: lookup fails open", RV, "pastRetention: isPastRetention(r.call_past_retention)", "pastRetention: r.call_past_retention === true", T.rec],
  ["listen: lookup doesn't read past retention", RV, ".select(\"quo_call_id, call_past_retention\")", ".select(\"quo_call_id\")", T.rec],
  // Settings: shared
  ["settings: run time from a fixed offset", SS, "  return `${run} Eastern`;", "  return `${run.replace(/\\d+:00 [AP]M/, \"7:00 AM\")} Eastern`;", T.sset],
  ["settings: run at exactly 12:00 counted as next", SS, "if (run.getTime() <= now.getTime())", "if (run.getTime() < now.getTime())", T.sset],
  ["settings: cron hour 13", SS, "export const DAILY_CRON_UTC_HOUR = 12;", "export const DAILY_CRON_UTC_HOUR = 13;", T.sset],
  ["settings: review always says removal is on", SS, "    p.removalOn\n      ? ", "    true\n      ? ", T.sset],
  ["settings: lengthening note dropped", SS, " Transcripts already removed don't come back.`);", "`);", T.sset],
  ["settings: decimals accepted", SS, "/^\\d{1,4}$/.test(s)", "/^[\\d.]{1,6}$/.test(s)", T.sset],
  // Settings: server
  ["settings: no stale-value check", SV, "    .eq(\"transcript_retention_days\", expected)\n", "", T.sv],
  ["settings: save not owner-only", SV, "  await assertOwner();\n  if (!isValidRetentionDays(days) || !isValidRetentionDays(expected))", "  if (!isValidRetentionDays(days) || !isValidRetentionDays(expected))", T.sv],
  ["settings: preview not owner-only", SV, "  await assertOwner();\n  if (!isValidRetentionDays(days)) throw new Error(RANGE_ERROR);", "  if (!isValidRetentionDays(days)) throw new Error(RANGE_ERROR);", T.sv],
  ["settings: stale reported as owner-only", SV, "    throw new StaleRetentionError(current);", "    throw new Error(OWNER_ONLY);", T.sv],
  ["settings: 50 changes, not 5", SV, "    .limit(5);", "    .limit(50);", T.sv],
  ["settings: outside-the-app changes not marked", SV, "outside_app: r.changed_by == null,", "outside_app: false,", T.sv],
  // Settings: action
  ["action: back saves", AC, "if (intent === \"back\") return { stage: \"edit\" };", "if (intent === \"back\") {\n    await saveCallRetention(0, 0).catch(() => {});\n    return { stage: \"edit\" };\n  }", T.ac],
  ["action: review saves", AC, "      const due = await previewCallRetention(days);", "      await saveCallRetention(days, expected);\n      const due = await previewCallRetention(days);", T.ac],
  ["action: confirm without the reviewed value", AC, "    await saveCallRetention(days, expected);\n    revalidatePath(\"/settings\");", "    await saveCallRetention(days, days === 60 ? 61 : days);\n    revalidatePath(\"/settings\");", T.ac],
  ["action: call log not refreshed", AC, "    revalidatePath(\"/call-log\");\n", "", T.ac],
  ["action: unknown intent goes through", AC, "if (intent !== \"review\" && intent !== \"confirm\") return", "if (false) return", T.ac],
  ["action: stale doesn't refresh", AC, "    if (e instanceof StaleRetentionError) revalidatePath(\"/settings\");\n", "", T.ac],
  // Settings: panel and page
  ["panel: staff get the form", UI, "{!canEdit ? (", "{false ? (", T.ui],
  ["panel: confirm without the reviewed value", UI, "<input type=\"hidden\" name=\"expected\" value={state.expected} />", "", T.ui],
  ["panel: edit form carries 180, not the current value", UI, "<input type=\"hidden\" name=\"expected\" value={settings.days} />", "<input type=\"hidden\" name=\"expected\" value={180} />", T.ui],
  ["panel: badge always off", UI, "{removalOn ? \"Removal on\" : \"Removal off\"}", "{\"Removal off\"}", T.ui],
  ["panel: no change list", UI, "{settings.changes !== null && settings.changes.length > 0 && (", "{false && (", T.ui],
  ["panel: input allows 1 day", UI, "min={MIN_TRANSCRIPT_RETENTION_DAYS}", "min={1}", T.ui],
  ["page: removal shown off whatever the flag", SP, "removalOn={readCallLogStage2Flags().purge}", "removalOn={false}", T.ui],
  ["page: staff can edit", SP, "        canEdit={canEdit}\n        removalOn", "        canEdit\n        removalOn", T.ui],
  // call log
  ["call log: Listen on calls past retention", PG, "{!isMissed && !c.past_retention && (", "{!isMissed && (", T.page],
  ["call log: removed text says a number of days", DS, "`Transcript removed on ${formatYardTime(purgedAt, { month: \"short\", day: \"numeric\", year: \"numeric\" })}`", "`Transcript removed after 180 days`", T.page],
  ["call log: removed date in UTC", DS, "formatYardTime(purgedAt, { month: \"short\", day: \"numeric\", year: \"numeric\" })", "new Date(purgedAt).toLocaleString(\"en-US\", { month: \"short\", day: \"numeric\", year: \"numeric\", timeZone: \"UTC\" })", T.page],
  ["call log: line ignores the flag", DS, "Automatic removal is ${removalOn ? \"on\" : \"off\"}.", "Automatic removal is off.", T.page],
  ["call log: line not from the setting", PG, "{retentionLine(retentionDays, readCallLogStage2Flags().purge)}", "{retentionLine(180, false)}", T.page],
  ["call log: a failed read takes down the page", PG, "  try {\n    return await getCallRetentionDays();\n  } catch {\n    return null;\n  }", "  return await getCallRetentionDays();", T.page],
  ["call log: row mapping fails open", QY, "past_retention: isPastRetention(r.call_past_retention),", "past_retention: r.call_past_retention === true,", T.page],
  ["call log: column not selected", QY, "transcript_purged_at, call_past_retention, matched_customer_ids", "transcript_purged_at, matched_customer_ids", T.page],
  ["call log: invalid number shown", QY, "if (error || !isValidRetentionDays(data)) return null;", "if (error) return null;", T.page],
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
    // A function, so "$" patterns in the replacement are taken literally.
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
