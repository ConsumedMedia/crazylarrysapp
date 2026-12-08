// Mutation proofs for supabase/migrations/20261208000000_driver_calendar_jobs.sql.
//
//   node --use-system-ca scripts/mutate-driver-calendar-sql.mjs [label filter]     (repo root)
//
// Each mutation writes a broken COPY of the migration to the OS temp folder
// and runs scripts/probe-driver-calendar.mjs against it with PROBE_MIGRATION.
// The probe must FAIL. Every run is the probe's own always-rolled-back
// transaction, so nothing is left in the database.
//
// The real migration file is never written. It is hashed (sha256) before the
// run and must still match afterwards, or the runner fails.
//
// Only meaningful while the migration is NOT applied (the probe then checks
// the live definition instead); the runner refuses otherwise.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import pg from "pg";

const FILE = "supabase/migrations/20261208000000_driver_calendar_jobs.sql";
const GRANT = "grant execute on function public.driver_calendar_jobs(date, date) to authenticated;";
const REVOKE = "revoke all on function public.driver_calendar_jobs(date, date) from public, anon, authenticated, service_role;";
const MUTATIONS = [
  // hidden fields leak to a plain driver
  ["customer name shown on other drivers' jobs", "case when f.full_detail then c.full_name end", "c.full_name"],
  ["company name shown", "case when f.full_detail then c.company_name end", "c.company_name"],
  ["phone shown", "case when f.full_detail then c.phone end", "c.phone"],
  ["email shown", "case when f.full_detail then c.email end", "c.email"],
  ["placement notes shown", "case when f.full_detail then b.placement_notes end", "b.placement_notes"],
  ["debris type shown", "case when f.full_detail then b.debris_type end", "b.debris_type"],
  ["payment status shown", "case when f.full_detail then b.payment_status end", "b.payment_status"],
  ["booking status shown", "case when f.full_detail then b.status end", "b.status"],
  ["booking id shown", "case when f.full_detail then b.id end", "b.id"],
  ["everyone gets full detail", "v_admin or coalesce(j.driver_id = v_driver, false) as full_detail", "true as full_detail"],
  // admin privileges
  ["admins get limited rows", "v_admin or coalesce(j.driver_id = v_driver, false) as full_detail", "coalesce(j.driver_id = v_driver, false) as full_detail"],
  ["only owners count as admin (staff limited)", "v_admin := public.is_staff();", "v_admin := public.is_owner();"],
  ["own jobs limited", "v_admin or coalesce(j.driver_id = v_driver, false) as full_detail", "v_admin as full_detail"],
  ["every job marked mine", "coalesce(j.driver_id = v_driver, false) as is_mine", "true as is_mine"],
  // who may call it
  ["inactive drivers allowed", "\n    and d.active;", ";"],
  ["inactive drivers and customers not refused", "if not v_admin and v_driver is null then", "if false then"],
  ["customers allowed in (any profile with a role)", "if not v_admin and v_driver is null then", "if not v_admin and v_driver is null and public.current_user_role() <> 'customer' then"],
  // shown fields missing
  ["unit number hidden from other drivers", "    du.unit_number,\n", "    case when f.full_detail then du.unit_number end,\n"],
  ["job tags hidden from other drivers", "    b.job_tags,\n", "    case when f.full_detail then b.job_tags end,\n"],
  ["driver name hidden from other drivers", "    dr.full_name,\n", "    case when f.full_detail then dr.full_name end,\n"],
  ["stop order hidden from other drivers", "    j.route_order,\n", "    case when f.full_detail then j.route_order end,\n"],
  ["unassigned jobs dropped", "left join public.drivers dr", "join public.drivers dr"],
  ["jobs without a unit dropped", "left join public.dumpsters du", "join public.dumpsters du"],
  // rows
  ["cancelled jobs returned", "\n    and j.status <> 'cancelled'", ""],
  ["jobs on cancelled bookings returned", "\n    and b.status <> 'cancelled'", ""],
  ["range end exclusive", "where j.scheduled_date between p_from and p_to", "where j.scheduled_date >= p_from and j.scheduled_date < p_to"],
  ["range start exclusive", "where j.scheduled_date between p_from and p_to", "where j.scheduled_date > p_from and j.scheduled_date <= p_to"],
  ["43-day range allowed", "if p_to - p_from > 41 then", "if p_to - p_from > 42 then"],
  ["41-day cap", "if p_to - p_from > 41 then", "if p_to - p_from > 40 then"],
  ["reversed range allowed", "p_to is null or p_from > p_to then", "p_to is null then"],
  ["null dates allowed", "if p_from is null or p_to is null or p_from > p_to then", "if p_from > p_to then"],
  ["unstopped rows after stopped ones", "j.route_order nulls last", "j.route_order nulls first"],
  // definition and grants
  ["security invoker", "stable\nsecurity definer\n", "stable\nsecurity invoker\n"],
  ["no search_path", "set search_path = public\nas $$", "as $$"],
  ["volatile", "language plpgsql\nstable\n", "language plpgsql\nvolatile\n"],
  ["anon may execute", GRANT, "grant execute on function public.driver_calendar_jobs(date, date) to authenticated, anon;"],
  ["service_role keeps the default grant", REVOKE, "revoke all on function public.driver_calendar_jobs(date, date) from public, anon, authenticated;"],
  // Private-by-default (20260924000000) already gives PUBLIC nothing, so just
  // dropping "public" from the revoke is an equivalent mutant today. Simulate
  // drift instead: PUBLIC holds EXECUTE and the revoke leaves it there.
  ["PUBLIC keeps EXECUTE (drift)", REVOKE, "grant execute on function public.driver_calendar_jobs(date, date) to public;\nrevoke all on function public.driver_calendar_jobs(date, date) from anon, authenticated, service_role;"],
  ["authenticated can't execute", GRANT, ""],
  ["jobs driver policy widened", GRANT, `${GRANT}\nalter policy "jobs: driver reads assigned jobs" on public.jobs using (true);`],
];

