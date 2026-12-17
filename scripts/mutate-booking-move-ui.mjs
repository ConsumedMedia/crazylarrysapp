// Mutation proofs for moving a booking, screens: the Move panel on the
// booking page (MoveBookingPanel, MoveOutcome, page wiring) and "Approve and
// move" on change requests (ResolveRequestForm, /requests list).
//
//   node scripts/mutate-booking-move-ui.mjs [label filter]     (repo root; unit tests only: no database, no network)
//
// Each mutation replaces ONE exact snippet (it must occur exactly once), runs
// the named test files, and must make them FAIL. Every mutated file is hashed
// (sha256) before the run; it is restored in a finally block and its bytes
// must match afterwards, or the runner stops.
import fs from "node:fs";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const PN = "app/(admin)/bookings/[id]/_components/MoveBookingPanel.tsx";
const OC = "app/(admin)/bookings/_components/MoveOutcome.tsx";
const PG = "app/(admin)/bookings/[id]/page.tsx";
const RF = "app/(admin)/requests/_components/ResolveRequestForm.tsx";
const RP = "app/(admin)/requests/page.tsx";
const T = {
  panel: ["app/(admin)/bookings/[id]/move-panel.test.tsx"],
  page: ["app/(admin)/bookings/[id]/move-page.markup.test.tsx"],
  request: ["app/(admin)/requests/resolve-request.test.tsx"],
  outcome: ["app/(admin)/bookings/[id]/move-panel.test.tsx", "app/(admin)/requests/resolve-request.test.tsx"],
};

