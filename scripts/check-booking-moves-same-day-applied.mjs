// Read-only check of the APPLIED 20261217000000_booking_moves_same_day migration.
//
//   node --use-system-ca scripts/check-booking-moves-same-day-applied.mjs   (repo root; reads DATABASE_URL from .env.local)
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

const VERSION = "20261217000000";
const FILE = "supabase/migrations/20261217000000_booking_moves_same_day.sql";
const SIG_MOVE = "public.staff_move_booking(uuid,date,date,text,boolean,uuid,uuid,text)";
const SIG_AVAIL = "public.booking_move_availability(uuid,date,date)";
const SIG_HELP = "public._size_availability_excluding(dumpster_size,date,date,integer,uuid)";
/** md5(prosrc) read 2026-12-17, before this migration; none of these may change. */
const UNTOUCHED = {
  "public.size_availability(dumpster_size,date,date,integer)": "cdc1125bcbaf286e2e5d3c59848872bb",
  "public.create_booking(dumpster_size,date,text,text,integer,text,text,text,text,text,uuid,boolean,uuid)": "0fa203d95084c4622d69f4bd67bda417",
  "public.staff_create_booking(dumpster_size,date,text,text,integer,text,text,text,text,text,boolean,uuid)": "9c9a01dc8dd04d011c03025b229d556b",
  "public.staff_create_pay_link_booking(dumpster_size,date,text,text,integer,text,text,text,text,text,boolean,uuid,text)": "81b25d38168d4f74574c03c5233db698",
  "public._create_booking_core(dumpster_size,date,text,text,integer,text,text,text,text,text,uuid,boolean,uuid,text,uuid,uuid)": "1e5b8825c4a5cfd4e113cc239c5042c8",
  [SIG_HELP]: "d03dd3fac2b06c4d80ec469bd3c68fe4",
};
const MARCUS = "a1010b9b-2268-49a5-9118-0ef82ea5442a"; // active plain driver
const LARRY = "923ed11f-196b-4939-9639-f576b4d88c87"; // owner
const ACL = "{postgres=X/postgres,authenticated=X/postgres}";
const addDays = (ymd, n) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// The function bodies as the migration file has them, in file order: availability, then move.
const fileBodies = [...fs.readFileSync(FILE, "utf8").replace(/\r\n/g, "\n").matchAll(/as \$\$([\s\S]*?)\$\$;/g)].map((m) => crypto.createHash("md5").update(m[1]).digest("hex"));

