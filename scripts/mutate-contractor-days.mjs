// Mutation proofs for contractor days on staff manual bookings (Homeowner 5 /
// Contractor 7 on /bookings/new and the pay-link form).
//
//   node scripts/mutate-contractor-days.mjs [label filter]   (repo root; unit tests only: no database, no network)
//
// Each mutation replaces ONE exact snippet (it must occur exactly once), runs
// the named test files, and must make them FAIL. Every mutated file is hashed
// (sha256) before the run; it is restored in a finally block and its bytes
// must match afterwards, or the runner stops.
import fs from "node:fs";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const RL = "lib/bookings/rental-length.ts";
const FORM = "app/(admin)/bookings/new/_components/NewBookingForm.tsx";
const ACT = "app/(admin)/bookings/actions.ts";
const PACT = "app/(admin)/bookings/new/pay-link-actions.ts";
const SC = "lib/bookings/staff-create.ts";
const PLS = "lib/pay-links/staff.ts";
const CAL = "app/(customer)/book/_components/AvailabilityCalendar.tsx";
const T = {
  lib: ["lib/bookings/rental-length.test.ts"],
  form: ["app/(admin)/bookings/new/rental-length.test.tsx"],
  cal: ["app/(customer)/book/_components/AvailabilityCalendar.test.tsx"],
};
const BOTH = [...T.lib, ...T.form];

