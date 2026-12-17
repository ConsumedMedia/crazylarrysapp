// Mutation proofs for supabase/migrations/20261217000000_booking_moves_same_day.sql.
//
//   node --use-system-ca scripts/mutate-booking-moves-same-day-sql.mjs [label filter]     (repo root)
//
// Each mutation writes a broken COPY of the migration to the OS temp folder
// and runs scripts/probe-booking-moves-same-day.mjs against it with
// PROBE_MIGRATION. The probe must FAIL. Every run is the probe's own
// always-rolled-back transaction, so nothing is left in the database.
//
// The real migration files (this one and the applied 20261210000000) are never
// written. Both are hashed (sha256) before the run and must still match
// afterwards, or the runner fails.
//
// Only meaningful while the migration is NOT applied (the probe then checks
// the live definition instead); the runner refuses otherwise.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import pg from "pg";

const FILE = "supabase/migrations/20261217000000_booking_moves_same_day.sql";
const APPLIED_FILE = "supabase/migrations/20261210000000_booking_moves.sql";
const VERSION = "20261217000000";
const MOVE_ARGS = "uuid, date, date, text, boolean, uuid, uuid, text";
const MOVE_GRANT = `grant execute on function public.staff_move_booking(${MOVE_ARGS}) to authenticated;`;
const MOVE_REVOKE = `revoke all on function public.staff_move_booking(${MOVE_ARGS})\n  from public, anon, authenticated, service_role;`;
const AVAIL_GRANT = "grant execute on function public.booking_move_availability(uuid, date, date) to authenticated;";
const HELPER_SIG = "public._size_availability_excluding(public.dumpster_size, date, date, integer, uuid)";
const MUTATIONS = [
  // the new floor
  ["restore the tomorrow floor", "if p_new_delivery_date < v_today then", "if p_new_delivery_date < v_today + 1 then"],
  ["floor removed (yesterday accepted)", "if p_new_delivery_date < v_today then", "if false then"],
  ["floor one day too early (yesterday accepted)", "if p_new_delivery_date < v_today then", "if p_new_delivery_date < v_today - 1 then"],
  ["old 'tomorrow or later' message kept", "'The new delivery date must be today or later.'", "'The new delivery date must be tomorrow or later.'"],
  ["move uses the UTC day", "  v_today := public.yard_today();\n\n  -- Delivery due today", "  v_today := current_date;\n\n  -- Delivery due today"],
  // the calendar
  ["calendar: restore the helper's past-day rule (today past)", "(a.day < v_today) as is_past", "a.is_past"],
  ["calendar: today marked past", "(a.day < v_today) as is_past", "(a.day <= v_today) as is_past"],
  ["calendar: nothing is past", "(a.day < v_today) as is_past", "false as is_past"],
  ["calendar uses the UTC day", "  v_today := public.yard_today();\n  v_limit := v_today + 180;", "  v_today := current_date;\n  v_limit := v_today + 180;"],
  ["calendar: too_far off by one", "(a.day > v_limit) as too_far", "(a.day >= v_limit) as too_far"],
  ["calendar: 7 days for every booking", "v_b.pickup_date - v_b.delivery_date, v_b.id", "7, v_b.id"],
  ["calendar: booking counts against itself", "v_b.pickup_date - v_b.delivery_date, v_b.id", "v_b.pickup_date - v_b.delivery_date, null"],
  ["calendar: no staff check", "if auth.uid() is null or not public.is_staff() then", "if false then"],
  // checks that must survive the change
  ["blocked-day check dropped", "if v_avail.blocked then", "if false then"],
  ["capacity not checked", "if (v_avail.total - v_avail.committed) <= 0 then", "if false then"],
  ["move check counts the booking itself", "v_b.size_requested, p_new_delivery_date, p_new_delivery_date, v_days, v_b.id)", "v_b.size_requested, p_new_delivery_date, p_new_delivery_date, v_days, null)"],
  ["limit 181 days", "if p_new_delivery_date > v_today + 180 then", "if p_new_delivery_date > v_today + 181 then"],
  ["limit 179 days", "if p_new_delivery_date > v_today + 180 then", "if p_new_delivery_date > v_today + 179 then"],
  ["pickup always + 7", "v_pickup := p_new_delivery_date + v_days;", "v_pickup := p_new_delivery_date + 7;"],
  ["pickup always + 5", "v_pickup := p_new_delivery_date + v_days;", "v_pickup := p_new_delivery_date + 5;"],
  ["order cutoff applied to moves", "  v_days := v_b.pickup_date - v_b.delivery_date;", "  perform public._assert_online_delivery_floor(p_new_delivery_date);\n  v_days := v_b.pickup_date - v_b.delivery_date;"],
  // the driver rule on the CURRENT date
  ["driver rule removed", "if v_b.delivery_date <= v_today and (v_job.driver_id is not null or v_job.status = 'assigned') then", "if false then"],
  ["driver rule looks at the NEW date", "if v_b.delivery_date <= v_today and", "if p_new_delivery_date <= v_today and"],
  ["driver rule only for today", "if v_b.delivery_date <= v_today and", "if v_b.delivery_date = v_today and"],
  ["driver rule ignores an assigned job without a driver id", "(v_job.driver_id is not null or v_job.status = 'assigned')", "v_job.driver_id is not null"],
  // what the move does
  ["driver kept", "         driver_id      = null,\n         status         = 'unassigned',", "         driver_id      = driver_id,\n         status         = 'unassigned',"],
  ["route order kept", "         route_order    = null\n   where id = v_job.id;", "         route_order    = route_order\n   where id = v_job.id;"],
  ["job left assigned", "         status         = 'unassigned',\n         route_order    = null\n   where id = v_job.id;", "         status         = status,\n         route_order    = null\n   where id = v_job.id;"],
  ["unit not released", "      perform public._apply_dumpster_status(v_b.dumpster_id, 'available', v_uid);", "      null;"],
  ["same date not refused", "if p_new_delivery_date = v_b.delivery_date then", "if false then"],
  ["no replay", "  if found then\n    if v_prev.booking_id", "  if false then\n    if v_prev.booking_id"],
  ["request not approved", "       set status = 'approved',", "       set status = 'pending',"],
  ["audit row without who", "v_reason, p_notify_customer, p_change_request_id, v_job.driver_id, v_unit, v_uid\n", "v_reason, p_notify_customer, p_change_request_id, v_job.driver_id, v_unit, null\n"],
  ["move: owner only", "if v_uid is null or not public.is_staff() then", "if v_uid is null or not public.is_owner() then"],
  ["move: no staff check", "if v_uid is null or not public.is_staff() then", "if v_uid is null then"],
  ["no per-size lock", "  perform pg_advisory_xact_lock(hashtext('cl_booking:' || v_size::text));\n", ""],
  // definition
  ["move: security invoker", "volatile\nsecurity definer", "volatile\nsecurity invoker"],
  ["calendar: security invoker", "language plpgsql\nstable\nsecurity definer", "language plpgsql\nstable\nsecurity invoker"],
  ["move: no search_path", "security definer\nset search_path = public\nas $$\ndeclare\n  v_uid", "security definer\nas $$\ndeclare\n  v_uid"],
  // grants
  ["move: grant to anon", MOVE_GRANT, `grant execute on function public.staff_move_booking(${MOVE_ARGS}) to authenticated, anon;`],
  ["move: grant to service_role", MOVE_GRANT, `${MOVE_GRANT}\ngrant execute on function public.staff_move_booking(${MOVE_ARGS}) to service_role;`],
  ["move: PUBLIC keeps EXECUTE (drift)", MOVE_REVOKE, `grant execute on function public.staff_move_booking(${MOVE_ARGS}) to public;\nrevoke all on function public.staff_move_booking(${MOVE_ARGS}) from anon, authenticated, service_role;`],
  ["move: authenticated grant dropped", MOVE_GRANT, ""],
  ["calendar: grant to anon", AVAIL_GRANT, "grant execute on function public.booking_move_availability(uuid, date, date) to authenticated, anon;"],
  ["calendar: grant to service_role", AVAIL_GRANT, `${AVAIL_GRANT}\ngrant execute on function public.booking_move_availability(uuid, date, date) to service_role;`],
  ["calendar: authenticated grant dropped", AVAIL_GRANT, ""],
  // scope: nothing else may change
  ["helper granted to staff as a side effect", AVAIL_GRANT, `${AVAIL_GRANT}\ngrant execute on function ${HELPER_SIG} to authenticated;`],
  ["helper replaced with a today-allowed past rule", AVAIL_GRANT, `${AVAIL_GRANT}\ncreate or replace function ${HELPER_SIG.replace("public.dumpster_size", "p_size public.dumpster_size").replace(", date, date, integer, uuid)", ", p_from date, p_to date, p_rental_days integer, p_exclude_booking uuid)")}\nreturns table (day date, total integer, committed integer, blocked boolean, is_past boolean)\nlanguage sql stable security invoker set search_path = public\nas $h$ select a.day, a.total, a.committed, a.blocked, (a.day < public.yard_today()) from public.size_availability(p_size, p_from, p_to, p_rental_days) a $h$;`],
  ["size_availability opened to today as a side effect", AVAIL_GRANT, `${AVAIL_GRANT}\nrevoke execute on function public.size_availability(public.dumpster_size, date, date, integer) from anon;`],
  ["staff_create_booking touched as a side effect", AVAIL_GRANT, `${AVAIL_GRANT}\nrevoke execute on function public.staff_create_booking(public.dumpster_size, date, text, text, integer, text, text, text, text, text, boolean, uuid) from service_role;`],
];

