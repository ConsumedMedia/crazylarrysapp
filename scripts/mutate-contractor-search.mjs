// Mutation proofs for the contractor directory in staff customer search
// (/bookings/new search + pick, /customers list).
//
//   node scripts/mutate-contractor-search.mjs [label filter]   (repo root; unit tests only: no database, no network)
//
// Each mutation replaces ONE exact snippet (it must occur exactly once), runs
// the named test files, and must make them FAIL. Every mutated file is hashed
// (sha256) before the run; it is restored in a finally block and its bytes
// must match afterwards, or the runner stops.
import fs from "node:fs";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const S = "lib/customers/search-shared.ts";
const L = "lib/customers/search.ts";
const Q = "lib/customers/queries.ts";
const UI = "app/(admin)/bookings/new/_components/CustomerAutofill.tsx";
const FORM = "app/(admin)/bookings/new/_components/NewBookingForm.tsx";
const T = {
  lib: ["lib/customers/search-contractors.test.ts", "lib/customers/search.test.ts"],
  q: ["lib/customers/queries.test.ts"],
  ui: ["app/(admin)/bookings/new/autofill.markup.test.tsx", "app/(admin)/bookings/new/contractor-pick.test.tsx"],
  form: ["app/(admin)/bookings/new/contractor-pick.test.tsx"],
};

