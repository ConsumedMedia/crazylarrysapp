// Rolled-back probe for supabase/migrations/20261208000000_driver_calendar_jobs.sql.
//
//   node --use-system-ca scripts/probe-driver-calendar.mjs     (repo root; reads DATABASE_URL from .env.local)
//
// Everything runs in ONE transaction that is always rolled back (finally): the
// migration itself and every throwaway fixture (accounts, drivers, customers,
// units, bookings, jobs). Real rows are only READ, as role authenticated with
// real claims. Prints ids shortened, never names, emails or phone numbers of
// real customers.
//
// Safe to re-run after the migration is applied: it then skips applying it and
// probes the live definition.
// PROBE_MIGRATION overrides the file (mutation runs only: point it at a deliberately broken copy).
import fs from "node:fs";
import crypto from "node:crypto";
import pg from "pg";

const MIGRATION = process.env.PROBE_MIGRATION || "supabase/migrations/20261208000000_driver_calendar_jobs.sql";
const VERSION = "20261208000000";
const SIG = "public.driver_calendar_jobs(date,date)";
const MARCUS = "a1010b9b-2268-49a5-9118-0ef82ea5442a"; // active plain driver with real jobs
const LARRY = "923ed11f-196b-4939-9639-f576b4d88c87"; // owner with an active driver row
const INACTIVE_SEED = ["63055770-1dd4-4316-a1fc-11decccffe34", "457ad928-d96b-409f-a1da-22c0179d0da4"]; // inactive plain drivers
const TAG = crypto.randomUUID().slice(0, 8);
const SECRET = `cal-secret-${TAG}`; // planted in every hidden field of the fixtures
const FIXTURE_LIKE = "driver-calendar-probe-%";
const mail = (who) => `driver-calendar-probe-${TAG}-${who}@example.com`;
const short = (id) => (id == null ? null : String(id).slice(0, 8));

const LIMITED = ["job_id", "job_type", "job_status", "scheduled_date", "route_order", "driver_id", "driver_name", "is_mine", "full_detail", "size", "delivery_address", "unit_number", "job_tags"];
const HIDDEN = ["booking_id", "booking_status", "payment_status", "customer_name", "customer_company", "customer_phone", "customer_email", "placement_notes", "debris_type"];
const COLUMNS = [...LIMITED, ...HIDDEN];
const ACL = "{postgres=X/postgres,authenticated=X/postgres}";
const POLICY_TABLES = ["jobs", "bookings", "customers", "drivers", "dumpsters", "profiles"];
const COUNTED_TABLES = ["profiles", "drivers", "customers", "dumpsters", "bookings", "jobs"];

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
const lf = (s) => (s == null ? s : s.replace(/\r\n/g, "\n"));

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
    return { ok: false, code: e.code, message: e.message };
  }
}
/** Runs fn as `role` with the given JWT subject (null = no subject). */
async function as(role, sub, fn) {
  await c.query(`set local role ${role}`);
  const claims = sub ? { sub, role, aud: "authenticated" } : { role };
  await q(`select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`, [JSON.stringify(claims), sub ?? ""]);
  // On an error the transaction is aborted: the caller's attempt() rolls back
  // to its savepoint, which also undoes the SET LOCAL role and the claims.
  const value = await fn();
  await c.query("reset role");
  await q(`select set_config('request.jwt.claims', '', true), set_config('request.jwt.claim.sub', '', true)`);
  return value;
}
/** Runs sql as postgres with an owner's claims, so the profile role-change triggers see a real owner. */
async function asOwnerClaims(ownerId, sql, params) {
  await q(`select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`, [
    JSON.stringify({ sub: ownerId, role: "authenticated", aud: "authenticated" }),
    ownerId,
  ]);
  await q(sql, params);
  await q(`select set_config('request.jwt.claims', '', true), set_config('request.jwt.claim.sub', '', true)`);
}
const cal = (role, sub, from, to) =>
  attempt(() => as(role, sub, () => q(`select * from public.driver_calendar_jobs($1::date, $2::date)`, [from, to])));
const refused = (r) => !r.ok && r.code === "42501";
const badRange = (r) => !r.ok && r.code === "22023";

