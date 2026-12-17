// Read-only check of the APPLIED 20261210000000_booking_moves migration.
//
//   node --use-system-ca scripts/check-booking-moves-applied.mjs   (repo root; reads DATABASE_URL from .env.local)
//
// One READ ONLY transaction, rolled back. It reads the catalogs, then switches
// to role authenticated (or anon / service_role) with real claims only to call
// the functions. booking_move_availability only reads. staff_move_booking is
// only called in ways it refuses before writing anything (unknown booking, no
// staff session); a READ ONLY transaction could not write anyway. Nothing is
// moved and nothing is sent. Prints counts, dates and short ids, never
// customer names, phones or emails.
import fs from "node:fs";
import crypto from "node:crypto";
import pg from "pg";

pg.types.setTypeParser(1082, (v) => v);

const VERSION = "20261210000000";
const SIG_MOVE = "public.staff_move_booking(uuid,date,date,text,boolean,uuid,uuid,text)";
const SIG_AVAIL = "public.booking_move_availability(uuid,date,date)";
const SIG_HELP = "public._size_availability_excluding(dumpster_size,date,date,integer,uuid)";
const SIG_SIZE = "public.size_availability(dumpster_size,date,date,integer)";
const SIZE_AVAIL_MD5 = "cdc1125bcbaf286e2e5d3c59848872bb"; // live size_availability before this migration (read 2026-12-10)
const MARCUS = "a1010b9b-2268-49a5-9118-0ef82ea5442a"; // active plain driver
const LARRY = "923ed11f-196b-4939-9639-f576b4d88c87"; // owner
const ACL = "{postgres=X/postgres,authenticated=X/postgres}";
const norm = (s) => (s ?? "").replace(/--[^\n]*/g, "").replace(/\s+/g, " ").trim();
const EXCLUDE_LINE = " and b.id is distinct from p_exclude_booking";
const addDays = (ymd, n) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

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
async function callAs(role, sub, sql, params) {
  const name = `r${++sp}`;
  await c.query(`savepoint ${name}`);
  try {
    await c.query(`set local role ${role}`);
    await q(`select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`, [
      JSON.stringify(sub ? { sub, role, aud: "authenticated" } : { role }),
      sub ?? "",
    ]);
    return { ok: true, rows: await q(sql, params) };
  } catch (e) {
    return { ok: false, code: e.code, message: e.message };
  } finally {
    await c.query(`rollback to savepoint ${name}`);
  }
}
const fnRow = async (sig) =>
  (
    await q(
      `select p.prosrc as src, md5(p.prosrc) as md5, p.proacl::text as acl, p.prosecdef as definer, p.proconfig::text as config, l.lanname as lang,
              p.provolatile as volatility, pg_get_userbyid(p.proowner) as owner,
              has_function_privilege('anon', p.oid, 'execute') as anon_x,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
              has_function_privilege('service_role', p.oid, 'execute') as svc_x,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public_x
         from pg_proc p join pg_language l on l.oid = p.prolang where p.oid = to_regprocedure($1)`,
      [sig],
    )
  )[0] ?? null;

