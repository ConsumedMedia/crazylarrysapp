// Rolled-back probe for supabase/migrations/20261211000000_call_transcript_retention.sql.
//
//   node --use-system-ca scripts/probe-call-retention.mjs     (repo root; reads DATABASE_URL from .env.local)
//
// Everything runs in ONE transaction that is always rolled back (finally): the
// migration itself, throwaway accounts (staff S, owner O, active driver D,
// inactive driver X, customer U; hidden, @example.com), a throwaway customer,
// the fixture call rows (quo_call_id 'ACprobe-<tag>-…', no caller number) and
// every setting change and purge below. Purges run inside savepoints that are
// rolled back at once. Real call_transcripts rows are only read: a fingerprint
// is taken before and checked inside the transaction and again after the
// rollback. Prints counts, ids and pass/fail only, never call text.
//
// Nothing here reads or changes CL_CALL_TRANSCRIPT_PURGE_ENABLED, and nothing
// calls Quo.
//
// Safe to re-run after the migration is applied: it then skips applying it and
// probes the live definitions.
import fs from "node:fs";
import crypto from "node:crypto";
import pg from "pg";

// PROBE_MIGRATION overrides the file (mutation runs only: point it at a deliberately broken copy).
const MIGRATION = process.env.PROBE_MIGRATION || "supabase/migrations/20261211000000_call_transcript_retention.sql";
const TAG = crypto.randomUUID().slice(0, 8);
const cid = (name) => `ACprobe-${TAG}-${name}`;
const mail = (who) => `calret-probe-${TAG}-${who}@example.com`;

