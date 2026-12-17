// Mutation proofs for the "booking moved" message: the bookingMoved template
// (lib/notifications/templates.ts) and notifyBookingMoved (lib/notifications/notify.ts).
//
//   node scripts/mutate-booking-moved-notify.mjs [label filter]     (repo root; unit tests only: no database, no network)
//
// Each mutation replaces ONE exact snippet (it must occur exactly once), runs
// the named test files, and must make them FAIL. Every mutated file is hashed
// (sha256) before the run; it is restored in a finally block and its bytes
// must match afterwards, or the runner stops.
import fs from "node:fs";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const TP = "lib/notifications/templates.ts";
const NF = "lib/notifications/notify.ts";
const T = {
  golden: ["lib/notifications/templates.golden.test.ts"],
  scan: ["lib/notifications/templates.scan.test.ts"],
  hostile: ["lib/notifications/templates.hostile.test.ts"],
  notify: ["lib/notifications/booking-moved-notify.test.ts"],
  all: ["lib/notifications/templates.golden.test.ts", "lib/notifications/templates.hostile.test.ts", "lib/notifications/templates.scan.test.ts", "lib/notifications/booking-moved-notify.test.ts"],
};

const MUTATIONS = [
  // template wording and dates
  ["email: new delivery shows the old date", TP, "text`New delivery: ${newDelivery}`", "text`New delivery: ${fmtDate(c.oldDeliveryDate)}`", T.golden],
  ["email: new pickup shows the old date", TP, "text`New pickup:   ${fmtDate(c.newPickupDate)}`", "text`New pickup:   ${fmtDate(c.oldPickupDate)}`", T.golden],
  ["email: no 'previously' line", TP, "        text`Previously: delivery ${fmtDate(c.oldDeliveryDate)}, pickup ${fmtDate(c.oldPickupDate)}.`,\n", "", T.golden],
  ["SMS: old and new swapped", TP, "New delivery ${newDelivery}, pickup ${fmtDate(c.newPickupDate)} (was ${fmtDate(c.oldDeliveryDate)}", "New delivery ${fmtDate(c.oldDeliveryDate)}, pickup ${fmtDate(c.newPickupDate)} (was ${newDelivery}", T.golden],
  ["subject: old date", TP, "text`Your dumpster delivery has moved — ${newDelivery}`", "text`Your dumpster delivery has moved — ${fmtDate(c.oldDeliveryDate)}`", T.golden],
  ["HTML: new pickup shows the old date", TP, "html`<strong>New pickup:</strong> ${fmtDate(c.newPickupDate)}`", "html`<strong>New pickup:</strong> ${fmtDate(c.oldPickupDate)}`", T.golden],
  ["a price promise added", TP, "text`Your ${size} dumpster rental has new dates.`", "text`Your ${size} dumpster rental has new dates. No change to your price.`", T.golden],
  ["untagged interpolation (no escaping)", TP, "text`Previously: delivery ${fmtDate(c.oldDeliveryDate)}, pickup ${fmtDate(c.oldPickupDate)}.`", "`Previously: delivery ${fmtDate(c.oldDeliveryDate)}, pickup ${fmtDate(c.oldPickupDate)}.`", T.scan],
  ["HTML name not escaped", TP, "html`Your <strong>${size}</strong> dumpster rental has new dates.`,\n        BLANK,\n        html`<strong>New delivery:", "html`Your <strong>${size}</strong> dumpster rental has new dates.`,\n        { value: c.contactName } as SafeHtml,\n        html`<strong>New delivery:", T.hostile],
  // notify
  ["dates not re-checked against the booking", NF, "if (b.delivery_date !== move.newDeliveryDate || b.pickup_date !== move.newPickupDate) {", "if (false) {", T.notify],
  ["pickup not re-checked", NF, " || b.pickup_date !== move.newPickupDate) {", ") {", T.notify],
  ["SMS without consent", NF, "      smsConsent: b.customer?.sms_consent ?? false,\n      channels: [\"email\", \"sms\"],\n    });\n    return { sent: true, outcomes };", "      smsConsent: true,\n      channels: [\"email\", \"sms\"],\n    });\n    return { sent: true, outcomes };", T.notify],
  ["email channel dropped", NF, "      channels: [\"email\", \"sms\"],\n    });\n    return { sent: true, outcomes };", "      channels: [\"sms\"],\n    });\n    return { sent: true, outcomes };", T.notify],
  ["logged under another type", NF, "      type: \"booking_moved\",", "      type: \"booking_confirmation\",", T.notify],
  ["old dates read from the booking", NF, "        oldDeliveryDate: move.oldDeliveryDate,", "        oldDeliveryDate: b.delivery_date,", T.notify],
  ["new dates read from the move only (pickup)", NF, "        newPickupDate: move.newPickupDate,\n        // The yard's", "        newPickupDate: move.oldPickupDate,\n        // The yard's", T.notify],
  ["missing booking reported as sent", NF, "if (!b) return { sent: false, reason: \"not_found\" };", "if (!b) return { sent: true, outcomes: [] };", T.notify],
  ["throws instead of reporting", NF, "    return { sent: false, reason: \"error\" };", "    throw e;", T.notify],
  // same-day moves (20261217000000)
  ["no (today) on a same-day move", TP, "c.newDeliveryDate === c.today ? text`", "false ? text`", T.golden],
  ["(today) on every move", TP, "c.newDeliveryDate === c.today ? text`", "true ? text`", T.golden],
  ["HTML: new delivery without (today)", TP, "html`<strong>New delivery:</strong> ${newDelivery}`", "html`<strong>New delivery:</strong> ${fmtDate(c.newDeliveryDate)}`", T.golden],
  ["(today) on the old date too", TP, "html`Previously: delivery ${fmtDate(c.oldDeliveryDate)},", "html`Previously: delivery ${fmtDate(c.oldDeliveryDate)}${c.oldDeliveryDate === c.today ? \" (today)\" : \"\"},", T.golden],
  ["(today) built without the escaping helper", TP, "c.newDeliveryDate === c.today ? text`${fmtDate(c.newDeliveryDate)} (today)`", "c.newDeliveryDate === c.today ? `${fmtDate(c.newDeliveryDate)} (today)`", T.scan],
  ["notify: today from the UTC date", NF, "        today: yardToday(),", "        today: new Date().toISOString().slice(0, 10),", T.notify],
  ["notify: today not passed", NF, "        today: yardToday(),", "        today: \"\",", T.notify],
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