await c.connect();
await c.query("begin transaction read only");
try {
  const [m] = await q(`select count(*)::int as n from supabase_migrations.schema_migrations where version = $1`, [VERSION]);
  ok(`${VERSION} is recorded as applied`, m.n === 1, m.n);

  console.log("-- catalog");
  const move = await fnRow(SIG_MOVE);
  const avail = await fnRow(SIG_AVAIL);
  const help = await fnRow(SIG_HELP);
  const size = await fnRow(SIG_SIZE);
  for (const [name, f, vol] of [["staff_move_booking", move, "v"], ["booking_move_availability", avail, "s"]]) {
    ok(`${name}: exists`, !!f);
    ok(`${name}: SECURITY DEFINER, plpgsql, ${vol === "v" ? "VOLATILE" : "STABLE"}, search_path=public, owner postgres`, !!f && f.definer && f.lang === "plpgsql" && f.volatility === vol && f.config === "{search_path=public}" && f.owner === "postgres", f && [f.definer, f.lang, f.volatility, f.config, f.owner]);
    ok(`${name}: ACL exactly ${ACL}`, f?.acl === ACL, f?.acl);
    ok(`${name}: EXECUTE for authenticated only`, !!f && f.auth_x && !f.anon_x && !f.svc_x && !f.public_x);
  }
  ok("_size_availability_excluding: INVOKER, search_path=public, no API role may execute", !!help && !help.definer && help.config === "{search_path=public}" && !help.auth_x && !help.anon_x && !help.svc_x && !help.public_x);
  ok("size_availability unchanged (md5 of its body)", size?.md5 === SIZE_AVAIL_MD5, size?.md5);
  ok("the helper is the live size_availability body plus exactly the one exclusion line", !!help && norm(help.src).split(EXCLUDE_LINE).length === 2 && norm(help.src).replace(EXCLUDE_LINE, "") === norm(size?.src));
  ok("staff_move_booking takes the per-size booking lock", /pg_advisory_xact_lock\(hashtext\('cl_booking:' \|\| v_size::text\)\)/.test(move?.src ?? ""));
  const [en] = await q(`select exists (select 1 from pg_enum where enumtypid = 'public.notification_type'::regtype and enumlabel = 'booking_moved') as x`);
  ok("notification_type has 'booking_moved'", en.x);
  const [t] = await q(
    `select c.relrowsecurity as rls,
            has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as anon_any,
            has_table_privilege('service_role', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as svc_any,
            has_table_privilege('authenticated', c.oid, 'SELECT') as a_select,
            has_table_privilege('authenticated', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as a_write,
            (select string_agg(policyname || ' ' || cmd || ' ' || roles::text || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, ''), '; ' order by policyname)
               from pg_policies where schemaname = 'public' and tablename = 'booking_moves') as policies
       from pg_class c where c.oid = to_regclass('public.booking_moves')`,
  );
  ok("booking_moves: RLS on, staff-read policy only, SELECT for authenticated, nothing else for any API role", !!t && t.rls && t.a_select && !t.a_write && !t.anon_any && !t.svc_any && t.policies === "booking_moves: staff read SELECT {authenticated} is_staff() ", t);
  if (!t || !move || !avail || !help) {
    console.log("-- not applied (or only partly): stopping after the catalog checks");
    throw Object.assign(new Error("not applied"), { stop: true });
  }
  const [cnt] = await q(`select count(*)::int as n from public.booking_moves`);
  console.log(`   booking_moves rows: ${cnt.n}`);

  const [{ t: T }] = await q(`select public.yard_today()::text as t`);
  console.log(`-- yard today ${T}`);
  console.log("-- the helper still equals size_availability when nothing is left out");
  for (const sz of ["10yd", "15yd", "20yd"]) {
    const live = await q(`select * from public.size_availability($1, $2::date, $3::date, 7)`, [sz, addDays(T, -2), addDays(T, 59)]);
    const mine = await q(`select * from public._size_availability_excluding($1, $2::date, $3::date, 7, null)`, [sz, addDays(T, -2), addDays(T, 59)]);
    ok(`${sz}: identical rows over 62 days`, live.length === 62 && same(live, mine));
  }

  console.log("-- real accounts (role authenticated, read only)");
  const [b] = await q(`select id::text, size_requested::text as size, delivery_date, pickup_date from public.bookings where status = 'confirmed' and pickup_date is not null order by delivery_date desc limit 1`);
  if (b) {
    const days = b.pickup_date.localeCompare(b.delivery_date) >= 0 ? Math.round((Date.parse(b.pickup_date) - Date.parse(b.delivery_date)) / 86_400_000) : null;
    const from = addDays(T, 150);
    const to = addDays(T, 211);
    console.log(`   confirmed booking ${b.id.slice(0, 8)} (${b.size}, ${days} days, delivery ${b.delivery_date})`);
    const larry = await callAs("authenticated", LARRY, `select * from public.booking_move_availability($1::uuid, $2::date, $3::date)`, [b.id, from, to]);
    ok("Larry (owner) may read the move calendar: 62 days, too_far exactly after today + 180", larry.ok && larry.rows.length === 62 && larry.rows.every((r) => r.too_far === (r.day > addDays(T, 180))), larry.message);
    const near = await callAs("authenticated", LARRY, `select * from public.booking_move_availability($1::uuid, $2::date, $3::date)`, [b.id, addDays(T, -1), addDays(T, 60)]);
    const live = await q(`select * from public.size_availability($1, $2::date, $3::date, $4)`, [b.size, addDays(T, -1), addDays(T, 60), days]);
    // 20261217000000 lets moves land on today: the move calendar then marks only days before today as past.
    const [sd] = await q(`select count(*)::int as n from supabase_migrations.schema_migrations where version = '20261217000000'`);
    ok("move calendar = live size_availability for that size and length, minus the booking itself where it overlaps", near.ok && near.rows.length === 62 && near.rows.every((r, i) => {
      const l = live[i];
      const overlaps = !(b.pickup_date < r.day || addDays(r.day, days) < b.delivery_date);
      return r.day === l.day && r.total === l.total && r.blocked === l.blocked && r.is_past === (sd.n === 1 ? r.day < T : l.is_past) && r.committed === l.committed - (overlaps ? 1 : 0);
    }), near.message);
    const marcus = await callAs("authenticated", MARCUS, `select * from public.booking_move_availability($1::uuid, $2::date, $3::date)`, [b.id, from, to]);
    ok("Marcus (driver): move calendar refused (42501)", !marcus.ok && marcus.code === "42501", marcus.code ?? "allowed");
    const anon = await callAs("anon", null, `select * from public.booking_move_availability($1::uuid, $2::date, $3::date)`, [b.id, from, to]);
    ok("anon: move calendar permission denied", !anon.ok && anon.code === "42501" && /permission denied/.test(anon.message), anon.message ?? "allowed");
  } else {
    console.log("   no confirmed booking right now: move-calendar data checks skipped");
  }
  const moveArgs = [crypto.randomUUID(), addDays(T, 30), addDays(T, 20), "check script", false, crypto.randomUUID()];
  const moveSql = `select public.staff_move_booking($1::uuid, $2::date, $3::date, $4, $5, $6::uuid)`;
  const lm = await callAs("authenticated", LARRY, moveSql, moveArgs);
  ok("Larry may call staff_move_booking (unknown booking: refused with P0002 before anything is written)", !lm.ok && lm.code === "P0002", lm.code ?? "allowed");
  const mm = await callAs("authenticated", MARCUS, moveSql, moveArgs);
  ok("Marcus (driver): staff_move_booking refused (42501)", !mm.ok && mm.code === "42501", mm.code ?? "allowed");
  const am = await callAs("anon", null, moveSql, moveArgs);
  ok("anon: staff_move_booking permission denied", !am.ok && /permission denied/.test(am.message ?? ""), am.message ?? "allowed");
  const sm = await callAs("service_role", null, moveSql, moveArgs);
  ok("service_role: staff_move_booking permission denied", !sm.ok && /permission denied/.test(sm.message ?? ""), sm.message ?? "allowed");
} catch (e) {
  if (!e.stop) throw e;
} finally {
  await c.query("rollback").catch(() => {});
  await c.end();
}

console.log(failures ? `\n${failures} CHECK(S) FAILED` : "\nALL CHECKS PASSED (read only)");
process.exit(failures ? 1 : 0);
