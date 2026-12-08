/**
 * Read-only checks of the customer search against the real database (shared
 * with production):
 *   CL_RUN_DB_TESTS=1 npx vitest run lib/customers/search.integration.test.ts
 *
 * One READ ONLY transaction per test, rolled back. Runs the library's queries
 * (same columns, same ILIKE patterns from search-shared.ts) as role
 * authenticated with a visible owner's JWT claim, and as a driver and anon to
 * show what RLS alone would allow. Assertions use ids and counts only.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Pool, type PoolClient } from "pg";
import {
  digitsOf,
  escapeLike,
  last10,
  matchCompanies,
  nameLikePattern,
  orderContacts,
  phoneLikePattern,
  phoneMatches,
  rankWithGroups,
  textMatches,
  CANDIDATE_LIMIT,
  type CompanyRow,
  type ContractorRole,
} from "./search-shared";

const RUN = process.env.CL_RUN_DB_TESTS === "1";
const COLS = "id, full_name, phone, email, company_name, sms_consent, contractor_company_id, contractor_role";

describe.skipIf(!RUN)("customer search against the real database (read only)", () => {
  let pool: Pool;
  const readOnly = async <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> => {
    const c = await pool.connect();
    try {
      await c.query("begin transaction read only");
      return await fn(c);
    } finally {
      await c.query("rollback");
      c.release();
    }
  };
  const asSession = async (c: PoolClient, claims: Record<string, string>) => {
    await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
    await c.query(claims.role === "anon" ? "set local role anon" : "set local role authenticated");
  };

  beforeAll(() => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
    pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 1 });
  });
  afterAll(async () => {
    await pool?.end();
  });

  it("as staff: each stored phone format is found by its last 10 digits typed another way; a shared number only ever joins contacts of different companies", async () => {
    const results = await readOnly(async (c) => {
      const owner = (await c.query(`select id::text from public.profiles where role='owner' and removed_at is null and not hidden_from_users limit 1`)).rows[0].id;
      const all = (await c.query(`select id::text, phone, contractor_company_id::text as co from public.customers where phone is not null`)).rows as Array<{ id: string; phone: string; co: string | null }>;
      await asSession(c, { sub: owner, role: "authenticated" });
      const out: Array<{ id: string; found: string[] }> = [];
      const companyOf = new Map(all.map((a) => [a.id, a.co]));
      for (const target of all) {
        const typed = `+1 (${last10(target.phone).slice(0, 3)}) ${last10(target.phone).slice(3, 6)}-${last10(target.phone).slice(6)}`;
        const d = digitsOf(typed);
        const rows = (await c.query(`select ${COLS} from public.customers where phone ilike $1 limit ${CANDIDATE_LIMIT}`, [phoneLikePattern(d)])).rows as Array<{ id: string; phone: string }>;
        out.push({ id: target.id, found: rows.filter((r) => phoneMatches(r.phone, d)).map((r) => r.id) });
      }
      return out.map((o) => ({ ...o, co: companyOf.get(o.id) ?? null }));
    });
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) expect(r.found, r.id.slice(0, 8)).toContain(r.id);
    // A number on several rows is listed, never merged. Since the contractor
    // import (2026-12-07) that happens only for one person kept as a contact
    // of two companies (Homdi): every row on a shared number must then be a
    // contractor contact, each in a different company.
    for (const r of results.filter((x) => x.found.length > 1)) {
      const cos = r.found.map((id) => results.find((x) => x.id === id)?.co ?? null);
      expect(cos.every(Boolean), r.id.slice(0, 8)).toBe(true);
      expect(new Set(cos).size, r.id.slice(0, 8)).toBe(cos.length);
    }
  });

  it("as staff: a name fragment matches case-insensitively; % and _ are literal", async () => {
    const r = await readOnly(async (c) => {
      const owner = (await c.query(`select id::text from public.profiles where role='owner' and removed_at is null and not hidden_from_users limit 1`)).rows[0].id;
      const one = (await c.query(`select id::text, full_name from public.customers where length(full_name) >= 6 order by created_at limit 1`)).rows[0];
      await asSession(c, { sub: owner, role: "authenticated" });
      const frag = one.full_name.slice(1, 5).toUpperCase();
      const found = (await c.query(`select id::text from public.customers where full_name ilike $1 limit ${CANDIDATE_LIMIT}`, [`%${escapeLike(frag)}%`])).rows.map((x) => x.id);
      const wild = (await c.query(`select count(*)::int n from public.customers where full_name ilike $1`, [`%${escapeLike("%_")}%`])).rows[0].n;
      return { id: one.id, found, wild };
    });
    expect(r.found).toContain(r.id);
    expect(r.wild).toBe(0);
  });

  it("RLS alone: a driver sees only customers on their own jobs, anon nothing — the action's staff check is what keeps the list staff-only", async () => {
    const r = await readOnly(async (c) => {
      const drv = (await c.query(`select d.profile_id::text pid, (select count(distinct b.customer_id)::int from public.jobs j join public.bookings b on b.id = j.booking_id where j.driver_id = d.id) n
          from public.drivers d where d.active and d.profile_id is not null order by 2 desc limit 1`)).rows[0];
      const total = (await c.query(`select count(*)::int n from public.customers`)).rows[0].n;
      await c.query("savepoint s");
      await asSession(c, { sub: drv.pid, role: "authenticated" });
      const driverSees = (await c.query(`select count(*)::int n from public.customers`)).rows[0].n;
      await c.query("rollback to savepoint s");
      await asSession(c, { role: "anon" });
      let anon: number | string;
      try {
        anon = (await c.query(`select count(*)::int n from public.customers`)).rows[0].n;
      } catch (e) {
        anon = (e as { code: string }).code;
      }
      return { total, driverSees, driverOwn: drv.n, anon };
    });
    expect(r.driverSees).toBe(r.driverOwn);
    expect(r.driverSees).toBeLessThan(r.total);
    expect([0, "42501"]).toContain(r.anon);
  });
  // ---- contractor directory (20261207000000). Read only; hard-codes nothing
  // but the three companies Larry's team confirmed, so later edits to the
  // directory don't break it.
  const ownerId = async (c: PoolClient) =>
    (await c.query(`select id::text from public.profiles where role='owner' and removed_at is null and not hidden_from_users limit 1`)).rows[0].id as string;
  type Contact = { id: string; full_name: string; contractor_company_id: string; contractor_role: ContractorRole | null };
  /** The library's company search, run with its own pure functions against the live rows. */
  const companySearch = async (c: PoolClient, term: string) => {
    const companies = (await c.query(`select id::text, name, aliases from public.contractor_companies order by name limit 1000`)).rows as CompanyRow[];
    const matched = matchCompanies(companies, term);
    const contacts = matched.length
      ? ((await c.query(`select ${COLS} from public.customers where contractor_company_id = any($1::uuid[]) limit 200`, [matched.map((m) => m.company.id)])).rows.map((r) => ({
          ...r,
          id: String(r.id),
          contractor_company_id: String(r.contractor_company_id),
        })) as Contact[])
      : [];
    const groups = matched.map((m) => ({ key: m.company.id, rows: orderContacts(contacts.filter((x) => x.contractor_company_id === m.company.id)) }));
    return { companies, matched, contacts, top: rankWithGroups([], groups, [], term) };
  };

  it("as staff: Shaffer 3, Panel Town 2, Columbus Custom Kitchens 2 contacts, no confirmed default, every one listed", async () => {
    const r = await readOnly(async (c) => {
      await asSession(c, { sub: await ownerId(c), role: "authenticated" });
      const out: Record<string, { listed: number; total: number; defaults: number }> = {};
      for (const [term, name] of [
        ["Shaffer", "Shaffer Construction"],
        ["Panel Town", "Panel Town Flooring"],
        ["Columbus Custom Kitchens", "Columbus Custom Kitchens"],
      ]) {
        const s = await companySearch(c, term);
        const co = s.companies.find((x) => x.name === name);
        const mine = s.contacts.filter((x) => x.contractor_company_id === co?.id);
        out[name] = {
          listed: s.top.filter((t) => t.group?.key === co?.id).length,
          total: mine.length,
          defaults: mine.filter((x) => x.contractor_role === "confirmed_default").length,
        };
      }
      return out;
    });
    expect(r).toEqual({
      "Shaffer Construction": { listed: 3, total: 3, defaults: 0 },
      "Panel Town Flooring": { listed: 2, total: 2, defaults: 0 },
      "Columbus Custom Kitchens": { listed: 2, total: 2, defaults: 0 },
    });
  });

  it("as staff: every company searched by its own name is listed whole (never cut by the limit), whatever the directory holds", async () => {
    const r = await readOnly(async (c) => {
      await asSession(c, { sub: await ownerId(c), role: "authenticated" });
      const names = (await c.query(`select name from public.contractor_companies`)).rows.map((x) => x.name as string);
      const bad: string[] = [];
      let checked = 0;
      for (const name of names) {
        const s = await companySearch(c, name);
        const co = s.companies.find((x) => x.name === name)!;
        const listed = s.top.filter((t) => t.group?.key === co.id).length;
        const total = s.contacts.filter((x) => x.contractor_company_id === co.id).length;
        if (listed > 0) checked++;
        if (listed !== 0 && listed !== total) bad.push(name);
        if (listed === 0 && total > 0 && s.top.length === 0) bad.push(`${name} (missing)`);
      }
      return { bad, checked, n: names.length };
    });
    expect(r.bad).toEqual([]);
    expect(r.checked).toBeGreaterThan(0);
  });

  it("as staff: a company name or alias with an apostrophe is found typed with the other style", async () => {
    const r = await readOnly(async (c) => {
      await asSession(c, { sub: await ownerId(c), role: "authenticated" });
      const rows = (await c.query(`select id::text, name, aliases from public.contractor_companies`)).rows as CompanyRow[];
      const texts = rows.flatMap((x) => [x.name, ...(x.aliases ?? [])].filter((t) => /['\u2019]/.test(t)).map((t) => ({ id: x.id, t })));
      const missed = texts.filter(({ id, t }) => {
        const swapped = t.includes("'") ? t.replace(/'/g, "\u2019") : t.replace(/\u2019/g, "'");
        return !matchCompanies(rows, swapped).some((m) => m.company.id === id);
      });
      return { tried: texts.length, missed: missed.map((m) => m.t) };
    });
    expect(r.missed).toEqual([]);
  });

  it("as staff: every ordinary (non-contractor) customer is still found by their full name, as before", async () => {
    const r = await readOnly(async (c) => {
      await asSession(c, { sub: await ownerId(c), role: "authenticated" });
      const all = (await c.query(`select id::text, full_name from public.customers where contractor_company_id is null`)).rows as Array<{ id: string; full_name: string }>;
      const missed: string[] = [];
      for (const p of all) {
        const rows = (await c.query(`select id::text, full_name from public.customers where full_name ilike $1 order by full_name limit ${CANDIDATE_LIMIT}`, [nameLikePattern(p.full_name)])).rows as Array<{ id: string; full_name: string }>;
        const old = (await c.query(`select id::text from public.customers where full_name ilike $1 order by full_name limit ${CANDIDATE_LIMIT}`, [`%${escapeLike(p.full_name.trim())}%`])).rows.map((x) => x.id as string);
        const now = rows.filter((x) => textMatches(x.full_name, p.full_name)).map((x) => x.id);
        if (!now.includes(p.id) || !old.every((id) => now.includes(id))) missed.push(p.id.slice(0, 8));
      }
      return { n: all.length, missed };
    });
    expect(r.n).toBeGreaterThan(0);
    expect(r.missed).toEqual([]);
  });

  it("RLS: a customer and a driver read no directory rows; anon is refused", async () => {
    const r = await readOnly(async (c) => {
      const cust = (await c.query(`select id::text from public.profiles where role='customer' limit 1`)).rows[0]?.id as string | undefined;
      const drv = (await c.query(`select d.profile_id::text id from public.drivers d join public.profiles p on p.id = d.profile_id where p.role='driver' and d.active limit 1`)).rows[0]?.id as string | undefined;
      const seen: Record<string, number | string> = {};
      for (const [who, sub] of [["customer", cust], ["driver", drv]] as const) {
        if (!sub) continue;
        await c.query("savepoint s");
        await asSession(c, { sub, role: "authenticated" });
        seen[who] = (await c.query(`select count(*)::int n from public.contractor_companies`)).rows[0].n;
        await c.query("rollback to savepoint s");
      }
      await asSession(c, { role: "anon" });
      try {
        seen.anon = (await c.query(`select count(*)::int n from public.contractor_companies`)).rows[0].n;
      } catch (e) {
        seen.anon = (e as { code: string }).code;
      }
      return seen;
    });
    if ("customer" in r) expect(r.customer).toBe(0);
    if ("driver" in r) expect(r.driver).toBe(0);
    expect(r.anon).toBe("42501");
  });

});