const MUTATIONS = [
  // panel: calendar
  ["calendar for a delivery due today or earlier opens on tomorrow's month (hides today on the 31st)", PN, "parseYmd(deliveryDate > today ? deliveryDate : today)", "new Date(parseYmd(deliveryDate > today ? deliveryDate : today).getTime() + (deliveryDate > today ? 0 : 86_400_000))", T.panel],
  ["calendar always opens on today's month", PN, "parseYmd(deliveryDate > today ? deliveryDate : today)", "parseYmd(today)", T.panel],
  ["closed days pickable", PN, "(day.state === \"open\" || day.state === \"limited\") && !day.tooFar", "day.state !== \"past\" && !day.tooFar", T.panel],
  ["too-far days pickable", PN, "(day.state === \"open\" || day.state === \"limited\") && !day.tooFar", "(day.state === \"open\" || day.state === \"limited\")", T.panel],
  ["current date pickable", PN, "&& newDateProblem(cell.date, deliveryDate, today) === null;", ";", T.panel],
  ["calendar asks for a fixed range", PN, "moveAvailabilityAction(bookingId, grid.from, grid.to)", "moveAvailabilityAction(bookingId, grid.from, grid.from)", T.panel],
  ["picked pickup ignores rental length", PN, "const newPickup = picked ? movedPickup(deliveryDate, pickupDate, picked) : null;", "const newPickup = picked ? addDays(picked, 5) : null;", T.panel],
  // panel: form
  // The initial useState value never shows: opening the panel sets Notify in start().
  ["Notify starts unchecked", PN, "    setReason(\"\");\n    setNotify(true);", "    setReason(\"\");\n    setNotify(false);", T.panel],
  ["review without a reason", PN, "    if (dateProblem || whyNot) return;\n", "    if (dateProblem) return;\n", T.panel],
  ["same request key for every review", PN, "setRequestKey(crypto.randomUUID());", "setRequestKey((k) => k || crypto.randomUUID());", T.panel],
  ["notify always posted", PN, "{notify && <input type=\"hidden\" name=\"notify\" value=\"on\" />}", "<input type=\"hidden\" name=\"notify\" value=\"on\" />", T.panel],
  ["expected date is the new date", PN, "<input type=\"hidden\" name=\"expectedDeliveryDate\" value={p.deliveryDate} />", "<input type=\"hidden\" name=\"expectedDeliveryDate\" value={picked ?? \"\"} />", T.panel],
  ["review hides the pay link", PN, "              livePayLink={p.livePayLink}\n              invoiceId={p.invoiceId}", "              livePayLink={false}\n              invoiceId={p.invoiceId}", T.panel],
  ["review hides the invoice", PN, "              livePayLink={p.livePayLink}\n              invoiceId={p.invoiceId}", "              livePayLink={p.livePayLink}\n              invoiceId={null}", T.panel],
  ["review hides the driver", PN, "              hasDriver={p.hasDriver}\n              driverName={p.driverName}", "              hasDriver={false}\n              driverName={p.driverName}", T.panel],
  ["refusal reason not shown", PN, "            {p.movable.reason}\n", "", T.panel],
  ["not-movable still offers Move", PN, "{!p.movable.movable ? (", "{false ? (", T.panel],
  ["refusal hidden in review", PN, "            {state.error && (\n              <p className=\"text-[12px] font-semibold text-orange-tint-ink\" role=\"alert\">", "            {false && (\n              <p className=\"text-[12px] font-semibold text-orange-tint-ink\" role=\"alert\">", T.panel],
  ["history hides the reason", PN, "<div className=\"text-ink-2\">Reason: {m.reason}</div>", "", T.panel],
  ["history says notified when not", PN, "{m.notifyCustomer ? \" · customer notified\" : \" · customer not notified\"}", "{\" · customer notified\"}", T.panel],
  // panel: button colours (bg-ink is near-white in dark, so its text must be text-surface)
  ["Review move: white text on ink", PN, "font-extrabold text-surface hover:bg-ink-2 disabled:opacity-60", "font-extrabold text-white hover:bg-ink-2 disabled:opacity-60", T.panel],
  ["Review move: no disabled look", PN, "text-surface hover:bg-ink-2 disabled:opacity-60\"", "text-surface hover:bg-ink-2\"", T.panel],
  ["Review move: disabled", PN, "<button type=\"button\" onClick={review} className", "<button type=\"button\" disabled onClick={review} className", T.panel],
  ["Confirm move: no disabled look", PN, "hover:bg-pink-700 disabled:opacity-60", "hover:bg-pink-700", T.panel],
  ["Cancel: border dropped", PN, "onClick={() => setPhase(\"closed\")} className=\"border-2 border-line px-3", "onClick={() => setPhase(\"closed\")} className=\"px-3", T.panel],
  ["Back: white text", PN, "onClick={() => setPhase(\"pick\")} className=\"border-2 border-line px-3 py-2 text-[12px] font-extrabold", "onClick={() => setPhase(\"pick\")} className=\"bg-ink border-2 border-line px-3 py-2 text-[12px] font-extrabold text-white", T.panel],
  // outcome
  ["outcome: notify-off line missing", OC, "  if (!result.notifyCustomer) return [\"Customer not notified: Notify the customer was off.\"];\n", "", T.outcome],
  ["outcome: channel lines missing", OC, "return notice.outcomes.map((o) => `Customer message · ${outcomeLine(o)}`);", "return [];", T.outcome],
  ["outcome: changed booking reported as sent", OC, "if (notice.reason === \"booking_changed\") return [\"Customer message not sent: the booking's dates changed again before it went out. Tell the customer yourself.\"];", "if (notice.reason === \"booking_changed\") return [];", T.outcome],
  ["outcome: driver name dropped", OC, "moveResultLines(result, { driverName, unitNumber }, today)", "moveResultLines(result, {}, today)", T.panel],
  // page wiring
  ["page: UTC today", PG, "  const today = yardToday();\n", "  const today = new Date().toISOString().slice(0, 10);\n", T.page],
  ["page: panel only when moves exist", PG, "const showMove = booking.status === \"confirmed\" || moves.length > 0;", "const showMove = moves.length > 0;", T.page],
  ["page: panel even when delivered", PG, "const showMove = booking.status === \"confirmed\" || moves.length > 0;", "const showMove = true;", T.page],
  ["page: driver not looked up", PG, "deliveryJob?.driver_id ? getDriverName(deliveryJob.driver_id) : Promise.resolve(null),", "Promise.resolve(null),", T.page],
  ["page: completed job counted as the delivery job", PG, "jobs.find((j) => j.type === \"delivery\" && (j.status === \"unassigned\" || j.status === \"assigned\")) ?? null;", "jobs.find((j) => j.type === \"delivery\") ?? null;", T.page],
  ["page: unit named without a reservation", PG, "unitNumber={booking.dumpster_id ? dumpsterUnitNumber : null}", "unitNumber={\"20-3\"}", T.page],
  ["page: pay link not passed", PG, "livePayLink: !!payLink.active,", "livePayLink: false,", T.page],
  ["page: invoice not passed", PG, "invoiceId: invoice?.quickbooks_invoice_id ?? null,", "invoiceId: null,", T.page],
  ["page: blocked reason not passed to requests", PG, "blockedReason: canMove.movable ? null : canMove.reason,", "blockedReason: null,", T.page],
  ["page: request gets the wrong date", PG, "requestedDeliveryDate: r.requested_delivery_date,", "requestedDeliveryDate: r.requested_pickup_date,", T.page],
  ["page: panel after Contact", PG, "          {showMove && (\n            <MoveBookingPanel", "          {false && (\n            <MoveBookingPanel", T.page],
  // change requests
  ["request: no Approve and move", RF, "{canOfferMove && !blocked && (", "{false && (", T.request],
  ["request: offered while blocked", RF, "{canOfferMove && !blocked && (", "{canOfferMove && (", T.request],
  ["request: offered for pickup-only", RF, "const canOfferMove = !!move && !!move.requestedDeliveryDate && !!move.currentPickupDate;", "const canOfferMove = !!move && !!move.currentPickupDate;", T.request],
  ["request: Notify starts unchecked", RF, "const [notify, setNotify] = useState(true);", "const [notify, setNotify] = useState(false);", T.request],
  ["request: note not posted", RF, "<input type=\"hidden\" name=\"staffResponse\" value={note} />", "", T.request],
  ["request: request id not posted", RF, "<input type=\"hidden\" name=\"requestId\" value={id} />", "", T.request],
  ["request: review pickup not moved", RF, "          newDeliveryDate={move!.requestedDeliveryDate!}\n", "          newDeliveryDate={move!.currentDeliveryDate}\n", T.request],
  ["request: warnings dropped", RF, "          livePayLink={!!move!.livePayLink}\n          invoiceId={move!.invoiceId ?? null}", "          livePayLink={false}\n          invoiceId={null}", T.request],
  ["request: old help text back", RF, "Approving records your answer only: it doesn't change the booking's dates.", "Approving here doesn't change the booking automatically — update the delivery/pickup date on the booking's own page after approving.", T.request],
  ["request: blocked reason hidden", RF, "Can&apos;t move this booking now: {blocked}", "Can&apos;t move this booking now.", T.request],
  ["request: result not shown", RF, "  if (moveState.ok && moveState.result) {", "  if (false) {", T.request],
  ["requests list: no move context", RP, "                  move={{\n                    currentDeliveryDate: r.booking_delivery_date,", "                  move={undefined && {\n                    currentDeliveryDate: r.booking_delivery_date,", T.request],
  // same-day moves (20261217000000)
  ["outcome: today not passed on", OC, "moveResultLines(result, { driverName, unitNumber }, today)", "moveResultLines(result, { driverName, unitNumber })", T.outcome],
  ["same-day warning shown like any other warning", OC, "w === SAME_DAY_MOVE_MESSAGE ? (", "false ? (", T.outcome],
  ["panel: review not told today", PN, "              today={p.today}\n              hasDriver", "              today=\"\"\n              hasDriver", T.panel],
  ["panel: outcome not told today", PN, " unitNumber={p.unitNumber} today={p.today} />", " unitNumber={p.unitNumber} />", T.panel],
  ["panel: picked line without (today)", PN, "New delivery {moveDateLabel(picked, today)}", "New delivery {moveDate(picked)}", T.panel],
  ["panel: today's cell not labelled", PN, "isToday && cell.inMonth && !isPicked", "false && cell.inMonth && !isPicked", T.panel],
  ["request: a passed date still offered", RF, "const passed = canOfferMove && move!.requestedDeliveryDate! < move!.today;", "const passed = false;", T.request],
  ["request: today refused as passed", RF, "const passed = canOfferMove && move!.requestedDeliveryDate! < move!.today;", "const passed = canOfferMove && move!.requestedDeliveryDate! <= move!.today;", T.request],
  ["request: review not told today", RF, "          today={move!.today}\n", "          today=\"\"\n", T.request],
  ["request: outcome not told today", RF, " today={move?.today} />", " />", T.request],
  ["request: button without (today)", RF, "Approve and move to {moveDateLabel(move!.requestedDeliveryDate!, move!.today)}", "Approve and move to {moveDate(move!.requestedDeliveryDate!)}", T.request],
  ["/requests: today not passed", RP, "                    today,\n", "", T.request],
  ["booking page: today not in the request context", PG, "  const moveContext = {\n    today,\n", "  const moveContext = {\n", T.page],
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
