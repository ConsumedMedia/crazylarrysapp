// Rolled-back probe for supabase/migrations/20261210000000_booking_moves.sql.
//
//   node --use-system-ca scripts/probe-booking-moves.mjs     (repo root; reads DATABASE_URL from .env.local)
//
// Everything runs in ONE transaction that is always rolled back (finally): the
// migration itself and every throwaway fixture (accounts, drivers, customers,
// units, bookings, jobs, blocks, change requests, a pay link). Real rows are
// only READ. Every call runs as role authenticated (or anon / service_role)
// with real claims. Nothing here can send a text or an email: no app code
// runs, and the migration itself sends nothing.
// Prints dates and short ids, never names, emails or phone numbers.
//
// Safe to re-run after the migration is applied: it then skips applying it and
// probes the live definition.
// PROBE_MIGRATION overrides the file (mutation runs only: point it at a deliberately broken copy).
import fs from "node:fs";
import crypto from "node:crypto";
import pg from "pg";

const MIGRATION = process.env.PROBE_MIGRATION || "supabase/migrations/20261210000000_booking_moves.sql";
const VERSION = "20261210000000";
const SIG_MOVE = "public.staff_move_booking(uuid,date,date,text,boolean,uuid,uuid,text)";
const SIG_AVAIL = "public.booking_move_availability(uuid,date,date)";
const SIG_HELP = "public._size_availability_excluding(dumpster_size,date,date,integer,uuid)";
const SIG_SIZE = "public.size_availability(dumpster_size,date,date,integer)";
const SIG_CORE = "public._create_booking_core(dumpster_size,date,text,text,integer,text,text,text,text,text,uuid,boolean,uuid,text,uuid,uuid)";
const SIZE_AVAIL_MD5 = "cdc1125bcbaf286e2e5d3c59848872bb"; // md5(prosrc) of the live size_availability (yard_today floor), read 2026-12-10
// SQL text without comments, whitespace collapsed: the helper must be the live body plus one line.
const norm = (s) => (s ?? "").replace(/--[^\n]*/g, "").replace(/\s+/g, " ").trim();
const EXCLUDE_LINE = " and b.id is distinct from p_exclude_booking";
const ACL = "{postgres=X/postgres,authenticated=X/postgres}";
const DRIVER_MSG = "A driver is assigned to this job. Unassign it in Dispatch first.";
const SIZE = "10yd";
const TAG = crypto.randomUUID().slice(0, 8);
const FIXTURE_LIKE = "booking-moves-probe-%";
const mail = (who) => `booking-moves-probe-${TAG}-${who}@example.com`;
const short = (id) => (id == null ? null : String(id).slice(0, 8));
const POLICY_TABLES = ["bookings", "jobs", "booking_change_requests", "pay_links", "dumpsters", "customers", "status_log"];
const COUNTED_TABLES = ["profiles", "drivers", "customers", "dumpsters", "bookings", "jobs", "status_log", "booking_change_requests", "pay_links", "calendar_blocks"];

// Dates stay yyyy-mm-dd strings (no local-time Date conversion).
pg.types.setTypeParser(1082, (v) => v);

