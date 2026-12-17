// Rolled-back probe for supabase/migrations/20261217000000_booking_moves_same_day.sql.
//
//   node --use-system-ca scripts/probe-booking-moves-same-day.mjs     (repo root; reads DATABASE_URL from .env.local)
//
// Everything runs in ONE transaction that is always rolled back (finally): the
// migration itself and every throwaway fixture (accounts, drivers, customers,
// units, bookings, jobs, blocks, a change request). Real rows are only READ.
// Every call runs as role authenticated (or anon / service_role) with real
// claims. Nothing here can send a text or an email: no app code runs, and the
// migration sends nothing. Prints dates and short ids, never names, emails or
// phone numbers.
//
// Safe to re-run after the migration is applied: it then skips applying it and
// probes the live definition.
// PROBE_MIGRATION overrides the file (mutation runs only: point it at a deliberately broken copy).
import fs from "node:fs";
import crypto from "node:crypto";
import pg from "pg";

const MIGRATION = process.env.PROBE_MIGRATION || "supabase/migrations/20261217000000_booking_moves_same_day.sql";
const VERSION = "20261217000000";
const SIG_MOVE = "public.staff_move_booking(uuid,date,date,text,boolean,uuid,uuid,text)";
const SIG_AVAIL = "public.booking_move_availability(uuid,date,date)";
const SIG_HELP = "public._size_availability_excluding(dumpster_size,date,date,integer,uuid)";
/** Must be byte-identical before, during and after: the online and phone booking paths, and the helper. */
const UNTOUCHED = {
  size_availability: "public.size_availability(dumpster_size,date,date,integer)",
  create_booking: "public.create_booking(dumpster_size,date,text,text,integer,text,text,text,text,text,uuid,boolean,uuid)",
  staff_create_booking: "public.staff_create_booking(dumpster_size,date,text,text,integer,text,text,text,text,text,boolean,uuid)",
  staff_create_pay_link_booking: "public.staff_create_pay_link_booking(dumpster_size,date,text,text,integer,text,text,text,text,text,boolean,uuid,text)",
  _create_booking_core: "public._create_booking_core(dumpster_size,date,text,text,integer,text,text,text,text,text,uuid,boolean,uuid,text,uuid,uuid)",
  _size_availability_excluding: SIG_HELP,
  yard_today: "public.yard_today(timestamptz)",
};
const SIZE_AVAIL_MD5 = "cdc1125bcbaf286e2e5d3c59848872bb"; // live size_availability, read 2026-12-10 and again 2026-12-17
const HELP_MD5 = "d03dd3fac2b06c4d80ec469bd3c68fe4"; // live _size_availability_excluding (20261210000000), read 2026-12-17
const OLD_MOVE_MD5 = "15eb381a11bf9c56393aef30abf9ce9d"; // live staff_move_booking before this migration
const OLD_AVAIL_MD5 = "b936127fe76d8c87ccba1c15d3d8ed69"; // live booking_move_availability before this migration
const ACL = "{postgres=X/postgres,authenticated=X/postgres}";
const HELP_ACL = "{postgres=X/postgres}";
const DRIVER_MSG = "A driver is assigned to this job. Unassign it in Dispatch first.";
const SIZE = "10yd";
const TAG = crypto.randomUUID().slice(0, 8);
const FIXTURE_LIKE = "moves-same-day-probe-%";
const mail = (who) => `moves-same-day-probe-${TAG}-${who}@example.com`;
const COUNTED_TABLES = ["profiles", "drivers", "customers", "dumpsters", "bookings", "jobs", "status_log", "booking_change_requests", "booking_moves", "calendar_blocks"];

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
              pg_get_function_result(p.oid) as result,
              has_function_privilege('anon', p.oid, 'execute') as anon_x,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
              has_function_privilege('service_role', p.oid, 'execute') as svc_x,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public_x
         from pg_proc p join pg_language l on l.oid = p.prolang where p.oid = to_regprocedure($1)`,
      [sig],
    )
  )[0] ?? null;
const untouched = async () => {
  const out = {};
  for (const [k, sig] of Object.entries(UNTOUCHED)) {
    const f = await fnRow(sig);
    out[k] = f ? `${f.md5} ${f.acl} ${f.definer} ${f.config}` : null;
  }
  return out;
};

const REAL_MD5 = `
  select (select md5(coalesce(string_agg(id::text || delivery_date || coalesce(pickup_date::text, '') || status || coalesce(dumpster_id::text, '') || total || payment_status, ',' order by id), '')) from public.bookings) as bookings,
         (select md5(coalesce(string_agg(id::text || scheduled_date || status || coalesce(driver_id::text, '') || coalesce(route_order::text, ''), ',' order by id), '')) from public.jobs) as jobs,
         (select md5(coalesce(string_agg(id::text || status, ',' order by id), '')) from public.dumpsters) as dumpsters,
         (select md5(coalesce(string_agg(id::text || status || coalesce(staff_response, ''), ',' order by id), '')) from public.booking_change_requests) as requests`;

async function snapshot() {
  await c.query("begin transaction read only");
  try {
    const counts = {};
    for (const t of COUNTED_TABLES) counts[t] = (await q(`select count(*)::int as n from public.${t}`))[0].n;
    counts.authUsers = (await q(`select count(*)::int as n from auth.users`))[0].n;
    return {
      counts,
      real: (await q(REAL_MD5))[0],
      untouched: await untouched(),
      move: await fnRow(SIG_MOVE),
      avail: await fnRow(SIG_AVAIL),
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
const applied = before.applied;
ok("staff_move_booking and booking_move_availability exist (20261210000000 applied)", !!before.move && !!before.avail);
if (!applied) {
  ok("before: staff_move_booking is the 20261210000000 version (md5 pinned)", before.move?.md5 === OLD_MOVE_MD5, before.move?.md5);
  ok("before: booking_move_availability is the 20261210000000 version (md5 pinned)", before.avail?.md5 === OLD_AVAIL_MD5, before.avail?.md5);
}
ok("before: size_availability md5 pinned", before.untouched.size_availability?.startsWith(SIZE_AVAIL_MD5), before.untouched.size_availability);
ok("before: helper md5 pinned", before.untouched._size_availability_excluding?.startsWith(HELP_MD5), before.untouched._size_availability_excluding);
ok("before: create_booking, staff_create_booking, staff_create_pay_link_booking, _create_booking_core, yard_today all exist", Object.values(before.untouched).every(Boolean), before.untouched);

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
  for (const [name, f, vol, result] of [
    ["staff_move_booking", move, "v", "jsonb"],
    ["booking_move_availability", avail, "s", "TABLE(day date, total integer, committed integer, blocked boolean, is_past boolean, too_far boolean)"],
  ]) {
    ok(`${name}: SECURITY DEFINER, plpgsql, ${vol === "v" ? "VOLATILE" : "STABLE"}, search_path=public, owner postgres, same result type`, !!f && f.definer && f.lang === "plpgsql" && f.volatility === vol && f.config === "{search_path=public}" && f.owner === "postgres" && f.result === result, f && [f.definer, f.lang, f.volatility, f.config, f.owner, f.result]);
    ok(`${name}: ACL exactly ${ACL}`, f?.acl === ACL, f?.acl);
    ok(`${name}: EXECUTE for authenticated only (not anon, service_role, PUBLIC)`, !!f && f.auth_x && !f.anon_x && !f.svc_x && !f.public_x, f && { auth: f.auth_x, anon: f.anon_x, svc: f.svc_x, public: f.public_x });
    ok(`${name}: refuses anyone who is not staff`, /if auth\.uid\(\) is null or not public\.is_staff\(\) then|if v_uid is null or not public\.is_staff\(\) then/.test(f?.src ?? ""));
    ok(`${name}: the yard's today (public.yard_today()), never current_date / now()::date`, /public\.yard_today\(\)/.test(f?.src ?? "") && !/current_date|now\(\)::date|localtimestamp/i.test(f?.src ?? ""));
  }
  ok("staff_move_booking still takes the per-size booking lock", /pg_advisory_xact_lock\(hashtext\('cl_booking:' \|\| v_size::text\)\)/.test(move?.src ?? ""));
  ok("staff_move_booking does not apply the order cutoff", !/_assert_online_delivery_floor|cutoff/i.test(move?.src ?? ""));
  ok(`_size_availability_excluding: unchanged, INVOKER, ACL exactly ${HELP_ACL}`, help?.md5 === HELP_MD5 && !help.definer && help.acl === HELP_ACL && !help.auth_x && !help.anon_x && !help.svc_x && !help.public_x, help && [help.md5, help.acl]);
  const during = await untouched();
  for (const k of Object.keys(UNTOUCHED)) ok(`${k}: definition, ACL, security and config identical to before`, during[k] === before.untouched[k], during[k]);

  // ------------------------------------------------------------------ fixtures
  const [{ t: T }] = await q(`select public.yard_today()::text as t`);
  const [{ u: U_DAY }] = await q(`select (now() at time zone 'utc')::date::text as u`);
  console.log(`-- yard today ${T} (UTC day ${U_DAY}); fixtures use ${SIZE}`);
  console.log("-- throwaway fixtures: staff S, owner O, driver D (active), inactive driver X, customer U");
  async function account(who, role) {
    const [{ id }] = await q(
      `insert into auth.users (id, aud, role, email, email_confirmed_at) values (gen_random_uuid(), 'authenticated', 'authenticated', $1, now()) returning id::text`,
      [mail(who)],
    );
    await q(`delete from public.profiles where id = $1`, [id]);
    await q(`insert into public.profiles (id, role, full_name, hidden_from_users) values ($1, $2::public.user_role, $3, true)`, [id, role, `Same-day probe ${who}`]);
    return id;
  }
  const S = await account("s", "staff");
  const O = await account("o", "owner");
  const D = await account("d", "driver");
  const X = await account("x", "driver");
  const U = await account("u", "customer");
  const dD = (await q(`insert into public.drivers (profile_id, full_name, active) values ($1, 'Same-day probe driver d', true) returning id::text`, [D]))[0].id;
  await q(`insert into public.drivers (profile_id, full_name, active) values ($1, 'Same-day probe driver x', false)`, [X]);
  // Spare throwaway units: the checks below put a dozen fixture bookings on or
  // around today, and must not depend on how busy the real fleet is.
  await q(`insert into public.dumpsters (unit_number, size, status) select 'sdprobe-${TAG}-spare-' || g, $1, 'available' from generate_series(1, 25) g`, [SIZE]);
  const custU = (await q(`insert into public.customers (profile_id, full_name) values ($1, 'Same-day probe customer u') returning id::text`, [U]))[0].id;

  let seq = 0;
  async function mk({ d, days = 7, driver = null, jobStatus, route = null, unit = null, noJob = false, customer = null }) {
    const n = ++seq;
    const cust = customer ?? (await q(`insert into public.customers (full_name) values ($1) returning id::text`, [`moves-same-day-probe-${TAG}-${n}`]))[0].id;
    const dumpster = unit ? (await q(`insert into public.dumpsters (unit_number, size, status) values ($1, $2, $3::public.dumpster_status) returning id::text`, [`sdprobe-${TAG}-${n}`, SIZE, unit]))[0].id : null;
    const delivery = addDays(T, d);
    const [{ id }] = await q(
      `insert into public.bookings (customer_id, dumpster_id, size_requested, delivery_address, delivery_date, pickup_date, status, source, payment_status, subtotal, tax, total)
       values ($1, $2, $3, $4, $5::date, $5::date + $6::int, 'confirmed', 'staff', 'paid', 100, 7.25, 107.25) returning id::text`,
      [cust, dumpster, SIZE, `${n} Same Day Probe Rd`, delivery, days],
    );
    let job = null;
    if (!noJob) {
      const js = jobStatus ?? (driver ? "assigned" : "unassigned");
      job = (await q(`insert into public.jobs (booking_id, type, driver_id, scheduled_date, status, route_order) values ($1, 'delivery', $2, $3, $4::public.job_status, $5) returning id::text`, [id, driver, delivery, js, route]))[0].id;
    }
    return { id, job, dumpster, delivery, pickup: addDays(T, d + days), days };
  }
  const bookingRow = async (id) => (await q(`select delivery_date, pickup_date, status, dumpster_id::text, total::text from public.bookings where id = $1`, [id]))[0];
  const jobRow = async (id) => (await q(`select scheduled_date, status, driver_id::text, route_order from public.jobs where id = $1`, [id]))[0];
  const movesOf = async (id) => q(`select * from public.booking_moves where booking_id = $1 order by moved_at`, [id]);
  const callMove = (role, sub, a) =>
    attempt(() =>
      as(role, sub, async () =>
        (await q(`select public.staff_move_booking($1::uuid, $2::date, $3::date, $4, $5, $6::uuid, $7::uuid, $8) as r`, [
          a.id, a.to, a.expected, a.reason ?? "Customer asked for today", a.notify ?? true, a.key ?? crypto.randomUUID(), a.request ?? null, a.response ?? null,
        ]))[0].r,
      ),
    );
  const mv = (b, to, extra = {}) => callMove("authenticated", extra.as ?? S, { id: b.id, to: typeof to === "number" ? addDays(T, to) : to, expected: extra.expected ?? b.delivery, ...extra });
  const callAvail = (role, sub, id, from, to) => attempt(() => as(role, sub, () => q(`select * from public.booking_move_availability($1::uuid, $2::date, $3::date)`, [id, from, to])));
  const refusedWith = (r, hint, re) => !r.ok && r.code === "P0001" && r.hint === hint && (!re || re.test(r.message));
  const denied = (r) => !r.ok && r.code === "42501";
  const free = async (day, days, exclude = null) =>
    (await q(`select total - committed as f, blocked from public._size_availability_excluding($1, $2::date, $2::date, $3, $4::uuid)`, [SIZE, day, days, exclude]))[0];

  // ------------------------------------------------------------------ move to today
  console.log("-- move to today (space exists)");
  const todayFree7 = await free(T, 7);
  const todayFree5 = await free(T, 5);
  console.log(`   free ${SIZE} units for a window starting today: 7 days ${todayFree7.f} (blocked ${todayFree7.blocked}), 5 days ${todayFree5.f} (blocked ${todayFree5.blocked})`);
  ok("precondition: today has room for at least two 7-day bookings and is not blocked (else the success checks prove nothing)", todayFree7.f >= 2 && !todayFree7.blocked && todayFree5.f >= 2 && !todayFree5.blocked, { f7: todayFree7.f, f5: todayFree5.f });

  const H = await mk({ d: 4, days: 7, driver: dD, route: 2, unit: "reserved" });
  const hKey = crypto.randomUUID();
  const h = await mv(H, 0, { key: hKey });
  ok("staff S moves a 7-day booking (delivery today+4, driver D, stop 2, unit reserved) to today", h.ok, h.message);
  if (h.ok) {
    const r = h.value;
    ok("result: new delivery today, pickup today+7, rental_days 7, driver D cleared, unit released", r.new_delivery_date === T && r.new_pickup_date === addDays(T, 7) && r.rental_days === 7 && r.cleared_driver_id === dD && r.released_dumpster_id === H.dumpster && r.replayed === false, r);
    ok("booking: delivery today, pickup today+7, confirmed, no unit", same(await bookingRow(H.id), { delivery_date: T, pickup_date: addDays(T, 7), status: "confirmed", dumpster_id: null, total: "107.25" }), await bookingRow(H.id));
    ok("delivery job: today, Unassigned, no driver, no route order (staff assign a driver in Dispatch)", same(await jobRow(H.job), { scheduled_date: T, status: "unassigned", driver_id: null, route_order: null }), await jobRow(H.job));
    ok("unit back to available", (await q(`select status from public.dumpsters where id = $1`, [H.dumpster]))[0].status === "available");
    const log = await q(`select note, changed_by::text from public.status_log where entity_id = $1 and entity_type = 'job'`, [H.job]);
    ok("status_log: 'booking moved: today+4 -> today (driver removed)' by S", log.some((l) => l.changed_by === S && l.note === `booking moved: ${H.delivery} -> ${T} (driver removed)`), log);
    const m = await movesOf(H.id);
    ok("booking_moves: one audit row (who, old and new dates, driver, unit)", m.length === 1 && m[0].moved_by === S && m[0].request_key === hKey && m[0].new_delivery_date === T && m[0].old_delivery_date === H.delivery && m[0].cleared_driver_id === dD && m[0].released_dumpster_id === H.dumpster);
    const again = await mv(H, 0, { key: hKey });
    ok("same request again: replay of the first move, no second audit row", again.ok && again.value.replayed === true && again.value.move_id === r.move_id && (await movesOf(H.id)).length === 1, again.ok ? again.value : again.message);
    const sameDate = await mv(H, 0, { expected: T });
    ok("moving it to today again: refused (same_date)", refusedWith(sameDate, "same_date"), sameDate.hint ?? "allowed");
  }

  const F5 = await mk({ d: 9, days: 5 });
  const f5 = await mv(F5, 0, { as: O, notify: false });
  ok("owner O moves a 5-day booking to today: pickup today+5, rental_days 5", f5.ok && f5.value.new_delivery_date === T && f5.value.new_pickup_date === addDays(T, 5) && f5.value.rental_days === 5, f5.ok ? f5.value : f5.message);
  ok("5-day booking row: today .. today+5", same(await bookingRow(F5.id), { delivery_date: T, pickup_date: addDays(T, 5), status: "confirmed", dumpster_id: null, total: "107.25" }));

  // ------------------------------------------------------------------ date limits
  console.log("-- new date limits: today .. today + 180 (yard day)");
  const L = await mk({ d: 20 });
  const y = await mv(L, -1);
  ok("yesterday: refused (past_date, 'today or later'), booking unchanged", refusedWith(y, "past_date", /^The new delivery date must be today or later\.$/) && (await bookingRow(L.id)).delivery_date === L.delivery, y.message ?? "allowed");
  ok("two days ago: refused (past_date)", refusedWith(await mv(L, -2), "past_date"));
  ok("today + 181: refused (too_far)", refusedWith(await mv(L, 181), "too_far", /180 days/));
  const far = await mv(L, 180);
  ok("today + 180: moved (7-day rental kept)", far.ok && far.value.new_delivery_date === addDays(T, 180) && far.value.new_pickup_date === addDays(T, 187), far.message);
  const L2 = await mk({ d: 21 });
  await q(`insert into public.cl_booking_settings (id, cutoff_enabled, cutoff_time) values (true, true, '03:00') on conflict (id) do update set cutoff_enabled = true, cutoff_time = '03:00'`);
  const cut = await mv(L2, 0);
  ok("order cutoff ON at 03:00 (passed by 3 AM): a move to today still goes through (staff ignore the cutoff)", cut.ok && cut.value.new_delivery_date === T, cut.message);

  // ------------------------------------------------------------------ driver rule on the CURRENT date
  console.log("-- driver rule: concerns the CURRENT delivery date, unchanged");
  const todayDriver = await mk({ d: 0, driver: dD, route: 1 });
  const r1 = await mv(todayDriver, 6);
  ok(`current delivery today, driver assigned, move to today+6: refused "${DRIVER_MSG}"`, refusedWith(r1, "driver_assigned") && r1.message === DRIVER_MSG, r1.message ?? "allowed");
  ok("  ...nothing changed", (await bookingRow(todayDriver.id)).delivery_date === T && same(await jobRow(todayDriver.job), { scheduled_date: T, status: "assigned", driver_id: dD, route_order: 1 }));
  const pastDriver = await mk({ d: -1, driver: dD });
  const r2 = await mv(pastDriver, 0);
  ok("current delivery yesterday, driver assigned, move to today: refused (driver_assigned)", refusedWith(r2, "driver_assigned") && r2.message === DRIVER_MSG, r2.message ?? "allowed");
  const assignedNoId = await mk({ d: 0, jobStatus: "assigned" });
  ok("current delivery today, job marked assigned without a driver id: refused (driver_assigned)", refusedWith(await mv(assignedNoId, 6), "driver_assigned"));
  const pastNoDriver = await mk({ d: -1 });
  const r3 = await mv(pastNoDriver, 0);
  ok("current delivery yesterday, no driver: moved to today", r3.ok && r3.value.new_delivery_date === T && r3.value.new_pickup_date === addDays(T, 7), r3.message);
  const todayNoDriver = await mk({ d: 0 });
  ok("current delivery today, no driver, move to today: refused (same_date)", refusedWith(await mv(todayNoDriver, 0), "same_date"));
  const r4 = await mv(todayNoDriver, 6);
  ok("current delivery today, no driver: moved to today+6", r4.ok, r4.message);
  const tomorrowDriver = await mk({ d: 1, driver: dD, route: 3 });
  const r5 = await mv(tomorrowDriver, 0);
  ok("current delivery tomorrow, driver assigned: moved to today, driver removed (the rule looks at the old date, not the new one)", r5.ok && r5.value.cleared_driver_id === dD && same(await jobRow(tomorrowDriver.job), { scheduled_date: T, status: "unassigned", driver_id: null, route_order: null }), r5.message);

  // ------------------------------------------------------------------ change request to today
  console.log("-- Approve and move to today");
  const CRB = await mk({ d: 12, customer: custU });
  const [{ id: cr }] = await q(`insert into public.booking_change_requests (booking_id, requested_by, requested_delivery_date, requested_pickup_date, reason, status) values ($1, $2, $3::date, $4::date, 'probe: today please', 'pending') returning id::text`, [CRB.id, U, T, addDays(T, 3)]);
  const rc = await mv(CRB, 0, { request: cr, response: "  See you today  " });
  const crRow = (await q(`select status, staff_response, resolved_by::text from public.booking_change_requests where id = $1`, [cr]))[0];
  ok("request for today: moved and approved by S with the trimmed note", rc.ok && rc.value.change_request_id === cr && crRow.status === "approved" && crRow.staff_response === "See you today" && crRow.resolved_by === S, rc.ok ? crRow : rc.message);

  // ------------------------------------------------------------------ move calendar
  console.log("-- booking_move_availability");
  const W = await mk({ d: 30 });
  const cal = await callAvail("authenticated", S, W.id, addDays(T, -2), addDays(T, 2));
  ok("is_past: day before yesterday, yesterday true; today, tomorrow, +2 false", cal.ok && same(cal.value.map((r) => r.is_past), [true, true, false, false, false]), cal.ok ? cal.value.map((r) => [r.day, r.is_past]) : cal.message);
  const helpRows = await q(`select * from public._size_availability_excluding($1, $2::date, $3::date, 7, $4::uuid)`, [SIZE, addDays(T, -2), addDays(T, 2), W.id]);
  ok("counts and blocked flags identical to the helper (only is_past differs, and only on today)", cal.ok && cal.value.every((r, i) => r.day === helpRows[i].day && r.total === helpRows[i].total && r.committed === helpRows[i].committed && r.blocked === helpRows[i].blocked && r.is_past === (r.day < T)) && helpRows.find((r) => r.day === T)?.is_past === true);
  const live = await q(`select day, is_past from public.size_availability($1, $2::date, $3::date, 7)`, [SIZE, addDays(T, -1), addDays(T, 1)]);
  ok("size_availability (online and phone bookings) still marks today as past", same(live.map((r) => r.is_past), [true, true, false]), live);
  const fc = await callAvail("authenticated", O, W.id, addDays(T, 150), addDays(T, 211));
  ok("owner: 62 days, too_far exactly after today + 180", fc.ok && fc.value.length === 62 && fc.value.every((r) => r.too_far === (r.day > addDays(T, 180))) && fc.value.some((r) => r.too_far));
  ok("63 days: 22023", (await callAvail("authenticated", S, W.id, addDays(T, 150), addDays(T, 212))).code === "22023");

  // ------------------------------------------------------------------ blocked today
  console.log("-- blocked days");
  const B = await mk({ d: 40 });
  const [{ id: blk }] = await q(`insert into public.calendar_blocks (size, start_date, end_date, reason, created_by) values ($1, $2::date, $2::date, 'same-day probe', $3) returning id::text`, [SIZE, T, O]);
  const rb = await mv(B, 0);
  ok("full-day block on today: refused (blocked), booking unchanged", refusedWith(rb, "blocked") && (await bookingRow(B.id)).delivery_date === B.delivery, rb.hint ?? "allowed");
  const calB = await callAvail("authenticated", S, B.id, T, T);
  ok("move calendar: today shows blocked, not past", calB.ok && calB.value[0].blocked === true && calB.value[0].is_past === false, calB.value?.[0]);
  await q(`delete from public.calendar_blocks where id = $1`, [blk]);
  const [{ id: blk2 }] = await q(`insert into public.calendar_blocks (size, start_date, end_date, reason, created_by) values (null, $1::date, $1::date, 'same-day probe pickup', $2) returning id::text`, [addDays(T, 7), O]);
  ok("full-day block (all sizes) on the new pickup day (today+7): refused (blocked)", refusedWith(await mv(B, 0), "blocked"));
  await q(`delete from public.calendar_blocks where id = $1`, [blk2]);
  const [{ id: blk5 }] = await q(`insert into public.calendar_blocks (size, start_date, end_date, reason, created_by) values (null, $1::date, $1::date, 'same-day probe 5-day pickup', $2) returning id::text`, [addDays(T, 5), O]);
  const c5 = await callAvail("authenticated", S, F5.id, T, T);
  const c7 = await callAvail("authenticated", S, B.id, T, T);
  ok("move calendar uses each booking's own length: block on today+5 closes today for the 5-day booking, not the 7-day one", c5.ok && c7.ok && c5.value[0].blocked === true && c7.value[0].blocked === false, [c5.value?.[0]?.blocked, c7.value?.[0]?.blocked]);
  await q(`delete from public.calendar_blocks where id = $1`, [blk5]);
  await q(`insert into public.calendar_blocks (size, start_date, end_date, reason, created_by, start_time, end_time) values (null, $1::date, $1::date, 'same-day probe timed', $2, '08:00', '10:00')`, [T, O]);
  const rt = await mv(B, 0);
  ok("a time-of-day block today does not stop it (as before)", rt.ok, rt.message);

  // ------------------------------------------------------------------ full today, self-exclusion
  console.log("-- today full: refused, but a booking never blocks itself");
  const SELF = await mk({ d: 3 }); // window [3, 10] overlaps today's [0, 7]
  const OTHER = await mk({ d: 60 }); // window [60, 67] does not
  const { f: toFill } = await free(T, 7);
  for (let i = 0; i < toFill; i++) await mk({ d: 0, noJob: true });
  const liveToday = (await q(`select total - committed as f from public.size_availability($1, $2::date, $2::date, 7)`, [SIZE, T]))[0].f;
  console.log(`   filled ${toFill} throwaway bookings; free today now ${(await free(T, 7)).f} (size_availability says ${liveToday})`);
  ok("today is full by the live count (the check below is not vacuous)", (await free(T, 7)).f === 0 && liveToday === 0);
  const ro = await mv(OTHER, 0);
  ok("another booking onto full today: refused (unavailable), nothing changed", refusedWith(ro, "unavailable") && (await bookingRow(OTHER.id)).delivery_date === OTHER.delivery && (await movesOf(OTHER.id)).length === 0, ro.hint ?? "allowed");
  const cs = await callAvail("authenticated", S, SELF.id, T, T);
  const co = await callAvail("authenticated", S, OTHER.id, T, T);
  ok("move calendar today: one unit free for the overlapping booking, none for the other", cs.ok && co.ok && cs.value[0].total - cs.value[0].committed === 1 && co.value[0].total - co.value[0].committed === 0, [cs.value?.[0], co.value?.[0]]);
  const rs = await mv(SELF, 0);
  ok("the overlapping booking moves onto full today (it does not count itself)", rs.ok && rs.value.new_delivery_date === T, rs.message);

  // ------------------------------------------------------------------ who may call
  console.log("-- who may move a booking to today");
  const V = await mk({ d: 50 });
  for (const [label, role, sub] of [
    ["driver D", "authenticated", D],
    ["inactive driver X", "authenticated", X],
    ["customer U", "authenticated", U],
    ["authenticated with no subject", "authenticated", null],
  ]) {
    ok(`${label}: staff_move_booking 42501`, denied(await callMove(role, sub, { id: V.id, to: T, expected: V.delivery })));
    ok(`${label}: booking_move_availability 42501`, denied(await callAvail(role, sub, V.id, T, addDays(T, 1))));
  }
  for (const [label, role, sub] of [["anon", "anon", null], ["anon with a staff subject", "anon", S], ["service_role", "service_role", null]]) {
    const m1 = await callMove(role, sub, { id: V.id, to: T, expected: V.delivery });
    const a1 = await callAvail(role, sub, V.id, T, addDays(T, 1));
    ok(`${label}: permission denied on both (no EXECUTE)`, denied(m1) && /permission denied/.test(m1.message) && denied(a1) && /permission denied/.test(a1.message), [m1.message, a1.message]);
  }
  ok("after all of that the booking is where it was, with no audit row", (await bookingRow(V.id)).delivery_date === V.delivery && (await movesOf(V.id)).length === 0);
  const hc = await attempt(() => as("authenticated", S, () => q(`select * from public._size_availability_excluding('10yd', $1::date, $1::date, 7, null)`, [T])));
  ok("staff still cannot call the helper directly", denied(hc) && /permission denied/.test(hc.message));

  console.log("-- real rows untouched inside the transaction");
  const fixtureBookings = (await q(`select b.id from public.bookings b join public.customers cu on cu.id = b.customer_id where cu.full_name like $1 or cu.id = $2`, [`moves-same-day-probe-${TAG}-%`, custU])).map((r) => r.id);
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
ok("row counts identical", same(end.counts, before.counts), end.counts);
ok("real bookings, jobs, units and change requests identical", same(end.real, before.real));
ok("no fixture accounts left", end.fixtures === 0, end.fixtures);
ok("size_availability, create_booking, staff_create_booking, staff_create_pay_link_booking, _create_booking_core, helper, yard_today identical", same(end.untouched, before.untouched));
ok(
  applied ? "live functions unchanged by the probe" : "staff_move_booking and booking_move_availability back to the 20261210000000 versions",
  end.move?.md5 === before.move?.md5 && end.avail?.md5 === before.avail?.md5 && end.move?.acl === before.move?.acl && end.avail?.acl === before.avail?.acl,
);
ok("migration history untouched", end.migrations === before.migrations && end.applied === before.applied, end.migrations);
await c.end();

console.log(failures ? `\n${failures} CHECK(S) FAILED` : "\nALL CHECKS PASSED, EVERYTHING ROLLED BACK");
process.exit(failures ? 1 : 0);
