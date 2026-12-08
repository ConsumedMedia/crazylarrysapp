// Contractor directory import: contractors.json -> contractor_companies + one customers row per contact.
//
//   node --use-system-ca scripts/import-contractors.mjs --file <path> --dry-run   plan + run it in a transaction, always rolled back
//   node --use-system-ca scripts/import-contractors.mjs --file <path> --probe     the same, plus row counts of EVERY public table
//                                                                                 before / inside / after the rollback
//   node --use-system-ca scripts/import-contractors.mjs --file <path> --apply     the real run: commits only if every check passes
//
// Exactly one mode; a bare run refuses. Repo root; reads DATABASE_URL from .env.local.
//
// Rules (Nathan, 2026-12-07):
//   - The input is validated first (exact counts, known keys and roles, at most one
//     confirmed_default per company, 614 Exteriors' default is Dakota, Larry's
//     confirmed facts, every phone converts with the app's toE164US, no emails).
//     Any problem: nothing is read from or written to the database.
//   - Each contact is its own customers row linked to its company, even when two
//     contacts share a number (Homdi is on NICC and Panel Town Flooring).
//     Phones are stored E.164. company_name = the company's name. email NULL,
//     sms_consent false, no profile.
//   - An EXISTING customer (no company link) with the same last 10 digits as a
//     contact is never merged: it is listed for Nathan to decide, and --apply
//     refuses while any is listed.
//   - Idempotent: a company already present (same name, case and spaces ignored)
//     and a contact already linked to it (same name and last 10 digits) are left
//     exactly as they are; differences are reported, never overwritten. A second
//     run writes nothing.
//   - Writes only contractor_companies and customers. Never bookings, invoices,
//     consent records or notifications; nothing is sent (no database trigger
//     sends anything, and no app code runs).
//
// Phones are printed as their last 4 digits only.
import fs from "node:fs";
import pg from "pg";
import { toE164US } from "../lib/notifications/phone.ts";

// ------------------------------------------------------------------ arguments
const argv = process.argv.slice(2);
const modes = ["--dry-run", "--probe", "--apply"].filter((m) => argv.includes(m));
const fileIdx = argv.indexOf("--file");
const FILE = fileIdx >= 0 ? argv[fileIdx + 1] : null;
const known = new Set(["--dry-run", "--probe", "--apply", "--file", FILE]);
const unknown = argv.filter((a) => !known.has(a));
if (modes.length !== 1 || !FILE || unknown.length) {
  console.error("usage: import-contractors.mjs --file <path> (--dry-run | --probe | --apply)   exactly one mode");
  if (unknown.length) console.error(`unknown arguments: ${unknown.join(" ")}`);
  process.exit(2);
}
const MODE = modes[0].slice(2);

// ------------------------------------------------------------------ validation
const EXPECT = { companies: 41, contacts: 46 };
const ROLES = new Set(["confirmed_default", "backup_only", "confirm_before_use"]);
const COMPANY_KEYS = ["aliases", "company", "contacts", "default_address", "notes"];
const CONTACT_KEYS = new Set(["name", "phone_e164", "phone_raw", "role"]);
const ADDRESS = /^(.+), ([^,]+), ([A-Z]{2}) (\d{5}(?:-\d{4})?)$/; // lib/customers/search-shared.ts parseAddress
const US_E164 = /^\+1[2-9]\d{2}[2-9]\d{6}$/;
const clean = (s) => String(s).replace(/\s+/g, " ").trim();
const key = (s) => clean(s).toLowerCase();
const last10 = (s) => String(s ?? "").replace(/\D/g, "").slice(-10);
const last4 = (s) => `…${String(s ?? "").replace(/\D/g, "").slice(-4)}`;

