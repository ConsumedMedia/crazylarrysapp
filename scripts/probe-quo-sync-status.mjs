// Rolled-back probe for supabase/migrations/20261201000000_quo_sync_status.sql.
//
//   node --use-system-ca scripts/probe-quo-sync-status.mjs     (repo root; reads DATABASE_URL from .env.local)
//
// Everything runs in ONE transaction that is always rolled back (finally): the
// migration itself and every write below. Real call_transcripts rows are only
// read: a fingerprint is taken before and checked after, inside the
// transaction and again after the rollback. Prints counts, ids and pass/fail
// only, never call text or phone numbers.
//
// Roles: service_role (the webhook and cron routes) writes through the two
// functions; authenticated with real staff and customer claims, and anon, are
// checked for what they can and cannot do. Production's current /call-log
// read is run as staff to show it still works.
//
// Safe to re-run after the migration is applied: it then skips applying it and
// probes the live definitions.
import fs from "node:fs";
import pg from "pg";

// PROBE_MIGRATION overrides the file (mutation runs only: point it at a deliberately broken copy).
const MIGRATION = process.env.PROBE_MIGRATION || "supabase/migrations/20261201000000_quo_sync_status.sql";

const url = fs.readFileSync(".env.local", "utf8").match(/^DATABASE_URL=(.*)$/m)[1].trim().replace(/^["']|["']$/g, "");
const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
const q = async (sql, params) => (await c.query(sql, params)).rows;
let failures = 0;
const ok = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`);
  if (!cond) failures++;
};

async function attempt(fn) {
  await c.query("savepoint probe_attempt");
  try {
    const value = await fn();
    await c.query("release savepoint probe_attempt");
    return { ok: true, value };
  } catch (e) {
    await c.query("rollback to savepoint probe_attempt");
    return { ok: false, code: e.code };
  }
}
async function undone(fn) {
  await c.query("savepoint probe_undo");
  try {
    return await fn();
  } finally {
    await c.query("rollback to savepoint probe_undo");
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

const status = async () => (await q(`select * from public.quo_sync_status order by id`));
const realPrint = async () =>
  (
    await q(`select count(*)::int as n,
                    md5(coalesce(string_agg(concat_ws('|', id, quo_call_id, customer_id, duration_seconds,
                        md5(coalesce(transcript, '')), md5(coalesce(summary, '')), received_at, call_status,
                        md5(coalesce(transcript_dialogue::text, '')), md5(coalesce(transcript_segments::text, '')),
                        last_webhook_id, updated_at), ',' order by id), '')) as fp
               from public.call_transcripts`)
  )[0];

// The exact select /call-log runs today (lib/call-log/queries.ts), as SQL.
const CALL_LOG_READ = `select t.id, t.quo_call_id, t.caller_number, t.customer_id, t.duration_seconds, t.summary, t.transcript,
         t.received_at, t.direction, t.call_status, t.call_started_at, t.has_voicemail, t.next_steps,
         t.transcript_dialogue, t.voicemail_transcript, t.transcript_purged_at, t.matched_customer_ids,
         t.match_status, cu.full_name
    from public.call_transcripts t left join public.customers cu on cu.id = t.customer_id
   order by t.received_at desc limit 200`;

await c.connect();
const before = await realPrint();
let applied = false;
try {
  await c.query("begin");
  applied = (await q(`select to_regclass('public.quo_sync_status') is not null as x`))[0].x;
  if (applied) console.log("-- migration already applied: probing the live definitions");
  else await c.query(fs.readFileSync(MIGRATION, "utf8"));

  // ---- shape --------------------------------------------------------------
  const rows = await status();
  ok("exactly one row, id 1", rows.length === 1 && rows[0].id === 1, rows.length);
  if (!applied)
    ok("starts empty", rows[0].last_webhook_at === null && rows[0].last_backfill_at === null && rows[0].last_backfill_ok === null && rows[0].last_backfill_error === null);
  const rls = (await q(`select relrowsecurity as r from pg_class where oid = 'public.quo_sync_status'::regclass`))[0].r;
  ok("row level security on", rls === true);

  // ---- grants -------------------------------------------------------------
  const priv = (await q(`select
      has_table_privilege('anon', 'public.quo_sync_status', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as anon_any,
      has_table_privilege('authenticated', 'public.quo_sync_status', 'SELECT') as auth_sel,
      has_table_privilege('authenticated', 'public.quo_sync_status', 'INSERT,UPDATE,DELETE,TRUNCATE') as auth_write,
      has_table_privilege('service_role', 'public.quo_sync_status', 'SELECT') as svc_sel,
      has_table_privilege('service_role', 'public.quo_sync_status', 'UPDATE') as svc_upd,
      has_table_privilege('service_role', 'public.quo_sync_status', 'INSERT,DELETE,TRUNCATE') as svc_ins_del`))[0];
  ok("table grants: anon none, authenticated select only, service_role select+update only", JSON.stringify(priv) ===
    JSON.stringify({ anon_any: false, auth_sel: true, auth_write: false, svc_sel: true, svc_upd: true, svc_ins_del: false }), priv);

  const fns = await q(`select p.proname as fn, p.prosecdef as definer,
         has_function_privilege('anon', p.oid, 'execute') as anon_x,
         has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
         has_function_privilege('service_role', p.oid, 'execute') as svc_x
    from pg_proc p where p.pronamespace = 'public'::regnamespace
     and p.proname in ('record_quo_webhook_heard', 'record_quo_backfill_run') order by 1`);
  ok("two functions, both INVOKER, service_role only", fns.length === 2 && fns.every((f) => !f.definer && !f.anon_x && !f.auth_x && f.svc_x), fns);

  // ---- who can read -------------------------------------------------------
  const staff = (await q(`select id from public.profiles where role in ('owner','staff') and removed_at is null and not is_protected order by created_at limit 1`))[0]?.id;
  const customer = (await q(`select id from public.profiles where role = 'customer' order by created_at limit 1`))[0]?.id;
  ok("found a staff and a customer profile to act as", !!staff && !!customer, { staff: String(staff).slice(0, 8), customer: String(customer).slice(0, 8) });

  const staffRead = await authed(staff, () => attempt(() => q(`select id from public.quo_sync_status`)));
  ok("staff session reads the row", staffRead.ok && staffRead.value.length === 1);
  const custRead = await authed(customer, () => attempt(() => q(`select id from public.quo_sync_status`)));
  ok("customer session reads no rows", custRead.ok && custRead.value.length === 0);
  ok("anon is refused", refused(await anon(() => attempt(() => q(`select id from public.quo_sync_status`)))));

  // ---- who can write ------------------------------------------------------
  for (const [who, run] of [["staff", (fn) => authed(staff, fn)], ["customer", (fn) => authed(customer, fn)], ["anon", anon]]) {
    ok(`${who}: update refused`, refused(await run(() => attempt(() => q(`update public.quo_sync_status set last_webhook_at = now()`)))));
    ok(`${who}: record_quo_webhook_heard refused`, refused(await run(() => attempt(() => q(`select public.record_quo_webhook_heard()`)))));
    ok(`${who}: record_quo_backfill_run refused`, refused(await run(() => attempt(() => q(`select public.record_quo_backfill_run(true, null)`)))));
  }
  ok("service_role: insert refused", refused(await svc(() => attempt(() => q(`insert into public.quo_sync_status (id) values (1)`)))));
  ok("service_role: delete refused", refused(await svc(() => attempt(() => q(`delete from public.quo_sync_status`)))));

  // ---- the webhook writer -------------------------------------------------
  await undone(async () => {
    await q(`update public.quo_sync_status set last_webhook_at = null`);
    const r = await svc(() => attempt(() => q(`select public.record_quo_webhook_heard()`)));
    const [row] = await status();
    const now = (await q(`select now() as t`))[0].t;
    ok("service_role: webhook heard sets last_webhook_at = now()", r.ok && row.last_webhook_at?.getTime() === now.getTime());
    await q(`update public.quo_sync_status set last_webhook_at = now() + interval '1 hour'`);
    const later = (await status())[0].last_webhook_at.getTime();
    await svc(() => attempt(() => q(`select public.record_quo_webhook_heard()`)));
    ok("webhook heard never moves the time backwards", (await status())[0].last_webhook_at.getTime() === later);
    ok("webhook heard leaves the backfill columns alone", (await status())[0].last_backfill_at?.getTime() === rows[0].last_backfill_at?.getTime());
  });

  // ---- the backfill writer ------------------------------------------------
  const run = async (okArg, err) => {
    const r = await svc(() => attempt(() => q(`select public.record_quo_backfill_run($1, $2)`, [okArg, err])));
    const [row] = await status();
    return { called: r.ok, at: !!row.last_backfill_at, ok: row.last_backfill_ok, error: row.last_backfill_error };
  };
  await undone(async () => {
    const cases = [
      [[true, null], { called: true, at: true, ok: true, error: null }],
      [[true, "quo_http_500"], { called: true, at: true, ok: true, error: null }],
      [[false, "quo_http_500"], { called: true, at: true, ok: false, error: "quo_http_500" }],
      [[false, "not_configured"], { called: true, at: true, ok: false, error: "not_configured" }],
      [[false, "Bad code!"], { called: true, at: true, ok: false, error: "unknown" }],
      [[false, "x".repeat(65)], { called: true, at: true, ok: false, error: "unknown" }],
      [[false, null], { called: true, at: true, ok: false, error: "unknown" }],
      [[null, null], { called: true, at: true, ok: false, error: "unknown" }],
    ];
    for (const [[a, b], want] of cases) {
      const got = await run(a, b);
      ok(`backfill run (${a}, ${b === null ? "null" : JSON.stringify(b.slice(0, 20))}) stored as ok=${want.ok} error=${want.error}`, JSON.stringify(got) === JSON.stringify(want), got);
    }
    const okAgain = await run(true, null);
    ok("a good run after a failed one clears the error", okAgain.ok === true && okAgain.error === null);
  });

  // ---- the table refuses bad shapes (even for the owner) -------------------
  for (const [label, sql] of [
    ["a second row", `insert into public.quo_sync_status (id) values (2)`],
    ["ok with an error code", `update public.quo_sync_status set last_backfill_at = now(), last_backfill_ok = true, last_backfill_error = 'x'`],
    ["failed with no error code", `update public.quo_sync_status set last_backfill_at = now(), last_backfill_ok = false, last_backfill_error = null`],
    ["ok with no run time", `update public.quo_sync_status set last_backfill_at = null, last_backfill_ok = true, last_backfill_error = null`],
    ["an error code with odd characters", `update public.quo_sync_status set last_backfill_at = now(), last_backfill_ok = false, last_backfill_error = 'Bad!'`],
  ]) {
    const r = await attempt(() => q(sql));
    ok(`refused: ${label}`, !r.ok && (r.code === "23514" || r.code === "23505"), r.code);
  }

  // ---- production's current reads still work ------------------------------
  const read = await authed(staff, () => attempt(() => q(CALL_LOG_READ)));
  const inTx = await realPrint();
  ok("staff: /call-log's current select still works and sees every row", read.ok && read.value.length === Math.min(inTx.n, 200), { ok: read.ok, rows: read.value?.length, real: inTx.n });
  const ingestPriv = (await q(`select has_function_privilege('service_role', 'public.ingest_quo_call_event(text,text,jsonb,text)', 'execute') as s,
      has_function_privilege('authenticated', 'public.ingest_quo_call_event(text,text,jsonb,text)', 'execute') as a`))[0];
  ok("ingest_quo_call_event grants unchanged (service_role yes, authenticated no)", ingestPriv.s === true && ingestPriv.a === false, ingestPriv);
  ok("real call rows unchanged inside the transaction", inTx.n === before.n && inTx.fp === before.fp, { before: before.n, now: inTx.n });
} catch (e) {
  failures++;
  console.log(`FAIL  probe stopped: ${e.code ?? ""} ${e.message.split("\n")[0]}`);
} finally {
  await c.query("rollback").catch(() => {});
}

console.log("-- after rollback");
const afterAll = await realPrint();
ok("real call rows identical after rollback", afterAll.n === before.n && afterAll.fp === before.fp, { before: before.n, after: afterAll.n });
const present = (await q(`select to_regclass('public.quo_sync_status') is not null as x`))[0].x;
ok(applied ? "table still present (it was applied before)" : "nothing left behind: table absent", present === applied);
await c.end();
console.log(`\n${failures === 0 ? "ALL PASSED" : `${failures} FAILED`}`);
process.exit(failures ? 1 : 0);
