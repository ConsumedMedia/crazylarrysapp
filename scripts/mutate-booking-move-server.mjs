// Mutation proofs for moving a booking, server side: the shared rules
// (lib/bookings/move-shared.ts), the database calls (lib/bookings/move.ts),
// the server actions (app/(admin)/bookings/[id]/move-actions.ts) and the
// reminder fix (lib/cron/jobs.ts + alreadyNotified in lib/notifications/notify.ts).
//
//   node scripts/mutate-booking-move-server.mjs [label filter]     (repo root; unit tests only: no database, no network)
//
// Each mutation replaces ONE exact snippet (it must occur exactly once), runs
// the named test files, and must make them FAIL. Every mutated file is hashed
// (sha256) before the run; it is restored in a finally block and its bytes
// must match afterwards, or the runner stops.
//
// The database side has its own runner: scripts/mutate-booking-moves-sql.mjs.
import fs from "node:fs";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const SH = "lib/bookings/move-shared.ts";
const MV = "lib/bookings/move.ts";
const AC = "app/(admin)/bookings/[id]/move-actions.ts";
const JB = "lib/cron/jobs.ts";
const NF = "lib/notifications/notify.ts";
const T = {
  shared: ["lib/bookings/move-shared.test.ts"],
  move: ["lib/bookings/move.test.ts"],
  actions: ["app/(admin)/bookings/[id]/move-actions.test.ts"],
  cron: ["lib/cron/reminders-cron.test.ts"],
};

