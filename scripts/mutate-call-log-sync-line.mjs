// Mutation proofs for the Quo "last checked" line on /call-log.
//
//   node scripts/mutate-call-log-sync-line.mjs        (repo root; unit tests only: no Quo, no database)
//
// Each mutation replaces ONE exact snippet (it must occur exactly once), runs
// the page test, and must make it FAIL. The page is hashed (sha256) before the
// run; it is restored in a finally block and its bytes must match afterwards,
// or the runner stops.
import fs from "node:fs";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const PG = "app/(admin)/call-log/page.tsx";
const T = ["app/(admin)/call-log/page.test.tsx"];
const LINE = '        <div className="mt-1.5">{syncLine}</div>\n';
// The retention line (call transcript retention) sits under it, still in the heading block.
const RET =
  '        <p className="mt-1 text-[12px] text-ink-3" data-testid="retention-line">\n' +
  '          {retentionLine(retentionDays, readCallLogStage2Flags().purge)}\n' +
  '        </p>\n';

const MUTATIONS = [
  ["line removed from the page", PG, LINE, "", T],
  ["line moved below the call list", PG, LINE, "", T, "      </section>\n", "      </section>\n" + LINE],
  ["line moved out of the heading block (still above the list)", PG, LINE + RET + "      </div>\n\n      <section", RET + "      </div>\n\n" + LINE + "      <section", T],
  ["line moved above the heading", PG, LINE, "", T, "      <div>\n        <h1", "      <div>\n" + LINE + "        <h1"],
  ["no guard: a throw takes down the page", PG, "  try {\n    return await QuoSyncStatusLine();\n  } catch {\n    return <QuoSyncStatusView line={quoSyncLine(null, Date.now(), false)} />;\n  }\n", "  return await QuoSyncStatusLine();\n", T],
  ["guard rethrows", PG, "  } catch {\n    return <QuoSyncStatusView", "  } catch (e) {\n    throw e;\n    return <QuoSyncStatusView", T],
  ["guard hides the failure (nothing shown)", PG, "    return <QuoSyncStatusView line={quoSyncLine(null, Date.now(), false)} />;", "    return null;", T],
  ["page reads status instead of the list on failure", PG, "Promise.all([listCallTranscripts(), syncStatusLine(), retentionDaysOrNull()])", "Promise.all([syncStatusLine().then(() => [] as Awaited<ReturnType<typeof listCallTranscripts>>), syncStatusLine(), retentionDaysOrNull()])", T],
  ["line shown twice", PG, LINE, LINE + LINE, T],
];

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const files = [...new Set(MUTATIONS.map((m) => m[1]))];
const before = Object.fromEntries(files.map((f) => [f, sha(fs.readFileSync(f))]));

const only = process.argv[2];
let survived = 0;
let caught = 0;
for (const [label, file, from, to, tests, from2, to2] of MUTATIONS) {
  if (only && !label.includes(only)) continue;
  const original = fs.readFileSync(file);
  let text = original.toString("utf8").replace(/\r\n/g, "\n");
  const bad = [[from, to], ...(from2 ? [[from2, to2]] : [])].find(([f]) => text.split(f).length - 1 !== 1);
  if (bad) {
    console.log(`BAD       ${label}: snippet did not match exactly once in ${file}`);
    survived++;
    continue;
  }
  try {
    // Functions, so "$" patterns in the replacement are taken literally.
    text = text.replace(from, () => to);
    if (from2) text = text.replace(from2, () => to2);
    fs.writeFileSync(file, text);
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