const url = fs.readFileSync(".env.local", "utf8").match(/^DATABASE_URL=(.*)$/m)[1].trim().replace(/^["']|["']$/g, "");
const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
const q = async (sql, params) => (await c.query(sql, params)).rows;
let failures = 0;
const ok = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`);
  if (!cond) failures++;
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const addDays = (ymd, n) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

let spSeq = 0;
async function attempt(fn) {
  const sp = `probe_attempt_${++spSeq}`;
  await c.query(`savepoint ${sp}`);
  try {
    const value = await fn();
    await c.query(`release savepoint ${sp}`);
    return { ok: true, value };
  } catch (e) {
    await c.query(`rollback to savepoint ${sp}`);
    await c.query(`release savepoint ${sp}`);
    return { ok: false, code: e.code, hint: e.hint, message: e.message };
  }
}
/** Runs fn as `role` with the given JWT subject (null = no subject). */
async function as(role, sub, fn) {
  await c.query(`set local role ${role}`);
  const claims = sub ? { sub, role, aud: "authenticated" } : { role };
  await q(`select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`, [JSON.stringify(claims), sub ?? ""]);
  const value = await fn();
  await c.query("reset role");
  await q(`select set_config('request.jwt.claims', '', true), set_config('request.jwt.claim.sub', '', true)`);
  return value;
}

const fnRow = async (sig) =>
  (
    await q(
      `select p.prosrc as src, md5(p.prosrc) as md5, p.proacl::text as acl, p.prosecdef as definer, p.proconfig::text as config,
              pg_get_userbyid(p.proowner) as owner, p.provolatile as volatility, l.lanname as lang,
              has_function_privilege('anon', p.oid, 'execute') as anon_x,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
              has_function_privilege('service_role', p.oid, 'execute') as svc_x,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public_x
         from pg_proc p join pg_language l on l.oid = p.prolang where p.oid = to_regprocedure($1)`,
      [sig],
    )
  )[0] ?? null;

const REAL_MD5 = `
  select (select md5(coalesce(string_agg(id::text || delivery_date || coalesce(pickup_date::text, '') || status || coalesce(dumpster_id::text, '') || total || payment_status, ',' order by id), '')) from public.bookings) as bookings,
         (select md5(coalesce(string_agg(id::text || scheduled_date || status || coalesce(driver_id::text, '') || coalesce(route_order::text, ''), ',' order by id), '')) from public.jobs) as jobs,
         (select md5(coalesce(string_agg(id::text || status, ',' order by id), '')) from public.dumpsters) as dumpsters,
         (select md5(coalesce(string_agg(id::text || status || coalesce(staff_response, ''), ',' order by id), '')) from public.booking_change_requests) as requests,
         (select md5(coalesce(string_agg(id::text || status, ',' order by id), '')) from public.pay_links) as pay_links`;

async function snapshot() {
  await c.query("begin transaction read only");
  try {
    const counts = {};
    for (const t of COUNTED_TABLES) counts[t] = (await q(`select count(*)::int as n from public.${t}`))[0].n;
    counts.authUsers = (await q(`select count(*)::int as n from auth.users`))[0].n;
    return {
      counts,
      real: (await q(REAL_MD5))[0],
      policies: (
        await q(
          `select md5(string_agg(tablename || '|' || policyname || '|' || cmd || '|' || roles::text || '|' || coalesce(qual, '') || '|' || coalesce(with_check, ''), E'\n' order by tablename, policyname)) as m,
                  count(*)::int as n
             from pg_policies where schemaname = 'public' and tablename = any($1)`,
          [POLICY_TABLES],
        )
      )[0],
      triggers: (await q(`select md5(string_agg(tgrelid::regclass::text || ':' || pg_get_triggerdef(oid), E'\n' order by tgrelid::regclass::text, tgname)) as m from pg_trigger where not tgisinternal and tgrelid in ('public.bookings'::regclass, 'public.jobs'::regclass, 'public.pay_links'::regclass, 'public.booking_change_requests'::regclass)`))[0].m,
      sizeAvail: await fnRow(SIG_SIZE),
      core: await fnRow(SIG_CORE),
      move: await fnRow(SIG_MOVE),
      table: (await q(`select to_regclass('public.booking_moves')::text as t`))[0].t,
      enumHas: (await q(`select exists (select 1 from pg_enum where enumtypid = 'public.notification_type'::regtype and enumlabel = 'booking_moved') as x`))[0].x,
      fixtures: (await q(`select count(*)::int as n from auth.users where email like $1`, [FIXTURE_LIKE]))[0].n,
      migrations: (await q(`select count(*)::int as n from supabase_migrations.schema_migrations`))[0].n,
      applied: (await q(`select count(*)::int as n from supabase_migrations.schema_migrations where version = $1`, [VERSION]))[0].n === 1,
    };
  } finally {
    await c.query("rollback");
  }
}

await c.connect();
const before = await snapshot();
const applied = !!before.move;
ok("migration history agrees with the catalog", applied === before.applied, { fn: applied, recorded: before.applied });
ok("size_availability is the live yard_today version (md5 pinned)", before.sizeAvail?.md5 === SIZE_AVAIL_MD5, before.sizeAvail?.md5);
ok("the live _create_booking_core is the 16-argument one", !!before.core);
try {
  await c.query("begin");
  await c.query("set local lock_timeout = '5s'");
  if (applied) console.log("-- migration already applied: probing the live definition");
  else {
    console.log("-- apply the migration inside this transaction");
    await c.query(fs.readFileSync(MIGRATION, "utf8"));
  }

  // ------------------------------------------------------------------ catalog
  console.log("-- catalog");
  const move = await fnRow(SIG_MOVE);
  const avail = await fnRow(SIG_AVAIL);
  const help = await fnRow(SIG_HELP);
  for (const [name, f, vol] of [["staff_move_booking", move, "v"], ["booking_move_availability", avail, "s"]]) {
    ok(`${name}: exists`, !!f);
    ok(`${name}: SECURITY DEFINER, plpgsql, ${vol === "v" ? "VOLATILE" : "STABLE"}, search_path=public, owner postgres`, !!f && f.definer && f.lang === "plpgsql" && f.volatility === vol && f.config === "{search_path=public}" && f.owner === "postgres", f && [f.definer, f.lang, f.volatility, f.config, f.owner]);
    ok(`${name}: ACL exactly ${ACL}`, f?.acl === ACL, f?.acl);
    ok(`${name}: EXECUTE for authenticated only (not anon, service_role, PUBLIC)`, !!f && f.auth_x && !f.anon_x && !f.svc_x && !f.public_x, f && { auth: f.auth_x, anon: f.anon_x, svc: f.svc_x, public: f.public_x });
    ok(`${name}: refuses anyone who is not staff (auth.uid() is null or not is_staff())`, /if auth\.uid\(\) is null or not public\.is_staff\(\) then|if v_uid is null or not public\.is_staff\(\) then/.test(f?.src ?? ""));
  }
  ok("_size_availability_excluding: exists, INVOKER, sql, STABLE, search_path=public", !!help && !help.definer && help.lang === "sql" && help.volatility === "s" && help.config === "{search_path=public}", help && [help.definer, help.lang, help.volatility, help.config]);
  ok("_size_availability_excluding: no API role may execute it", !!help && !help.auth_x && !help.anon_x && !help.svc_x && !help.public_x, help && { auth: help.auth_x, anon: help.anon_x, svc: help.svc_x, public: help.public_x });
  ok("_size_availability_excluding is the live size_availability body plus exactly the one exclusion line", !!help && norm(help.src).split(EXCLUDE_LINE).length === 2 && norm(help.src).replace(EXCLUDE_LINE, "") === norm(before.sizeAvail?.src));
  ok("staff_move_booking takes the per-size booking lock", /pg_advisory_xact_lock\(hashtext\('cl_booking:' \|\| v_size::text\)\)/.test(move?.src ?? ""));
  ok("no function here matches a driver by auth.uid() (the d.active rule does not apply)", ![move, avail, help].some((f) => /profile_id = auth\.uid\(\)/.test(f?.src ?? "")));
  const sizeNow = await fnRow(SIG_SIZE);
  ok("size_availability unchanged (md5, ACL)", sizeNow?.md5 === before.sizeAvail?.md5 && sizeNow?.acl === before.sizeAvail?.acl, sizeNow?.md5);
  const coreNow = await fnRow(SIG_CORE);
  ok("_create_booking_core unchanged (md5, ACL)", coreNow?.md5 === before.core?.md5 && coreNow?.acl === before.core?.acl);
  ok("notification_type has 'booking_moved'", (await q(`select exists (select 1 from pg_enum where enumtypid = 'public.notification_type'::regtype and enumlabel = 'booking_moved') as x`))[0].x);

  const [tbl] = await q(
    `select c.relrowsecurity as rls,
            has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as anon_any,
            has_table_privilege('service_role', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as svc_any,
            has_table_privilege('authenticated', c.oid, 'SELECT') as a_select,
            has_table_privilege('authenticated', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as a_write,
            c.relacl::text as acl,
            (select string_agg(policyname || ' ' || cmd || ' ' || roles::text || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, ''), '; ' order by policyname)
               from pg_policies where schemaname = 'public' and tablename = 'booking_moves') as policies
       from pg_class c where c.oid = to_regclass('public.booking_moves')`,
  );
  ok("booking_moves: RLS on", tbl?.rls === true);
  ok("booking_moves: SELECT for authenticated, nothing else for any API role", !!tbl && tbl.a_select && !tbl.a_write && !tbl.anon_any && !tbl.svc_any, tbl && { acl: tbl.acl });
  ok("booking_moves: one policy, staff read", tbl?.policies === "booking_moves: staff read SELECT {authenticated} is_staff() ", tbl?.policies);
  const cons = (await q(`select conname from pg_constraint where conrelid = to_regclass('public.booking_moves') and contype in ('c', 'u', 'f') order by 1`)).map((r) => r.conname);
  ok("booking_moves: reason, date-changed, length-kept checks, unique request key, five foreign keys", same(cons, [
    "booking_moves_booking_id_fkey", "booking_moves_change_request_id_fkey", "booking_moves_cleared_driver_id_fkey",
    "booking_moves_date_changed_check", "booking_moves_length_kept_check", "booking_moves_moved_by_fkey",
    "booking_moves_reason_check", "booking_moves_released_dumpster_id_fkey", "booking_moves_request_key_key",
  ]), cons);
  const pol = (await q(`select md5(string_agg(tablename || '|' || policyname || '|' || cmd || '|' || roles::text || '|' || coalesce(qual, '') || '|' || coalesce(with_check, ''), E'\n' order by tablename, policyname)) as m, count(*)::int as n from pg_policies where schemaname = 'public' and tablename = any($1)`, [POLICY_TABLES]))[0];
  ok("RLS policies on bookings, jobs, change requests, pay links, dumpsters, customers, status_log unchanged", same(pol, before.policies), pol);
  const trg = (await q(`select md5(string_agg(tgrelid::regclass::text || ':' || pg_get_triggerdef(oid), E'\n' order by tgrelid::regclass::text, tgname)) as m from pg_trigger where not tgisinternal and tgrelid in ('public.bookings'::regclass, 'public.jobs'::regclass, 'public.pay_links'::regclass, 'public.booking_change_requests'::regclass)`))[0].m;
  ok("triggers on bookings, jobs, pay_links, change requests unchanged", trg === before.triggers);

  // ------------------------------------------------------------------ helper = live size_availability
  const [{ t: T }] = await q(`select public.yard_today()::text as t`);
  console.log(`-- yard today ${T}; fixtures use ${SIZE} between ${addDays(T, -1)} and ${addDays(T, 187)}`);
  console.log("-- the helper equals the live size_availability when nothing is left out");
  for (const sz of ["10yd", "15yd", "20yd"]) {
    for (const days of [5, 7]) {
      const live = await q(`select * from public.size_availability($1, $2::date, $3::date, $4)`, [sz, addDays(T, -2), addDays(T, 59), days]);
      const mine = await q(`select * from public._size_availability_excluding($1, $2::date, $3::date, $4, null)`, [sz, addDays(T, -2), addDays(T, 59), days]);
      ok(`${sz}, ${days} days, ${live.length} days from ${addDays(T, -2)}: identical rows`, live.length === 62 && same(live, mine));
    }
  }

  // ------------------------------------------------------------------ fixtures
  console.log("-- throwaway fixtures: staff S, owner O, plain driver D (active, truck not needed), inactive driver X, customer U");
  async function account(who, role) {
    const [{ id }] = await q(
      `insert into auth.users (id, aud, role, email, email_confirmed_at) values (gen_random_uuid(), 'authenticated', 'authenticated', $1, now()) returning id::text`,
      [mail(who)],
    );
    await q(`delete from public.profiles where id = $1`, [id]);
    await q(`insert into public.profiles (id, role, full_name, hidden_from_users) values ($1, $2::public.user_role, $3, true)`, [id, role, `Moves probe ${who}`]);
    return id;
  }
  const S = await account("s", "staff");
  const O = await account("o", "owner");
  const D = await account("d", "driver");
  const X = await account("x", "driver");
  const U = await account("u", "customer");
  const dD = (await q(`insert into public.drivers (profile_id, full_name, active) values ($1, 'Moves probe driver d', true) returning id::text`, [D]))[0].id;
  await q(`insert into public.drivers (profile_id, full_name, active) values ($1, 'Moves probe driver x', false)`, [X]);
  const custU = (await q(`insert into public.customers (profile_id, full_name) values ($1, 'Moves probe customer u') returning id::text`, [U]))[0].id;

  let seq = 0;
  /** A fixture booking with its delivery job. */
  async function mk({ d, days = 7, status = "confirmed", driver = null, jobStatus, route = null, unit = null, noJob = false, extraJobs = [], customer = null }) {
    const n = ++seq;
    const cust = customer ?? (await q(`insert into public.customers (full_name) values ($1) returning id::text`, [`moves-probe-${TAG}-${n}`]))[0].id;
    const dumpster = unit ? (await q(`insert into public.dumpsters (unit_number, size, status) values ($1, $2, $3::public.dumpster_status) returning id::text`, [`mvprobe-${TAG}-${n}`, SIZE, unit]))[0].id : null;
    const delivery = addDays(T, d);
    const [{ id }] = await q(
      `insert into public.bookings (customer_id, dumpster_id, size_requested, delivery_address, delivery_date, pickup_date, status, source, payment_status, subtotal, tax, total)
       values ($1, $2, $3, $4, $5::date, $5::date + $6::int, $7::public.booking_status, 'staff', 'paid', 100, 7.25, 107.25) returning id::text`,
      [cust, dumpster, SIZE, `${n} Moves Probe Rd`, delivery, days, status],
    );
    let job = null;
    if (!noJob) {
      const js = jobStatus ?? (driver ? "assigned" : "unassigned");
      job = (await q(`insert into public.jobs (booking_id, type, driver_id, scheduled_date, status, route_order) values ($1, 'delivery', $2, $3, $4::public.job_status, $5) returning id::text`, [id, driver, delivery, js, route]))[0].id;
    }
    const extra = [];
    for (const e of extraJobs) {
      extra.push((await q(`insert into public.jobs (booking_id, type, driver_id, scheduled_date, status, route_order) values ($1, $2::public.job_type, $3, $4, $5::public.job_status, $6) returning id::text`, [id, e.type, e.driver ?? null, addDays(T, e.d), e.status, e.route ?? null]))[0].id);
    }
    return { id, job, extra, dumpster, delivery, pickup: addDays(T, d + days), days };
  }
  const bookingRow = async (id) => (await q(`select delivery_date, pickup_date, status, dumpster_id::text, total::text, subtotal::text, tax::text, payment_status from public.bookings where id = $1`, [id]))[0];
  const jobRow = async (id) => (await q(`select scheduled_date, status, driver_id::text, route_order from public.jobs where id = $1`, [id]))[0];
  const movesOf = async (id) => q(`select * from public.booking_moves where booking_id = $1 order by moved_at`, [id]);

  const callMove = (role, sub, a) =>
    attempt(() =>
      as(role, sub, async () =>
        (await q(`select public.staff_move_booking($1::uuid, $2::date, $3::date, $4, $5, $6::uuid, $7::uuid, $8) as r`, [
          a.id, a.to, a.expected, "reason" in a ? a.reason : "Customer asked", a.notify ?? true, a.key ?? crypto.randomUUID(), a.request ?? null, a.response ?? null,
        ]))[0].r,
      ),
    );
  const mv = (b, to, extra = {}) => callMove("authenticated", extra.as ?? S, { id: b.id, to: typeof to === "number" ? addDays(T, to) : to, expected: extra.expected ?? b.delivery, ...extra });
  const callAvail = (role, sub, id, from, to) =>
    attempt(() => as(role, sub, () => q(`select * from public.booking_move_availability($1::uuid, $2::date, $3::date)`, [id, from, to])));
  const refusedWith = (r, hint, re) => !r.ok && r.code === "P0001" && r.hint === hint && (!re || re.test(r.message));
  const denied = (r) => !r.ok && r.code === "42501";
  /** Free units for a new window starting `day`, leaving `exclude` out. */
  const free = async (day, days, exclude = null) => {
    const [r] = await q(`select total - committed as f, blocked from public._size_availability_excluding($1, $2::date, $2::date, $3, $4::uuid)`, [SIZE, day, days, exclude]);
    return r;
  };
  /** Fills a window with throwaway bookings (no unit) until no unit is free. */
  async function fill(dayOffset, days) {
    const { f } = await free(addDays(T, dayOffset), days);
    for (let i = 0; i < f; i++) await mk({ d: dayOffset, days, noJob: true });
    return f;
  }

  // ------------------------------------------------------------------ happy path
  console.log("-- happy path: 7-day booking, driver D on the delivery job (stop 3), unit reserved");
  const H = await mk({ d: 10, days: 7, driver: dD, route: 3, unit: "reserved" });
  const hBefore = await bookingRow(H.id);
  const hKey = crypto.randomUUID();
  const h = await mv(H, 19, { key: hKey, reason: "  Customer asked for later  ", notify: true });
  ok("staff S may move it", h.ok, h.message);
  if (h.ok) {
    const r = h.value;
    ok("result: old and new dates, pickup = new + 7, rental_days 7, not a replay", r.old_delivery_date === H.delivery && r.old_pickup_date === H.pickup && r.new_delivery_date === addDays(T, 19) && r.new_pickup_date === addDays(T, 26) && r.rental_days === 7 && r.replayed === false, r);
    ok("result: driver D removed, unit released, no change request, notify true, no live pay link", r.cleared_driver_id === dD && r.released_dumpster_id === H.dumpster && r.change_request_id === null && r.notify_customer === true && r.live_pay_link === false);
    const b = await bookingRow(H.id);
    ok("booking: new delivery and pickup, still confirmed, unit cleared", b.delivery_date === addDays(T, 19) && b.pickup_date === addDays(T, 26) && b.status === "confirmed" && b.dumpster_id === null, b);
    ok("booking: price, tax, total and payment status untouched", b.total === hBefore.total && b.subtotal === hBefore.subtotal && b.tax === hBefore.tax && b.payment_status === hBefore.payment_status, b);
    const jr = await jobRow(H.job);
    ok("delivery job: new date, unassigned, no driver, no route order", jr.scheduled_date === addDays(T, 19) && jr.status === "unassigned" && jr.driver_id === null && jr.route_order === null, jr);
    const unitNow = (await q(`select status from public.dumpsters where id = $1`, [H.dumpster]))[0].status;
    ok("unit back to available", unitNow === "available", unitNow);
    const logs = await q(`select entity_type, old_status, new_status, changed_by::text, note from public.status_log where entity_id = any($1::uuid[]) order by changed_at, entity_type`, [[H.job, H.dumpster]]);
    ok("status_log: job assigned -> unassigned by S with a 'booking moved ... (driver removed)' note", logs.some((l) => l.entity_type === "job" && l.old_status === "assigned" && l.new_status === "unassigned" && l.changed_by === S && l.note === `booking moved: ${H.delivery} -> ${addDays(T, 19)} (driver removed)`), logs);
    ok("status_log: unit reserved -> available by S", logs.some((l) => l.entity_type === "dumpster" && l.old_status === "reserved" && l.new_status === "available" && l.changed_by === S));
    const m = await movesOf(H.id);
    ok("booking_moves: one row with who, old/new dates, trimmed reason, notify, cleared driver and unit", m.length === 1 && m[0].moved_by === S && m[0].request_key === hKey && m[0].reason === "Customer asked for later" && m[0].old_delivery_date === H.delivery && m[0].new_pickup_date === addDays(T, 26) && m[0].notify_customer === true && m[0].cleared_driver_id === dD && m[0].released_dumpster_id === H.dumpster && m[0].id === r.move_id, m[0] && { ...m[0], reason: m[0].reason });

    console.log("-- the same request again (double click)");
    const again = await mv(H, 19, { key: hKey, expected: H.delivery });
    ok("same key: returns the first move as a replay, same move id", again.ok && again.value.replayed === true && again.value.move_id === r.move_id && again.value.new_delivery_date === addDays(T, 19), again.ok ? again.value : again.message);
    ok("same key: no second audit row, booking unchanged", (await movesOf(H.id)).length === 1 && same(await bookingRow(H.id), b));
    const reused = await mv(H, 21, { key: hKey, expected: addDays(T, 19) });
    ok("same key, different date: refused (request_key_reused)", refusedWith(reused, "request_key_reused"), reused.hint ?? "allowed");
    const stale = await mv(H, 21, { expected: H.delivery });
    ok("a second staff member who still sees the old date: refused (booking_changed), nothing changed", refusedWith(stale, "booking_changed", /just changed by someone else/) && same(await bookingRow(H.id), b), stale.hint ?? "allowed");
  }

  console.log("-- 5-day booking keeps 5 days; owner O may move");
  const F5 = await mk({ d: 11, days: 5 });
  const f5 = await mv(F5, 28, { as: O, notify: false });
  ok("owner O moves a 5-day booking: pickup = new + 5, notify false recorded", f5.ok && f5.value.new_pickup_date === addDays(T, 33) && f5.value.rental_days === 5 && f5.value.notify_customer === false && f5.value.cleared_driver_id === null && f5.value.released_dumpster_id === null, f5.ok ? f5.value : f5.message);
  ok("5-day booking row: pickup = new + 5", (await bookingRow(F5.id)).pickup_date === addDays(T, 33));
  const back = await mv(F5, 11, { expected: addDays(T, 28) });
  ok("moving it back earlier is allowed too", back.ok && back.value.new_delivery_date === addDays(T, 11) && back.value.new_pickup_date === addDays(T, 16), back.message);
  ok("two moves, two audit rows", (await movesOf(F5.id)).length === 2);

  // ------------------------------------------------------------------ today / past, driver rule
  console.log("-- delivery today or earlier: allowed only without a driver");
  const todayNoDriver = await mk({ d: 0 });
  const r1 = await mv(todayNoDriver, 37);
  ok("delivery today, no driver: moved", r1.ok, r1.message);
  const todayDriver = await mk({ d: 0, driver: dD, route: 1 });
  const r2 = await mv(todayDriver, 37);
  ok(`delivery today, driver assigned: refused with "${DRIVER_MSG}"`, refusedWith(r2, "driver_assigned") && r2.message === DRIVER_MSG, r2.message ?? "allowed");
  ok("  ...and nothing changed (booking and job)", (await bookingRow(todayDriver.id)).delivery_date === todayDriver.delivery && (await jobRow(todayDriver.job)).driver_id === dD);
  const pastDriver = await mk({ d: -1, driver: dD });
  const r3 = await mv(pastDriver, 37);
  ok("delivery yesterday, driver assigned: refused (driver_assigned)", refusedWith(r3, "driver_assigned") && r3.message === DRIVER_MSG, r3.message ?? "allowed");
  const pastNoDriver = await mk({ d: -1 });
  const r3b = await mv(pastNoDriver, 39);
  ok("delivery yesterday, no driver: moved", r3b.ok, r3b.message);
  const assignedNoDriverId = await mk({ d: 0, jobStatus: "assigned" });
  const r3c = await mv(assignedNoDriverId, 39);
  ok("delivery today, job marked assigned (driver row gone): refused (driver_assigned)", refusedWith(r3c, "driver_assigned"), r3c.hint ?? "allowed");
  const tomorrowDriver = await mk({ d: 1, driver: dD, route: 2 });
  const r4 = await mv(tomorrowDriver, 46);
  ok("delivery tomorrow, driver assigned: moved, driver removed", r4.ok && r4.value.cleared_driver_id === dD, r4.message);

  // ------------------------------------------------------------------ new-date limits
  console.log("-- new date: tomorrow .. today + 180 (yard day), order cutoff not applied");
  const L = await mk({ d: 13 });
  ok("new date today: refused (past_date)", refusedWith(await mv(L, 0), "past_date", /tomorrow or later/));
  ok("new date yesterday: refused (past_date)", refusedWith(await mv(L, -1), "past_date"));
  ok("new date today + 181: refused (too_far)", refusedWith(await mv(L, 181), "too_far", /180 days/));
  const far = await mv(L, 180);
  ok("new date today + 180: moved", far.ok && far.value.new_delivery_date === addDays(T, 180), far.message);
  ok("same date: refused (same_date)", refusedWith(await mv(L, 180, { expected: addDays(T, 180) }), "same_date"));
  const L2 = await mk({ d: 14 });
  await q(`insert into public.cl_booking_settings (id, cutoff_enabled, cutoff_time) values (true, true, '03:00') on conflict (id) do update set cutoff_enabled = true, cutoff_time = '03:00'`);
  const tmr = await mv(L2, 1);
  ok("new date tomorrow with the order cutoff ON at 03:00: moved (staff ignore the cutoff)", tmr.ok && tmr.value.new_delivery_date === addDays(T, 1), tmr.message);

  // ------------------------------------------------------------------ status and jobs
  console.log("-- only confirmed, undelivered bookings");
  for (const st of ["delivered", "active", "pickup_scheduled", "overdue", "returned", "cancelled"]) {
    const b = await mk({ d: 15, status: st, jobStatus: st === "cancelled" ? "cancelled" : "completed" });
    const r = await mv(b, 60);
    ok(`status ${st}: refused (not_movable), dates unchanged`, refusedWith(r, "not_movable", /Only a confirmed booking/) && (await bookingRow(b.id)).delivery_date === b.delivery, r.hint ?? "allowed");
  }
  const delivered = await mk({ d: 15, jobStatus: "completed" });
  ok("confirmed but delivery job completed: refused (delivered)", refusedWith(await mv(delivered, 60), "delivered"));
  const noJob = await mk({ d: 15, noJob: true });
  ok("no delivery job: refused (jobs_unexpected)", refusedWith(await mv(noJob, 60), "jobs_unexpected"));
  const twoJobs = await mk({ d: 15, extraJobs: [{ type: "delivery", d: 15, status: "unassigned" }] });
  ok("two open delivery jobs: refused (jobs_unexpected)", refusedWith(await mv(twoJobs, 60), "jobs_unexpected"));
  const cancelledJob = await mk({ d: 15, jobStatus: "cancelled" });
  ok("only a cancelled delivery job: refused (jobs_unexpected)", refusedWith(await mv(cancelledJob, 60), "jobs_unexpected"));
  const deployed = await mk({ d: 16, unit: "deployed" });
  const rd = await mv(deployed, 60);
  ok("unit deployed on an undelivered booking: refused (not_movable), unit untouched", refusedWith(rd, "not_movable", /out on a job/) && (await q(`select status from public.dumpsters where id = $1`, [deployed.dumpster]))[0].status === "deployed", rd.hint ?? "allowed");
  const withPickup = await mk({ d: 16, extraJobs: [{ type: "pickup", d: 23, status: "assigned", driver: dD, route: 4 }, { type: "pickup", d: 23, status: "completed" }] });
  const rp = await mv(withPickup, 130);
  ok("an open pickup job moves with it to the new pickup date, driver removed; a completed one is untouched", rp.ok && same(await jobRow(withPickup.extra[0]), { scheduled_date: addDays(T, 137), status: "unassigned", driver_id: null, route_order: null }) && (await jobRow(withPickup.extra[1])).scheduled_date === addDays(T, 23) && (await jobRow(withPickup.extra[1])).status === "completed", rp.message);

  // ------------------------------------------------------------------ blocks
  console.log("-- calendar blocks");
  const B = await mk({ d: 17 });
  await q(`insert into public.calendar_blocks (size, start_date, end_date, reason, created_by) values ($1, $2::date, $2::date, 'moves probe', $3)`, [SIZE, addDays(T, 110), O]);
  await q(`insert into public.calendar_blocks (size, start_date, end_date, reason, created_by, start_time, end_time) values (null, $1::date, $1::date, 'moves probe timed', $2, '08:00', '10:00')`, [addDays(T, 120), O]);
  ok("full-day block on the new delivery day: refused (blocked)", refusedWith(await mv(B, 110), "blocked"));
  ok("full-day block on the new pickup day: refused (blocked)", refusedWith(await mv(B, 103), "blocked"));
  const timed = await mv(B, 120);
  ok("a time-of-day block does not stop it", timed.ok, timed.message);

  // ------------------------------------------------------------------ capacity and self-exclusion
  console.log("-- capacity: a full day refuses, but a booking never blocks itself");
  const SELF = await mk({ d: 72 }); // window [72, 79] overlaps a new window at 75
  const OTHER = await mk({ d: 95 }); // window [95, 102] does not
  const filled = await fill(75, 7);
  const full75 = await free(addDays(T, 75), 7);
  const liveFull = (await q(`select total - committed as f from public.size_availability($1, $2::date, $2::date, 7)`, [SIZE, addDays(T, 75)]))[0].f;
  console.log(`   filled ${filled} throwaway bookings; free on +75 now ${full75.f} (live size_availability says ${liveFull})`);
  ok("the day is full by the live count (the check below is not vacuous)", full75.f === 0 && liveFull === 0);
  const other = await mv(OTHER, 75);
  ok("another booking onto the full day: refused (unavailable), nothing changed", refusedWith(other, "unavailable", /No 10yd units are free/) && (await bookingRow(OTHER.id)).delivery_date === OTHER.delivery, other.hint ?? "allowed");
  const av = await callAvail("authenticated", S, SELF.id, addDays(T, 75), addDays(T, 75));
  const avOther = await callAvail("authenticated", S, OTHER.id, addDays(T, 75), addDays(T, 75));
  ok("move calendar: one unit free for the booking already overlapping that window, none for the other", av.ok && avOther.ok && av.value[0].total - av.value[0].committed === 1 && avOther.value[0].total - avOther.value[0].committed === 0, [av.value?.[0], avOther.value?.[0]]);
  const self = await mv(SELF, 75);
  ok("the overlapping booking moves onto the 'full' day (it does not count itself)", self.ok && self.value.new_delivery_date === addDays(T, 75), self.message);

  // ------------------------------------------------------------------ change requests
  console.log("-- Approve and move (change requests)");
  const CRB = await mk({ d: 12, customer: custU });
  const newCr = async (b, d, status = "pending") =>
    (await q(`insert into public.booking_change_requests (booking_id, requested_by, requested_delivery_date, requested_pickup_date, reason, status) values ($1, $2, $3::date, $4::date, 'probe: please move', $5::public.change_request_status) returning id::text`, [b.id, U, d === null ? null : addDays(T, d), d === null ? addDays(T, 70) : addDays(T, d + 3), status]))[0].id;
  const crWrong = await newCr(CRB, 50);
  const rw = await mv(CRB, 55, { request: crWrong });
  ok("request for another date: refused (request_mismatch), request still pending", refusedWith(rw, "request_mismatch", /customer asked for/) && (await q(`select status from public.booking_change_requests where id = $1`, [crWrong]))[0].status === "pending", rw.hint ?? "allowed");
  const crPickupOnly = await newCr(CRB, null);
  ok("pickup-only request: refused (request_mismatch)", refusedWith(await mv(CRB, 55, { request: crPickupOnly }), "request_mismatch"));
  const crDone = await newCr(CRB, 55, "declined");
  ok("request already resolved: refused (request_resolved)", refusedWith(await mv(CRB, 55, { request: crDone }), "request_resolved"));
  const crOther = await newCr(H, 55);
  ok("another booking's request: refused (request_mismatch)", refusedWith(await mv(CRB, 55, { request: crOther }), "request_mismatch"));
  const crGood = await newCr(CRB, 55);
  const rg = await mv(CRB, 55, { request: crGood, response: "  See you then  ", reason: "Approved customer request" });
  const crRow = (await q(`select status, staff_response, resolved_by::text, resolved_at is not null as resolved from public.booking_change_requests where id = $1`, [crGood]))[0];
  ok("matching request: moved; pickup is new + 7 (not the customer's pickup date)", rg.ok && rg.value.change_request_id === crGood && rg.value.new_pickup_date === addDays(T, 62), rg.message);
  ok("request approved by S with the trimmed note; the staff reason is not copied to the customer", crRow.status === "approved" && crRow.staff_response === "See you then" && crRow.resolved_by === S && crRow.resolved, crRow);
  ok("audit row links the request", (await movesOf(CRB.id))[0]?.change_request_id === crGood);

  // ------------------------------------------------------------------ pay link
  console.log("-- a booking waiting on a pay link");
  const PL = await mk({ d: 18 });
  await q(`update public.bookings set payment_status = 'unpaid' where id = $1`, [PL.id]);
  const [{ id: linkId }] = await q(`insert into public.pay_links (booking_id, token_hash, created_by) values ($1, decode(md5($2), 'hex'), $3) returning id::text`, [PL.id, `moves-probe-${TAG}`, S]);
  const rpl = await mv(PL, 85);
  const link = (await q(`select status, ended_at from public.pay_links where id = $1`, [linkId]))[0];
  ok("moved; result says a pay link is live", rpl.ok && rpl.value.live_pay_link === true, rpl.message);
  ok("the pay link stays active (not ended by the move)", link.status === "active" && link.ended_at === null, link);
  ok("still unpaid, total unchanged", (await bookingRow(PL.id)).payment_status === "unpaid" && (await bookingRow(PL.id)).total === "107.25");

  // ------------------------------------------------------------------ input checks
  console.log("-- input checks");
  const I = await mk({ d: 19 });
  ok("empty reason: refused (bad_reason)", refusedWith(await mv(I, 140, { reason: "" }), "bad_reason"));
  ok("spaces-only reason: refused (bad_reason)", refusedWith(await mv(I, 140, { reason: "   " }), "bad_reason"));
  ok("501-character reason: refused (bad_reason)", refusedWith(await mv(I, 140, { reason: "x".repeat(501) }), "bad_reason"));
  ok("null reason: refused (bad_reason)", refusedWith(await callMove("authenticated", S, { id: I.id, to: addDays(T, 140), expected: I.delivery, reason: null, key: crypto.randomUUID(), notify: true }).then((r) => r), "bad_reason"));
  const nullCases = [
    ["booking", { id: null }],
    ["new date", { to: null }],
    ["expected date", { expected: null }],
    ["notify choice", { notify: null }],
  ];
  for (const [label, over] of nullCases) {
    const r = await attempt(() =>
      as("authenticated", S, () =>
        q(`select public.staff_move_booking($1::uuid, $2::date, $3::date, 'probe', $4, $5::uuid)`, [
          "id" in over ? over.id : I.id, "to" in over ? over.to : addDays(T, 140), "expected" in over ? over.expected : I.delivery, "notify" in over ? over.notify : true, crypto.randomUUID(),
        ]),
      ),
    );
    ok(`null ${label}: 22004`, !r.ok && r.code === "22004", r.code ?? "allowed");
  }
  const nk = await attempt(() => as("authenticated", S, () => q(`select public.staff_move_booking($1::uuid, $2::date, $3::date, 'probe', true, null)`, [I.id, addDays(T, 140), I.delivery])));
  ok("null request key: 22004", !nk.ok && nk.code === "22004", nk.code ?? "allowed");
  const nf = await callMove("authenticated", S, { id: crypto.randomUUID(), to: addDays(T, 140), expected: I.delivery });
  ok("unknown booking: P0002", !nf.ok && nf.code === "P0002", nf.code ?? "allowed");
  const max500 = await mv(I, 140, { reason: "y".repeat(500) });
  ok("500-character reason: accepted", max500.ok, max500.message);

  // ------------------------------------------------------------------ who may call it
  console.log("-- who may move a booking");
  const W = await mk({ d: 20 });
  const who = [
    ["plain driver D", "authenticated", D],
    ["inactive driver X", "authenticated", X],
    ["customer U", "authenticated", U],
    ["role authenticated with no subject", "authenticated", null],
    ["role authenticated with an unknown subject", "authenticated", crypto.randomUUID()],
  ];
  for (const [label, role, sub] of who) {
    const r = await callMove(role, sub, { id: W.id, to: addDays(T, 150), expected: W.delivery });
    ok(`${label}: 42501`, denied(r), r.code ?? "allowed");
  }
  const anon = await callMove("anon", null, { id: W.id, to: addDays(T, 150), expected: W.delivery });
  ok("anon: permission denied (no EXECUTE)", denied(anon) && /permission denied/.test(anon.message), anon.message ?? "allowed");
  const anonS = await callMove("anon", S, { id: W.id, to: addDays(T, 150), expected: W.delivery });
  ok("anon even with a staff subject: permission denied", denied(anonS) && /permission denied/.test(anonS.message), anonS.message ?? "allowed");
  const svc = await callMove("service_role", null, { id: W.id, to: addDays(T, 150), expected: W.delivery });
  ok("service_role: permission denied (no EXECUTE)", denied(svc) && /permission denied/.test(svc.message), svc.message ?? "allowed");
  ok("after all of that the booking is where it was, with no audit row", (await bookingRow(W.id)).delivery_date === W.delivery && (await movesOf(W.id)).length === 0);
  const helperCall = await attempt(() => as("authenticated", S, () => q(`select * from public._size_availability_excluding('10yd', $1::date, $1::date, 7, null)`, [addDays(T, 5)])));
  ok("staff cannot call the helper directly: permission denied", denied(helperCall) && /permission denied/.test(helperCall.message), helperCall.message ?? "allowed");

  // ------------------------------------------------------------------ move calendar
  console.log("-- booking_move_availability");
  const cal = await callAvail("authenticated", S, W.id, addDays(T, 150), addDays(T, 211));
  ok("62 days: allowed; too_far exactly after today + 180", cal.ok && cal.value.length === 62 && cal.value.every((r) => r.too_far === (r.day > addDays(T, 180))) && cal.value.some((r) => r.too_far), cal.message);
  ok("63 days: 22023", (await callAvail("authenticated", S, W.id, addDays(T, 150), addDays(T, 212))).code === "22023");
  ok("from after to: 22023", (await callAvail("authenticated", S, W.id, addDays(T, 5), addDays(T, 4))).code === "22023");
  ok("null from: 22023", (await callAvail("authenticated", S, W.id, null, addDays(T, 4))).code === "22023");
  ok("unknown booking: P0002", (await callAvail("authenticated", S, crypto.randomUUID(), addDays(T, 5), addDays(T, 6))).code === "P0002");
  const past = await callAvail("authenticated", O, W.id, addDays(T, -1), addDays(T, 1));
  ok("owner may call it; today and earlier are is_past, tomorrow is not", past.ok && same(past.value.map((r) => r.is_past), [true, true, false]), past.message);
  const five = await callAvail("authenticated", S, F5.id, addDays(T, 103), addDays(T, 110));
  const fiveLive = await q(`select day, blocked from public.size_availability($1, $2::date, $3::date, 5)`, [SIZE, addDays(T, 103), addDays(T, 110)]);
  ok("uses the booking's own rental length (5 days: blocked flags match the 5-day live window)", five.ok && same(five.value.map((r) => r.blocked), fiveLive.map((r) => r.blocked)) && five.value.some((r) => r.blocked), five.message);
  for (const [label, role, sub] of [["plain driver D", "authenticated", D], ["customer U", "authenticated", U], ["no subject", "authenticated", null]]) {
    ok(`${label}: 42501`, denied(await callAvail(role, sub, W.id, addDays(T, 5), addDays(T, 6))));
  }
  const avAnon = await callAvail("anon", null, W.id, addDays(T, 5), addDays(T, 6));
  ok("anon: permission denied", denied(avAnon) && /permission denied/.test(avAnon.message), avAnon.message ?? "allowed");
  const avSvc = await callAvail("service_role", null, W.id, addDays(T, 5), addDays(T, 6));
  ok("service_role: permission denied", denied(avSvc) && /permission denied/.test(avSvc.message), avSvc.message ?? "allowed");

  // ------------------------------------------------------------------ the audit table through the API roles
  console.log("-- booking_moves through the API roles");
  const readAs = (sub) => attempt(() => as("authenticated", sub, () => q(`select id from public.booking_moves where booking_id = $1`, [H.id])));
  const rs = await readAs(S);
  ok("staff S reads it", rs.ok && rs.value.length === 1, rs.message);
  const rD = await readAs(D);
  ok("driver D reads nothing", rD.ok && rD.value.length === 0, rD.message);
  const rU = await readAs(U);
  ok("customer U reads nothing (not even on a booking that is theirs)", rU.ok && (await attempt(() => as("authenticated", U, () => q(`select id from public.booking_moves where booking_id = $1`, [CRB.id])))).value.length === 0);
  const ins = await attempt(() => as("authenticated", S, () => q(`insert into public.booking_moves (booking_id, request_key, old_delivery_date, old_pickup_date, new_delivery_date, new_pickup_date, reason, notify_customer, moved_by) values ($1, gen_random_uuid(), '2099-01-01', '2099-01-08', '2099-01-02', '2099-01-09', 'x', false, $2)`, [W.id, S])));
  ok("staff cannot insert directly: permission denied", denied(ins), ins.code ?? "allowed");
  const upd = await attempt(() => as("authenticated", S, () => q(`update public.booking_moves set reason = 'changed' where booking_id = $1`, [H.id])));
  ok("staff cannot update: permission denied", denied(upd), upd.code ?? "allowed");
  const del = await attempt(() => as("authenticated", O, () => q(`delete from public.booking_moves where booking_id = $1`, [H.id])));
  ok("owner cannot delete: permission denied", denied(del), del.code ?? "allowed");
  const anonRead = await attempt(() => as("anon", null, () => q(`select id from public.booking_moves limit 1`)));
  ok("anon cannot read: permission denied", denied(anonRead), anonRead.code ?? "allowed");
  const badLen = await attempt(() => q(`insert into public.booking_moves (booking_id, request_key, old_delivery_date, old_pickup_date, new_delivery_date, new_pickup_date, reason, notify_customer) values ($1, gen_random_uuid(), '2099-01-01', '2099-01-08', '2099-01-02', '2099-01-07', 'x', false)`, [W.id]));
  ok("table check: rental length must be kept (23514)", !badLen.ok && badLen.code === "23514");
  const sameDay = await attempt(() => q(`insert into public.booking_moves (booking_id, request_key, old_delivery_date, old_pickup_date, new_delivery_date, new_pickup_date, reason, notify_customer) values ($1, gen_random_uuid(), '2099-01-01', '2099-01-08', '2099-01-01', '2099-01-08', 'x', false)`, [W.id]));
  ok("table check: the date must change (23514)", !sameDay.ok && sameDay.code === "23514");

  console.log("-- real rows untouched inside the transaction");
  const fixtureBookings = (await q(`select b.id from public.bookings b join public.customers cu on cu.id = b.customer_id where cu.full_name like $1 or cu.id = $2`, [`moves-probe-${TAG}-%`, custU])).map((r) => r.id);
  const realNow = (await q(
    `select (select md5(coalesce(string_agg(id::text || delivery_date || coalesce(pickup_date::text, '') || status || coalesce(dumpster_id::text, '') || total || payment_status, ',' order by id), '')) from public.bookings where not (id = any($1::uuid[]))) as bookings,
            (select md5(coalesce(string_agg(id::text || scheduled_date || status || coalesce(driver_id::text, '') || coalesce(route_order::text, ''), ',' order by id), '')) from public.jobs where not (booking_id = any($1::uuid[]))) as jobs`,
    [fixtureBookings],
  ))[0];
  ok("real bookings and jobs identical", realNow.bookings === before.real.bookings && realNow.jobs === before.real.jobs, { fixtures: fixtureBookings.length });
} finally {
  await c.query("rollback").catch(() => {});
}

console.log("-- after ROLLBACK");
const end = await snapshot();
ok("row counts identical (profiles, drivers, customers, dumpsters, bookings, jobs, status_log, change requests, pay links, blocks, auth.users)", same(end.counts, before.counts), end.counts);
ok("real bookings, jobs, units, change requests and pay links identical", same(end.real, before.real));
ok("RLS policies and triggers identical", same(end.policies, before.policies) && end.triggers === before.triggers);
ok("no fixture accounts left", end.fixtures === 0, end.fixtures);
ok("size_availability and _create_booking_core identical", end.sizeAvail?.md5 === before.sizeAvail?.md5 && end.core?.md5 === before.core?.md5);
ok(
  applied ? "functions and table still present (applied before)" : "nothing left behind: no functions, no table, no enum value",
  applied ? !!end.move && end.move.md5 === before.move.md5 && end.table === "booking_moves" : end.move === null && end.table === null && end.enumHas === before.enumHas && !end.enumHas,
);
ok("migration history untouched", end.migrations === before.migrations && end.applied === before.applied, end.migrations);
await c.end();

console.log(failures ? `\n${failures} CHECK(S) FAILED` : "\nALL CHECKS PASSED, EVERYTHING ROLLED BACK");
process.exit(failures ? 1 : 0);
