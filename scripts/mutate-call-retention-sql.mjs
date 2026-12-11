// Mutation proofs for supabase/migrations/20261211000000_call_transcript_retention.sql.
//
//   node --use-system-ca scripts/mutate-call-retention-sql.mjs [label filter]     (repo root)
//
// Each mutation writes a broken COPY of the migration to the OS temp folder
// (the real file is never touched; its sha256 is checked before and after) and
// runs scripts/probe-call-retention.mjs against it with PROBE_MIGRATION. The
// probe must FAIL. Every run is the probe's own always-rolled-back
// transaction, so nothing is left in the database. Only meaningful while the
// migration is NOT applied (the probe then probes the live definitions
// instead); the runner refuses otherwise.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import pg from "pg";

const FILE = "supabase/migrations/20261211000000_call_transcript_retention.sql";
const MUTATIONS = [
  // settings table
  ["default 90 instead of 180", "transcript_retention_days integer not null default 180,", "transcript_retention_days integer not null default 90,"],
  ["lower limit 1", "check (transcript_retention_days between 30 and 730)", "check (transcript_retention_days between 1 and 730)"],
  ["upper limit 7300", "check (transcript_retention_days between 30 and 730)", "check (transcript_retention_days between 30 and 7300)"],
  ["single-row check dropped", "id                        boolean primary key default true check (id),", "id                        boolean primary key default true,"],
  ["settings row never created", "insert into public.cl_call_log_settings (id) values (true);", ""],
  ["staff read policy lets everyone read", "for select to authenticated using (public.is_staff());\ncreate policy \"cl_call_log_settings: owner update\"", "for select to authenticated using (true);\ncreate policy \"cl_call_log_settings: owner update\""],
  ["staff may update", "for update to authenticated using (public.is_owner()) with check (public.is_owner());", "for update to authenticated using (public.is_staff()) with check (public.is_staff());"],
  ["anon gets select on settings", "grant select on public.cl_call_log_settings to authenticated;", "grant select on public.cl_call_log_settings to authenticated, anon;"],
  ["authenticated may update every column", "grant update (transcript_retention_days) on public.cl_call_log_settings to authenticated;", "grant update on public.cl_call_log_settings to authenticated;"],
  ["authenticated may insert and delete", "grant update (transcript_retention_days) on public.cl_call_log_settings to authenticated;", "grant update (transcript_retention_days), insert, delete on public.cl_call_log_settings to authenticated;"],
  ["service_role keeps every default grant on settings", "revoke all on public.cl_call_log_settings from public, anon, authenticated, service_role;", "revoke all on public.cl_call_log_settings from public, anon, authenticated;"],
  ["service_role can't read settings", "grant select on public.cl_call_log_settings to service_role;", ""],
  // stamp
  ["stamp never records who", "    new.updated_by := auth.uid();\n  else", "    new.updated_by := new.updated_by;\n  else"],
  ["stamp records on a no-change update too", "  if new.transcript_retention_days is distinct from old.transcript_retention_days then\n    new.updated_at := now();", "  if true then\n    new.updated_at := now();"],
  ["stamp trigger never created", "create trigger cl_call_log_settings_stamp\n  before update on public.cl_call_log_settings\n  for each row execute function public._stamp_call_log_settings();", ""],
  ["stamp function callable by authenticated", "revoke all on function public._stamp_call_log_settings() from public, anon, authenticated, service_role;", "revoke all on function public._stamp_call_log_settings() from public, anon, service_role;\ngrant execute on function public._stamp_call_log_settings() to authenticated;"],
  // the rule
  ["fallback 30 instead of 180", "        and s.transcript_retention_days between 30 and 730),\n    180)", "        and s.transcript_retention_days between 30 and 730),\n    30)"],
  ["fallback ignores the range", "      where s.id\n        and s.transcript_retention_days between 30 and 730),", "      where s.id),"],
  ["age from received first", "select coalesce(p_started, p_received) < now()", "select coalesce(p_received, p_started) < now()"],
  ["age off by one day", "< now() - make_interval(days => p_days)\n$$;", "< now() - make_interval(days => p_days - 1)\n$$;"],
  ["due ignores the purged stamp", "  select t.transcript_purged_at is null\n     and (t.transcript is not null", "  select true\n     and (t.transcript is not null"],
  ["due misses segments-only calls", "          or t.transcript_segments is not null\n          or t.voicemail_transcript is not null)\n     and coalesce(", "          or t.voicemail_transcript is not null)\n     and coalesce("],
  ["due misses voicemail-only calls", "          or t.transcript_segments is not null\n          or t.voicemail_transcript is not null)\n     and coalesce(", "          or t.transcript_segments is not null)\n     and coalesce("],
  ["past retention uses 180, not the setting", "t.received_at, public.call_transcript_retention_days()), true)", "t.received_at, 180), true)"],
  ["anon may run the retention-days function", "grant execute on function public.call_transcript_retention_days() to authenticated, service_role;", "grant execute on function public.call_transcript_retention_days() to authenticated, service_role, anon;"],
  ["anon may read past retention", "grant execute on function public.call_past_retention(public.call_transcripts) to authenticated, service_role;", "grant execute on function public.call_past_retention(public.call_transcripts) to authenticated, service_role, anon;"],
  ["staff can't read past retention", "grant execute on function public.call_past_retention(public.call_transcripts) to authenticated, service_role;", "grant execute on function public.call_past_retention(public.call_transcripts) to service_role;"],
  ["retention-days function DEFINER", "returns integer\nlanguage sql\nstable\nsecurity invoker\nset search_path = public\nas $$\n  select coalesce(", "returns integer\nlanguage sql\nstable\nsecurity definer\nset search_path = public\nas $$\n  select coalesce("],
  // history
  ["history logs no-change updates", "  when (new.transcript_retention_days is distinct from old.transcript_retention_days)\n", ""],
  ["history trigger never created", "create trigger cl_call_log_settings_log_change\n  after update on public.cl_call_log_settings\n  for each row\n  when (new.transcript_retention_days is distinct from old.transcript_retention_days)\n  execute function public._log_call_log_settings_change();", ""],
  ["history trigger INVOKER (can't write)", "returns trigger\nlanguage plpgsql\nsecurity definer", "returns trigger\nlanguage plpgsql\nsecurity invoker"],
  ["history counts at the old number", "where public.call_transcript_due(t, new.transcript_retention_days)),", "where public.call_transcript_due(t, old.transcript_retention_days)),"],
  ["history forgets who", "    auth.uid()\n  );\n  return null;", "    null\n  );\n  return null;"],
  ["history readable by everyone", "for select to authenticated using (public.is_staff());\n\nrevoke all on public.cl_call_log_settings_changes", "for select to authenticated using (true);\n\nrevoke all on public.cl_call_log_settings_changes"],
  ["authenticated may write history", "grant select on public.cl_call_log_settings_changes to authenticated;", "grant select, insert, update, delete on public.cl_call_log_settings_changes to authenticated;"],
  ["service_role keeps every default grant on history", "revoke all on public.cl_call_log_settings_changes from public, anon, authenticated, service_role;", "revoke all on public.cl_call_log_settings_changes from public, anon, authenticated;"],
  ["history function callable by authenticated", "revoke all on function public._log_call_log_settings_change() from public, anon, authenticated, service_role;", "revoke all on function public._log_call_log_settings_change() from public, anon, service_role;\ngrant execute on function public._log_call_log_settings_change() to authenticated;"],
  // preview
  ["preview without the staff check", "  if not public.is_staff() then\n    raise exception 'call_transcript_retention_preview: staff only'", "  if false then\n    raise exception 'call_transcript_retention_preview: staff only'"],
  ["preview without the range check", "  if p_days is null or p_days < 30 or p_days > 730 then\n    raise exception 'call_transcript_retention_preview", "  if p_days is null then\n    raise exception 'call_transcript_retention_preview"],
  ["preview for service_role too", "grant execute on function public.call_transcript_retention_preview(integer) to authenticated;", "grant execute on function public.call_transcript_retention_preview(integer) to authenticated, service_role;"],
  ["preview for anon", "grant execute on function public.call_transcript_retention_preview(integer) to authenticated;", "grant execute on function public.call_transcript_retention_preview(integer) to authenticated, anon;"],
  // purge
  ["purge without the limit check", "  if p_limit is null or p_limit < 1 or p_limit > 1000 then", "  if p_limit is null then"],
  ["purge ignores the limit", "     limit p_limit\n       for update skip locked", "       for update skip locked"],
  ["purge newest first", "     order by coalesce(t.call_started_at, t.received_at), t.id", "     order by coalesce(t.call_started_at, t.received_at) desc, t.id"],
  ["purge blanks the summary", "     set transcript           = null,\n         transcript_dialogue  = null,\n         transcript_segments  = null,", "     set transcript           = null,\n         summary              = null,\n         transcript_dialogue  = null,\n         transcript_segments  = null,"],
  ["purge keeps segments", "         transcript_segments  = null,\n         voicemail_transcript = null,\n         transcript_purged_at = now()\n    from picked", "         voicemail_transcript = null,\n         transcript_purged_at = now()\n    from picked"],
  ["purge keeps voicemail", "         voicemail_transcript = null,\n         transcript_purged_at = now()\n    from picked", "         transcript_purged_at = now()\n    from picked"],
  ["purge never stamps", "         transcript_purged_at = now()\n    from picked", "         transcript_purged_at = null\n    from picked"],
  ["purge always 180", "  v_days  integer := public.call_transcript_retention_days();", "  v_days  integer := 180;"],
  ["purge says more=false always", "  return jsonb_build_object('retention_days', v_days, 'purged', v_count, 'more', v_more);", "  return jsonb_build_object('retention_days', v_days, 'purged', v_count, 'more', false);"],
  ["purge for authenticated", "grant execute on function public.purge_call_transcripts_due(integer) to service_role;", "grant execute on function public.purge_call_transcripts_due(integer) to service_role, authenticated;"],
  ["purge DEFINER", "returns jsonb\nlanguage plpgsql\nsecurity invoker", "returns jsonb\nlanguage plpgsql\nsecurity definer"],
  ["purge not for service_role", "grant execute on function public.purge_call_transcripts_due(integer) to service_role;", ""],
];

