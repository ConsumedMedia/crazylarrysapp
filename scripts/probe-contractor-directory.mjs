// Rolled-back probe for supabase/migrations/20261207000000_contractor_directory.sql.
//
//   node --use-system-ca scripts/probe-contractor-directory.mjs     (repo root; reads DATABASE_URL from .env.local)
//
// Everything runs in ONE transaction that is always rolled back (finally): the
// migration itself, throwaway probe companies and contacts (reserved 555-01xx
// numbers, no emails), and every booking, call-log row, SMS event, opt-out
// and consent record the scenarios create. Real rows are only READ, or
// changed inside a savepoint that is undone at once.
//
// Checks: catalogs (table, columns, checks, indexes, RLS, grants, triggers);
// staff, customer and anon access; production's existing customer reads and
// writes; the customer (online) and staff booking paths with a contractor's
// phone; /bookings/new phone search, Quo call-log matching and SMS STOP on a
// number two contacts share. Row counts of EVERY public table and a
// fingerprint of customers are compared before, inside and after.
//
// Nothing is sent: no database trigger sends anything (checked in step 1),
// and the app is not involved. Prints ids shortened, never real names,
// emails or phone numbers.
//
// PROBE_MIGRATION overrides the file (mutation runs only).
import fs from "node:fs";
import crypto from "node:crypto";
import pg from "pg";

const MIGRATION = process.env.PROBE_MIGRATION || "supabase/migrations/20261207000000_contractor_directory.sql";
const OWNER = "923ed11f-196b-4939-9639-f576b4d88c87"; // Larry (owner, staff)
const CUSTOMER_PROFILE = "3a08b638"; // the one customer-role profile (prefix; full id read below)
const TAG = crypto.randomUUID().slice(0, 8);
const SHARED = "+16145550161"; // two probe contacts in two probe companies share it (like Homdi)
const SOLO = "+16145550162";
const short = (id) => String(id).slice(0, 8);

// Functions that read or write customers: the migration must leave every one as it is.
const CUSTOMER_FUNCS = [
  "public._create_booking_core(dumpster_size,date,text,text,integer,text,text,text,text,text,uuid,boolean,uuid,text,uuid,uuid)",
  "public.create_booking(dumpster_size,date,text,text,integer,text,text,text,text,text,uuid,boolean,uuid)",
  "public.staff_create_booking(dumpster_size,date,text,text,integer,text,text,text,text,text,boolean,uuid)",
  "public.staff_create_pay_link_booking(dumpster_size,date,text,text,integer,text,text,text,text,text,boolean,uuid,text)",
  "public.claim_guest_bookings()",
  "public.ingest_quo_call_event(text,text,jsonb,text)",
  "public._apply_sms_opt_out(text,text,text,timestamp with time zone,text,uuid)",
  "public.record_sms_inbound(text,text,text,text,text,timestamp with time zone,text)",
  "public.driver_can_see_customer(uuid)",
  "public.check_job_assignment(uuid,uuid)",
  "public.account_reference_count(uuid)",
  "public.is_staff()",
  "public.set_updated_at()",
];