const url = fs.readFileSync(".env.local", "utf8").match(/^DATABASE_URL=(.*)$/m)[1].trim().replace(/^["']|["']$/g, "");
const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
const q = async (sql, params) => (await c.query(sql, params)).rows;
let failures = 0;
const ok = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`);
  if (!cond) failures++;
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

let sp = 0;
async function attempt(fn) {
  const name = `probe_attempt_${++sp}`;
  await c.query(`savepoint ${name}`);
  try {
    const value = await fn();
    await c.query(`release savepoint ${name}`);
    return { ok: true, value };
  } catch (e) {
    await c.query(`rollback to savepoint ${name}`);
    return { ok: false, code: e.code, message: e.message };
  }
}
async function undone(fn) {
  const name = `probe_undo_${++sp}`;
  await c.query(`savepoint ${name}`);
  try {
    return await fn();
  } finally {
    await c.query(`rollback to savepoint ${name}`);
  }
}
async function asRole(role, claims, fn) {
  await c.query(`set local role ${role}`);
  await q(`select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`, [
    JSON.stringify(claims),
    claims.sub ?? "",
  ]);
  try {
    return await fn();
  } finally {
    await c.query("reset role");
    await q(`select set_config('request.jwt.claims', '', true), set_config('request.jwt.claim.sub', '', true)`);
  }
}
const svc = (fn) => asRole("service_role", { role: "service_role" }, fn);
const authed = (sub, fn) => asRole("authenticated", { sub, role: "authenticated" }, fn);
const anon = (fn) => asRole("anon", { role: "anon" }, fn);
const refused = (r) => !r.ok && r.code === "42501";
const badArg = (r) => !r.ok && r.code === "22023";

// Real rows: every column the purge could touch, plus the stamp.
const realPrint = async () =>
  (
    await q(`select count(*)::int as n,
                    md5(coalesce(string_agg(concat_ws('|', id, quo_call_id, customer_id, duration_seconds,
                        md5(coalesce(transcript, '')), md5(coalesce(summary, '')), received_at, call_started_at,
                        md5(coalesce(transcript_dialogue::text, '')), md5(coalesce(transcript_segments::text, '')),
                        md5(coalesce(voicemail_transcript, '')), md5(coalesce(next_steps::text, '')),
                        transcript_purged_at, updated_at), ',' order by id), '')) as fp
               from public.call_transcripts where quo_call_id is null or quo_call_id not like 'ACprobe-%'`)
  )[0];
// An independent statement of the rule, written here and not with the migration's functions.
const refDue = async (days) =>
  (
    await q(
      `select count(*)::int as n from public.call_transcripts
        where transcript_purged_at is null
          and (transcript is not null or transcript_dialogue is not null or transcript_segments is not null or voicemail_transcript is not null)
          and coalesce(call_started_at, received_at) < now() - make_interval(days => $1::int)`,
      [days],
    )
  )[0].n;
const refDueIds = async (days) =>
  (
    await q(
      `select id::text from public.call_transcripts
        where transcript_purged_at is null
          and (transcript is not null or transcript_dialogue is not null or transcript_segments is not null or voicemail_transcript is not null)
          and coalesce(call_started_at, received_at) < now() - make_interval(days => $1::int)
        order by id`,
      [days],
    )
  ).map((r) => r.id);
const fnSrc = async (sig) => (await q(`select md5(p.prosrc) as m from pg_proc p where p.oid = to_regprocedure($1)`, [sig]))[0]?.m ?? null;
const callPolicies = async () =>
  (await q(`select policyname, cmd, roles::text, qual, with_check from pg_policies where schemaname = 'public' and tablename = 'call_transcripts' order by policyname`));

await c.connect();
const before = await realPrint();
const oldPurgeMd5 = await fnSrc("public.purge_call_transcripts(integer)");
const ingestMd5 = await fnSrc("public.ingest_quo_call_event(text,text,jsonb,text)");
const policiesBefore = await callPolicies();
console.log(`real call_transcripts rows before: ${before.n}`);

try {
  await c.query("begin");
  const applied = (await q(`select to_regclass('public.cl_call_log_settings') is not null as x`))[0].x;
  if (applied) console.log("-- migration already applied: probing the live definitions");
  else {
    await c.query(fs.readFileSync(MIGRATION, "utf8"));
    console.log("-- migration applied inside the transaction");
  }

  // ------------------------------------------------------------------ shape
  console.log("-- tables, row, grants, RLS");
  const row = (await q(`select transcript_retention_days as d, updated_by from public.cl_call_log_settings`));
  ok("settings: exactly one row", row.length === 1, row.length);
  if (!applied) ok("settings: starts at 180 days, updated_by empty", row[0]?.d === 180 && row[0]?.updated_by === null, row[0]);
  const colDefault = (await q(`select column_default from information_schema.columns where table_schema = 'public' and table_name = 'cl_call_log_settings' and column_name = 'transcript_retention_days'`))[0]?.column_default;
  ok("transcript_retention_days defaults to 180", colDefault === "180", colDefault);
  const second = await attempt(() => q(`insert into public.cl_call_log_settings (id) values (false)`));
  ok("a second settings row is refused (single-row check)", !second.ok && second.code === "23514", { code: second.code });

  const tables = await q(`
    select c.relname as t, c.relrowsecurity as rls,
           has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as anon_any,
           has_table_privilege('authenticated', c.oid, 'SELECT') as a_select,
           has_table_privilege('authenticated', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as a_table_write,
           has_table_privilege('service_role', c.oid, 'SELECT') as s_select,
           has_table_privilege('service_role', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as s_write,
           exists (select 1 from aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a where a.grantee = 0) as public_any
      from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relname in ('cl_call_log_settings', 'cl_call_log_settings_changes')
     order by 1`);
  ok("settings table: RLS on; authenticated SELECT; service_role SELECT only; nothing for anon or PUBLIC; no table-wide write",
    same(tables[0], { t: "cl_call_log_settings", rls: true, anon_any: false, a_select: true, a_table_write: false, s_select: true, s_write: false, public_any: false }), tables[0]);
  ok("history table: RLS on; authenticated SELECT only; nothing for service_role, anon or PUBLIC",
    same(tables[1], { t: "cl_call_log_settings_changes", rls: true, anon_any: false, a_select: true, a_table_write: false, s_select: false, s_write: false, public_any: false }), tables[1]);
  const cols = await q(`
    select a.attname as col, has_column_privilege('authenticated', 'public.cl_call_log_settings', a.attname, 'UPDATE') as upd,
           has_column_privilege('anon', 'public.cl_call_log_settings', a.attname, 'SELECT,UPDATE') as anon
      from pg_attribute a
     where a.attrelid = 'public.cl_call_log_settings'::regclass and a.attnum > 0 and not a.attisdropped order by a.attnum`);
  ok("authenticated may update transcript_retention_days only; anon no column at all",
    same(cols, [
      { col: "id", upd: false, anon: false },
      { col: "transcript_retention_days", upd: true, anon: false },
      { col: "updated_at", upd: false, anon: false },
      { col: "updated_by", upd: false, anon: false },
    ]), cols);
  const pols = await q(`select tablename, policyname, cmd, roles::text, qual, with_check from pg_policies
     where schemaname = 'public' and tablename in ('cl_call_log_settings', 'cl_call_log_settings_changes') order by 1, 2`);
  ok("policies: settings staff read + owner update, history staff read, all to authenticated",
    same(pols, [
      { tablename: "cl_call_log_settings", policyname: "cl_call_log_settings: owner update", cmd: "UPDATE", roles: "{authenticated}", qual: "is_owner()", with_check: "is_owner()" },
      { tablename: "cl_call_log_settings", policyname: "cl_call_log_settings: staff read", cmd: "SELECT", roles: "{authenticated}", qual: "is_staff()", with_check: null },
      { tablename: "cl_call_log_settings_changes", policyname: "cl_call_log_settings_changes: staff read", cmd: "SELECT", roles: "{authenticated}", qual: "is_staff()", with_check: null },
    ]), pols);

  console.log("-- functions");
  const fns = await q(`
    select p.oid::regprocedure::text as fn, p.prosecdef as definer, p.proconfig::text as config,
           has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth,
           has_function_privilege('service_role', p.oid, 'EXECUTE') as svc,
           exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public_x,
           pg_get_userbyid(p.proowner) as owner
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and p.proname in ('call_transcript_retention_days', 'call_older_than_days', 'call_transcript_due', 'call_past_retention',
                         'call_transcript_retention_preview', 'purge_call_transcripts_due', '_stamp_call_log_settings', '_log_call_log_settings_change')
     order by 1`);
  const f = (fn, definer, auth, svcX) => ({ fn, definer, config: "{search_path=public}", anon: false, auth, svc: svcX, public_x: false, owner: "postgres" });
  const wantFns = [
    f("_log_call_log_settings_change()", true, false, false),
    f("_stamp_call_log_settings()", false, false, false),
    f("call_older_than_days(timestamp with time zone,timestamp with time zone,integer)", false, true, true),
    f("call_past_retention(call_transcripts)", false, true, true),
    f("call_transcript_due(call_transcripts,integer)", false, true, true),
    f("call_transcript_retention_days()", false, true, true),
    f("call_transcript_retention_preview(integer)", false, true, false),
    f("purge_call_transcripts_due(integer)", false, false, true),
  ];
  for (let i = 0; i < wantFns.length; i++) ok(`${wantFns[i].fn}: ${wantFns[i].definer ? "DEFINER" : "INVOKER"}, search_path=public, EXECUTE ${[wantFns[i].auth && "authenticated", wantFns[i].svc && "service_role"].filter(Boolean).join(" + ") || "no API role"}`, same(fns[i], wantFns[i]), fns[i]);
  ok("8 functions, no others by those names", fns.length === 8, fns.length);
  const srcs = await q(`select p.proname, p.prosrc from pg_proc p where p.pronamespace = 'public'::regnamespace
     and p.proname in ('call_transcript_retention_days', 'call_older_than_days', 'call_transcript_due', 'call_past_retention', 'call_transcript_retention_preview', 'purge_call_transcripts_due', '_stamp_call_log_settings', '_log_call_log_settings_change')`);
  ok("no function here matches a driver by auth.uid() (the d.active rule does not apply)", !srcs.some((s) => /profile_id\s*=\s*auth\.uid\(\)/.test(s.prosrc)));
  const trg = await q(`select tgname, pg_get_triggerdef(oid) as def from pg_trigger where tgrelid = 'public.cl_call_log_settings'::regclass and not tgisinternal order by 1`);
  ok("settings triggers: log (AFTER UPDATE, only when the number changes) and stamp (BEFORE UPDATE)",
    trg.length === 2 && /AFTER UPDATE .* WHEN \(\(new\.transcript_retention_days IS DISTINCT FROM old\.transcript_retention_days\)\)/.test(trg[0].def) && /BEFORE UPDATE/.test(trg[1].def), trg.map((t) => t.tgname));
  ok("purge_call_transcripts(integer) unchanged", oldPurgeMd5 !== null && (await fnSrc("public.purge_call_transcripts(integer)")) === oldPurgeMd5);
  ok("ingest_quo_call_event (4 arguments) unchanged", ingestMd5 !== null && (await fnSrc("public.ingest_quo_call_event(text,text,jsonb,text)")) === ingestMd5);
  ok("call_transcripts policies unchanged", same(await callPolicies(), policiesBefore));

  // ------------------------------------------------------------------ fixtures
  console.log("-- throwaway accounts S staff, O owner, D active driver, X inactive driver, U customer; fixture calls");
  async function account(who, role) {
    const [{ id }] = await q(
      `insert into auth.users (id, aud, role, email, email_confirmed_at) values (gen_random_uuid(), 'authenticated', 'authenticated', $1, now()) returning id::text`,
      [mail(who)],
    );
    await q(`delete from public.profiles where id = $1`, [id]);
    await q(`insert into public.profiles (id, role, full_name, hidden_from_users) values ($1, $2::public.user_role, $3, true)`, [id, role, `Retention probe ${who}`]);
    return id;
  }
  const S = await account("s", "staff");
  const O = await account("o", "owner");
  const D = await account("d", "driver");
  const X = await account("x", "driver");
  const U = await account("u", "customer");
  await q(`insert into public.drivers (profile_id, full_name, active) values ($1, 'Retention probe driver d', true)`, [D]);
  await q(`insert into public.drivers (profile_id, full_name, active) values ($1, 'Retention probe driver x', false)`, [X]);
  await q(`insert into public.customers (profile_id, full_name) values ($1, 'Retention probe customer u')`, [U]);
  const custLinked = (await q(`insert into public.customers (full_name) values ($1) returning id::text`, [`retention-probe-${TAG}`]))[0].id;

  const DLG = JSON.stringify([{ speaker: "caller", content: "probe line" }]);
  const SEG = JSON.stringify([{ key: "seg_probe", lines: [{ speaker: "caller", content: "probe line" }] }]);
  async function call(name, o) {
    const r = await q(
      `insert into public.call_transcripts (quo_call_id, call_started_at, received_at, transcript, transcript_dialogue, transcript_segments,
                                            voicemail_transcript, summary, next_steps, duration_seconds, customer_id, transcript_purged_at)
       values ($1, now() - $2::interval, now() - coalesce($3::interval, interval '0'),
               $4, $5::jsonb, $6::jsonb, $7, $8, $9::text[], $10, $11::uuid,
               now() - $12::interval)
       returning id::text`,
      [cid(name), o.started ?? null, o.received ?? null, o.transcript ?? null, o.dialogue ?? null, o.segments ?? null, o.voicemail ?? null,
       o.summary ?? null, o.next ?? null, o.duration ?? null, o.customer ?? null, o.purged ?? null],
    );
    return r[0].id;
  }
  const F = {
    d10: await call("d10", { started: "10 days", transcript: "t" }),
    d45: await call("d45", { started: "45 days", transcript: "t", dialogue: DLG }),
    under180: await call("under180", { started: "179 days 23 hours 59 minutes", transcript: "t" }),
    over180: await call("over180", { started: "180 days 1 minute", transcript: "t" }),
    recv200: await call("recv200", { received: "200 days", transcript: "t" }),
    startYoung: await call("startYoung", { started: "20 days", received: "300 days", transcript: "t" }),
    d400: await call("d400", { started: "400 days", transcript: "t", dialogue: DLG, segments: SEG, voicemail: "v", summary: "s1\ns2", next: "{a,b}", duration: 61, customer: custLinked }),
    d800: await call("d800", { started: "800 days", transcript: "t" }),
    segOnly: await call("segOnly", { started: "300 days", segments: SEG }),
    vmOnly: await call("vmOnly", { started: "300 days", voicemail: "v" }),
    noText: await call("noText", { started: "300 days", summary: "s" }),
    purged: await call("purged", { started: "300 days", purged: "5 days" }),
    purgedText: await call("purgedText", { started: "300 days", transcript: "t", purged: "5 days" }),
  };
  const fixtureIds = Object.values(F);
  const realOlderThan400 = (await q(`select count(*)::int as n from public.call_transcripts where quo_call_id not like 'ACprobe-%' and coalesce(call_started_at, received_at) < now() - interval '400 days'`))[0].n;
  ok("no real call is older than 400 days (the oldest-first check below relies on it)", realOlderThan400 === 0, realOlderThan400);
  const dueFix180 = [F.over180, F.recv200, F.d400, F.d800, F.segOnly, F.vmOnly].sort();
  const pastFix180 = [F.over180, F.recv200, F.d400, F.d800, F.segOnly, F.vmOnly, F.noText, F.purged, F.purgedText].sort();

  // ------------------------------------------------------------------ the rule
  console.log("-- the rule: retention days, due, past retention");
  const days = (run) => run(() => attempt(async () => (await q(`select public.call_transcript_retention_days() as d`))[0].d));
  ok("call_transcript_retention_days(): 180 for postgres, service_role, staff, owner",
    (await q(`select public.call_transcript_retention_days() as d`))[0].d === 180 &&
      (await days(svc)).value === 180 && (await days((fn) => authed(S, fn))).value === 180 && (await days((fn) => authed(O, fn))).value === 180);
  ok("anon can't run call_transcript_retention_days()", refused(await days(anon)));
  await undone(async () => {
    await q(`delete from public.cl_call_log_settings`);
    ok("settings row missing: falls back to 180", (await q(`select public.call_transcript_retention_days() as d`))[0].d === 180);
    const p = await svc(() => attempt(async () => (await q(`select public.purge_call_transcripts_due(1000) as r`))[0].r));
    ok("settings row missing: the purge runs at 180", p.ok && p.value.retention_days === 180, p.ok ? p.value : { code: p.code });
  });
  await undone(async () => {
    await q(`alter table public.cl_call_log_settings drop constraint cl_call_log_settings_retention_range`);
    await q(`update public.cl_call_log_settings set transcript_retention_days = 5`);
    const low = (await q(`select public.call_transcript_retention_days() as d`))[0].d;
    await q(`update public.cl_call_log_settings set transcript_retention_days = 5000`);
    const high = (await q(`select public.call_transcript_retention_days() as d`))[0].d;
    ok("out-of-range value (5, 5000, check constraint dropped): falls back to 180", low === 180 && high === 180, { low, high });
  });

  const fixtureState = async (fn) =>
    await q(`select t.id::text, public.call_transcript_due(t, public.call_transcript_retention_days()) as due, public.call_past_retention(t) as past
               from public.call_transcripts t where t.id = any($1::uuid[]) order by t.id`, [fixtureIds]);
  const st = await fixtureState();
  ok("at 180: due = over-180, received-200 (no start), 400, 800, segments only, voicemail only",
    same(st.filter((r) => r.due).map((r) => r.id).sort(), dueFix180), st.filter((r) => r.due).map((r) => r.id).length);
  ok("at 180: past retention = those + no-text + already purged (2); 179 d 23 h 59 m, start 20 d / received 300 d, 10 d, 45 d are not",
    same(st.filter((r) => r.past).map((r) => r.id).sort(), pastFix180));
  for (const d of [30, 60, 180, 365, 730]) {
    const n = (await q(`select count(*)::int as n from public.call_transcripts t where public.call_transcript_due(t, $1)`, [d]))[0].n;
    ok(`call_transcript_due at ${d} matches the independent count (real + fixtures)`, n === (await refDue(d)), { fn: n, ref: await refDue(d) });
  }
  const disagree = async () =>
    (await q(`select count(*)::int as n from public.call_transcripts t
               where public.call_transcript_due(t, public.call_transcript_retention_days())
                 is distinct from (public.call_past_retention(t) and t.transcript_purged_at is null
                   and (t.transcript is not null or t.transcript_dialogue is not null or t.transcript_segments is not null or t.voicemail_transcript is not null))`))[0].n;
  ok("every row: due at the setting = past retention and still holding text (180)", (await disagree()) === 0);

  // ------------------------------------------------------------------ who may read and change
  console.log("-- who can read and change the setting");
  const read = (run) => run(() => attempt(async () => (await q(`select transcript_retention_days as d from public.cl_call_log_settings`)).map((r) => r.d)));
  const setDays = (run, v) => run(() => attempt(async () => (await c.query(`update public.cl_call_log_settings set transcript_retention_days = $1`, [v])).rowCount));
  ok("staff S reads 180", same((await read((fn) => authed(S, fn))).value, [180]));
  ok("owner O reads 180", same((await read((fn) => authed(O, fn))).value, [180]));
  ok("service_role reads 180", same((await read(svc)).value, [180]));
  for (const [who, id] of [["driver D (active)", D], ["driver X (inactive)", X], ["customer U", U]]) {
    const r = await read((fn) => authed(id, fn));
    const u = await setDays((fn) => authed(id, fn), 60);
    const calls = await authed(id, () => attempt(async () => (await q(`select count(*)::int as n from public.call_transcripts`))[0].n));
    ok(`${who}: sees no settings row, changes nothing, sees no call row`, r.ok && r.value.length === 0 && u.ok && u.value === 0 && calls.ok && calls.value === 0, { r: r.value, u: u.value, calls: calls.value });
  }
  const anonRead = await read(anon);
  const anonUpd = await setDays(anon, 60);
  ok("anon: read and update refused 42501", refused(anonRead) && refused(anonUpd), { r: anonRead.code, u: anonUpd.code });
  const staffUpd = await setDays((fn) => authed(S, fn), 60);
  ok("staff S: update changes nothing (owner only)", staffUpd.ok && staffUpd.value === 0, staffUpd);
  const svcUpd = await setDays(svc, 60);
  ok("service_role: update refused 42501", refused(svcUpd), { code: svcUpd.code });
  ok("still 180 after all of the above", (await q(`select transcript_retention_days as d from public.cl_call_log_settings`))[0].d === 180);
  for (const [label, sql] of [
    ["updated_by", `update public.cl_call_log_settings set updated_by = null`],
    ["updated_at", `update public.cl_call_log_settings set updated_at = now()`],
    ["id", `update public.cl_call_log_settings set id = true`],
    ["insert", `insert into public.cl_call_log_settings (id) values (true)`],
    ["delete", `delete from public.cl_call_log_settings`],
  ]) {
    const r = await authed(O, () => attempt(() => q(sql)));
    ok(`owner O: ${label} refused 42501`, refused(r), { code: r.code });
  }
  for (const [v, code] of [[29, "23514"], [731, "23514"], [0, "23514"], [null, "23502"]]) {
    const r = await setDays((fn) => authed(O, fn), v);
    ok(`owner O: ${v} refused ${code}`, !r.ok && r.code === code, { code: r.code });
  }

  await undone(async () => {
    const due90 = await refDue(90);
    const r = await setDays((fn) => authed(O, fn), 90);
    const s = (await q(`select transcript_retention_days as d, updated_by::text as by, updated_at = now() as now_ from public.cl_call_log_settings`))[0];
    ok("owner O sets 90: one row, stamped with O and now()", r.ok && r.value === 1 && s.d === 90 && s.by === O && s.now_, { r: r.value ?? r.code, s });
    const h = await q(`select old_days, new_days, transcripts_due, changed_by::text as by from public.cl_call_log_settings_changes order by id`);
    ok("history: one row 180 -> 90, by O, with the count due at 90", same(h, [{ old_days: 180, new_days: 90, transcripts_due: due90, by: O }]), h);
    ok("staff S sees 90 through call_transcript_retention_days()", (await days((fn) => authed(S, fn))).value === 90);
    ok("customer U still gets 180 (can't read the row) and can't see any call", (await days((fn) => authed(U, fn))).value === 180);
    ok("every row: due at the setting = past retention and still holding text (90)", (await disagree()) === 0);

    const again = await setDays((fn) => authed(O, fn), 90);
    // And once more with no session: a stamp written on a no-change update would now be empty.
    await q(`update public.cl_call_log_settings set transcript_retention_days = 90`);
    const h2 = (await q(`select count(*)::int as n from public.cl_call_log_settings_changes`))[0].n;
    ok("90 set again (by O, then with no session): no history row, O's stamp kept", again.ok && h2 === 1 && (await q(`select updated_by::text as by from public.cl_call_log_settings`))[0].by === O, { h2 });

    await q(`update public.cl_call_log_settings set transcript_retention_days = 30`);
    const h3 = await q(`select old_days, new_days, transcripts_due, changed_by from public.cl_call_log_settings_changes order by id desc limit 1`);
    ok("a change outside the app (no session): history row 90 -> 30 with changed_by empty, count due at 30",
      same(h3, [{ old_days: 90, new_days: 30, transcripts_due: await refDue(30), changed_by: null }]), h3);
    ok("settings updated_by is empty after that change", (await q(`select updated_by from public.cl_call_log_settings`))[0].updated_by === null);

    const histRead = async (run) => run(() => attempt(async () => (await q(`select count(*)::int as n from public.cl_call_log_settings_changes`))[0].n));
    ok("history: staff S and owner O read 2 rows", (await histRead((fn) => authed(S, fn))).value === 2 && (await histRead((fn) => authed(O, fn))).value === 2);
    for (const [who, id] of [["driver D", D], ["driver X", X], ["customer U", U]]) ok(`history: ${who} reads 0 rows`, (await histRead((fn) => authed(id, fn))).value === 0);
    ok("history: anon and service_role refused 42501", refused(await histRead(anon)) && refused(await histRead(svc)));
    for (const [label, sql] of [
      ["insert", `insert into public.cl_call_log_settings_changes (old_days, new_days, transcripts_due) values (1, 2, 0)`],
      ["update", `update public.cl_call_log_settings_changes set new_days = 1`],
      ["delete", `delete from public.cl_call_log_settings_changes`],
    ]) {
      const a = await authed(O, () => attempt(() => q(sql)));
      const s2 = await svc(() => attempt(() => q(sql)));
      ok(`history: ${label} refused 42501 for owner O and service_role`, refused(a) && refused(s2), { owner: a.code, svc: s2.code });
    }
    const trig = await authed(O, () => attempt(() => q(`select public._log_call_log_settings_change()`)));
    ok("the history trigger function can't be called by a user", !trig.ok && ["42501", "0A000"].includes(trig.code), { code: trig.code });
  });

  // ------------------------------------------------------------------ preview
  console.log("-- preview count");
  const preview = (run, d) => run(() => attempt(async () => (await q(`select public.call_transcript_retention_preview($1) as n`, [d]))[0].n));
  for (const d of [30, 60, 180, 730]) {
    const s = await preview((fn) => authed(S, fn), d);
    const o = await preview((fn) => authed(O, fn), d);
    const ref = await refDue(d);
    ok(`preview(${d}) for staff and owner = ${ref} (independent count)`, s.ok && o.ok && s.value === ref && o.value === ref, { s: s.value ?? s.code, o: o.value ?? o.code, ref });
  }
  for (const d of [29, 731, null]) ok(`preview(${d}) refused 22023`, badArg(await preview((fn) => authed(O, fn), d)));
  for (const [who, run] of [["driver D", (fn) => authed(D, fn)], ["driver X", (fn) => authed(X, fn)], ["customer U", (fn) => authed(U, fn)], ["anon", anon], ["service_role", svc]]) {
    const r = await preview(run, 180);
    ok(`preview: ${who} refused 42501`, refused(r), { code: r.code });
  }

  // ------------------------------------------------------------------ purge
  console.log("-- purge in batches (each run rolled back)");
  const purge = (run, n) => run(() => attempt(async () => (await q(`select public.purge_call_transcripts_due($1) as r`, [n]))[0].r));
  for (const [who, run] of [["staff S", (fn) => authed(S, fn)], ["owner O", (fn) => authed(O, fn)], ["customer U", (fn) => authed(U, fn)], ["anon", anon]]) {
    const r = await purge(run, 10);
    ok(`purge: ${who} refused 42501`, refused(r), { code: r.code });
  }
  for (const n of [0, 1001, null, -5]) ok(`purge(${n}) refused 22023`, badArg(await purge(svc, n)));

  await undone(async () => {
    const before400 = (await q(`select summary, next_steps, duration_seconds, customer_id::text, call_started_at from public.call_transcripts where id = $1`, [F.d400]))[0];
    const r = await purge(svc, 2);
    const done = (await q(`select id::text from public.call_transcripts where transcript_purged_at = now() order by id`)).map((x) => x.id);
    ok("at 180, limit 2: purges the two oldest (800 and 400 days), says more", r.ok && r.value.purged === 2 && r.value.more === true && r.value.retention_days === 180 && same(done, [F.d400, F.d800].sort()), r.ok ? { ...r.value, done: done.length } : r.code);
    const a400 = (await q(`select transcript, transcript_dialogue, transcript_segments, voicemail_transcript, summary, next_steps, duration_seconds, customer_id::text, call_started_at from public.call_transcripts where id = $1`, [F.d400]))[0];
    ok("purged row: transcript, dialogue, segments, voicemail blanked", a400.transcript === null && a400.transcript_dialogue === null && a400.transcript_segments === null && a400.voicemail_transcript === null);
    ok("purged row: summary, next steps, duration, customer link and call time kept", same({ ...a400, transcript: undefined, transcript_dialogue: undefined, transcript_segments: undefined, voicemail_transcript: undefined }, { ...before400 }), a400);
  });

  await undone(async () => {
    const want = await refDueIds(180);
    let total = 0;
    let runs = 0;
    let last;
    do {
      last = await purge(svc, 500);
      if (!last.ok) break;
      total += last.value.purged;
      runs++;
    } while (last.value.more && runs < 20);
    const done = (await q(`select id::text from public.call_transcripts where transcript_purged_at = now() order by id`)).map((x) => x.id);
    ok("at 180: batches purge exactly the independently-counted due rows, then more=false", last.ok && last.value.more === false && same(done, want) && total === want.length, { total, want: want.length, runs });
    ok("at 180: the six due fixtures are among them; none of the others", same(done.filter((id) => fixtureIds.includes(id)).sort(), dueFix180));
    const pt = (await q(`select transcript, transcript_purged_at < now() as earlier from public.call_transcripts where id = $1`, [F.purgedText]))[0];
    ok("an already-purged row is left alone (stamp kept)", pt.transcript === "t" && pt.earlier === true);
    const again = await purge(svc, 500);
    ok("a second run purges 0, more=false", again.ok && again.value.purged === 0 && again.value.more === false, again.value ?? again.code);
    const still = await q(`select id::text from public.call_transcripts t where t.id = any($1::uuid[]) and public.call_past_retention(t) and t.transcript_purged_at is null
        and (t.transcript is not null or t.transcript_dialogue is not null or t.transcript_segments is not null or t.voicemail_transcript is not null)`, [fixtureIds]);
    ok("after the purge no fixture past retention still holds text", still.length === 0, still.length);
  });

  await undone(async () => {
    await authed(O, () => c.query(`update public.cl_call_log_settings set transcript_retention_days = 60`));
    const want = await refDueIds(60);
    const shownBefore = (await authed(S, () => q(`select count(*)::int as n from public.call_transcripts t where public.call_past_retention(t)
        and t.transcript_purged_at is null and (t.transcript is not null or t.transcript_dialogue is not null or t.transcript_segments is not null or t.voicemail_transcript is not null)`)))[0].n;
    let last;
    let runs = 0;
    do {
      last = await purge(svc, 500);
      runs++;
    } while (last.ok && last.value.more && runs < 20);
    const done = (await q(`select id::text from public.call_transcripts where transcript_purged_at = now() order by id`)).map((x) => x.id);
    ok("owner sets 60: the purge reads it (retention_days 60) and purges exactly the rows due at 60", last.ok && last.value.retention_days === 60 && same(done, want), { done: done.length, want: want.length });
    ok("…which is the number staff saw as past retention with text (the Listen rule)", shownBefore === want.length, { shownBefore });
    const young = (await q(`select count(*)::int as n from public.call_transcripts where id = any($1::uuid[]) and transcript_purged_at = now()`, [[F.d10, F.d45, F.startYoung, F.under180]]))[0].n;
    ok("at 60: 10 d, start 20 d / received 300 d untouched; 45 d untouched; 179 d purged", young === 1, young);
  });

  await undone(async () => {
    await q(`update public.cl_call_log_settings set transcript_retention_days = 730`);
    const r = await purge(svc, 500);
    const done = (await q(`select id::text from public.call_transcripts where transcript_purged_at = now() and id = any($1::uuid[])`, [fixtureIds])).map((x) => x.id);
    ok("at 730: only the 800-day fixture", r.ok && same(done, [F.d800]), done.length);
    ok("every row: due at the setting = past retention and still holding text (730)", (await disagree()) === 0);
  });

  console.log("-- past retention as staff (the call log and recording route read it)");
  const asStaff = await authed(S, () => attempt(async () => (await q(`select t.id::text, public.call_past_retention(t) as past from public.call_transcripts t where t.id = any($1::uuid[]) order by t.id`, [fixtureIds]))));
  ok("staff reads call_past_retention for the fixtures, same as above", asStaff.ok && same(asStaff.value.filter((r) => r.past).map((r) => r.id).sort(), pastFix180));
  const asAnon = await anon(() => attempt(() => q(`select public.call_past_retention(t) from public.call_transcripts t limit 1`)));
  ok("anon can't read it", refused(asAnon), { code: asAnon.code });

  const inside = await realPrint();
  ok("real rows unchanged inside the transaction (after every rolled-back purge)", inside.n === before.n && inside.fp === before.fp, { before: before.n, inside: inside.n });
} finally {
  await c.query("rollback");
}

const afterAll = await realPrint();
const leftovers = (await q(`select count(*)::int as n from public.call_transcripts where quo_call_id like 'ACprobe-%'`))[0].n;
const leftUsers = (await q(`select count(*)::int as n from auth.users where email like 'calret-probe-%'`))[0].n;
const tableAfter = (await q(`select to_regclass('public.cl_call_log_settings') is not null as x`))[0].x;
console.log("-- after rollback");
ok("real rows identical after rollback", afterAll.n === before.n && afterAll.fp === before.fp, { before: before.n, after: afterAll.n });
ok("no probe call rows or accounts left", leftovers === 0 && leftUsers === 0, { leftovers, leftUsers });
console.log(`   live state after rollback: settings table present=${tableAfter}`);
await c.end();
console.log(failures ? `\n${failures} FAILED` : "\nALL PASS");
process.exit(failures ? 1 : 0);