function validate(raw) {
  const errors = [];
  const err = (m) => errors.push(m);
  if (/@/.test(raw)) err("the file contains '@' (no emails may be imported)");
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { errors: [`not JSON: ${e.message}`] };
  }
  if (!Array.isArray(data)) return { errors: ["top level must be an array of companies"] };

  const companies = [];
  const seenNames = new Map();
  let contactCount = 0;
  const notesRemoved = [];
  data.forEach((co, i) => {
    const where = `company #${i + 1}${co && co.company ? ` "${co.company}"` : ""}`;
    if (!co || typeof co !== "object") return err(`${where}: not an object`);
    const keys = Object.keys(co).sort();
    if (keys.join(",") !== COMPANY_KEYS.join(",")) err(`${where}: keys ${keys.join(",")} (want ${COMPANY_KEYS.join(",")})`);
    if (typeof co.company !== "string" || !clean(co.company)) return err(`${where}: blank company name`);
    const name = clean(co.company);
    if (seenNames.has(key(name))) err(`${where}: duplicate company name (also #${seenNames.get(key(name))})`);
    seenNames.set(key(name), i + 1);

    if (!Array.isArray(co.aliases) || co.aliases.some((a) => typeof a !== "string" || !clean(a))) err(`${where}: aliases must be non-blank strings`);
    const aliases = [];
    for (const a of co.aliases ?? []) {
      const v = clean(a);
      if (v && key(v) !== key(name) && !aliases.includes(v)) aliases.push(v);
    }

    let address = null;
    if (co.default_address !== null) {
      if (typeof co.default_address !== "string" || !ADDRESS.test(clean(co.default_address)))
        err(`${where}: default_address must be null or "street, city, ST zip"`);
      else address = clean(co.default_address);
    }

    if (!Array.isArray(co.notes) || co.notes.some((n) => typeof n !== "string" || !clean(n))) err(`${where}: notes must be non-blank strings`);
    const notes = [];
    for (const n of co.notes ?? []) {
      const v = clean(n);
      if (!v) continue;
      if (notes.some((x) => key(x) === key(v))) notesRemoved.push(`${name}: "${v}"`);
      else notes.push(v);
    }

    if (!Array.isArray(co.contacts) || co.contacts.length === 0) return err(`${where}: needs at least one contact`);
    const contacts = [];
    co.contacts.forEach((ct, j) => {
      const cw = `${where} contact #${j + 1}`;
      if (!ct || typeof ct !== "object") return err(`${cw}: not an object`);
      const extra = Object.keys(ct).filter((k) => !CONTACT_KEYS.has(k));
      if (extra.length) err(`${cw}: unexpected keys ${extra.join(",")}`);
      if (typeof ct.name !== "string" || !clean(ct.name)) return err(`${cw}: blank name`);
      if (!(ct.role === null || ROLES.has(ct.role))) err(`${cw} "${ct.name}": unknown role ${JSON.stringify(ct.role)}`);
      const e164 = toE164US(ct.phone_e164);
      if (!e164 || e164 !== ct.phone_e164 || !US_E164.test(e164)) err(`${cw} "${ct.name}": phone_e164 does not convert to itself as US E.164`);
      if (ct.phone_raw !== undefined && toE164US(ct.phone_raw) !== ct.phone_e164) err(`${cw} "${ct.name}": phone_raw converts to a different number than phone_e164`);
      const dupe = contacts.find((x) => key(x.name) === key(ct.name) && x.phone === e164);
      if (dupe) err(`${cw} "${ct.name}": listed twice in this company`);
      contacts.push({ name: clean(ct.name), phone: e164, role: ct.role });
      contactCount++;
    });
    const defaults = contacts.filter((x) => x.role === "confirmed_default");
    if (defaults.length > 1) err(`${where}: ${defaults.length} confirmed_default contacts (at most 1)`);
    companies.push({ name, aliases, address, notes, contacts });
  });

  if (companies.length !== EXPECT.companies) err(`${companies.length} companies (expected ${EXPECT.companies})`);
  if (contactCount !== EXPECT.contacts) err(`${contactCount} contacts (expected ${EXPECT.contacts})`);

  // Facts Larry's team confirmed (2026-12-07).
  const co = (n) => companies.find((c) => key(c.name) === key(n));
  const names = (n) => (co(n)?.contacts ?? []).map((x) => x.name);
  const where = (person) => companies.filter((c) => c.contacts.some((x) => key(x.name) === key(person))).map((c) => c.name);
  const fact = (label, cond) => { if (!cond) err(`confirmed fact fails: ${label}`); };
  const d614 = co("614 Exteriors")?.contacts.filter((x) => x.role === "confirmed_default") ?? [];
  fact("614 Exteriors' confirmed_default is Dakota", d614.length === 1 && d614[0].name === "Dakota");
  fact("Shaffer Construction is Chuck, Travis and Greg with no role (staff pick per job)",
    names("Shaffer Construction").join(",") === "Chuck,Travis,Greg" && co("Shaffer Construction").contacts.every((x) => x.role === null));
  fact("Panel Town Flooring has Homdi and Attia and no default",
    ["Homdi", "Attia Solamon"].every((n) => names("Panel Town Flooring").includes(n)) && !co("Panel Town Flooring").contacts.some((x) => x.role === "confirmed_default"));
  const homdi = (n) => co(n)?.contacts.find((x) => x.name === "Homdi")?.phone;
  fact("Homdi is on NICC and Panel Town Flooring with the same number", !!homdi("NICC") && homdi("NICC") === homdi("Panel Town Flooring"));
  fact("Isaiah is only at Dry Line Restorations", where("Isaiah").join() === "Dry Line Restorations");
  fact("Seth Schweid is only at NoCo Exteriors", where("Seth Schweid").join() === "NoCo Exteriors");
  fact("Kasha Capital and Kasia Capital are separate companies", !!co("Kasha Capital") && !!co("Kasia Capital"));

  return { errors, companies, contactCount, notesRemoved };
}

