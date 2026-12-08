// Read-only check of the APPLIED 20261208000000_driver_calendar_jobs migration.
//
//   node --use-system-ca scripts/check-driver-calendar-applied.mjs   (repo root; reads DATABASE_URL from .env.local)
//
// One READ ONLY transaction, rolled back. It reads the catalogs, then switches
// to role authenticated (or anon) with real claims only to call the function,
// which only reads. Nothing is written. Prints counts and short ids, never
// customer names, phones or emails.
import fs from "node:fs";
import pg from "pg";

pg.types.setTypeParser(1082, (v) => v);

const VERSION = "20261208000000";
const SIG = "public.driver_calendar_jobs(date,date)";
const MARCUS = "a1010b9b-2268-49a5-9118-0ef82ea5442a"; // active plain driver
const LARRY = "923ed11f-196b-4939-9639-f576b4d88c87"; // owner with an active driver row
const INACTIVE_SEED = ["63055770-1dd4-4316-a1fc-11decccffe34", "457ad928-d96b-409f-a1da-22c0179d0da4"];
const HIDDEN = ["booking_id", "booking_status", "payment_status", "customer_name", "customer_company", "customer_phone", "customer_email", "placement_notes", "debris_type"];
const ACL = "{postgres=X/postgres,authenticated=X/postgres}";
// Live qual of "jobs: driver reads assigned jobs" since 20261109010000 (read 2026-12-08); this migration must not change it.
const JOBS_DRIVER_QUAL = "(EXISTS ( SELECT 1\n   FROM drivers d\n  WHERE ((d.id = jobs.driver_id) AND (d.profile_id = auth.uid()) AND d.active)))";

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
async function callAs(role, sub, from, to) {
  const name = `r${++sp}`;
  await c.query(`savepoint ${name}`);
  try {
    await c.query(`set local role ${role}`);
    await q(`select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`, [
      JSON.stringify(sub ? { sub, role, aud: "authenticated" } : { role }),
      sub ?? "",
    ]);
    return { ok: true, rows: await q(`select * from public.driver_calendar_jobs($1::date, $2::date)`, [from, to]) };
  } catch (e) {
    return { ok: false, code: e.code, message: e.message };
  } finally {
    await c.query(`rollback to savepoint ${name}`);
  }
}

await c.connect();
await c.query("begin transaction read only");
try {
  const [m] = await q(`select count(*)::int as n from supabase_migrations.schema_migrations where version = $1`, [VERSION]);
  ok(`${VERSION} is recorded as applied`, m.n === 1, m.n);

  const [f] = await q(
    `select p.prosrc as src, p.proacl::text as acl, p.prosecdef as definer, p.proconfig::text as config, l.lanname as lang,
            p.provolatile as volatility, pg_get_userbyid(p.proowner) as owner,
            has_function_privilege('anon', p.oid, 'execute') as anon_x,
            has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
            has_function_privilege('service_role', p.oid, 'execute') as svc_x
       from pg_proc p join pg_language l on l.oid = p.prolang where p.oid = to_regprocedure($1)`,
    [SIG],
  );
  ok("function exists", !!f);
  ok("SECURITY DEFINER, plpgsql, STABLE, search_path=public, owner postgres", !!f && f.definer && f.lang === "plpgsql" && f.volatility === "s" && f.config === "{search_path=public}" && f.owner === "postgres", f && [f.definer, f.lang, f.volatility, f.config, f.owner]);
  ok(`ACL exactly ${ACL}`, f?.acl === ACL, f?.acl);
  ok("EXECUTE: authenticated only", !!f && f.auth_x && !f.anon_x && !f.svc_x);
  ok("body requires an active driver row (d.profile_id = auth.uid() and d.active)", /d\.profile_id = auth\.uid\(\)\s+and d\.active/.test(f?.src ?? ""));

  const [jp] = await q(`select qual from pg_policies where schemaname = 'public' and tablename = 'jobs' and policyname = 'jobs: driver reads assigned jobs'`);
  ok('"jobs: driver reads assigned jobs" unchanged', jp?.qual?.replace(/\r\n/g, "\n") === JOBS_DRIVER_QUAL, jp?.qual);

  if (f) {
    console.log("-- real accounts (role authenticated, read only)");
    const [win] = await q(
      `select (max(j.scheduled_date) - 41)::text as f, max(j.scheduled_date)::text as t
         from public.jobs j join public.bookings b on b.id = j.booking_id
         left join public.drivers d on d.id = j.driver_id
        where j.status <> 'cancelled' and b.status <> 'cancelled' and d.profile_id is distinct from $1`,
      [MARCUS],
    );
    console.log(`   window ${win.f}..${win.t}`);
    const marcus = await callAs("authenticated", MARCUS, win.f, win.t);
    const larry = await callAs("authenticated", LARRY, win.f, win.t);
    ok("Marcus may call it", marcus.ok, marcus.message);
    ok("Larry may call it", larry.ok, larry.message);
    if (marcus.ok && larry.ok) {
      const mine = marcus.rows.filter((r) => r.is_mine);
      const others = marcus.rows.filter((r) => !r.is_mine);
      console.log(`   Marcus: ${marcus.rows.length} rows (${mine.length} his, ${others.length} other drivers'); Larry: ${larry.rows.length}`);
      ok("same job ids for Marcus and Larry", same(marcus.rows.map((r) => r.job_id), larry.rows.map((r) => r.job_id)));
      ok("Marcus: full detail exactly on his own jobs", marcus.rows.every((r) => r.full_detail === r.is_mine));
      ok("Marcus: every hidden column NULL on other drivers' jobs", others.every((r) => HIDDEN.every((k) => r[k] === null)));
      ok("Larry (owner): full detail on every row", larry.rows.every((r) => r.full_detail && r.customer_name !== null));
      ok("no cancelled job, no job on a cancelled booking", larry.rows.every((r) => r.job_status !== "cancelled" && r.booking_status !== "cancelled"));
    }
    for (const id of INACTIVE_SEED) {
      const r = await callAs("authenticated", id, win.f, win.t);
      ok(`inactive seed driver ${id.slice(0, 8)}: refused (42501)`, !r.ok && r.code === "42501", r.code ?? "allowed");
    }
    const anon = await callAs("anon", null, win.f, win.t);
    ok("anon: permission denied", !anon.ok && anon.code === "42501" && /permission denied/.test(anon.message), anon.message ?? "allowed");
    const long = await callAs("authenticated", MARCUS, "2026-01-01", "2026-02-12");
    ok("43-day range refused (22023)", !long.ok && long.code === "22023", long.code ?? "allowed");
  }
} finally {
  await c.query("rollback").catch(() => {});
  await c.end();
}

console.log(failures ? `\n${failures} CHECK(S) FAILED` : "\nALL CHECKS PASSED (read only)");
process.exit(failures ? 1 : 0);