const MUTATIONS = [
  // the rule
  ["contractor is 6 days", RL, "{ homeowner: 5, contractor: 7 }", "{ homeowner: 5, contractor: 6 }", BOTH],
  ["homeowner is 7 days", RL, "{ homeowner: 5, contractor: 7 }", "{ homeowner: 7, contractor: 7 }", BOTH],
  ["parse accepts any integer", RL, "  if (raw === 5 || raw === 7) return raw;", "  if (Number.isInteger(raw)) return raw as 5 | 7;", T.lib],
  ["parse accepts a padded string", RL, '  if (raw === "7") return 7;', '  if (String(raw).trim() === "7") return 7;', BOTH],
  ["parse accepts any numeric string", RL, '  if (raw === "5") return 5;', '  if (typeof raw === "string" && Number(raw) > 0) return Number(raw) as 5 | 7;', BOTH],
  ["parse falls back to 5", RL, "  return null;\n}\n\n/** A contractor", "  return 5;\n}\n\n/** A contractor", BOTH],
  ["contractor contact defaults to homeowner", RL, 'return picked?.contractor ? "contractor" : "homeowner";', 'return "homeowner";', BOTH],
  ["everyone defaults to contractor", RL, 'return picked?.contractor ? "contractor" : "homeowner";', 'return "contractor";', BOTH],
  ["booked-out day counts as pickable", RL, '(day.state === "open" || day.state === "limited")', '(day.state !== "past")', BOTH],
  ["failed lookup keeps the date", RL, "    if (!r.ok) throw new Error(String(r.status));\n", "", BOTH],
  ["thrown lookup keeps the date", RL, "  } catch {\n    return {\n      ok: false,", "  } catch {\n    return {\n      ok: true as const,", BOTH],
  ["re-check asks with the old length", RL, "&rentalDays=${rentalDays}`;", "&rentalDays=5`;", BOTH],

  // the server actions
  ["off action: no length check", ACT, "  if (rentalDays === null) return { ok: false, error: BAD_RENTAL_DAYS_MESSAGE };\n", "", T.form],
  ["off action: length trimmed before parsing", ACT, 'parseStaffRentalDays(formData.get("rentalDays"))', 'parseStaffRentalDays(f("rentalDays"))', T.form],
  ["off action: length not passed on", ACT, '      deliveryDate: f("deliveryDate"),\n      rentalDays,', '      deliveryDate: f("deliveryDate"),', T.form],
  ["off action: client pickup passed on", ACT, '      deliveryDate: f("deliveryDate"),\n      rentalDays,', '      deliveryDate: f("deliveryDate"),\n      rentalDays,\n      ...({ pickupDate: f("pickupDate") } as object),', T.form],
  ["pay-link action: no length check", PACT, "  if (rentalDays === null) return { ok: false, error: BAD_RENTAL_DAYS_MESSAGE };\n", "", T.form],
  ["pay-link action: length not passed on", PACT, '      deliveryDate: f("deliveryDate"),\n      rentalDays,', '      deliveryDate: f("deliveryDate"),', T.form],
  ["pay-link action: always 7", PACT, '      deliveryDate: f("deliveryDate"),\n      rentalDays,', '      deliveryDate: f("deliveryDate"),\n      rentalDays: 7,', T.form],

  // the library guards
  ["staffCreateBooking: no guard", SC, "  if (parseStaffRentalDays(input.rentalDays) === null) {", "  if (false) {", T.lib],
  ["createPayLinkBooking: no guard", PLS, "  if (parseStaffRentalDays(input.rentalDays) === null) {", "  if (false) {", T.lib],

  // the form
  ["hidden field always 5", FORM, '<input type="hidden" name="rentalDays" value={rentalDays} />', '<input type="hidden" name="rentalDays" value={5} />', T.form],
  ["no hidden field", FORM, '      <input type="hidden" name="rentalDays" value={rentalDays} />\n', "", T.form],
  ["calendar not given the length", FORM, "            rentalDays={rentalDays}\n", "", T.form],
  ["pickup display stuck at 5", FORM, "? rentalWindow(deliveryDate, rentalDays).at(-1)!", "? rentalWindow(deliveryDate, 5).at(-1)!", T.form],
  ["summary length stuck at 5", FORM, '{size.replace("yd", " yd")} · {rentalDays} days', '{size.replace("yd", " yd")} · 5 days', T.form],
  ["no price note", FORM, "        {PRICE_NOT_ADJUSTED_NOTE}\n", "", T.form],
  ["?customer= contractor ignored", FORM, "useState<RentalKind>(() => defaultRentalKind(customer))", 'useState<RentalKind>(() => "homeowner")', T.form],
  ["pick doesn't apply the default", FORM, "    if (r.customer.id !== live.current.pickedId) changeRentalKind(defaultRentalKind(r.customer));\n", "", T.form],
  ["Not this customer keeps the override", FORM, "    changeRentalKind(defaultRentalKind(null));\n", "", T.form],
  ["staff click ignored", FORM, "onClick={() => onChange(k)}", "onClick={() => {}}", T.form],
  ["no re-check on change", FORM, "    void recheckDeliveryDate(", "    if (false) void recheckDeliveryDate(", T.form],
  ["unavailable date kept", FORM, "        setDeliveryDate(null);\n        setDateNotice(r.message);", "        setDateNotice(r.message);", T.form],
  ["date cleared silently", FORM, "        setDeliveryDate(null);\n        setDateNotice(r.message);", "        setDeliveryDate(null);", T.form],
  ["submit not held while checking", FORM, "!!deliveryDate && !!quote && !checkingDate", "!!deliveryDate && !!quote", T.form],
  ["stale re-check answer applied", FORM, "      if (mine !== recheckSeq.current) return;\n", "", T.form],
  ["newer date doesn't cancel the re-check", FORM, "  const pickDeliveryDate = (d: string) => {\n    cancelRecheck();", "  const pickDeliveryDate = (d: string) => {", T.form],
  ["re-check runs for the same length", FORM, "    if (STAFF_RENTAL_DAYS[next] === STAFF_RENTAL_DAYS[cur.rentalKind]) return;\n", "", T.form],

  // the calendar
  ["calendar selectable while loading", CAL, "!loading && !!day && (day.state", "!!day && (day.state", T.cal],
];

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const files = [...new Set(MUTATIONS.map((m) => m[1]))];
const before = Object.fromEntries(files.map((f) => [f, sha(fs.readFileSync(f))]));

const only = process.argv[2];
let survived = 0;
let caught = 0;
for (const [label, file, from, to, tests] of MUTATIONS) {
  if (only && !label.includes(only)) continue;
  const original = fs.readFileSync(file);
  const text = original.toString("utf8").replace(/\r\n/g, "\n");
  const n = text.split(from).length - 1;
  if (n !== 1) {
    console.log(`BAD       ${label}: snippet matched ${n} times in ${file}`);
    survived++;
    continue;
  }
  try {
    // A function, so "$" patterns in the replacement are taken literally.
    fs.writeFileSync(file, text.replace(from, () => to));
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