const MUTATIONS = [
  // shared rules
  ["any status movable", SH, "if (b.status !== \"confirmed\" || !b.pickupDate)", "if (!b.pickupDate)", T.shared],
  ["completed delivery still movable", SH, "if (deliveries.some((j) => j.status === \"completed\")) return { movable: false, reason: DELIVERED_MESSAGE };\n", "", T.shared],
  ["two open jobs allowed", SH, "if (open.length !== 1) return", "if (open.length < 1) return", T.shared],
  ["driver rule only for the past", SH, "if (b.deliveryDate <= today && (", "if (b.deliveryDate < today && (", T.shared],
  ["driver rule ignores an assigned job with no driver", SH, "(open[0].driver_id !== null || open[0].status === \"assigned\")", "open[0].driver_id !== null", T.shared],
  ["driver rule for every date", SH, "if (b.deliveryDate <= today && (open[0]", "if ((open[0]", T.shared],
  ["today refused as the new date (tomorrow floor restored)", SH, "if (newDeliveryDate < today) return", "if (newDeliveryDate <= today) return", T.shared],
  ["yesterday allowed as the new date", SH, "if (newDeliveryDate < today) return", "if (newDeliveryDate < addDays(today, -1)) return", T.shared],
  ["181 days allowed", SH, "if (newDeliveryDate > addDays(today, MOVE_MAX_DAYS_AHEAD))", "if (newDeliveryDate > addDays(today, MOVE_MAX_DAYS_AHEAD + 1))", T.shared],
  ["same date allowed", SH, "  if (newDeliveryDate === currentDeliveryDate) return \"That is already the delivery date.\";\n", "", T.shared],
  ["reason not trimmed", SH, "const r = reason.trim();\n  if (!r)", "const r = reason;\n  if (!r)", T.shared],
  ["501-character reason allowed", SH, "if (r.length > MOVE_REASON_MAX)", "if (r.length > MOVE_REASON_MAX + 1)", T.shared],
  ["rental length not kept", SH, "return addDays(newDeliveryDate, rentalDaysOf(deliveryDate, pickupDate));", "return addDays(newDeliveryDate, 7);", T.shared],
  ["result: missing date guessed", SH, "    if (!isYmd(v)) throw new Error(`move result: ${k} is not a date`);\n", "", T.shared],
  ["result: old and new pickup swapped", SH, "    oldPickupDate: date(\"old_pickup_date\"),", "    oldPickupDate: date(\"new_pickup_date\"),", T.shared],
  ["repeat claims the driver was removed", SH, "if (!r.replayed && r.clearedDriverId)", "if (r.clearedDriverId)", T.shared],
  ["no pay-link line", SH, "  if (r.livePayLink) lines.push(", "  if (false) lines.push(", T.shared],
  ["dates shift by time zone", SH, "{ weekday: \"short\", month: \"short\", day: \"numeric\", timeZone: \"UTC\" }", "{ weekday: \"short\", month: \"short\", day: \"numeric\", timeZone: \"America/Los_Angeles\" }", T.shared],
  ["review: no pay-link warning", SH, "  if (i.livePayLink) {\n    warnings.push(", "  if (false) {\n    warnings.push(", T.shared],
  ["review: no invoice note", SH, "  if (i.invoiceId) {\n    warnings.push(", "  if (false) {\n    warnings.push(", T.shared],
  ["review: invoice note shows the new date", SH, "its text still shows the old delivery date (${moveDate(i.deliveryDate)}).", "its text still shows the old delivery date (${moveDate(i.newDeliveryDate)}).", T.shared],
  ["review: driver not named", SH, "  if (i.hasDriver) changes.push(", "  if (false) changes.push(", T.shared],
  ["review: unit not named", SH, "  if (i.unitNumber) changes.push(", "  if (false) changes.push(", T.shared],
  ["review: notify off still says told", SH, "    i.notify\n      ?", "    true\n      ?", T.shared],
  ["review: pickup shown without the move", SH, "`Pickup: ${moveDate(i.pickupDate)} → ${moveDate(newPickup)}", "`Pickup: ${moveDate(i.pickupDate)} → ${moveDate(i.pickupDate)}", T.shared],
  // database calls
  ["move without the staff check", MV, "export async function moveBooking(input: MoveInput): Promise<MoveResult> {\n  await assertStaff();\n", "export async function moveBooking(input: MoveInput): Promise<MoveResult> {\n", T.move],
  ["expected date not sent", MV, "    p_expected_delivery_date: input.expectedDeliveryDate,", "    p_expected_delivery_date: input.newDeliveryDate,", T.move],
  ["notify always on", MV, "    p_notify_customer: input.notifyCustomer,", "    p_notify_customer: true,", T.move],
  ["request reply not trimmed", MV, "    p_request_response: response || null,", "    p_request_response: input.requestResponse ?? null,", T.move],
  ["bad request key reaches the database", MV, "  if (!isUuid(input.requestKey)) throw new MoveError(\"Reload the page and try again.\", \"bad_input\");\n", "", T.move],
  ["raw database text shown", MV, "  return new MoveError(\"The booking could not be moved. Reload the page and try again.\", e.code ?? \"rpc_failed\");", "  return new MoveError(e.message, e.code ?? \"rpc_failed\");", T.move],
  ["driver message changed", MV, "  driver_assigned: DRIVER_ASSIGNED_MESSAGE,", "  driver_assigned: \"A driver is assigned.\",", T.move],
  ["calendar ignores too_far", MV, "    tooFar: r.too_far === true,", "    tooFar: false,", T.move],
  ["calendar asks for another range", MV, "{ p_booking_id: bookingId, p_from: from, p_to: to }", "{ p_booking_id: bookingId, p_from: from, p_to: from }", T.move],
  ["history oldest first", MV, ".order(\"moved_at\", { ascending: false })", ".order(\"moved_at\", { ascending: true })", T.move],
  ["history loses the request flag", MV, "    fromChangeRequest: r.change_request_id != null,", "    fromChangeRequest: false,", T.move],
  ["driver name without the staff check", MV, "export async function getDriverName(driverId: string): Promise<string | null> {\n  await assertStaff();\n", "export async function getDriverName(driverId: string): Promise<string | null> {\n", T.move],
  ["driver name for another id", MV, ".eq(\"id\", driverId)", ".eq(\"profile_id\", driverId)", T.move],
  // actions
  ["message sent on a repeat", AC, "!result.replayed && result.notifyCustomer ?", "result.notifyCustomer ?", T.actions],
  ["message sent with notify off", AC, "!result.replayed && result.notifyCustomer ?", "!result.replayed ?", T.actions],
  ["notify read from another field", AC, "    notifyCustomer: formData.get(\"notify\") === \"on\",\n    requestKey,", "    notifyCustomer: true,\n    requestKey,", T.actions],
  ["reason sent untrimmed", AC, "    reason: reason.trim(),", "    reason,", T.actions],
  ["no reason allowed", AC, "  const bad = reasonProblem(reason);\n  if (bad) return { ok: false, error: bad };\n", "", T.actions],
  ["dispatch not revalidated", AC, "  revalidatePath(\"/dispatch\");\n", "", T.actions],
  ["requests not revalidated", AC, "  revalidatePath(\"/requests\");\n", "", T.actions],
  ["approve without the request id", AC, "    requestResponse: String(formData.get(\"staffResponse\") ?? \"\"),\n  });", "    requestResponse: String(formData.get(\"staffResponse\") ?? \"\"),\n    changeRequestId: null,\n  });", T.actions],
  ["refusal hidden", AC, "    if (e instanceof MoveError || e instanceof NotAuthorizedError) return { ok: false, error: e.message };\n    console.error(\"[move booking]", "    console.error(\"[move booking]", T.actions],
  // reminders
  ["reminder window back to 48 hours", JB, "if (await alreadyNotified(id, \"delivery_reminder\", { since })) {", "if (await alreadyNotified(id, \"delivery_reminder\")) {", T.cron],
  ["pickup reminder window back to 48 hours", JB, "if (await alreadyNotified(id, \"pickup_reminder\", { since })) {", "if (await alreadyNotified(id, \"pickup_reminder\")) {", T.cron],
  ["window from UTC midnight", JB, "const since = yardMidnight(yardToday());", "const since = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);", T.cron],
  ["no re-run guard", JB, "const since = yardMidnight(yardToday());", "const since = new Date(Date.now() + 1000);", T.cron],
  ["fixed start ignored", NF, "(typeof window === \"number\" ? new Date(Date.now() - window * 3600_000) : window.since)", "new Date(Date.now() - 48 * 3600_000)", T.cron],
  // same-day moves (20261217000000)
  ["floor message says tomorrow", SH, "export const PAST_DATE_MESSAGE = \"The new delivery date must be today or later.\";", "export const PAST_DATE_MESSAGE = \"The new delivery date must be tomorrow or later.\";", T.shared],
  ["database past_date hint keeps the old tomorrow wording", MV, "  past_date: PAST_DATE_MESSAGE,", "  past_date: \"The new delivery date must be tomorrow or later.\",", T.move],
  ["review: no same-day warning", SH, "  if (i.newDeliveryDate === i.today) warnings.push(SAME_DAY_MOVE_MESSAGE);\n", "", T.shared],
  ["review: same-day warning on every move", SH, "  if (i.newDeliveryDate === i.today) warnings.push(SAME_DAY_MOVE_MESSAGE);", "  warnings.push(SAME_DAY_MOVE_MESSAGE);", T.shared],
  ["review: same-day warning wording changed", SH, "export const SAME_DAY_MOVE_MESSAGE = \"Delivery is TODAY. The job will be Unassigned: assign a driver in Dispatch now.\";", "export const SAME_DAY_MOVE_MESSAGE = \"Delivery is today.\";", T.shared],
  ["review: delivery line without (today)", SH, "moveDateLabel(i.newDeliveryDate, i.today)}`", "moveDate(i.newDeliveryDate)}`", T.shared],
  ["result: no same-day line", SH, "  if (today && r.newDeliveryDate === today) lines.push(SAME_DAY_MOVED_MESSAGE);\n", "", T.shared],
  ["result: same-day line on every move", SH, "if (today && r.newDeliveryDate === today) lines", "if (today) lines", T.shared],
  ["moveDateLabel: (today) on every date", SH, "return ymd === today ? `", "return ymd ? `", T.shared],
];

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const files = [...new Set(MUTATIONS.map((m) => m[1]))];
const before = Object.fromEntries(files.map((f) => [f, sha(fs.readFileSync(f))]));