const raw = fs.readFileSync(FILE, "utf8");
const input = validate(raw);
if (input.errors.length) {
  console.error(`INPUT REFUSED (${input.errors.length} problem(s)); nothing was read from or written to the database:`);
  for (const e of input.errors) console.error(`  - ${e}`);
  process.exit(1);
}
const roleCounts = {};
input.companies.flatMap((c) => c.contacts).forEach((x) => (roleCounts[x.role ?? "none"] = (roleCounts[x.role ?? "none"] ?? 0) + 1));
console.log(`input OK: ${input.companies.length} companies, ${input.contactCount} contacts, roles ${JSON.stringify(roleCounts)}, ` +
  `${input.companies.filter((c) => c.address).length} default addresses, ${input.notesRemoved.length} repeated note(s) dropped`);
for (const n of input.notesRemoved) console.log(`  dropped repeated note: ${n}`);
console.log("all 7 confirmed facts hold; every phone converts with toE164US; no emails\n");

// ------------------------------------------------------------------ database
const url = fs.readFileSync(".env.local", "utf8").match(/^DATABASE_URL=(.*)$/m)[1].replace(/^["']|["']$/g, "");
const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
const q = async (sql, params) => (await c.query(sql, params)).rows;
let failures = 0;
const check = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`);
  if (!cond) failures++;
};

async function tableCounts() {
  const tables = (await q(`select tablename from pg_tables where schemaname = 'public' order by 1`)).map((r) => r.tablename);
  const out = {};
  for (const t of tables) out[t] = (await q(`select count(*)::int as n from public.${c.escapeIdentifier(t)}`))[0].n;
  return out;
}
const diff = (a, b) => Object.fromEntries(Object.keys({ ...a, ...b }).filter((k) => a[k] !== b[k]).map((k) => [k, `${a[k]} -> ${b[k]}`]));
/** Fingerprint of every customers row (all columns) that is not in `exclude`. */
const customersFp = async (exclude = []) =>
  (await q(`select md5(coalesce(string_agg(t::text, ',' order by t.id), '')) as fp from public.customers t where not (t.id = any($1::uuid[]))`, [exclude]))[0].fp;

async function buildPlan() {
  const plan = { companies: [], decisions: [] };
  for (const co of input.companies) {
    const existing = (await q(`select id::text, name, aliases, default_address, notes from public.contractor_companies where lower(btrim(name)) = lower(btrim($1))`, [co.name]))[0];
    const p = { co, id: existing?.id ?? null, action: existing ? "exists" : "create", differs: [], contacts: [] };
    if (existing) {
      if (existing.name !== co.name) p.differs.push("name spelling");
      if (JSON.stringify(existing.aliases) !== JSON.stringify(co.aliases)) p.differs.push("aliases");
      if ((existing.default_address ?? null) !== co.address) p.differs.push("default_address");
      if (JSON.stringify(existing.notes) !== JSON.stringify(co.notes)) p.differs.push("notes");
    }
    for (const ct of co.contacts) {
      const have = existing
        ? (await q(`select id::text, full_name, phone, contractor_role, company_name from public.customers
                    where contractor_company_id = $1 and lower(btrim(full_name)) = lower(btrim($2))
                      and right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) = $3`, [existing.id, ct.name, last10(ct.phone)]))[0]
        : null;
      const cp = { ct, id: have?.id ?? null, action: have ? "exists" : "create", differs: [] };
      if (have && (have.contractor_role ?? null) !== ct.role) cp.differs.push(`role is ${have.contractor_role ?? "none"}`);
      // An existing customer with no company link on this number: Nathan decides. Never merged.
      const matches = await q(`select id::text, full_name, email is not null as has_email, company_name, profile_id is not null as has_account,
                                      (select count(*)::int from public.bookings b where b.customer_id = cu.id) as bookings
                                 from public.customers cu
                                where contractor_company_id is null
                                  and right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) = $1`, [last10(ct.phone)]);
      if (matches.length && !have) {
        cp.action = "decide";
        plan.decisions.push({ company: co.name, contact: ct.name, phone: last4(ct.phone), role: ct.role, matches });
      }
      p.contacts.push(cp);
    }
    plan.companies.push(p);
  }
  return plan;
}

function printPlan(plan) {
  const n = { coCreate: 0, coExists: 0, ctCreate: 0, ctExists: 0, decide: plan.decisions.length };
  console.log("PLAN");
  for (const p of plan.companies) {
    if (p.action === "create") n.coCreate++;
    else n.coExists++;
    const bits = [];
    if (p.co.aliases.length) bits.push(`aliases: ${p.co.aliases.join(" | ")}`);
    if (p.co.address) bits.push(`address: ${p.co.address}`);
    if (p.co.notes.length) bits.push(`notes: ${p.co.notes.map((x) => JSON.stringify(x)).join(" ")}`);
    const hasDefault = p.co.contacts.some((x) => x.role === "confirmed_default");
    if (p.co.contacts.length > 1 && !hasDefault) bits.push("no default: staff choose");
    console.log(`  ${p.action === "create" ? "+ company" : "= company"}  ${p.co.name}${p.differs.length ? `  (differs, left alone: ${p.differs.join(", ")})` : ""}`);
    for (const b of bits) console.log(`        ${b}`);
    for (const cp of p.contacts) {
      if (cp.action === "create") n.ctCreate++;
      else if (cp.action === "exists") n.ctExists++;
      const tag = cp.action === "create" ? "+ contact" : cp.action === "exists" ? "= contact" : "? DECIDE ";
      console.log(`      ${tag}  ${cp.ct.name.padEnd(18)} ${last4(cp.ct.phone)}  role ${cp.ct.role ?? "-"}  company_name "${p.co.name}"` +
        `${cp.differs.length ? `  (differs, left alone: ${cp.differs.join(", ")})` : ""}`);
    }
  }
  console.log(`\nSUMMARY  companies: ${n.coCreate} to create, ${n.coExists} already present | contacts: ${n.ctCreate} to create, ${n.ctExists} already present | ${n.decide} existing customer(s) to decide`);
  if (plan.decisions.length) {
    console.log("\nEXISTING CUSTOMERS SHARING A CONTACT'S NUMBER (never merged; --apply refuses until you decide):");
    for (const d of plan.decisions) {
      console.log(`  ${d.company} / ${d.contact} ${d.phone} (role ${d.role ?? "-"}) matches:`);
      for (const m of d.matches)
        console.log(`     customer ${m.id.slice(0, 8)}  "${m.full_name}"  company_name ${JSON.stringify(m.company_name)}  email ${m.has_email ? "yes" : "no"}  account ${m.has_account ? "yes" : "no"}  bookings ${m.bookings}`);
      console.log(`     if approved: link that row to "${d.company}" with role ${d.role ?? "none"}; its name, phone and email stay as they are`);
    }
  }
  return n;
}

async function execute(plan) {
  const created = { companies: [], contacts: [] };
  for (const p of plan.companies) {
    if (p.action === "create") {
      p.id = (await q(`insert into public.contractor_companies (name, aliases, default_address, notes) values ($1, $2, $3, $4) returning id::text`,
        [p.co.name, p.co.aliases, p.co.address, p.co.notes]))[0].id;
      created.companies.push(p.id);
    }
    for (const cp of p.contacts) {
      if (cp.action !== "create") continue;
      cp.id = (await q(`insert into public.customers (full_name, email, phone, company_name, sms_consent, contractor_company_id, contractor_role)
                        values ($1, null, $2, $3, false, $4, $5) returning id::text`, [cp.ct.name, cp.ct.phone, p.co.name, p.id, cp.ct.role]))[0].id;
      created.contacts.push(cp.id);
    }
  }
  return created;
}

await c.connect();
let committed = false;
let before = null;
let preFp = null;
try {
  await c.query("begin");
  await c.query("set local lock_timeout = '5s'");
  // One import at a time; the directory can't change under the plan.
  await c.query("lock table public.contractor_companies in share row exclusive mode");
  before = await tableCounts();
  preFp = await customersFp();
  if (MODE === "probe") console.log(`BEFORE  ${JSON.stringify(before)}\n`);

  const plan = await buildPlan();
  const n = printPlan(plan);
  if (MODE === "apply" && plan.decisions.length) {
    console.log("\nAPPLY REFUSED: decide the existing customers listed above first. Nothing written.");
    process.exitCode = 1;
  } else {
    const created = await execute(plan);
    console.log(`\nCHECKS (inside the transaction, after the writes)`);
    const inside = await tableCounts();
    const d = diff(before, inside);
    const want = {};
    if (n.coCreate) want.contractor_companies = `${before.contractor_companies} -> ${before.contractor_companies + n.coCreate}`;
    if (n.ctCreate) want.customers = `${before.customers} -> ${before.customers + n.ctCreate}`;
    check("only contractor_companies and customers changed, by exactly the planned counts", JSON.stringify(d) === JSON.stringify(want), d);
    check("every customers row that existed before is byte-for-byte unchanged", (await customersFp(created.contacts)) === preFp);
    const nw = (await q(`select count(*)::int n,
        count(*) filter (where email is null and profile_id is null and sms_consent = false)::int clean,
        count(*) filter (where phone ~ '^\\+1[2-9][0-9]{2}[2-9][0-9]{6}$')::int e164,
        count(*) filter (where cu.company_name = cc.name)::int named
        from public.customers cu join public.contractor_companies cc on cc.id = cu.contractor_company_id where cu.id = any($1::uuid[])`, [created.contacts]))[0];
    check("new contacts: no email, no account, sms_consent false, E.164 phone, company_name = their company",
      nw.n === created.contacts.length && nw.clean === nw.n && nw.e164 === nw.n && nw.named === nw.n, nw);
    const tot = (await q(`select (select count(*)::int from public.contractor_companies) companies,
        (select count(*)::int from public.customers where contractor_company_id is not null) contacts,
        (select count(*)::int from public.customers where contractor_role = 'confirmed_default') defaults,
        (select count(*)::int from (select 1 from public.customers where contractor_company_id is not null
           group by contractor_company_id, lower(btrim(full_name)), right(regexp_replace(phone, '\\D', '', 'g'), 10) having count(*) > 1) x) dup_contacts`))[0];
    check(`directory now holds ${EXPECT.companies} companies and ${EXPECT.contacts} linked contacts, ${roleCounts.confirmed_default ?? 0} defaults, no duplicate contact`,
      tot.companies === EXPECT.companies && tot.contacts === EXPECT.contacts && tot.defaults === (roleCounts.confirmed_default ?? 0) && tot.dup_contacts === 0, tot);
    const homdi = (await q(`select cc.name from public.customers cu join public.contractor_companies cc on cc.id = cu.contractor_company_id
                            where cu.full_name = 'Homdi' order by 1`)).map((r) => r.name);
    check("Homdi is two rows: NICC and Panel Town Flooring", JSON.stringify(homdi) === JSON.stringify(["NICC", "Panel Town Flooring"]), homdi);
    const again = await buildPlan();
    const pending = again.companies.filter((p) => p.action !== "exists").length + again.companies.flatMap((p) => p.contacts).filter((x) => x.action !== "exists").length;
    const differs = again.companies.filter((p) => p.differs.length).length + again.companies.flatMap((p) => p.contacts).filter((x) => x.differs.length).length;
    check("idempotent: planning again finds nothing to create, decide or differ", pending === 0 && differs === 0 && again.decisions.length === 0, { pending, differs });
    check("nothing touched consent_records, notifications_log, bookings or invoices",
      ["consent_records", "notifications_log", "bookings", "invoices"].every((t) => inside[t] === before[t]));
    if (MODE === "probe") console.log(`\nINSIDE  ${JSON.stringify(inside)}`);

    if (MODE === "apply" && failures === 0) {
      await c.query("commit");
      committed = true;
      console.log(`\nCOMMITTED: ${created.companies.length} companies, ${created.contacts.length} contacts.`);
    } else if (MODE === "apply") {
      console.log("\nAPPLY ABORTED: a check failed. Rolled back; nothing written.");
    }
  }
} catch (e) {
  check("import ran to the end", false, { code: e.code, message: e.message });
} finally {
  if (!committed) await c.query("rollback").catch(() => {});
}

if (MODE !== "apply") {
  console.log(`\nAFTER ROLLBACK`);
  const after = await tableCounts();
  if (MODE === "probe") console.log(`AFTER   ${JSON.stringify(after)}`);
  check("after the rollback every public table has exactly its count from before", before !== null && JSON.stringify(diff(before, after)) === "{}", before ? diff(before, after) : "no before");
  check("after the rollback every customers row is byte-for-byte as before", preFp !== null && (await customersFp()) === preFp);
}
await c.end();
console.log(failures === 0 ? `\n${MODE.toUpperCase()}: ALL CHECKS PASS${committed ? "" : " (nothing written)"}` : `\n${MODE.toUpperCase()}: ${failures} CHECK(S) FAILED`);
process.exit(failures === 0 && process.exitCode !== 1 ? 0 : 1);
