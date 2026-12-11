// Read-only check that 20261211000000_call_transcript_retention is applied as written.
//
//   node --use-system-ca scripts/check-call-retention-applied.mjs     (repo root; reads DATABASE_URL from .env.local)
//
// Runs in a READ ONLY transaction and writes nothing. Calls no function that
// changes data (the purge is never called). Prints counts and pass/fail only,
// never call text.
import fs from "node:fs";
import pg from "pg";

const url = fs.readFileSync(".env.local", "utf8").match(/^DATABASE_URL=(.*)$/m)[1].trim().replace(/^["']|["']$/g, "");
const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
const q = async (sql, params) => (await c.query(sql, params)).rows;
let failures = 0;
const ok = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`);
  if (!cond) failures++;
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

await c.connect();
await c.query("begin read only");
try {
  check: {
  const hist = (await q(`select count(*)::int as n from supabase_migrations.schema_migrations where version = '20261211000000'`))[0].n;
  ok("20261211000000 is in the migration history", hist === 1);
  const exists = (await q(`select to_regclass('public.cl_call_log_settings') is not null as s, to_regclass('public.cl_call_log_settings_changes') is not null as h`))[0];
  ok("both tables exist", exists.s && exists.h, exists);
  if (!exists.s || !exists.h) {
    console.log("   not applied yet: nothing more to check");
    process.exitCode = 1;
    break check;
  }

  const rows = await q(`select transcript_retention_days as d, updated_by is not null as stamped from public.cl_call_log_settings`);
  ok("settings: one row, 30..730", rows.length === 1 && rows[0].d >= 30 && rows[0].d <= 730, rows);
  const def = (await q(`select column_default from information_schema.columns where table_schema = 'public' and table_name = 'cl_call_log_settings' and column_name = 'transcript_retention_days'`))[0]?.column_default;
  ok("default 180", def === "180", def);
  const chk = (await q(`select pg_get_constraintdef(oid) as d from pg_constraint where conname = 'cl_call_log_settings_retention_range'`))[0]?.d;
  ok("range check 30..730", /transcript_retention_days >= 30\) AND \(transcript_retention_days <= 730/.test(chk ?? ""), chk);

  const tables = await q(`
    select c.relname as t, c.relrowsecurity as rls,
           has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as anon_any,
           has_table_privilege('authenticated', c.oid, 'SELECT') as a_select,
           has_table_privilege('authenticated', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as a_table_write,
           has_table_privilege('service_role', c.oid, 'SELECT') as s_select,
           has_table_privilege('service_role', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as s_write
      from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relname in ('cl_call_log_settings', 'cl_call_log_settings_changes')
     order by 1`);
  ok("table grants and RLS", same(tables, [
    { t: "cl_call_log_settings", rls: true, anon_any: false, a_select: true, a_table_write: false, s_select: true, s_write: false },
    { t: "cl_call_log_settings_changes", rls: true, anon_any: false, a_select: true, a_table_write: false, s_select: false, s_write: false },
  ]), tables);
  const colUpd = (await q(`select array_agg(a.attname::text order by a.attnum) as cols from pg_attribute a
     where a.attrelid = 'public.cl_call_log_settings'::regclass and a.attnum > 0 and not a.attisdropped
       and has_column_privilege('authenticated', a.attrelid, a.attname, 'UPDATE')`))[0].cols;
  ok("authenticated may update transcript_retention_days only", same(colUpd, ["transcript_retention_days"]), colUpd);
  const pols = await q(`select tablename, policyname, cmd, roles::text, qual, with_check from pg_policies
     where schemaname = 'public' and tablename in ('cl_call_log_settings', 'cl_call_log_settings_changes') order by 1, 2`);
  ok("policies as written", same(pols.map((p) => `${p.policyname}|${p.cmd}|${p.roles}|${p.qual}|${p.with_check}`), [
    "cl_call_log_settings: owner update|UPDATE|{authenticated}|is_owner()|is_owner()",
    "cl_call_log_settings: staff read|SELECT|{authenticated}|is_staff()|null",
    "cl_call_log_settings_changes: staff read|SELECT|{authenticated}|is_staff()|null",
  ]), pols.length);

  const fns = await q(`
    select p.oid::regprocedure::text as fn, p.prosecdef as definer, p.proconfig::text as config,
           has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth,
           has_function_privilege('service_role', p.oid, 'EXECUTE') as svc
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and p.proname in ('call_transcript_retention_days', 'call_older_than_days', 'call_transcript_due', 'call_past_retention',
                         'call_transcript_retention_preview', 'purge_call_transcripts_due', '_stamp_call_log_settings', '_log_call_log_settings_change')
     order by 1`);
  const f = (fn, definer, auth, svc) => ({ fn, definer, config: "{search_path=public}", anon: false, auth, svc });
  ok("8 functions: security, search_path and EXECUTE as written", same(fns, [
    f("_log_call_log_settings_change()", true, false, false),
    f("_stamp_call_log_settings()", false, false, false),
    f("call_older_than_days(timestamp with time zone,timestamp with time zone,integer)", false, true, true),
    f("call_past_retention(call_transcripts)", false, true, true),
    f("call_transcript_due(call_transcripts,integer)", false, true, true),
    f("call_transcript_retention_days()", false, true, true),
    f("call_transcript_retention_preview(integer)", false, true, false),
    f("purge_call_transcripts_due(integer)", false, false, true),
  ]), fns);
  const trg = (await q(`select tgname from pg_trigger where tgrelid = 'public.cl_call_log_settings'::regclass and not tgisinternal and tgenabled <> 'D' order by 1`)).map((r) => r.tgname);
  ok("both settings triggers present and enabled", same(trg, ["cl_call_log_settings_log_change", "cl_call_log_settings_stamp"]), trg);
  ok("purge_call_transcripts(integer) still there (unchanged by this migration)", (await q(`select to_regprocedure('public.purge_call_transcripts(integer)') is not null as e`))[0].e);

  const days = (await q(`select public.call_transcript_retention_days() as d`))[0].d;
  const counts = (await q(`select count(*)::int as rows, count(transcript_purged_at)::int as purged,
      count(*) filter (where public.call_transcript_due(t, public.call_transcript_retention_days()))::int as due,
      count(*) filter (where public.call_past_retention(t))::int as past
      from public.call_transcripts t`))[0];
  const changes = (await q(`select count(*)::int as n from public.cl_call_log_settings_changes`))[0].n;
  console.log(`   retention ${days} days; call_transcripts: ${counts.rows} rows, ${counts.purged} purged, ${counts.due} due now, ${counts.past} past retention; ${changes} setting changes`);
  }
} finally {
  await c.query("rollback");
  await c.end();
}
console.log(failures ? `\n${failures} FAILED` : "\nALL PASS");
process.exit(failures ? 1 : 0);