// Control: every test file used here must pass unmutated.
const allTests = [...new Set(MUTATIONS.flatMap((m) => m[4]))];
const control = spawnSync("npx", ["vitest", "run", ...allTests.map((t) => `"${t}"`)], { encoding: "utf8", shell: true });
console.log(`${control.status === 0 ? "CONTROL " : "BROKEN  "}  unmutated tests ${control.status === 0 ? "pass" : "FAIL"}`);
if (control.status !== 0) process.exit(1);

const only = process.argv[2];
let survived = 0;
let caught = 0;
for (const [label, file, from, to, tests] of MUTATIONS) {
  if (only && !label.includes(only)) continue;
  const original = fs.readFileSync(file);
  const crlf = original.includes(Buffer.from("\r\n"));
  const text = original.toString("utf8").replace(/\r\n/g, "\n");
  const n = text.split(from).length - 1;
  if (n !== 1) {
    console.log(`BAD       ${label}: snippet matched ${n} times in ${file}`);
    survived++;
    continue;
  }
  try {
    // A function, so "$" patterns in the replacement are taken literally.
    const mutated = text.replace(from, () => to);
    fs.writeFileSync(file, crlf ? mutated.replace(/\n/g, "\r\n") : mutated);
    const r = spawnSync("npx", ["vitest", "run", ...tests.map((t) => `"${t}"`)], { encoding: "utf8", shell: true });
    const failed = r.status !== 0;
    console.log(`${failed ? "CAUGHT  " : "SURVIVED"}  ${label}`);
    if (failed) caught++;
    else survived++;
  } finally {
    fs.writeFileSync(file, original);
  }
  if (!fs.readFileSync(file).equals(original)) {
    console.log(`!! ${file} not restored`);
    process.exit(2);
  }
}
for (const f of files) {
  const now = sha(fs.readFileSync(f));
  console.log(`${now === before[f] ? "RESTORED" : "CHANGED!"}  ${f}  sha256 ${now.slice(0, 16)}`);
  if (now !== before[f]) process.exit(2);
}
console.log(`\n${caught} caught, ${survived} survived or bad`);
process.exit(survived ? 1 : 0);