const fnRow = async () =>
  (
    await q(
      `select p.prosrc as src, p.proacl::text as acl, p.prosecdef as definer, p.proconfig::text as config,
              pg_get_userbyid(p.proowner) as owner, p.provolatile as volatility, l.lanname as lang,
              pg_get_function_result(p.oid) as result,
              has_function_privilege('anon', p.oid, 'execute') as anon_x,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
              has_function_privilege('service_role', p.oid, 'execute') as svc_x,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public_x
         from pg_proc p join pg_language l on l.oid = p.prolang where p.oid = to_regprocedure($1)`,
      [SIG],
    )
  )[0] ?? null;

async function snapshot() {
  await c.query("begin transaction read only");
  try {
    const counts = {};
    for (const t of COUNTED_TABLES) counts[t] = (await q(`select count(*)::int as n from public.${t}`))[0].n;
    counts.authUsers = (await q(`select count(*)::int as n from auth.users`))[0].n;
    return {
      counts,
      policies: (
        await q(
          `select md5(string_agg(tablename || '|' || policyname || '|' || cmd || '|' || roles::text || '|' || coalesce(qual, '') || '|' || coalesce(with_check, ''), E'\n' order by tablename, policyname)) as m,
                  count(*)::int as n
             from pg_policies where schemaname = 'public' and tablename = any($1)`,
          [POLICY_TABLES],
        )
      )[0],
      jobsDriverPolicy: (await q(`select qual from pg_policies where schemaname = 'public' and tablename = 'jobs' and policyname = 'jobs: driver reads assigned jobs'`))[0]?.qual ?? null,
      jobs: (await q(`select md5(string_agg(id::text || status::text || coalesce(driver_id::text, ''), ',' order by id)) as m from public.jobs`))[0].m,
      fixtures: (await q(`select count(*)::int as n from auth.users where email like $1`, [FIXTURE_LIKE]))[0].n,
      fn: await fnRow(),
      migrations: (await q(`select count(*)::int as n from supabase_migrations.schema_migrations`))[0].n,
      applied: (await q(`select count(*)::int as n from supabase_migrations.schema_migrations where version = $1`, [VERSION]))[0].n === 1,
    };
  } finally {
    await c.query("rollback");
  }
}