const url = fs.readFileSync(".env.local", "utf8").match(/^DATABASE_URL=(.*)$/m)[1].replace(/^["']|["']$/g, "");
const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
const q = async (sql, params) => (await c.query(sql, params)).rows;
let failures = 0;
const ok = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`);
  if (!cond) failures++;
};

async function attempt(fn) {
  await c.query("savepoint probe_attempt");
  try {
    const value = await fn();
    await c.query("release savepoint probe_attempt");
    return { ok: true, value };
  } catch (e) {
    await c.query("rollback to savepoint probe_attempt");
    return { ok: false, code: e.code, hint: e.hint, message: e.message };
  }
}
async function undone(fn) {
  await c.query("savepoint probe_undo");
  try {
    return await fn();
  } finally {
    await c.query("rollback to savepoint probe_undo");
  }
}
async function asRole(role, claims, fn) {
  await c.query(`set local role ${role}`);
  await q(`select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`, [JSON.stringify(claims), claims.sub ?? ""]);
  try {
    return await fn();
  } finally {
    await c.query("reset role");
    await q(`select set_config('request.jwt.claims', '', true), set_config('request.jwt.claim.sub', '', true)`);
  }
}
const svc = (fn) => asRole("service_role", { role: "service_role" }, fn);
const authed = (sub, fn) => asRole("authenticated", { sub, role: "authenticated", aud: "authenticated" }, fn);
const anon = (fn) => asRole("anon", { role: "anon" }, fn);
const code = (r) => (r.ok ? "ok" : r.code);

const fnInfo = async (sig) =>
  (
    await q(
      `select md5(replace(pg_get_functiondef(p.oid), chr(13), '')) as md5, coalesce(p.proacl::text, '(default)') as acl
         from pg_proc p where p.oid = to_regprocedure($1)`,
      [sig],
    )
  )[0] ?? null;

/** Row count of every public table, plus a fingerprint of every existing customer column. */
async function snapshot() {
  const tables = (await q(`select tablename from pg_tables where schemaname = 'public' order by 1`)).map((r) => r.tablename);
  const counts = {};
  for (const t of tables) counts[t] = (await q(`select count(*)::int as n from public.${c.escapeIdentifier(t)}`))[0].n;
  const fp = (
    await q(`select md5(coalesce(string_agg(concat_ws('|', id, profile_id, full_name, email, phone, company_name, sms_consent, created_at), ',' order by id), '')) as fp
             from public.customers`)
  )[0].fp;
  return { counts, fp };
}
const diffCounts = (a, b) =>
  Object.fromEntries(Object.keys({ ...a, ...b }).filter((k) => a[k] !== b[k]).map((k) => [k, `${a[k] ?? "-"} -> ${b[k] ?? "-"}`]));

await c.connect();
const before = await snapshot();
console.log(`before: ${Object.keys(before.counts).length} public tables, customers ${before.counts.customers}, customers fp ${before.fp.slice(0, 8)}`);

const fnBefore = {};
try {
  await c.query("begin");
  const applied = (await q(`select to_regclass('public.contractor_companies') is not null as a`))[0].a;
  ok("migration not applied yet (probing the file, not the live definitions)", !applied);
  if (applied) throw new Error("already applied: this probe is for the file");

  for (const sig of CUSTOMER_FUNCS) fnBefore[sig] = await fnInfo(sig);
  ok("every function that touches customers exists", Object.values(fnBefore).every(Boolean),
    Object.entries(fnBefore).filter(([, v]) => !v).map(([k]) => k));

  await c.query(fs.readFileSync(MIGRATION, "utf8"));
  console.log("-- migration applied inside the transaction");

  // ---------------------------------------------------------------- catalogs
  console.log("-- catalogs");
  const cols = await q(
    `select table_name || '.' || column_name as col, data_type, is_nullable, column_default
       from information_schema.columns
      where table_schema = 'public' and (table_name = 'contractor_companies' or column_name like 'contractor_%')
      order by table_name, ordinal_position`,
  );
  ok("contractor_companies columns + two nullable customers columns, as designed", JSON.stringify(cols) === JSON.stringify([
    { col: "contractor_companies.id", data_type: "uuid", is_nullable: "NO", column_default: "gen_random_uuid()" },
    { col: "contractor_companies.name", data_type: "text", is_nullable: "NO", column_default: null },
    { col: "contractor_companies.aliases", data_type: "ARRAY", is_nullable: "NO", column_default: "'{}'::text[]" },
    { col: "contractor_companies.default_address", data_type: "text", is_nullable: "YES", column_default: null },
    { col: "contractor_companies.notes", data_type: "ARRAY", is_nullable: "NO", column_default: "'{}'::text[]" },
    { col: "contractor_companies.created_at", data_type: "timestamp with time zone", is_nullable: "NO", column_default: "now()" },
    { col: "contractor_companies.updated_at", data_type: "timestamp with time zone", is_nullable: "NO", column_default: "now()" },
    { col: "customers.contractor_company_id", data_type: "uuid", is_nullable: "YES", column_default: null },
    { col: "customers.contractor_role", data_type: "text", is_nullable: "YES", column_default: null },
  ]), cols.map((r) => r.col));
  const cust = await q(`select column_name from information_schema.columns where table_schema = 'public' and table_name = 'customers' order by ordinal_position`);
  ok("customers keeps its 8 columns in order, the 2 new ones last",
    cust.map((r) => r.column_name).join(",") === "id,profile_id,full_name,email,phone,created_at,company_name,sms_consent,contractor_company_id,contractor_role");
  const fk = (await q(`select pg_get_constraintdef(oid) d from pg_constraint where conname = 'customers_contractor_company_id_fkey'`))[0]?.d;
  ok("FK customers -> contractor_companies ON DELETE SET NULL", fk === "FOREIGN KEY (contractor_company_id) REFERENCES contractor_companies(id) ON DELETE SET NULL", fk);
  const idx = await q(`select indexname, indexdef from pg_indexes where schemaname = 'public' and indexname in
                        ('contractor_companies_name_key','customers_contractor_company_id_idx','customers_one_confirmed_default_per_company') order by 1`);
  ok("3 indexes: unique lower(btrim(name)), company id, unique partial confirmed_default", idx.length === 3
    && /UNIQUE.*lower\(btrim\(name\)\)/.test(idx[0].indexdef)
    && /btree \(contractor_company_id\)$/.test(idx[1].indexdef)
    && /UNIQUE.*\(contractor_company_id\) WHERE \(contractor_role = 'confirmed_default'::text\)/.test(idx[2].indexdef), idx.map((r) => r.indexdef));
  const tbl = (await q(`select c.relrowsecurity rls,
      has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') anon_any,
      has_table_privilege('authenticated', c.oid, 'SELECT') a_sel, has_table_privilege('authenticated', c.oid, 'INSERT') a_ins,
      has_table_privilege('authenticated', c.oid, 'UPDATE') a_upd, has_table_privilege('authenticated', c.oid, 'DELETE') a_del,
      has_table_privilege('authenticated', c.oid, 'TRUNCATE,REFERENCES,TRIGGER') a_extra,
      (select string_agg(policyname || ' ' || cmd || ' ' || roles::text || ' ' || qual || ' ' || with_check, '; ') from pg_policies where tablename = 'contractor_companies') pol
      from pg_class c where c.oid = 'public.contractor_companies'::regclass`))[0];
  ok("contractor_companies: RLS on, anon nothing, authenticated S/I/U/D only, one staff policy", JSON.stringify(tbl) === JSON.stringify({
    rls: true, anon_any: false, a_sel: true, a_ins: true, a_upd: true, a_del: true, a_extra: false,
    pol: "contractor_companies: staff full access ALL {authenticated} is_staff() is_staff()",
  }), tbl);
  const trg = await q(`select tgname, p.proname from pg_trigger t join pg_proc p on p.oid = t.tgfoid
                        where tgrelid = 'public.contractor_companies'::regclass and not tgisinternal order by 1`);
  ok("two triggers on contractor_companies: set_updated_at and the role clearer",
    JSON.stringify(trg) === JSON.stringify([{ tgname: "contractor_companies_clear_roles", proname: "_clear_contractor_roles" }, { tgname: "contractor_companies_set_updated_at", proname: "set_updated_at" }]), trg);
  ok("still no trigger on customers", (await q(`select count(*)::int n from pg_trigger where tgrelid = 'public.customers'::regclass and not tgisinternal`))[0].n === 0);
  const clr = (await q(`select p.prosecdef d, has_function_privilege('anon', p.oid, 'execute') an, has_function_privilege('authenticated', p.oid, 'execute') au,
                        has_function_privilege('service_role', p.oid, 'execute') sv from pg_proc p where p.oid = 'public._clear_contractor_roles()'::regprocedure`))[0];
  ok("_clear_contractor_roles: INVOKER, executable by no API role", !clr.d && !clr.an && !clr.au && !clr.sv, clr);
  for (const sig of CUSTOMER_FUNCS) {
    const a = await fnInfo(sig);
    if (a.md5 !== fnBefore[sig].md5 || a.acl !== fnBefore[sig].acl) ok(`${sig} unchanged`, false, { before: fnBefore[sig], after: a });
  }
  ok(`all ${CUSTOMER_FUNCS.length} customer functions unchanged (md5 + ACL)`, true);
  const grantsCust = await q(`select grantee, string_agg(privilege_type, ',' order by privilege_type) p from information_schema.role_table_grants
                              where table_schema = 'public' and table_name = 'customers' and grantee in ('anon','authenticated') group by 1`);
  ok("customers grants unchanged: authenticated D/I/S/U, anon none",
    JSON.stringify(grantsCust) === JSON.stringify([{ grantee: "authenticated", p: "DELETE,INSERT,SELECT,UPDATE" }]), grantsCust);
  const inside = await snapshot();
  ok("migration alone changed no row in any public table (new table empty)",
    JSON.stringify(diffCounts(before.counts, inside.counts)) === JSON.stringify({ contractor_companies: "- -> 0" }) && inside.fp === before.fp,
    diffCounts(before.counts, inside.counts));
  // Even a no-op UPDATE rewrites the row under this transaction's id.
  const touched = (await q(`select count(*)::int n from public.customers
                            where xmin::text = (pg_current_xact_id()::text::bigint % 4294967296)::text`))[0].n;
  ok("the migration wrote no existing customers row (none carries this transaction's xmin)", touched === 0, touched);
  ok("every existing customer has no company and no role",
    (await q(`select count(*)::int n from public.customers where contractor_company_id is not null or contractor_role is not null`))[0].n === 0);

  // ---------------------------------------------------------------- fixtures as staff
  console.log("-- staff (owner session) writes the directory");
  const customerProfile = (await q(`select id::text from public.profiles where id::text like $1 and role = 'customer'`, [`${CUSTOMER_PROFILE}%`]))[0]?.id;
  const customerRow = (await q(`select id::text from public.customers where profile_id = $1`, [customerProfile]))[0]?.id;
  ok("the customer-role profile and its own customers row exist", !!customerProfile && !!customerRow, { profile: short(customerProfile), row: short(customerRow) });

  const nameA = `Probe Co ${TAG}`;
  const nameB = `Probe Other ${TAG}`;
  const fx = await authed(OWNER, async () => {
    const a = (await q(`insert into public.contractor_companies (name, aliases, default_address, notes)
                        values ($1, array['Probe Alias ${TAG}'], '1 Probe St, Columbus, OH 43215', array['probe note']) returning id::text, updated_at`, [nameA]))[0];
    const b = (await q(`insert into public.contractor_companies (name) values ($1) returning id::text`, [nameB]))[0];
    const ins = (name, phone, co, role) =>
      q(`insert into public.customers (full_name, phone, company_name, contractor_company_id, contractor_role)
         values ($1, $2, $3, $4, $5) returning id::text`, [name, phone, co.name, co.id, role]).then((r) => r[0].id);
    const A = { id: a.id, name: nameA }, B = { id: b.id, name: nameB };
    return {
      a: a.id, b: b.id,
      a1: await ins(`Probe One ${TAG}`, SHARED, A, null),
      a2: await ins(`Probe Two ${TAG}`, SOLO, A, null),
      b1: await ins(`Probe One ${TAG}`, SHARED, B, "confirmed_default"),
    };
  });
  ok("staff inserted 2 companies and 3 contacts (one number on two contacts in two companies)", !!fx.b1, Object.fromEntries(Object.entries(fx).map(([k, v]) => [k, short(v)])));
  const cs = (await q(`select sms_consent, email from public.customers where id = any($1::uuid[])`, [[fx.a1, fx.a2, fx.b1]]));
  ok("new contacts: sms_consent defaults false, no email", cs.every((r) => r.sms_consent === false && r.email === null));

  console.log("-- constraints (as staff)");
  const st = (sql, p) => authed(OWNER, () => attempt(() => q(sql, p)));
  let r = await st(`insert into public.contractor_companies (name) values ($1)`, [`  ${nameA.toUpperCase()} `]);
  ok("duplicate name (case and spaces differ) refused 23505", code(r) === "23505", code(r));
  r = await st(`insert into public.contractor_companies (name) values ('   ')`);
  ok("blank name refused 23514", code(r) === "23514", code(r));
  r = await st(`insert into public.contractor_companies (name, aliases) values ($1, array['ok', ''])`, [`Probe Blank ${TAG}`]);
  ok("blank alias refused 23514", code(r) === "23514", code(r));
  r = await st(`insert into public.contractor_companies (name, notes) values ($1, array[null]::text[])`, [`Probe Null ${TAG}`]);
  ok("null note refused 23514", code(r) === "23514", code(r));
  r = await st(`insert into public.contractor_companies (name, default_address) values ($1, ' ')`, [`Probe Addr ${TAG}`]);
  ok("blank default_address refused 23514", code(r) === "23514", code(r));
  r = await st(`insert into public.customers (full_name, contractor_role) values ('Probe NoCo ${TAG}', 'backup_only')`);
  ok("role without a company refused 23514", code(r) === "23514", code(r));
  r = await st(`insert into public.customers (full_name, contractor_company_id, contractor_role) values ('Probe Bad ${TAG}', $1, 'boss')`, [fx.a]);
  ok("unknown role refused 23514", code(r) === "23514", code(r));
  r = await st(`insert into public.customers (full_name, contractor_company_id, contractor_role) values ('Probe Dflt ${TAG}', $1, 'confirmed_default')`, [fx.b]);
  ok("second confirmed_default in one company refused 23505", code(r) === "23505", code(r));
  r = await st(`update public.customers set contractor_role = 'confirmed_default' where id = $1`, [fx.a1]);
  ok("one confirmed_default in another company is fine", r.ok);
  await c.query(`update public.customers set contractor_role = null where id = $1`, [fx.a1]);
  r = await st(`insert into public.customers (full_name, contractor_company_id) values ('Probe Ghost ${TAG}', $1)`, [crypto.randomUUID()]);
  ok("unknown company id refused 23503", code(r) === "23503", code(r));
  for (const role of ["backup_only", "confirm_before_use"]) {
    r = await undone(() => st(`update public.customers set contractor_role = $2 where id = $1`, [fx.a2, role]));
    ok(`role ${role} accepted`, r.ok);
  }

  await undone(async () => {
    await c.query(`update public.contractor_companies set updated_at = '2000-01-01' where id = $1`, [fx.a]);
    await authed(OWNER, () => q(`update public.contractor_companies set notes = array['changed'] where id = $1`, [fx.a]));
    const u = (await q(`select updated_at > '2001-01-01' as moved from public.contractor_companies where id = $1`, [fx.a]))[0];
    ok("set_updated_at stamps updated_at on update", u.moved);
  });
  await undone(async () => {
    const d = await st(`delete from public.contractor_companies where id = $1`, [fx.b]);
    const left = (await q(`select contractor_company_id, contractor_role, full_name is not null as kept from public.customers where id = $1`, [fx.b1]))[0];
    ok("staff delete of a company whose contact is its confirmed_default: allowed; contact kept, company and role cleared",
      d.ok && left.kept && left.contractor_company_id === null && left.contractor_role === null, { del: code(d), left });
  });

  // ---------------------------------------------------------------- production's existing customer reads and writes
  console.log("-- existing customer reads and writes (as staff)");
  await authed(OWNER, async () => {
    const all = await q(`select id, full_name, phone, email, company_name, sms_consent from public.customers`);
    ok("staff read with the app's column list (search.ts CUSTOMER_COLUMNS) sees every row", all.length === before.counts.customers + 3, all.length);
    const embed = await q(`select b.id, cu.full_name from public.bookings b left join public.customers cu on cu.id = b.customer_id limit 5`);
    ok("bookings -> customers embed still reads", Array.isArray(embed));
    const n = await attempt(() => q(`insert into public.customers (full_name, phone, email, company_name) values ('Probe Plain ${TAG}', '614-555-0163', null, null)
                                     returning contractor_company_id, contractor_role`));
    ok("staff insert without the new columns works; both new columns NULL",
      n.ok && n.value[0].contractor_company_id === null && n.value[0].contractor_role === null, code(n));
  });
  await undone(async () => {
    const real = (await q(`select id::text from public.customers where id::text not in ($1,$2,$3) and full_name not like 'Probe %' order by created_at limit 1`, [fx.a1, fx.a2, fx.b1]))[0].id;
    const u = await authed(OWNER, () => attempt(() => q(`update public.customers set company_name = coalesce(company_name, 'x') where id = $1 returning id`, [real])));
    ok("staff update of a real customer works (undone at once)", u.ok && u.value.length === 1, short(real));
  });

  // ---------------------------------------------------------------- RLS: customer and anon
  console.log("-- RLS as customer and anon");
  await authed(customerProfile, async () => {
    const companies = await attempt(() => q(`select count(*)::int n from public.contractor_companies`));
    ok("customer reads 0 contractor_companies rows", companies.ok && companies.value[0].n === 0, companies.ok ? companies.value[0] : code(companies));
    const own = await q(`select id::text from public.customers`);
    ok("customer still reads exactly their own customers row, no contractor rows", own.length === 1 && own[0].id === customerRow, own.map((x) => short(x.id)));
    const ins = await attempt(() => q(`insert into public.contractor_companies (name) values ('Probe Cust ${TAG}')`));
    ok("customer insert into contractor_companies refused 42501", code(ins) === "42501", code(ins));
    const upd = await attempt(() => q(`update public.contractor_companies set name = 'x' returning id`));
    const del = await attempt(() => q(`delete from public.contractor_companies returning id`));
    ok("customer update/delete of contractor_companies touch 0 rows", upd.ok && upd.value.length === 0 && del.ok && del.value.length === 0);
    const link = await attempt(() => q(`update public.customers set contractor_company_id = $1 where id = $2 returning id`, [fx.a, customerRow]));
    ok("customer cannot link their own row to a company (0 rows)", link.ok && link.value.length === 0, code(link));
  });
  await anon(async () => {
    const a = await attempt(() => q(`select count(*) from public.contractor_companies`));
    ok("anon select contractor_companies refused 42501", code(a) === "42501", code(a));
    const b = await attempt(() => q(`select contractor_company_id from public.customers limit 1`));
    ok("anon select customers refused 42501 (unchanged)", code(b) === "42501", code(b));
    const i = await attempt(() => q(`insert into public.contractor_companies (name) values ('Probe Anon ${TAG}')`));
    ok("anon insert refused 42501", code(i) === "42501", code(i));
  });
  // A driver-ROLE profile (owners can have driver rows too, and staff see everything).
  const driver = (await q(`select d.profile_id::text from public.drivers d join public.profiles p on p.id = d.profile_id
                           where d.active and p.role = 'driver' order by d.profile_id limit 1`))[0]?.profile_id;
  ok("an active driver-role profile exists to test with", !!driver, driver ? short(driver) : null);
  if (driver) {
    const d = await authed(driver, () => attempt(() => q(`select count(*)::int n from public.contractor_companies`)));
    ok("a driver reads 0 contractor_companies rows", d.ok && d.value[0].n === 0, { driver: short(driver), n: d.ok ? d.value[0].n : code(d) });
  }

  // ---------------------------------------------------------------- shared phone: /bookings/new search
  console.log("-- shared phone: /bookings/new phone search (search.ts query + phoneMatches)");
  const digits = SHARED.slice(-10);
  const like = `%${digits.split("").join("%")}%`;
  const hits = await authed(OWNER, () => q(`select id::text, phone from public.customers where phone ilike $1 limit 25`, [like]));
  const exact = hits.filter((h) => String(h.phone).replace(/\D/g, "").slice(-10) === digits).map((h) => h.id).sort();
  ok("search by the shared number lists both contacts (no merge, no pick)", JSON.stringify(exact) === JSON.stringify([fx.a1, fx.b1].sort()), exact.map(short));

  // ---------------------------------------------------------------- customer (online) and staff booking paths
  console.log("-- booking paths with a contractor's phone");
  const dates = (await q(`select (public.yard_today() + g)::text d from generate_series(2, 30) g`)).map((x) => x.d);
  async function bookOn(fn) {
    let last;
    for (const d of dates) {
      last = await fn(d);
      if (last.ok || last.hint !== "unavailable") return { ...last, date: d };
    }
    return last;
  }
  const custOf = async (booking) => (await q(`select customer_id::text from public.bookings where id = $1`, [booking]))[0].customer_id;
  const contractorRows = async () =>
    md5Rows(await q(`select * from public.customers where id = any($1::uuid[]) order by id`, [[fx.a1, fx.a2, fx.b1]]));
  const md5Rows = (rows) => crypto.createHash("md5").update(JSON.stringify(rows)).digest("hex");
  const cBefore = await contractorRows();

  await undone(async () => {
    const r1 = await bookOn((d) => svc(() => attempt(async () => (await q(
      `select public.create_booking(p_size => '20yd', p_delivery_date => $1::date, p_delivery_address => '1 Probe St, Columbus, OH 43215',
         p_contact_name => 'Probe Customer', p_rental_days => 1, p_contact_email => null, p_contact_phone => $2, p_profile_id => $3::uuid) as id`,
      [d, SHARED, customerProfile]))[0].id)));
    if (!r1.ok) ok("online booking by a logged-in customer could run", false, { code: r1.code, hint: r1.hint, msg: r1.message });
    else ok("online booking by a logged-in customer typing a contractor's number attaches to THEIR row, not a contractor's",
      (await custOf(r1.value)) === customerRow, { booking: short(r1.value), date: r1.date });
    ok("…and no contractor row changed", (await contractorRows()) === cBefore);
  });
  await undone(async () => {
    const mail = `contractor-probe-${TAG}@example.com`;
    const r2 = await bookOn((d) => svc(() => attempt(async () => (await q(
      `select public.create_booking(p_size => '20yd', p_delivery_date => $1::date, p_delivery_address => '1 Probe St, Columbus, OH 43215',
         p_contact_name => 'Probe Guest', p_rental_days => 1, p_contact_email => $2, p_contact_phone => $3) as id`,
      [d, mail, SHARED]))[0].id)));
    if (!r2.ok) ok("online guest booking could run", false, { code: r2.code, hint: r2.hint, msg: r2.message });
    else {
      const cid = await custOf(r2.value);
      ok("online guest booking with a contractor's number makes a NEW guest row (never a contractor row)",
        ![fx.a1, fx.a2, fx.b1].includes(cid) && !!cid, short(cid));
      const g = (await q(`select contractor_company_id, contractor_role from public.customers where id = $1`, [cid]))[0];
      ok("…the guest row has no company or role", g.contractor_company_id === null && g.contractor_role === null);
    }
    ok("…and no contractor row changed", (await contractorRows()) === cBefore);
  });
  await undone(async () => {
    const r3 = await bookOn((d) => authed(OWNER, () => attempt(async () => (await q(
      `select public.staff_create_booking(p_size => '20yd', p_delivery_date => $1::date, p_delivery_address => '1 Probe St, Columbus, OH 43215',
         p_contact_name => $2, p_rental_days => 1, p_contact_phone => $3, p_company_name => $4, p_customer_id => $5::uuid) as id`,
      [d, `Probe One ${TAG}`, SHARED, nameB, fx.b1]))[0].id)));
    if (!r3.ok) ok("staff booking for a picked contact could run", false, { code: r3.code, hint: r3.hint, msg: r3.message });
    else {
      const k = (await q(`select contractor_company_id::text, contractor_role from public.customers where id = $1`, [fx.b1]))[0];
      ok("staff booking for a picked contact attaches to that contact; company and role untouched",
        (await custOf(r3.value)) === fx.b1 && k.contractor_company_id === fx.b && k.contractor_role === "confirmed_default", { booking: short(r3.value) });
    }
  });
  await undone(async () => {
    const r4 = await authed(customerProfile, () => attempt(() => q(`select public.claim_guest_bookings()`)));
    ok("claim_guest_bookings as the customer leaves contractor rows alone (they have no email)",
      (await contractorRows()) === cBefore, code(r4));
  });

  // ---------------------------------------------------------------- Quo call log
  console.log("-- shared phone: Quo call-log matching");
  const ingest = (num) => svc(() => attempt(async () => (await q(`select public.ingest_quo_call_event($1, 'probe-wh', $2::jsonb, 'webhook') as id`,
    [`probe-${TAG}-${num.slice(-4)}`, JSON.stringify({ caller_number: num, direction: "incoming", call_status: "completed" })]))[0].id));
  const callRow = async (num) => (await q(`select customer_id::text, match_status, matched_customer_ids::text[] ids from public.call_transcripts where quo_call_id = $1`,
    [`probe-${TAG}-${num.slice(-4)}`]))[0];
  let ig = await ingest(SHARED);
  let cr = ig.ok ? await callRow(SHARED) : null;
  ok("a call from the shared number is 'multiple', linked to neither, both listed",
    cr?.match_status === "multiple" && cr.customer_id === null && JSON.stringify([...(cr.ids ?? [])].sort()) === JSON.stringify([fx.a1, fx.b1].sort()),
    ig.ok ? { match: cr?.match_status, ids: (cr?.ids ?? []).map(short) } : { code: ig.code, msg: ig.message });
  ig = await ingest(SOLO);
  cr = ig.ok ? await callRow(SOLO) : null;
  ok("a call from a contact's own number is 'matched' to that contact",
    cr?.match_status === "matched" && cr.customer_id === fx.a2, ig.ok ? { match: cr?.match_status } : { code: ig.code, msg: ig.message });

  // ---------------------------------------------------------------- SMS STOP
  console.log("-- shared phone: SMS STOP");
  const consBefore = (await q(`select count(*)::int n from public.consent_records where customer_id = any($1::uuid[])`, [[fx.a1, fx.a2, fx.b1]]))[0].n;
  const stop = await svc(() => attempt(() => q(`select public.record_sms_inbound($1, $2, $3, 'opt_out', 'STOP', now(), null) as r`,
    [`probe-${TAG}-stop`, `wh-${TAG}-stop`, SHARED])));
  const after = await q(`select id::text, sms_consent from public.customers where id = any($1::uuid[]) order by id`, [[fx.a1, fx.a2, fx.b1]]);
  const cons = await q(`select customer_id::text, granted from public.consent_records where customer_id = any($1::uuid[]) order by customer_id`, [[fx.a1, fx.a2, fx.b1]]);
  ok("STOP from the shared number: both contacts on it get a consent record (granted false); the third gets none; all stay sms_consent false",
    stop.ok && consBefore === 0 && JSON.stringify(cons.map((x) => x.customer_id).sort()) === JSON.stringify([fx.a1, fx.b1].sort())
      && cons.every((x) => x.granted === false) && after.every((x) => x.sms_consent === false),
    stop.ok ? { matched: stop.value[0].r?.matched, records: cons.length } : { code: stop.code, msg: stop.message });
  const delAfterStop = await authed(OWNER, () => attempt(() => q(`delete from public.customers where id = $1`, [fx.a1])));
  ok("after a STOP, deleting that contact is refused 23503 (consent_records RESTRICT), as accepted", code(delAfterStop) === "23503", code(delAfterStop));
} catch (e) {
  ok(`probe ran to the end`, false, { code: e.code, message: e.message });
} finally {
  await c.query("rollback").catch(() => {});
}

const end = await snapshot();
ok("after rollback: contractor_companies does not exist", (await q(`select to_regclass('public.contractor_companies') is null as gone`))[0].gone);
ok("after rollback: row counts of every public table identical to before",
  JSON.stringify(diffCounts(before.counts, end.counts)) === "{}", diffCounts(before.counts, end.counts));
ok("after rollback: customers fingerprint identical", end.fp === before.fp, end.fp.slice(0, 8));
await c.end();
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