const sha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

const url = fs.readFileSync(".env.local", "utf8").match(/^DATABASE_URL=(.*)$/m)[1].trim().replace(/^["']|["']$/g, "");
const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await c.connect();
const applied = (await c.query(`select to_regprocedure('public.driver_calendar_jobs(date,date)') is not null as x`)).rows[0].x;
await c.end();
if (applied) {
  console.log("migration already applied: the probe checks the live definition, so SQL mutations prove nothing. Stopping.");
  process.exit(2);
}

const hashBefore = sha(FILE);
const original = fs.readFileSync(FILE, "utf8").replace(/\r\n/g, "\n");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "driver-cal-mut-"));
const only = process.argv[2];
let caught = 0;
let survived = 0;

// Control: the unmutated copy must PASS, or every "caught" below means nothing.
{
  const copy = path.join(dir, "control.sql");
  fs.writeFileSync(copy, original);
  const r = spawnSync(process.execPath, ["--use-system-ca", "scripts/probe-driver-calendar.mjs"], { encoding: "utf8", env: { ...process.env, PROBE_MIGRATION: copy } });
  console.log(`${r.status === 0 ? "CONTROL " : "BROKEN  "}  unmutated copy ${r.status === 0 ? "passes" : "FAILS: " + (r.stdout.split("\n").find((l) => l.startsWith("FAIL")) ?? r.stderr.slice(0, 200))}`);
  if (r.status !== 0) survived++;
}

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
    const r = spawnSync(process.execPath, ["--use-system-ca", "scripts/probe-driver-calendar.mjs"], {
      encoding: "utf8",
      env: { ...process.env, PROBE_MIGRATION: copy },
    });
    const failed = r.status !== 0;
    const firstFail = (r.stdout.split("\n").find((l) => l.startsWith("FAIL")) ?? r.stderr.split("\n").find((l) => /error/i.test(l)) ?? "").slice(0, 110);
    console.log(`${failed ? "CAUGHT  " : "SURVIVED"}  ${label}${failed ? `   <- ${firstFail}` : ""}`);
    if (failed) caught++;
    else survived++;
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

const hashAfter = sha(FILE);
const intact = hashAfter === hashBefore;
console.log(`${intact ? "INTACT  " : "CHANGED "}  ${FILE} sha256 ${hashAfter.slice(0, 16)}${intact ? "" : " (was " + hashBefore.slice(0, 16) + ")"}`);
console.log(`\n${caught} caught, ${survived} survived or bad`);
process.exit(survived || !intact ? 1 : 0);