const MUTATIONS = [
  // apostrophes and matching
  ["apostrophes not folded", S, `.replace(APOSTROPHES, "'")`, "", T.lib],
  ["curly apostrophe not an apostrophe", S, "/['\\u2018\\u2019\\u02BC\\u0060\\u00B4]/g", "/['\\u2018\\u02BC\\u0060\\u00B4]/g", T.lib],
  ["name prefilter: apostrophe not a wildcard", S, '`%${escapeLike(term.trim()).replace(APOSTROPHES, "_")}%`', "`%${escapeLike(term.trim())}%`", T.lib],
  ["name prefilter: % and _ not escaped", S, '`%${escapeLike(term.trim()).replace(APOSTROPHES, "_")}%`', '`%${term.trim().replace(APOSTROPHES, "_")}%`', T.lib],
  ["blank term matches everything", S, "return !!t && foldForMatch(text).includes(t);", "return foldForMatch(text).includes(t);", T.lib],
  ["aliases ignored", S, "const a = (c.aliases ?? []).find((x) => foldForMatch(x).includes(t));", "const a = undefined as string | undefined;", T.lib],
  ["alias matches rank with names", S, "rank: foldForMatch(a).startsWith(t) ? 2 : 3", "rank: foldForMatch(a).startsWith(t) ? 0 : 1", T.lib],
  ["name post-filter dropped (prefilter wildcard becomes the rule)", L, '.filter((r) => textMatches(r.full_name, mode.name ?? ""))', "", T.lib],
  // groups: whole, ordered, never chosen
  ["contacts not ordered by role", S, "roleRank(a.contractor_role) - roleRank(b.contractor_role) || ", "", T.lib],
  ["backup ranks above default", S, "confirmed_default: 0, backup_only: 1", "confirmed_default: 1, backup_only: 0", T.lib],
  ["block cut at the limit", S, "    rows.forEach((r, i) => {", "    rows.slice(0, Math.max(0, SEARCH_LIMIT - out.length)).forEach((r, i) => {", T.lib],
  ["a later block overflows the limit", S, "    if (anyGroup && out.length + rows.length > SEARCH_LIMIT) continue;\n", "", T.lib],
  ["the first block can be dropped when large", S, "if (anyGroup && out.length", "if (out.length", T.lib],
  ["every row marked first", S, "first: i === 0", "first: true", T.lib],
  ["groups dropped from the search", L, "rankWithGroups(phoneHits, groups, nameHits, rawTerm)", "rankWithGroups(phoneHits, [], nameHits, rawTerm)", T.lib],
  ["company matching off", L, "const matched = mode.name ? matchCompanies(companies, mode.name) : [];", "const matched: ReturnType<typeof matchCompanies> = [];", T.lib],
  ["contacts not fetched for matched companies", L, "matched.map((m) => m.company.id),\n      )\n      .limit(CONTACTS_PER_SEARCH);", "[],\n      )\n      .limit(CONTACTS_PER_SEARCH);", T.lib],
  ["hasDefault always false", L, "hasDefault: hasDefault(co.id),", "hasDefault: false,", T.lib],
  ["alias not reported", L, "alias: aliasOf.get(co.id) ?? null,", "alias: null,", T.lib],
  ["contractor tag missing", L, "if (co) hit.contractor = ", "if (false) hit.contractor = ", T.lib],
  ["directory error code leaks the term", L, "`companies_${dir.error.code ?? \"read\"}`", "`companies_${rawTerm}`", T.lib],
  ["header says nothing when no default", S, "if (g.size > 1 && !g.hasDefault) parts.push(", "if (false) parts.push(", T.lib],
  ["header says pick even with a default", S, "if (g.size > 1 && !g.hasDefault) parts.push(", "if (g.size > 1) parts.push(", T.lib],
  // pick: addresses and banner data
  ["company default not first", S, "return [{ label: d, parts: parseAddress(d), companyDefault: true }, ...rest];", "return [...rest, { label: d, parts: parseAddress(d), companyDefault: true }];", T.lib],
  ["company address offered twice", S, "newestFirst.filter((a) => key(a) !== key(d))", "newestFirst", T.lib],
  ["company default unmarked", S, "companyDefault: true }, ...rest", "}, ...rest", T.lib],
  ["company address never passed", L, "      co?.default_address,\n", "      null,\n", T.lib],
  ["pick: contractor details missing", L, "if (co) picked.contractor = ", "if (false) picked.contractor = ", T.lib],
  ["pick: notes dropped", L, "notes: co.notes ?? []", "notes: []", T.lib],
  ["pick: directory read for everyone", L, "    row.contractor_company_id\n      ? supabase", "    true\n      ? supabase", T.lib],
  // /customers
  ["/customers: apostrophe not a wildcard", S, '.replace(APOSTROPHES, "_");', ";", T.q],
  ["/customers: company ids not added", S, "if (ids.length) parts.push(", "if (false) parts.push(", T.lib],
  ["/customers: matched companies not passed", Q, "query = query.or(customerListFilter(term, ids));", "query = query.or(customerListFilter(term, []));", T.q],
  ["/customers: directory error swallowed", Q, "if (coErr) throw new Error(`listCustomers companies: ${coErr.message}`);", "", T.q],
  // UI
  ["no group header", UI, "if (h.group?.first)", "if (false)", T.ui],
  ["header is a selectable option", UI, 'role="presentation"', 'role="option"', T.ui],
  ["role label hidden", UI, "{h.contractor?.role && (", "{false && (", T.ui],
  ["first row pre-highlighted", UI, "aria-selected={i === activeIndex}", "aria-selected={i === Math.max(activeIndex, 0)}", T.ui],
  ["banner without company details", UI, "{picked.contractor && <ContractorDetails", "{false && <ContractorDetails", T.ui],
  ["banner without notes", UI, "{contractor.notes.length > 0 && (", "{false && (", T.ui],
  ["company default not labelled", UI, "{o.companyDefault ? `Company default · ${o.label}` : o.label}\n", "{o.label}\n", T.ui],
  ["address heading unchanged", UI, '{options.some((o) => o.companyDefault) ? "Company default and previous addresses" : "Previous addresses"}', '{"Previous addresses"}', T.ui],
  // the real form: never an automatic pick
  ["new results keep the old highlight", FORM, "        setSearch(s);\n        setActiveIndex(-1);", "        setSearch(s);", T.form],
  ["new results highlight the first row", FORM, "        setSearch(s);\n        setActiveIndex(-1);", "        setSearch(s);\n        setActiveIndex(0);", T.form],
  ["Enter with no highlight allowed", FORM, 'e.key === "Enter" && activeIndex >= 0', 'e.key === "Enter"', T.form],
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
