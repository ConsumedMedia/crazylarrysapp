// Mutation proofs for the driver app's "Call customer" sheet.
//
//   node scripts/mutate-call-customer.mjs        (repo root; unit tests only: no database, no network)
//
// Each mutation replaces ONE exact snippet (it must occur exactly once), runs
// the named test files, and must make them FAIL. Every mutated file is hashed
// (sha256) before the run; it is restored in a finally block and its bytes
// must match afterwards, or the runner stops.
import fs from "node:fs";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const UI = "app/(driver)/driver/_components/CallCustomer.tsx";
const ROW = "app/(driver)/driver/_components/JobRow.tsx";
const PG = "app/(driver)/driver/_components/JobDetailContent.tsx";
const T = {
  ui: ["app/(driver)/driver/_components/CallCustomer.test.tsx"],
  row: ["app/(driver)/driver/_components/JobRow.test.tsx"],
};

const MUTATIONS = [
  // no number, no sheet
  ["sheet allowed with no number", UI, "  if (!hasDigits(phone)) return null;\n", "", T.ui],
  ["a number with no digits counts", UI, "!!raw && /\\d/.test(raw)", "!!raw", T.ui],
  // formatting
  ["number shown unformatted", UI, "return pretty && pretty !== e164 ? pretty : raw.trim();", "return raw.trim();", T.ui],
  ["non-US number mangled", UI, "return pretty && pretty !== e164 ? pretty : raw.trim();", "return pretty ?? raw.trim();", T.ui],
  ["Call dials the raw string", UI, "return `tel:${e164 ?? raw.replace(/[^\\d+]/g, \"\")}`;", "return `tel:${raw}`;", T.ui],
  ["number not in tabular numerals", UI, "className=\"cl-nums select-all text-center", "className=\"select-all text-center", T.ui],
  // the sheet
  ["trigger doesn't open it", UI, "    setOpen(true);\n", "", T.ui],
  ["sheet always on the page", UI, "      {open && (", "      {true && (", T.ui],
  ["Close leaves it open", UI, "  const close = () => {\n    setOpen(false);", "  const close = () => {", T.ui],
  ["Esc ignored", UI, "            if (e.key === \"Escape\") close();\n", "", T.ui],
  ["a tap inside closes it", UI, "if (e.target === e.currentTarget) close();", "close();", T.ui],
  ["Close not focused on open", UI, "                autoFocus\n", "", T.ui],
  ["not a bottom sheet on a phone", UI, "flex items-end justify-center", "flex items-center justify-center", T.ui],
  ["no Call link", UI, "                href={telHref(phone)}", "                href={undefined}", T.ui],
  // copy
  ["Copy copies nothing", UI, "    copy(shown).then(", "    copy(\"\").then(", T.ui],
  ["no confirmation after copying", UI, "(ok) => setCopyState(ok ? \"copied\" : \"failed\"),", "(ok) => setCopyState(ok ? \"idle\" : \"failed\"),", T.ui],
  ["refused copy claims success", UI, "(ok) => setCopyState(ok ? \"copied\" : \"failed\"),", "() => setCopyState(\"copied\"),", T.ui],
  ["confirmation never clears", UI, "    const t = setTimeout(() => setCopyState(\"idle\"), 2000);\n", "    const t = 0;\n", T.ui],
  ["reopening keeps 'Copied'", UI, "    setCopyState(\"idle\");\n    setOpen(true);", "    setOpen(true);", T.ui],
  ["no fallback when the Clipboard API refuses", UI, "    const ok = document.execCommand(\"copy\");", "    const ok = false;", T.ui],
  ["Clipboard API skipped", UI, "      await navigator.clipboard.writeText(text);\n      return true;", "      return false;", T.ui],
  ["the number is logged", UI, "  const shown = displayPhone(phone);\n", "  const shown = displayPhone(phone);\n  console.info(\"call\", shown);\n", T.ui],
  // the Jobs row
  ["icon on a done job", ROW, "        {!done && (\n          <>\n            {job.customer_phone && (", "        {(\n          <>\n            {job.customer_phone && (", T.row],
  ["row icon is a bare tel: link again", ROW, "<CallCustomer phone={job.customer_phone} name={job.customer_name} variant=\"icon\" />", "<a href={`tel:${job.customer_phone}`} aria-label=\"Call customer\" />", T.row],
  // the job page
  ["job page number is a bare tel: link again", PG, "<CallCustomer phone={job.customer_phone} name={job.customer_name} variant=\"number\" />", "<a href={`tel:${job.customer_phone}`}>{job.customer_phone}</a>", T.row],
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
