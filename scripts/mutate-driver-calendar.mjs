// Mutation proofs for the driver calendar UI (/driver/calendar, the Calendar
// tab, the widened driver layout, and the shared range helpers it reuses).
//
//   node scripts/mutate-driver-calendar.mjs [label filter]     (repo root; unit tests only: no database)
//
// Each mutation replaces ONE exact snippet (it must occur exactly once), runs
// the named test files, and must make them FAIL. Every mutated file is hashed
// (sha256) before the run; it is restored in a finally block and its bytes
// must match afterwards, or the runner stops.
//
// The database side has its own runner: scripts/mutate-driver-calendar-sql.mjs.
import fs from "node:fs";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const CV = "lib/driver/calendar-view.ts";
const CQ = "lib/driver/calendar.ts";
const RG = "lib/schedule/range.ts";
const CMP = "app/(driver)/driver/_components/CalendarViews.tsx";
const PG = "app/(driver)/driver/calendar/page.tsx";
const NAV = "app/(driver)/driver/_components/BottomTabNav.tsx";
const LY = "app/(driver)/layout.tsx";
const T = {
  view: ["lib/driver/calendar-view.test.ts"],
  query: ["lib/driver/calendar.test.ts"],
  page: ["app/(driver)/driver/calendar/page.test.tsx"],
  viewPage: ["lib/driver/calendar-view.test.ts", "app/(driver)/driver/calendar/page.test.tsx"],
  nav: ["app/(driver)/driver/_components/BottomTabNav.test.tsx"],
  navLayout: ["app/(driver)/driver/_components/BottomTabNav.test.tsx", "app/(driver)/layout.test.tsx"],
  layout: ["app/(driver)/layout.test.tsx"],
  rangePage: ["lib/schedule/range.test.ts", "app/(driver)/driver/calendar/page.test.tsx"],
};