const sha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

const url = fs.readFileSync(".env.local", "utf8").match(/^DATABASE_URL=(.*)$/m)[1].trim().replace(/^["']|["']$/g, "");
const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await c.connect();
const applied = (await c.query(`select count(*)::int as n from supabase_migrations.schema_migrations where version = $1`, [VERSION])).rows[0].n === 1;
await c.end();
if (applied) {
  console.log("migration already applied: the probe checks the live definition, so SQL mutations prove nothing. Stopping.");
  process.exit(2);
}

const hashBefore = sha(FILE);
const appliedHashBefore = sha(APPLIED_FILE);
const original = fs.readFileSync(FILE, "utf8").replace(/\r\n/g, "\n");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "booking-moves-same-day-mut-"));
const only = process.argv[2];
let caught = 0;
let survived = 0;
const run = (copy) => spawnSync(process.execPath, ["--use-system-ca", "scripts/probe-booking-moves-same-day.mjs"], { encoding: "utf8", env: { ...process.env, PROBE_MIGRATION: copy } });

// Control: the unmutated copy must PASS, or every "caught" below means nothing.
{
  const copy = path.join(dir, "control.sql");
  fs.writeFileSync(copy, original);
  const r = run(copy);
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
    const r = run(copy);
    const failed = r.status !== 0;
    const firstFail = (r.stdout.split("\n").find((l) => l.startsWith("FAIL")) ?? r.stderr.split("\n").find((l) => /error/i.test(l)) ?? "").slice(0, 110);
    console.log(`${failed ? "CAUGHT  " : "SURVIVED"}  ${label}${failed ? `   <- ${firstFail}` : ""}`);
    if (failed) caught++;
    else survived++;
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

const intact = sha(FILE) === hashBefore && sha(APPLIED_FILE) === appliedHashBefore;
console.log(`${intact ? "INTACT  " : "CHANGED "}  ${FILE} sha256 ${sha(FILE).slice(0, 16)}, ${APPLIED_FILE} sha256 ${sha(APPLIED_FILE).slice(0, 16)}`);
console.log(`\n${caught} caught, ${survived} survived or bad`);
process.exit(survived || !intact ? 1 : 0);