const url = fs.readFileSync(".env.local", "utf8").match(/^DATABASE_URL=(.*)$/m)[1].trim().replace(/^["']|["']$/g, "");
const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
const q = async (sql, params) => (await c.query(sql, params)).rows;
let failures = 0;
const ok = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`);
  if (!cond) failures++;
};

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
      `select md5(p.prosrc) as md5, p.proacl::text as acl, p.prosecdef as definer, p.proconfig::text as config, pg_get_userbyid(p.proowner) as owner,
              has_function_privilege('anon', p.oid, 'execute') as anon_x,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
              has_function_privilege('service_role', p.oid, 'execute') as svc_x,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public_x
         from pg_proc p where p.oid = to_regprocedure($1)`,
      [sig],
    )
  )[0] ?? null;

await c.connect();
await c.query("begin transaction read only");
try {
  const [m] = await q(`select count(*)::int as n from supabase_migrations.schema_migrations where version = $1`, [VERSION]);
  ok(`${VERSION} is recorded as applied`, m.n === 1, m.n);

  console.log("-- catalog");
  const avail = await fnRow(SIG_AVAIL);
  const move = await fnRow(SIG_MOVE);
  ok("booking_move_availability body = the migration file's (md5)", avail?.md5 === fileBodies[0], [avail?.md5, fileBodies[0]]);
  ok("staff_move_booking body = the migration file's (md5)", move?.md5 === fileBodies[1], [move?.md5, fileBodies[1]]);
  for (const [name, f] of [["booking_move_availability", avail], ["staff_move_booking", move]]) {
    ok(`${name}: SECURITY DEFINER, search_path=public, owner postgres`, !!f && f.definer && f.config === "{search_path=public}" && f.owner === "postgres");
    ok(`${name}: ACL exactly ${ACL}; EXECUTE for authenticated only`, f?.acl === ACL && f.auth_x && !f.anon_x && !f.svc_x && !f.public_x, f?.acl);
  }
  for (const [sig, md5] of Object.entries(UNTOUCHED)) {
    const f = await fnRow(sig);
    ok(`${sig.replace(/\(.*/, "")} unchanged (md5)`, f?.md5 === md5, f?.md5);
  }
  const help = await fnRow(SIG_HELP);
  ok("_size_availability_excluding: no API role may execute it", !!help && help.acl === "{postgres=X/postgres}" && !help.auth_x && !help.anon_x && !help.svc_x && !help.public_x, help?.acl);

  const [{ t: T }] = await q(`select public.yard_today()::text as t`);
  console.log(`-- yard today ${T}`);
  const live = await q(`select day, is_past from public.size_availability('10yd', $1::date, $2::date, 7)`, [addDays(T, -1), addDays(T, 1)]);
  ok("size_availability (online and phone bookings) still marks today as past", live.map((r) => r.is_past).join() === "true,true,false", live);

  console.log("-- real accounts (role authenticated, read only)");
  const [b] = await q(`select id::text, size_requested::text as size, delivery_date, pickup_date from public.bookings where status = 'confirmed' and pickup_date is not null order by delivery_date desc limit 1`);
  if (b) {
    const days = Math.round((Date.parse(b.pickup_date) - Date.parse(b.delivery_date)) / 86_400_000);
    console.log(`   confirmed booking ${b.id.slice(0, 8)} (${b.size}, ${days} days, delivery ${b.delivery_date})`);
    const cal = await callAs("authenticated", LARRY, `select * from public.booking_move_availability($1::uuid, $2::date, $3::date)`, [b.id, addDays(T, -2), addDays(T, 2)]);
    const helper = await q(`select * from public._size_availability_excluding($1, $2::date, $3::date, $4, $5::uuid)`, [b.size, addDays(T, -2), addDays(T, 2), days, b.id]);
    ok("Larry: move calendar marks only days before today as past (today is offered when open)", cal.ok && cal.rows.map((r) => r.is_past).join() === "true,true,false,false,false", cal.ok ? cal.rows.map((r) => [r.day, r.is_past]) : cal.message);
    ok("move calendar counts and blocked flags = the helper's (booking left out)", cal.ok && cal.rows.every((r, i) => r.day === helper[i].day && r.total === helper[i].total && r.committed === helper[i].committed && r.blocked === helper[i].blocked));
    const far = await callAs("authenticated", LARRY, `select * from public.booking_move_availability($1::uuid, $2::date, $3::date)`, [b.id, addDays(T, 150), addDays(T, 211)]);
    ok("too_far exactly after today + 180", far.ok && far.rows.length === 62 && far.rows.every((r) => r.too_far === (r.day > addDays(T, 180))));
    const marcus = await callAs("authenticated", MARCUS, `select * from public.booking_move_availability($1::uuid, $2::date, $3::date)`, [b.id, T, T]);
    ok("Marcus (driver): move calendar refused (42501)", !marcus.ok && marcus.code === "42501", marcus.code ?? "allowed");
    const anon = await callAs("anon", null, `select * from public.booking_move_availability($1::uuid, $2::date, $3::date)`, [b.id, T, T]);
    ok("anon: move calendar permission denied", !anon.ok && /permission denied/.test(anon.message ?? ""), anon.message ?? "allowed");
  } else {
    console.log("   no confirmed booking right now: move-calendar data checks skipped");
  }
  const moveArgs = [crypto.randomUUID(), T, addDays(T, 5), "check script", false, crypto.randomUUID()];
  const moveSql = `select public.staff_move_booking($1::uuid, $2::date, $3::date, $4, $5, $6::uuid)`;
  const lm = await callAs("authenticated", LARRY, moveSql, moveArgs);
  ok("Larry may call staff_move_booking (unknown booking: P0002 before anything is written)", !lm.ok && lm.code === "P0002", lm.code ?? "allowed");
  const mm = await callAs("authenticated", MARCUS, moveSql, moveArgs);
  ok("Marcus (driver): staff_move_booking refused (42501)", !mm.ok && mm.code === "42501", mm.code ?? "allowed");
  const am = await callAs("anon", null, moveSql, moveArgs);
  ok("anon: staff_move_booking permission denied", !am.ok && /permission denied/.test(am.message ?? ""), am.message ?? "allowed");
  const sm = await callAs("service_role", null, moveSql, moveArgs);
  ok("service_role: staff_move_booking permission denied", !sm.ok && /permission denied/.test(sm.message ?? ""), sm.message ?? "allowed");
} finally {
  await c.query("rollback").catch(() => {});
  await c.end();
}

console.log(failures ? `\n${failures} CHECK(S) FAILED` : "\nALL CHECKS PASSED (read only)");
process.exit(failures ? 1 : 0);