const MUTATIONS = [
  // privacy in the mapper
  ["limited rows keep hidden fields", CV, "    detail: full\n      ? {", "    detail: true\n      ? {", T.view],
  ["every row marked mine", CV, "is_mine: r.is_mine === true,", "is_mine: true,", T.view],
  // URL defaults
  ["opens on month", CV, "return v === \"day\" || v === \"month\" ? v : \"week\";", "return v === \"day\" || v === \"week\" ? v : \"month\";", T.viewPage],
  ["opens on My jobs", CV, "return v === \"mine\" ? \"mine\" : \"all\";", "return v === \"all\" ? \"all\" : \"mine\";", T.viewPage],
  ["links drop whose jobs", CV, "return viewHref(CALENDAR_BASE, view, date, { who });", "return viewHref(CALENDAR_BASE, view, date);", T.viewPage],
  // grouping
  ["My jobs shows everyone's", CV, "return who === \"mine\" ? jobs.filter((j) => j.is_mine) : jobs;", "return jobs;", T.viewPage],
  ["own lane not first", CV, "(a.mine !== b.mine ? (a.mine ? -1 : 1) : a.name.localeCompare(b.name))", "a.name.localeCompare(b.name)", T.viewPage],
  ["empty Unassigned lane dropped", CV, "return [...lanes, unassigned];", "return unassigned.jobs.length ? [...lanes, unassigned] : lanes;", T.viewPage],
  ["lanes not in route order", CV, "  for (const l of lanes) l.jobs.sort(byRoute);\n", "", T.view],
  ["week column shows every day's jobs", CV, "return calendarLanes(jobs.filter((j) => j.scheduled_date === day)).flatMap((l) => l.jobs);", "return calendarLanes(jobs).flatMap((l) => l.jobs);", T.viewPage],
  // query
  ["43-day range asked for", CQ, "const MAX_DAYS = 42;", "const MAX_DAYS = 43;", T.query],
  ["no driver session check", CQ, "  await requireDriver();\n", "", T.query],
  ["inactive driver throws instead of refused", CQ, "if (error.code === \"42501\") return { refused: true, jobs: [] };", "if (error.code === \"42501x\") return { refused: true, jobs: [] };", T.query],
  ["reversed range sent", CQ, "if (!f || !t || f > t)", "if (!f || !t)", T.query],
  ["range end dropped", CQ, "{ p_from: f, p_to: t }", "{ p_from: f, p_to: f }", T.query],
  // page
  ["page uses a UTC today", PG, "const today = yardToday();", "const today = new Date(Date.now()).toISOString().slice(0, 10);", T.page],
  ["toggle ignored", PG, "const jobs = visibleJobs(result.jobs, who);", "const jobs = result.jobs;", T.page],
  ["inactive message never shown", PG, "{result.refused ? (", "{false ? (", T.page],
  // cards
  ["other drivers' jobs are links", CMP, "return job.is_mine ? (\n    <Link", "return true ? (\n    <Link", T.page],
  ["own jobs not highlighted", CMP, "job.is_mine ? \"border-pink border-l-pink\" : \"border-line-strong border-l-line-strong\"", "\"border-line-strong border-l-line-strong\"", T.page],
  ["no Yours tag", CMP, "{job.is_mine && <Chip className=\"bg-pink text-white\">Yours</Chip>}", "", T.page],
  ["unit number not shown", CMP, "{job.unit_number && <span", "{false && <span", T.page],
  ["job tags shown as raw slugs", CMP, "{prettyTag(t)}", "{t}", T.page],
  ["job tags not shown", CMP, "{job.job_tags.length > 0 && (", "{false && (", T.page],
  ["stop order not shown", CMP, "{job.route_order !== null ? `Stop ${job.route_order}` : \"No stop yet\"}", "{\"No stop yet\"}", T.page],
  ["driver name not shown", CMP, "{showDriver && <span data-driver=\"\">{job.driver_name ?? \"Unassigned\"}</span>}", "", T.page],
  ["own card under 48px", CMP, "className={`${cls} min-h-12 hover:bg-tint`}", "className={`${cls} hover:bg-tint`}", T.page],
  // views
  ["day view shows other days' jobs", CMP, "const todays = jobs.filter((j) => j.scheduled_date === day);", "const todays = jobs;", T.page],
  ["week: seven columns from portrait tablet", CMP, "lg:grid-cols-7 lg:gap-2", "md:grid-cols-7 lg:gap-2", T.page],
  ["day lanes stay stacked on portrait tablet", CMP, "md:grid-cols-2 lg:grid-cols-3", "lg:grid-cols-3", T.page],
  ["today's week column not marked", CMP, "const isToday = d === today;\n        return (\n          <section", "const isToday = false;\n        return (\n          <section", T.page],
  ["month cell drops whose jobs", CMP, "href={calendarHref(\"day\", cell.date, who)}", "href={calendarHref(\"day\", cell.date, \"all\")}", T.page],
  ["month 'yours' counts everyone", CMP, "const mineCounts = countsByDay(countable(jobs.filter((j) => j.is_mine)));", "const mineCounts = countsByDay(countable(jobs));", T.page],
  ["'yours' badge on My jobs", CMP, "{who === \"all\" && mine > 0 && (", "{mine > 0 && (", T.page],
  ["month cells short on tablet", CMP, "md:min-h-[104px]", "md:min-h-[72px]", T.page],
  // nav
  ["nav buttons under 48px", CMP, "cl-btn grid min-h-12 min-w-12 place-items-center", "cl-btn grid min-h-8 min-w-8 place-items-center", T.page],
  ["Today keeps the old date", CMP, "<Link href={calendarHref(view, undefined, who)} className={step}>", "<Link href={calendarHref(view, anchor, who)} className={step}>", T.page],
  ["toggle drops the date", CMP, "href={calendarHref(view, anchor, \"all\")}", "href={calendarHref(view, undefined, \"all\")}", T.page],
  ["view tabs switch whose jobs", CMP, "<Link key={v} href={calendarHref(v, anchor, who)}", "<Link key={v} href={calendarHref(v, anchor, \"all\")}", T.page],
  ["shared href drops extra parameters", RG, "  for (const [k, v] of Object.entries(extra ?? {})) p.set(k, v);\n", "", T.rangePage],
  // tabs and layout
  ["no Calendar tab", NAV, "  {\n    key: \"calendar\",\n    label: \"Calendar\",\n    href: \"/driver/calendar\",\n    icon: \"M4 6h16v14H4z M4 10h16 M8 3v5 M16 3v5\",\n  },\n", "", T.navLayout],
  ["Jobs tab active everywhere", NAV, "t.href === \"/driver\" ? pathname === \"/driver\" : pathname.startsWith(t.href)", "pathname.startsWith(t.href)", T.nav],
  ["tabs under 56px", NAV, "flex min-h-14 flex-1", "flex flex-1", T.nav],
  ["layout full desktop width", LY, "md:max-w-5xl lg:max-w-6xl", "md:max-w-5xl lg:max-w-none", T.layout],
  ["layout not widened on portrait tablet", LY, "text-ink md:max-w-5xl lg:max-w-6xl", "text-ink lg:max-w-6xl", T.layout],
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
