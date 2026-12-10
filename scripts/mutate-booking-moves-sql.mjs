// Mutation proofs for supabase/migrations/20261210000000_booking_moves.sql.
//
//   node --use-system-ca scripts/mutate-booking-moves-sql.mjs [label filter]     (repo root)
//
// Each mutation writes a broken COPY of the migration to the OS temp folder
// and runs scripts/probe-booking-moves.mjs against it with PROBE_MIGRATION.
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

const FILE = "supabase/migrations/20261210000000_booking_moves.sql";
const MOVE_ARGS = "uuid, date, date, text, boolean, uuid, uuid, text";
const MOVE_GRANT = `grant execute on function public.staff_move_booking(${MOVE_ARGS}) to authenticated;`;
const MOVE_REVOKE = `revoke all on function public.staff_move_booking(${MOVE_ARGS})\n  from public, anon, authenticated, service_role;`;
const AVAIL_GRANT = "grant execute on function public.booking_move_availability(uuid, date, date) to authenticated;";
const HELP_REVOKE = "revoke all on function public._size_availability_excluding(public.dumpster_size, date, date, integer, uuid)\n  from public, anon, authenticated, service_role;";
const TABLE_GRANT = "grant select on table public.booking_moves to authenticated;";
const MUTATIONS = [
  // availability and the booking's own dates
  ["booking counts against itself (no exclusion)", "\n        and b.id is distinct from p_exclude_booking", ""],
  ["exclusion inverted", "and b.id is distinct from p_exclude_booking", "and b.id is not distinct from p_exclude_booking"],
  ["move check does not leave the booking out", "v_b.size_requested, p_new_delivery_date, p_new_delivery_date, v_days, v_b.id)", "v_b.size_requested, p_new_delivery_date, p_new_delivery_date, v_days, null)"],
  ["move calendar does not leave the booking out", "v_b.pickup_date - v_b.delivery_date, v_b.id", "v_b.pickup_date - v_b.delivery_date, null"],
  ["move calendar uses 7 days for every booking", "v_b.pickup_date - v_b.delivery_date, v_b.id", "7, v_b.id"],
  ["capacity not checked", "if (v_avail.total - v_avail.committed) <= 0 then", "if false then"],
  ["blocked days not checked", "if v_avail.blocked then", "if false then"],
  ["time-of-day blocks count", "\n        and cb.start_time is null", ""],
  ["cancelled bookings count", "and b.status not in ('cancelled', 'returned')\n        and b.id", "and b.status not in ('returned')\n        and b.id"],
  // dates
  ["pickup always + 5", "v_pickup := p_new_delivery_date + v_days;", "v_pickup := p_new_delivery_date + 5;"],
  ["floor allows today", "if p_new_delivery_date < v_today + 1 then", "if p_new_delivery_date < v_today then"],
  ["floor removed", "if p_new_delivery_date < v_today + 1 then", "if false then"],
  ["limit 181 days", "if p_new_delivery_date > v_today + 180 then", "if p_new_delivery_date > v_today + 181 then"],
  ["limit 179 days", "if p_new_delivery_date > v_today + 180 then", "if p_new_delivery_date > v_today + 179 then"],
  ["too_far off by one", "(a.day > v_limit) as too_far", "(a.day >= v_limit) as too_far"],
  ["order cutoff applied to staff moves", "  v_days := v_b.pickup_date - v_b.delivery_date;", "  perform public._assert_online_delivery_floor(p_new_delivery_date);\n  v_days := v_b.pickup_date - v_b.delivery_date;"],
  ["same date not refused", "if p_new_delivery_date = v_b.delivery_date then", "if false then"],
  ["stale expected date not refused", "if v_b.delivery_date is distinct from p_expected_delivery_date then", "if false then"],
  // which bookings
  ["any status movable", "if v_b.status <> 'confirmed' then", "if false then"],
  ["delivered job not refused", "if v_done > 0 then", "if false then"],
  ["missing or extra delivery jobs not refused", "if v_open <> 1 then", "if false then"],
  ["driver rule removed", "if v_b.delivery_date <= v_today and (v_job.driver_id is not null or v_job.status = 'assigned') then", "if false then"],
  ["driver rule only for today", "if v_b.delivery_date <= v_today and", "if v_b.delivery_date = v_today and"],
  ["driver rule ignores an assigned job without a driver id", "(v_job.driver_id is not null or v_job.status = 'assigned')", "v_job.driver_id is not null"],
  ["deployed unit not refused", "if v_dstatus in ('deployed', 'overdue') then", "if false then"],
  // what the move does
  ["driver kept", "         driver_id      = null,\n         status         = 'unassigned',\n         route_order    = null\n   where id = v_job.id;", "         driver_id      = driver_id,\n         status         = 'unassigned',\n         route_order    = null\n   where id = v_job.id;"],
  ["route order kept", "         route_order    = null\n   where id = v_job.id;", "         route_order    = route_order\n   where id = v_job.id;"],
  ["job status kept", "         status         = 'unassigned',\n         route_order    = null\n   where id = v_job.id;", "         status         = status,\n         route_order    = null\n   where id = v_job.id;"],
  ["delivery job date not moved", "     set scheduled_date = p_new_delivery_date,", "     set scheduled_date = scheduled_date,"],
  ["pickup job not moved", "set scheduled_date = v_pickup, driver_id = null", "set scheduled_date = scheduled_date, driver_id = null"],
  ["unit not set back to available", "      perform public._apply_dumpster_status(v_b.dumpster_id, 'available', v_uid);", "      null;"],
  ["unit kept on the booking", "         dumpster_id   = null\n", "         dumpster_id   = dumpster_id\n"],
  ["job log without the actor", "values ('job', v_job.id, v_job.status::text, 'unassigned', v_uid,", "values ('job', v_job.id, v_job.status::text, 'unassigned', null,"],
  ["audit row without who", "v_reason, p_notify_customer, p_change_request_id, v_job.driver_id, v_unit, v_uid\n", "v_reason, p_notify_customer, p_change_request_id, v_job.driver_id, v_unit, null\n"],
  ["audit row: notify choice not recorded", "v_reason, p_notify_customer, p_change_request_id", "v_reason, true, p_change_request_id"],
  ["audit row: untrimmed reason", "    v_reason, p_notify_customer,", "    p_reason, p_notify_customer,"],
  ["live pay link never reported", "'live_pay_link', exists (select 1 from public.pay_links l where l.booking_id = p_booking_id and l.status = 'active')", "'live_pay_link', false"],
  // repeat requests
  ["no replay (double click moves twice or errors)", "  if found then\n    if v_prev.booking_id", "  if false then\n    if v_prev.booking_id"],
  ["replay ignores a different date", "if v_prev.booking_id <> p_booking_id or v_prev.new_delivery_date <> p_new_delivery_date then", "if false then"],
  // reason
  ["empty reason accepted by the function", "if v_reason is null or v_reason = '' or char_length(v_reason) > 500 then", "if v_reason is null then"],
  ["501 characters accepted by the function", "char_length(v_reason) > 500 then", "char_length(v_reason) > 501 then"],
  // change requests
  ["request for another date approved", "if v_cr.requested_delivery_date is distinct from p_new_delivery_date then", "if false then"],
  ["resolved request approved again", "if v_cr.status <> 'pending' then", "if false then"],
  ["another booking's request accepted", "if not found or v_cr.booking_id <> p_booking_id then", "if not found then"],
  ["request not approved", "       set status = 'approved',", "       set status = 'pending',"],
  ["staff reason copied to the customer", "staff_response = nullif(btrim(coalesce(p_request_response, '')), ''),", "staff_response = v_reason,"],
  // locking and definition
  ["no per-size lock", "  perform pg_advisory_xact_lock(hashtext('cl_booking:' || v_size::text));\n", ""],
  ["move: owner only (staff refused)", "if v_uid is null or not public.is_staff() then", "if v_uid is null or not public.is_owner() then"],
  ["move: no staff check", "if v_uid is null or not public.is_staff() then", "if v_uid is null then"],
  ["calendar: no staff check", "if auth.uid() is null or not public.is_staff() then", "if false then"],
  ["calendar: 63 days allowed", "if p_to - p_from > 61 then", "if p_to - p_from > 62 then"],
  ["move: security invoker", "volatile\nsecurity definer", "volatile\nsecurity invoker"],
  ["calendar: security invoker", "language plpgsql\nstable\nsecurity definer", "language plpgsql\nstable\nsecurity invoker"],
  ["helper: security definer", "language sql\nstable\nsecurity invoker", "language sql\nstable\nsecurity definer"],
  ["move: no search_path", "security definer\nset search_path = public\nas $$\ndeclare\n  v_uid", "security definer\nas $$\ndeclare\n  v_uid"],
  // grants and table
  ["move: anon may execute", MOVE_GRANT, `grant execute on function public.staff_move_booking(${MOVE_ARGS}) to authenticated, anon;`],
  ["move: service_role keeps the default grant", MOVE_REVOKE, `revoke all on function public.staff_move_booking(${MOVE_ARGS})\n  from public, anon, authenticated;\ngrant execute on function public.staff_move_booking(${MOVE_ARGS}) to service_role;`],
  // Private-by-default already gives PUBLIC nothing: simulate drift instead.
  ["move: PUBLIC keeps EXECUTE (drift)", MOVE_REVOKE, `grant execute on function public.staff_move_booking(${MOVE_ARGS}) to public;\nrevoke all on function public.staff_move_booking(${MOVE_ARGS}) from anon, authenticated, service_role;`],
  ["move: authenticated can't execute", MOVE_GRANT, ""],
  ["calendar: anon may execute", AVAIL_GRANT, "grant execute on function public.booking_move_availability(uuid, date, date) to authenticated, anon;"],
  ["calendar: service_role may execute", AVAIL_GRANT, `${AVAIL_GRANT}\ngrant execute on function public.booking_move_availability(uuid, date, date) to service_role;`],
  ["helper: authenticated may execute", HELP_REVOKE, `${HELP_REVOKE}\ngrant execute on function public._size_availability_excluding(public.dumpster_size, date, date, integer, uuid) to authenticated;`],
  ["table: staff may write", TABLE_GRANT, "grant select, insert, update, delete on table public.booking_moves to authenticated;"],
  ["table: anon may read", TABLE_GRANT, `${TABLE_GRANT}\ngrant select on table public.booking_moves to anon;`],
  ["table: service_role may read", TABLE_GRANT, `${TABLE_GRANT}\ngrant select on table public.booking_moves to service_role;`],
  ["table: everyone reads through RLS", "  to authenticated\n  using (public.is_staff());", "  to authenticated\n  using (true);"],
  ["table: RLS off", "alter table public.booking_moves enable row level security;", "alter table public.booking_moves disable row level security;"],
  ["table: length-kept check missing", "  constraint booking_moves_length_kept_check\n    check (new_pickup_date - new_delivery_date = old_pickup_date - old_delivery_date)\n", "  constraint booking_moves_dates_ok check (true)\n"],
  ["notification type not added", "alter type public.notification_type add value if not exists 'booking_moved';", ""],
];

const sha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

const url = fs.readFileSync(".env.local", "utf8").match(/^DATABASE_URL=(.*)$/m)[1].trim().replace(/^["']|["']$/g, "");
const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await c.connect();
const applied = (await c.query(`select to_regprocedure('public.staff_move_booking(uuid,date,date,text,boolean,uuid,uuid,text)') is not null as x`)).rows[0].x;
await c.end();
if (applied) {
  console.log("migration already applied: the probe checks the live definition, so SQL mutations prove nothing. Stopping.");
  process.exit(2);
}

const hashBefore = sha(FILE);
const original = fs.readFileSync(FILE, "utf8").replace(/\r\n/g, "\n");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "booking-moves-mut-"));
const only = process.argv[2];
let caught = 0;
let survived = 0;

// Control: the unmutated copy must PASS, or every "caught" below means nothing.
{
  const copy = path.join(dir, "control.sql");
  fs.writeFileSync(copy, original);
  const r = spawnSync(process.execPath, ["--use-system-ca", "scripts/probe-booking-moves.mjs"], { encoding: "utf8", env: { ...process.env, PROBE_MIGRATION: copy } });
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
    const r = spawnSync(process.execPath, ["--use-system-ca", "scripts/probe-booking-moves.mjs"], {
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