await c.connect();
const before = await snapshot();
const applied = !!before.fn;
ok("migration history agrees with the catalog", applied === before.applied, { fn: applied, recorded: before.applied });
try {
  await c.query("begin");
  await c.query("set local lock_timeout = '5s'");
  if (applied) console.log("-- migration already applied: probing the live definition");
  else {
    console.log("-- apply the migration inside this transaction");
    await c.query(fs.readFileSync(MIGRATION, "utf8"));
  }

  console.log("-- catalog");
  const f = await fnRow();
  ok("function exists", !!f);
  ok("SECURITY DEFINER, plpgsql, STABLE, search_path=public, owner postgres", !!f && f.definer && f.lang === "plpgsql" && f.volatility === "s" && f.config === "{search_path=public}" && f.owner === "postgres", f && [f.definer, f.lang, f.volatility, f.config, f.owner]);
  ok(`ACL exactly ${ACL}`, f?.acl === ACL, f?.acl);
  ok("EXECUTE: authenticated yes; anon, service_role, PUBLIC no", !!f && f.auth_x && !f.anon_x && !f.svc_x && !f.public_x, f && { auth: f.auth_x, anon: f.anon_x, svc: f.svc_x, public: f.public_x });
  const cols = [...(f?.result ?? "").matchAll(/(?:\(|, )([a-z_]+) /g)].map((m) => m[1]);
  ok("returns exactly the planned columns, in order", same(cols, COLUMNS), cols);
  ok("driver check requires d.active right after d.profile_id = auth.uid() (schema-guard pattern)", /d\.profile_id = auth\.uid\(\)\s+and d\.active/.test(f?.src ?? ""));
  const pol = (await q(`select md5(string_agg(tablename || '|' || policyname || '|' || cmd || '|' || roles::text || '|' || coalesce(qual, '') || '|' || coalesce(with_check, ''), E'\n' order by tablename, policyname)) as m, count(*)::int as n from pg_policies where schemaname = 'public' and tablename = any($1)`, [POLICY_TABLES]))[0];
  ok("RLS policies on jobs, bookings, customers, drivers, dumpsters, profiles unchanged", same(pol, before.policies), pol);
  const jp = (await q(`select qual from pg_policies where schemaname = 'public' and tablename = 'jobs' and policyname = 'jobs: driver reads assigned jobs'`))[0]?.qual;
  ok('"jobs: driver reads assigned jobs" unchanged (not widened)', lf(jp) === lf(before.jobsDriverPolicy) && /d\.active/.test(jp ?? ""));

  console.log("-- real data, read only: Marcus (active plain driver), Larry (owner), the two inactive seed drivers");
  // A 42-day window ending on the latest live job of a driver other than
  // Marcus, so the "other drivers' rows are limited" checks see real rows.
  const [win] = await q(
    `select (max(j.scheduled_date) - 41)::text as f, max(j.scheduled_date)::text as t
       from public.jobs j join public.bookings b on b.id = j.booking_id
       left join public.drivers d on d.id = j.driver_id
      where j.status <> 'cancelled' and b.status <> 'cancelled' and d.profile_id is distinct from $1`,
    [MARCUS],
  );
  const R_FROM = win.f;
  const R_TO = win.t;
  console.log(`   window ${R_FROM}..${R_TO}`);
  const marcus = await cal("authenticated", MARCUS, R_FROM, R_TO);
  const larry = await cal("authenticated", LARRY, R_FROM, R_TO);
  ok("Marcus may call it", marcus.ok, marcus.message);
  ok("Larry may call it", larry.ok, larry.message);
  if (marcus.ok && larry.ok) {
    const m = marcus.value;
    const l = larry.value;
    const mine = m.filter((r) => r.is_mine);
    const others = m.filter((r) => !r.is_mine);
    console.log(`   Marcus: ${m.length} rows (${mine.length} his, ${others.length} other drivers'); Larry: ${l.length} rows`);
    ok("the window holds real jobs of Marcus AND of another driver (checks below are not vacuous)", mine.length > 0 && others.length > 0, [mine.length, others.length]);
    ok("Marcus and Larry get the same job ids", same(m.map((r) => r.job_id), l.map((r) => r.job_id)));
    ok("Marcus: full detail exactly on his own jobs", m.every((r) => r.full_detail === r.is_mine));
    ok("Marcus: every hidden column NULL on other drivers' jobs", others.every((r) => HIDDEN.every((k) => r[k] === null)));
    ok("Marcus: every other driver's row still has type, date, size, address and job tags", others.every((r) => r.job_type && r.scheduled_date && r.size && r.delivery_address && Array.isArray(r.job_tags)));
    ok("Marcus: his own rows carry the customer name and booking id", mine.every((r) => r.customer_name !== null && r.booking_id !== null));
    ok("Larry (owner): full detail on every row", l.every((r) => r.full_detail && r.customer_name !== null && r.booking_id !== null));
    ok("no cancelled job and no job on a cancelled booking (Larry's rows)", l.every((r) => r.job_status !== "cancelled" && r.booking_status !== "cancelled"));
    const rls = await attempt(() =>
      as("authenticated", MARCUS, () =>
        q(
          `select j.id from public.jobs j join public.bookings b on b.id = j.booking_id
            where j.scheduled_date between $1 and $2 and j.status <> 'cancelled' and b.status <> 'cancelled' order by j.id`,
          [R_FROM, R_TO],
        ),
      ),
    );
    ok("Marcus's own rows = what RLS already lets him read in that range", rls.ok && same(mine.map((r) => r.job_id).sort(), rls.value.map((r) => r.id)), rls.ok ? rls.value.length : rls.message);
    const staffView = await attempt(() =>
      as("authenticated", LARRY, () =>
        q(
          `select j.id from public.jobs j join public.bookings b on b.id = j.booking_id
            where j.scheduled_date between $1 and $2 and j.status <> 'cancelled' and b.status <> 'cancelled' order by j.id`,
          [R_FROM, R_TO],
        ),
      ),
    );
    ok("Larry's rows = every live job staff RLS shows in that range", staffView.ok && same(l.map((r) => r.job_id).sort(), staffView.value.map((r) => r.id)));
  }
  for (const id of INACTIVE_SEED) ok(`inactive seed driver ${short(id)}: refused (42501)`, refused(await cal("authenticated", id, R_FROM, R_TO)));

  console.log("-- throwaway fixtures (2099-03): plain drivers A and B, inactive C, owner O (active driver row), owner P (inactive driver row), staff S (no driver row), customer U");
  async function account(who, role) {
    const [{ id }] = await q(
      `insert into auth.users (id, aud, role, email, email_confirmed_at) values (gen_random_uuid(), 'authenticated', 'authenticated', $1, now()) returning id::text`,
      [mail(who)],
    );
    await q(`delete from public.profiles where id = $1`, [id]);
    await q(`insert into public.profiles (id, role, full_name, hidden_from_users) values ($1, $2::public.user_role, $3, true)`, [id, role, `Calendar probe ${who}`]);
    return id;
  }
  async function driverRow(profileId, who, active) {
    return (await q(`insert into public.drivers (profile_id, full_name, active) values ($1, $2, $3) returning id::text`, [profileId, `Calendar probe driver ${who}`, active]))[0].id;
  }
  let unitSeq = 0;
  async function job(who, { driver, type = "delivery", date, status = "assigned", bookingStatus = "confirmed", route = null, noUnit = false }) {
    const n = ++unitSeq;
    const [{ id: customer }] = await q(
      `insert into public.customers (full_name, company_name, phone, email) values ($1, $2, $3, $4) returning id::text`,
      [`${SECRET} name ${who}`, `${SECRET} company ${who}`, `${SECRET} phone`, `${SECRET}-${who}@example.com`],
    );
    const dumpster = noUnit ? null : (await q(`insert into public.dumpsters (unit_number, size) values ($1, '20yd') returning id::text`, [`calprobe-${TAG}-${n}`]))[0].id;
    const [{ id: booking }] = await q(
      `insert into public.bookings (customer_id, dumpster_id, size_requested, delivery_address, delivery_date, pickup_date, status, source,
                                    placement_notes, debris_type, job_tags, payment_status)
       values ($1, $2, '20yd', $3, $4::date, $4::date + 7, $5::public.booking_status, 'staff', $6, $7, array['heavy'], 'paid') returning id::text`,
      [customer, dumpster, `${n} Calendar Probe Rd`, date, bookingStatus, `${SECRET} notes ${who}`, `${SECRET} debris ${who}`],
    );
    const [{ id }] = await q(
      `insert into public.jobs (booking_id, type, driver_id, scheduled_date, status, route_order) values ($1, $2::public.job_type, $3, $4, $5::public.job_status, $6) returning id::text`,
      [booking, type, driver, date, status, route],
    );
    return { id, booking, unit: noUnit ? null : `calprobe-${TAG}-${n}`, address: `${n} Calendar Probe Rd` };
  }

  const ids = {};
  ids.A = await account("a", "driver");
  ids.B = await account("b", "driver");
  ids.C = await account("c", "driver");
  ids.O = await account("o", "owner");
  ids.P = await account("p", "owner");
  ids.S = await account("s", "staff");
  ids.U = await account("u", "customer");
  const dA = await driverRow(ids.A, "a", true);
  const dB = await driverRow(ids.B, "b", true);
  const dC = await driverRow(ids.C, "c", false);
  const dO = await driverRow(ids.O, "o", true);
  const dP = await driverRow(ids.P, "p", false);
  await q(`insert into public.customers (profile_id, full_name) values ($1, 'Calendar probe customer u')`, [ids.U]);

  const J = {
    a1: await job("a1", { driver: dA, date: "2099-03-02", route: 1 }),
    a2: await job("a2", { driver: dA, type: "pickup", date: "2099-03-02", route: 2, status: "completed" }),
    b1: await job("b1", { driver: dB, type: "pickup", date: "2099-03-03", route: 1 }),
    c1: await job("c1", { driver: dC, date: "2099-03-03", status: "completed" }),
    o1: await job("o1", { driver: dO, date: "2099-03-05", route: 1 }),
    un: await job("un", { driver: null, date: "2099-03-04", status: "unassigned", noUnit: true }), // no unit yet: must still be returned
    // never returned
    aCancelled: await job("ax", { driver: dA, date: "2099-03-02", status: "cancelled" }),
    bOnCancelledBooking: await job("bx", { driver: dB, date: "2099-03-02", bookingStatus: "cancelled" }),
    unOnCancelledBooking: await job("ux", { driver: null, date: "2099-03-06", status: "unassigned", bookingStatus: "cancelled" }),
    bBefore: await job("bb", { driver: dB, date: "2099-02-28" }),
    bAfter: await job("ba", { driver: dB, date: "2099-04-12" }),
  };
  const LIVE = ["a1", "a2", "b1", "c1", "o1", "un"];
  const FROM = "2099-03-01";
  const TO = "2099-04-11"; // 42 days inclusive
  const fixtureIds = new Set(Object.values(J).map((j) => j.id));
  const nameOf = Object.fromEntries(Object.entries(J).map(([k, v]) => [v.id, k]));
  const keys = (rows) => rows.filter((r) => fixtureIds.has(r.job_id)).map((r) => nameOf[r.job_id]);
  const fixtureRows = (rows) => rows.filter((r) => fixtureIds.has(r.job_id));
  const ownerOf = { a1: dA, a2: dA, b1: dB, c1: dC, o1: dO, un: null };

  async function expectView(label, sub, mineDriver, fullForAll) {
    const r = await cal("authenticated", sub, FROM, TO);
    ok(`${label}: may call it`, r.ok, r.message);
    if (!r.ok) return;
    const rows = fixtureRows(r.value);
    ok(`${label}: exactly the six live fixture jobs, in date/stop order (no cancelled job, no cancelled booking, nothing outside the range)`, same(keys(r.value), ["a1", "a2", "b1", "c1", "un", "o1"]), keys(r.value));
    ok(`${label}: nothing outside ${FROM}..${TO}`, r.value.every((x) => x.scheduled_date >= FROM && x.scheduled_date <= TO));
    for (const row of rows) {
      const k = nameOf[row.job_id];
      const mine = mineDriver !== null && ownerOf[k] === mineDriver;
      const full = fullForAll || mine;
      ok(`${label} / ${k}: is_mine=${mine}, full_detail=${full}`, row.is_mine === mine && row.full_detail === full, [row.is_mine, row.full_detail]);
      ok(`${label} / ${k}: limited columns present (type, status, date, size, address, unit, tags, driver)`,
        row.job_type && row.job_status && row.size === "20yd" && row.delivery_address === J[k].address && row.unit_number === J[k].unit && same(row.job_tags, ["heavy"]) &&
          (k === "un" ? row.driver_id === null && row.driver_name === null : row.driver_id === ownerOf[k] && row.driver_name === `Calendar probe driver ${k[0]}`));
      if (full) {
        ok(`${label} / ${k}: every hidden column filled`,
          row.booking_id === J[k].booking && row.booking_status === "confirmed" && row.payment_status === "paid" && row.customer_name === `${SECRET} name ${k}` &&
            row.customer_company === `${SECRET} company ${k}` && row.customer_phone === `${SECRET} phone` && row.customer_email === `${SECRET}-${k}@example.com` &&
            row.placement_notes === `${SECRET} notes ${k}` && row.debris_type === `${SECRET} debris ${k}`);
      } else {
        ok(`${label} / ${k}: every hidden column NULL`, HIDDEN.every((h) => row[h] === null), HIDDEN.filter((h) => row[h] !== null));
        ok(`${label} / ${k}: the planted secret appears nowhere in the row`, !JSON.stringify(row).includes(SECRET));
      }
    }
    return rows;
  }

  console.log("-- plain driver A");
  const aRows = await expectView("A", ids.A, dA, false);
  ok("A: the stop order is returned for other drivers' jobs too", aRows?.find((r) => nameOf[r.job_id] === "b1")?.route_order === 1);
  console.log("-- plain driver B");
  await expectView("B", ids.B, dB, false);
  console.log("-- owner O with an active driver row (admin privileges)");
  await expectView("O", ids.O, dO, true);
  console.log("-- owner P with an INACTIVE driver row");
  await expectView("P", ids.P, null, true);
  console.log("-- staff S with no driver row");
  await expectView("S", ids.S, null, true);

  console.log("-- refused");
  const rc = await cal("authenticated", ids.C, FROM, TO);
  ok("inactive plain driver C: 42501, nothing returned", refused(rc), rc.code ?? "allowed");
  const ru = await cal("authenticated", ids.U, FROM, TO);
  ok("customer U: 42501", refused(ru), ru.code ?? "allowed");
  const rn = await cal("authenticated", null, FROM, TO);
  ok("role authenticated with no subject: 42501", refused(rn), rn.code ?? "allowed");
  const ra = await cal("anon", null, FROM, TO);
  ok("anon: permission denied (no EXECUTE)", refused(ra) && /permission denied/.test(ra.message), ra.message ?? "allowed");
  const raA = await cal("anon", ids.A, FROM, TO);
  ok("anon even with a driver's subject: permission denied", refused(raA) && /permission denied/.test(raA.message), raA.message ?? "allowed");
  const rs = await cal("service_role", null, FROM, TO);
  ok("service_role: permission denied (no EXECUTE)", refused(rs) && /permission denied/.test(rs.message), rs.message ?? "allowed");

  console.log("-- A deactivated, then B removed the way remove_staff_user does it (role customer + inactive), each in a savepoint");
  await c.query("savepoint deact");
  await q(`update public.drivers set active = false where id = $1`, [dA]);
  const rAoff = await cal("authenticated", ids.A, FROM, TO);
  await c.query("rollback to savepoint deact");
  await c.query("release savepoint deact");
  ok("A after deactivation: 42501", refused(rAoff), rAoff.code ?? "allowed");
  const rAon = await cal("authenticated", ids.A, FROM, TO);
  ok("A active again: allowed", rAon.ok, rAon.message);
  await c.query("savepoint removed");
  await asOwnerClaims(ids.P, `update public.profiles set role = 'customer', removed_at = now() where id = $1`, [ids.B]);
  await q(`update public.drivers set active = false where id = $1`, [dB]);
  const rBoff = await cal("authenticated", ids.B, FROM, TO);
  await c.query("rollback to savepoint removed");
  await c.query("release savepoint removed");
  ok("B after removal: 42501", refused(rBoff), rBoff.code ?? "allowed");
  await c.query("savepoint demoted");
  await asOwnerClaims(ids.P, `update public.profiles set role = 'driver' where id = $1`, [ids.O]);
  const rOdemoted = await cal("authenticated", ids.O, FROM, TO);
  await c.query("rollback to savepoint demoted");
  await c.query("release savepoint demoted");
  ok("O demoted to driver: other drivers' jobs limited again", rOdemoted.ok && fixtureRows(rOdemoted.value).every((r) => r.full_detail === r.is_mine) && fixtureRows(rOdemoted.value).filter((r) => !r.is_mine).every((r) => r.customer_name === null), rOdemoted.message);

  console.log("-- ranges");
  ok("42 days (2099-03-01..2099-04-11): allowed", (await cal("authenticated", ids.A, FROM, TO)).ok);
  ok("43 days: 22023", badRange(await cal("authenticated", ids.A, FROM, "2099-04-12")));
  ok("from after to: 22023", badRange(await cal("authenticated", ids.A, "2099-03-05", "2099-03-04")));
  ok("null from: 22023", badRange(await cal("authenticated", ids.A, null, TO)));
  ok("null to: 22023", badRange(await cal("authenticated", ids.A, FROM, null)));
  const one = await cal("authenticated", ids.A, "2099-03-02", "2099-03-02");
  ok("one day: only that day's live jobs (a1, a2)", one.ok && same(keys(one.value), ["a1", "a2"]), one.ok ? keys(one.value) : one.message);
  ok("range check runs after the access check (inactive C with a bad range: 42501)", refused(await cal("authenticated", ids.C, "2099-03-05", "2099-03-01")));
  const edge = await cal("authenticated", ids.B, "2099-02-28", "2099-02-28");
  ok("range start is inclusive (B's 2099-02-28 job)", edge.ok && same(keys(edge.value), ["bBefore"]), edge.ok ? keys(edge.value) : edge.message);
  const edge2 = await cal("authenticated", ids.B, "2099-04-12", "2099-04-12");
  ok("range end is inclusive (B's 2099-04-12 job)", edge2.ok && same(keys(edge2.value), ["bAfter"]), edge2.ok ? keys(edge2.value) : edge2.message);

  console.log("-- writes: the function reads only");
  const jobsAfter = (await q(`select md5(string_agg(id::text || status::text || coalesce(driver_id::text, ''), ',' order by id)) as m from public.jobs where not (id = any($1::uuid[]))`, [[...fixtureIds]]))[0].m;
  const jobsBefore = before.jobs;
  ok("real jobs untouched inside the transaction", jobsAfter === jobsBefore);
} finally {
  await c.query("rollback").catch(() => {});
}

console.log("-- after ROLLBACK");
const end = await snapshot();
ok("row counts identical (profiles, drivers, customers, dumpsters, bookings, jobs, auth.users)", same(end.counts, before.counts), end.counts);
ok("jobs (id, status, driver) identical", end.jobs === before.jobs);
ok("RLS policies identical", same(end.policies, before.policies));
ok("no fixture accounts left", end.fixtures === 0, end.fixtures);
ok(applied ? "function still present (it was applied before)" : "nothing left behind: function absent", applied ? !!end.fn && end.fn.src === before.fn.src && end.fn.acl === before.fn.acl : end.fn === null);
ok("migration history untouched", end.migrations === before.migrations && end.applied === before.applied, end.migrations);
await c.end();

console.log(failures ? `\n${failures} CHECK(S) FAILED` : "\nALL CHECKS PASSED, EVERYTHING ROLLED BACK");
process.exit(failures ? 1 : 0);