const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const url = fs.readFileSync(".env.local", "utf8").match(/^DATABASE_URL=(.*)$/m)[1].trim().replace(/^["']|["']$/g, "");
const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await c.connect();
const applied = (await c.query(`select to_regclass('public.cl_call_log_settings') is not null as x`)).rows[0].x;
await c.end();
if (applied) {
  console.log("migration already applied: the probe checks the live definitions, so SQL mutations prove nothing. Stopping.");
  process.exit(2);
}

const shaBefore = sha(FILE);
const original = fs.readFileSync(FILE, "utf8").replace(/\r\n/g, "\n");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "call-retention-mut-"));
const only = process.argv[2];
let caught = 0;
let survived = 0;
try {
  for (const [label, from, to] of MUTATIONS) {
    if (only && !label.includes(only)) continue;
    const n = original.split(from).length - 1;
    if (n !== 1) {
      console.log(`BAD       ${label}: snippet matched ${n} times`);
      survived++;
      continue;
    }
    const copy = path.join(dir, "mutant.sql");
    fs.writeFileSync(copy, original.replace(from, () => to));
    const r = spawnSync(process.execPath, ["--use-system-ca", "scripts/probe-call-retention.mjs"], {
      encoding: "utf8",
      env: { ...process.env, PROBE_MIGRATION: copy },
    });
    const failed = r.status !== 0;
    const firstFail = (r.stdout.split("\n").find((l) => l.startsWith("FAIL")) ?? (r.stderr.split("\n").find((l) => /error/i.test(l)) ?? "")).slice(0, 110);
    console.log(`${failed ? "CAUGHT  " : "SURVIVED"}  ${label}${failed ? `   <- ${firstFail}` : ""}`);
    if (failed) caught++;
    else survived++;
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
const shaAfter = sha(FILE);
console.log(`\nmigration sha256 ${shaBefore === shaAfter ? "unchanged" : "CHANGED"}: ${shaAfter}`);
console.log(`${caught} caught, ${survived} survived or bad`);
process.exit(survived || shaBefore !== shaAfter ? 1 : 0);
