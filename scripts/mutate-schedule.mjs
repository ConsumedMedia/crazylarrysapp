// Mutation proofs for /schedule (real deliveries; day / week / month views).
//
//   node scripts/mutate-schedule.mjs        (repo root; unit tests only: no database)
//
// Each mutation replaces ONE exact snippet (it must occur exactly once), runs
// the named test files, and must make them FAIL. Every mutated file is hashed
// (sha256) before the run; it is restored in a finally block and its bytes
// must match afterwards, or the runner stops.
import fs from "node:fs";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const RG = "lib/schedule/range.ts";
const QY = "lib/schedule/queries.ts";
const VW = "app/(admin)/schedule/_components/ScheduleViews.tsx";
const PG = "app/(admin)/schedule/page.tsx";
const DP = "app/(admin)/dispatch/page.tsx";
const T = {
  range: ["lib/schedule/range.test.ts"],
  query: ["lib/schedule/queries.test.ts"],
  page: ["app/(admin)/schedule/page.test.tsx"],
  both: ["lib/schedule/range.test.ts", "app/(admin)/schedule/page.test.tsx"],
  guard: ["app/client-boundary.test.ts"],
};

const MUTATIONS = [
  // yard time
  ["page uses a UTC today", PG, "const today = yardToday();", "const today = new Date(Date.now()).toISOString().slice(0, 10);", T.page],
  ["impossible dates accepted", RG, "return ymd(parseYmd(s)) === s ? s : null;", "return s;", T.both],
  // month edges
  ["month step keeps the day (Jan 31 -> Mar 3)", RG, "d.getUTCMonth() + dir, 1)", "d.getUTCMonth() + dir, d.getUTCDate())", T.both],
  ["month grid from the wrong anchor", RG, "const g = monthGrid(parseYmd(anchor));", "const g = monthGrid(parseYmd(addDays(anchor, 20)));", T.both],
  // week edges
  ["week starts Monday", RG, "return addDays(day, -parseYmd(day).getUTCDay());", "return addDays(day, 1 - (parseYmd(day).getUTCDay() || 7));", T.both],
  ["week is six days", RG, "const days = span(from, 7);", "const days = span(from, 6);", T.both],
  ["week step is six days", RG, "return addDays(anchor, 7 * dir);", "return addDays(anchor, 6 * dir);", T.both],
  ["day step does nothing", RG, "if (view === \"day\") return addDays(anchor, dir);", "if (view === \"day\") return anchor;", T.both],
  // counts
  ["cancelled jobs counted", RG, "    if (j.status === \"cancelled\" || j.booking_status === \"cancelled\") continue;\n", "", T.both],
  ["pickups counted as deliveries", RG, "if (j.type === \"delivery\") c.deliveries++;", "if (true) c.deliveries++;", T.both],
  // lanes
  ["cancelled jobs in lanes", RG, "const live = jobs.filter((j) => j.status !== \"cancelled\" && j.booking_status !== \"cancelled\");", "const live = jobs;", T.both],
  ["status decides unassigned, not the driver", RG, "(j.driver_id ? lanes.find((l) => l.driverId === j.driver_id)! : unassigned)", "(j.status !== \"unassigned\" && j.driver_id ? lanes.find((l) => l.driverId === j.driver_id)! : unassigned)", T.range],
  ["inactive drivers always shown", RG, ".filter((d) => d.active || withJobs.has(d.id))", ".filter(() => true)", T.range],
  ["no Unassigned lane", RG, "return [...lanes, unassigned];", "return lanes;", T.both],
  ["route order ignored", RG, "if (ra !== rb) return ra - rb;", "if (false) return ra - rb;", T.range],
  // on site
  ["delivery day counted as on site", RG, "if (!(r.delivery_date < day)) return false;", "if (!(r.delivery_date <= day)) return false;", T.both],
  ["returned unit still on site", RG, "  if (r.status === \"returned\" && day >= yardToday) return false;\n", "", T.both],
  ["overdue unit not shown", RG, "return day === yardToday && r.pickup_date < day && OUT_ON_SITE.has(r.status);", "return false;", T.both],
  // queries
  ["cancelled jobs fetched", QY, "    .neq(\"status\", \"cancelled\")\n    .neq(\"bookings.status\", \"cancelled\")", "    .neq(\"bookings.status\", \"cancelled\")", T.query],
  ["cancelled bookings' jobs fetched", QY, "    .neq(\"bookings.status\", \"cancelled\")\n", "", T.query],
  ["range end exclusive", QY, ".lte(\"scheduled_date\", t)", ".lt(\"scheduled_date\", t)", T.query],
  ["no staff check on jobs", QY, "  const [f, t] = checkedRange(from, to);\n  await requireStaff();", "  const [f, t] = checkedRange(from, to);", T.query],
  ["day not validated before or()", QY, "  const [d] = checkedRange(day, day);", "  const d = day;", T.query],
  // page and views
  ["no staff check on the page", PG, "  await requireStaff();\n", "", T.page],
  ["day view shows other days' jobs", VW, "jobs.filter((j) => j.scheduled_date === day)", "jobs", T.page],
  ["on-site list unfiltered", PG, "siteCandidates.filter((r) => onSiteOn(r, anchor, today))", "siteCandidates", T.page],
  ["month cell doesn't open its day", VW, "href={scheduleHref(\"day\", cell.date)}", "href={scheduleHref(\"month\", cell.date)}", T.page],
  ["job doesn't link to its booking", VW, "href={`/bookings/${job.booking_id}`}\n      data-job-id", "href={`/bookings/${job.id}`}\n      data-job-id", T.page],
  ["no stop/time shown", VW, "{job.route_order !== null ? `Stop ${job.route_order}` : \"No set time\"}", "{\"\"}", T.page],
  ["pickup labelled delivery", VW, "{job.type === \"delivery\" ? \"Delivery\" : \"Pickup\"}", "{\"Delivery\"}", T.page],
  ["Today keeps the old date", VW, "<Link href={scheduleHref(view)} className={step}>", "<Link href={scheduleHref(view, anchor)} className={step}>", T.page],
  ["tabs drop the date", VW, "href={scheduleHref(v, anchor)}", "href={scheduleHref(v)}", T.page],
  ["blocks dropped from month cells", VW, "              {covering.map((b) => (", "              {[].map((b: CalendarBlock) => (", T.page],
  ["empty in-month day says nothing", VW, "{cell.inMonth && !c && covering.length === 0 && ", "{false && ", T.page],
  // client boundary (the time-window crash)
  ["dispatch takes the helper from the client file", DP, "import { fmtTimeOfDay } from \"@/lib/availability/block-time\";", "import { BlocksPanel as _unused, fmtTimeOfDay } from \"../schedule/_components/BlocksPanel\";", T.guard],
  ["views take a function from the client file", VW, "import { fmtTimeOfDay } from \"@/lib/availability/block-time\";", "import { fmtTimeOfDay } from \"@/lib/availability/block-time\";\nimport { BlocksPanel, useFormStatus } from \"./BlocksPanel\";", T.guard],
  ["week puts jobs in every column", VW, "const dayJobs = lane.jobs.filter((j) => j.scheduled_date === d);", "const dayJobs = lane.jobs;", T.page],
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
