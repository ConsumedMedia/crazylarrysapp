// Mutation proofs for the call-log speaker fix and "Listen to call".
//
//   node scripts/mutate-call-recordings.mjs        (repo root; unit tests only: no Quo, no database)
//
// Each mutation replaces ONE exact snippet (it must occur exactly once), runs
// the named test files, and must make them FAIL. Every mutated file is hashed
// (sha256) before the run; it is restored in a finally block and its bytes
// must match afterwards, or the runner stops.
import fs from "node:fs";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const EV = "lib/call-log/quo-events.ts";
const RC = "lib/call-log/recordings.ts";
const UI = "app/(admin)/call-log/_components/ListenToCall.tsx";
const PG = "app/(admin)/call-log/page.tsx";
const T = {
  events: ["lib/call-log/quo-webhook.test.ts"],
  rec: ["lib/call-log/recordings.test.ts", "app/(admin)/call-log/[id]/recording-routes.test.ts"],
  ui: ["app/(admin)/call-log/_components/ListenToCall.test.tsx"],
  page: ["app/(admin)/call-log/page.test.tsx"],
};

const MUTATIONS = [
  // speaker labels
  ["speaker: only userId read (the bug)", EV, "str(d.actorId) ?? str(d.userId) ?? null", "str(d.userId) ?? null", T.events],
  ["speaker: userId wins over actorId", EV, "str(d.actorId) ?? str(d.userId) ?? null", "str(d.userId) ?? str(d.actorId) ?? null", T.events],
  ["log: actorId lines not counted", EV, "withActorId: entries.filter((d) => str(d.actorId)).length,", "withActorId: 0,", T.events],
  ["log: actorId-only staff line counted as neither", EV, "!staffIdOf(d) && !str(d.identifier)", "!str(d.userId) && !str(d.identifier)", T.events],
  // who can listen
  ["no staff check", RC, "  try {\n    await deps.assertStaff();\n  } catch {\n    throw new RecordingError(\"not_staff\", 403);\n  }\n", "", T.rec],
  ["row id not checked", RC, "  if (!UUID.test(rowId)) throw new RecordingError(\"bad_id\", 400);\n", "", T.rec],
  // which link may be fetched
  ["any host fetched", RC, "u.hostname === RECORDING_HOST", "true", T.rec],
  ["http allowed", RC, "u.protocol === \"https:\" && ", "", T.rec],
  ["other ports allowed", RC, " && u.port === \"\"", "", T.rec],
  ["credentials in the link allowed", RC, " && !u.username && !u.password", "", T.rec],
  ["redirects followed", RC, "redirect: \"manual\" });", "redirect: \"follow\" });", T.rec],
  ["Quo API key sent to the share host", RC, "{ method: \"GET\", headers, redirect: \"manual\" }", "{ method: \"GET\", headers: { ...headers, Authorization: deps.quoKey() ?? \"\" }, redirect: \"manual\" }", T.rec],
  ["3xx passed through", RC, "if (up.status !== 200 && up.status !== 206) {", "if (up.status >= 400) {", T.rec],
  // seeking
  ["Range never forwarded", RC, "  if (range && RANGE.test(range.trim())) headers.Range = range.trim();\n", "", T.rec],
  ["Range forwarded unchecked", RC, "if (range && RANGE.test(range.trim()))", "if (range)", T.rec],
  ["416 not passed back", RC, "  if (up.status === 416) {", "  if (false) {", T.rec],
  // what reaches the browser
  ["audio cacheable", RC, "\"cache-control\": \"private, no-store\",", "\"cache-control\": \"public, max-age=14400\",", T.rec],
  ["Quo's CORS header passed on", RC, "const PASS_HEADERS = [\"content-length\", \"content-range\"] as const;", "const PASS_HEADERS = [\"content-length\", \"content-range\", \"access-control-allow-origin\"] as const;", T.rec],
  ["any content type passed on", RC, "/^audio\\/[a-z0-9.+-]+$/i.test(type) ? type : \"audio/mpeg\"", "type || \"audio/mpeg\"", T.rec],
  ["list leaks the link", RC, "  return recs.map((r, part) => ({\n    part,", "  return recs.map((r, part) => ({\n    url: r.url,\n    part,", T.rec],
  // which recordings
  ["unfinished recordings listed", RC, "r && r.status === \"completed\" && ", "r && ", T.rec],
  ["not in time order", RC, "    .sort((a, b) => (Date.parse(a.r.startTime ?? \"\") || 0) - (Date.parse(b.r.startTime ?? \"\") || 0) || a.i - b.i)\n", "", T.rec],
  ["Quo 404 is an error, not 'no recording'", RC, "    if (e instanceof QuoApiError && e.kind === \"not_found\") return [];\n", "", T.rec],
  // the popup
  ["Close leaves it open", UI, "const close = () => setState({ kind: \"closed\" });", "const close = () => {};", T.ui],
  ["Esc ignored", UI, "            if (e.key === \"Escape\") close();\n", "", T.ui],
  ["a click inside closes it", UI, "if (e.target === e.currentTarget) close();", "close();", T.ui],
  ["reopening keeps the last part", UI, "    setPart(0);\n    setState({ kind: \"loading\" });", "    setState({ kind: \"loading\" });", T.ui],
  ["part buttons don't switch the player", UI, "recording?part=${part}`}", "recording?part=0`}", T.ui],
  ["server's message ignored", UI, "r.message || FALLBACK", "FALLBACK", T.ui],
  ["player on the page before staff ask", UI, "      {state.kind !== \"closed\" && (", "      {true && (", T.ui],
  // the page
  ["button on missed calls", PG, "{!isMissed && !c.past_retention && (c.duration_seconds ?? 0) > 0 && (", "{!c.past_retention && (c.duration_seconds ?? 0) > 0 && (", T.page],
  ["button on zero-length calls", PG, "{!isMissed && !c.past_retention && (c.duration_seconds ?? 0) > 0 && (", "{!isMissed && !c.past_retention && (", T.page],
  ["Quo's call id handed to the browser", PG, "callId={c.id}", "callId={c.quo_call_id ?? c.id}", T.page],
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
