/**
 * Contractor directory in the /bookings/new customer search and pick
 * (migration 20261207000000). Own fixtures, so the ordinary-customer tests in
 * search.test.ts keep running on exactly the data they always had.
 *
 * Rules under test:
 *  - a company name or alias lists ALL of that company's contacts as one block,
 *    default first, and never picks one (no hit carries a choice);
 *  - a block is never cut by the 8-row limit: it goes in whole or not at all;
 *  - straight and curly apostrophes are the same in names, companies and aliases;
 *  - picking a contact offers the company's default address first, and carries
 *    company, role and notes for the staff banner;
 *  - ordinary customers come back exactly as before (no new keys).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fakeSupabase, type Rows } from "@/test/fake-supabase";
import {
  addressesWithCompanyDefault,
  customerListFilter,
  foldForMatch,
  groupHeader,
  matchCompanies,
  nameLikePattern,
  orderContacts,
  rankWithGroups,
  SEARCH_LIMIT,
  textMatches,
  type CustomerHit,
} from "./search-shared";

let tables: Rows;
let fake: ReturnType<typeof fakeSupabase>;
let failOn: ((t: string) => { code: string; message: string } | null) | undefined;
vi.mock("@/lib/supabase/server", () => ({ createClient: () => fake.client }));
vi.mock("@/lib/supabase/service", () => ({
  createServiceClient: () => {
    throw new Error("service_role must not be used for customer search");
  },
}));
let staff = true;
vi.mock("@/lib/auth/requireStaff", () => ({
  assertStaff: async () => {
    if (!staff) throw new Error("Staff access required");
    return { userId: "s", role: "staff" };
  },
  NotAuthorizedError: class NotAuthorizedError extends Error {},
}));

import { pickCustomer, searchCustomers } from "./search";

const K = (id: string, name: string, aliases: string[] = [], default_address: string | null = null, notes: string[] = []) => ({
  id,
  name,
  aliases,
  default_address,
  notes,
});
let seq = 0;
const P = (id: string, full_name: string, phone: string | null, company: string | null, role: string | null = null, extra: Record<string, unknown> = {}) => ({
  id,
  full_name,
  phone,
  email: null,
  company_name: company ? companyName(company) : null,
  sms_consent: false,
  contractor_company_id: company,
  contractor_role: role,
  created_at: `2026-12-07T00:00:${String(seq++ % 60).padStart(2, "0")}Z`,
  ...extra,
});
const COMPANIES = [
  K("k-shaffer", "Shaffer Construction", [], null, ["Chuck, Travis and Greg are all valid; use the contact for the job."]),
  K("k-panel", "Panel Town Flooring", ["Panel Town"], null, ["Both contacts are needed; use the one for the booking."]),
  K("k-nicc", "NICC", [], "5550 Britton Pkwy, Dublin, OH 43016"),
  K("k-614", "614 Exteriors", [], null, ["Use Bill only when Daniel specifies Bill."]),
  K("k-cck", "Columbus Custom Kitchens", ["Columbus Custom Kitchens & Bath"]),
  K("k-yogi", "Columbus Tavern Group", ["Yogi’s Bar & Grill"]),
  K("k-big", "Big Crew", ["Shady Crew"]),
];
const companyName = (id: string) => COMPANIES.find((c) => c.id === id)!.name;

beforeEach(() => {
  staff = true;
  failOn = undefined;
  seq = 0;
  tables = {
    contractor_companies: COMPANIES.map((c) => ({ ...c })),
    customers: [
      // ordinary customers
      P("c-01", "Pat Example", "614-555-0142", null, null, { email: "pat@crazylarrys.test", company_name: "Example Roofing", sms_consent: true }),
      P("c-02", "Dan O’Brien", "6145550177", null),
      P("c-03", "Ann OxBrien", "6145550178", null), // the ILIKE prefilter lets "O_Brien" through; the exact rule must not
      // contractor contacts
      P("s-1", "Travis", "+16145550211", "k-shaffer"),
      P("s-2", "Chuck", "+16145550212", "k-shaffer"),
      P("s-3", "Greg", "+16145550213", "k-shaffer"),
      P("p-1", "Homdi", "+16145550301", "k-panel"),
      P("p-2", "Attia Solamon", "+16145550302", "k-panel"),
      P("n-1", "Homdi", "+16145550301", "k-nicc"),
      P("x-1", "Bill Hintersheid", "+16145550401", "k-614", "backup_only"),
      P("x-2", "Dakota", "+16145550402", "k-614", "confirmed_default"),
      P("k-1", "Jon", "+16145550501", "k-cck"),
      P("k-2", "Alex Jakovina", "+16145550502", "k-cck"),
      P("y-1", "Eric", "+16145550601", "k-yogi"),
      ...Array.from({ length: 9 }, (_, i) => P(`b-${i}`, `Crew ${i}`, `+1614555070${i}`, "k-big")),
    ],
    bookings: [
      { id: "b1", customer_id: "n-1", delivery_address: "9 Other Rd, Dublin, OH 43017", delivery_date: "2026-11-20" },
      { id: "b2", customer_id: "n-1", delivery_address: "5550 britton pkwy,  dublin, oh 43016", delivery_date: "2026-11-01" },
      { id: "b3", customer_id: "n-1", delivery_address: "1 Test St, Columbus, OH 43004", delivery_date: "2026-10-01" },
      { id: "b4", customer_id: "n-1", delivery_address: "5 Fifth Ave, Worthington, OH 43085", delivery_date: "2026-09-01" },
      { id: "b5", customer_id: "p-1", delivery_address: "2 Two St, Columbus, OH 43004", delivery_date: "2026-10-02" },
      { id: "b6", customer_id: "s-2", delivery_address: "3 Site Rd, Columbus, OH 43004", delivery_date: "2026-10-03" },
    ],
    consent_records: [],
  };
  fake = fakeSupabase(tables, { failOn: (t) => failOn?.(t) ?? null });
});

const ids = (hits: CustomerHit[]) => hits.map((h) => h.id);
const contactsOf = (companyId: string) => tables.customers.filter((c) => c.contractor_company_id === companyId).map((c) => c.id as string);

describe("pure helpers", () => {
  it("foldForMatch: case, spacing and every apostrophe style fold together", () => {
    expect(foldForMatch("  Yogi’s   BAR ")).toBe("yogi's bar");
    for (const a of ["'", "‘", "’", "ʼ", "`", "´"]) expect(foldForMatch(`O${a}Brien`)).toBe("o'brien");
    expect(textMatches("Dan O’Brien", "o'brien")).toBe(true);
    expect(textMatches("Dan O'Brien", "O’Brien")).toBe(true);
    expect(textMatches("Dan OBrien", "O'Brien")).toBe(false);
    expect(textMatches("anything", "   ")).toBe(false);
  });
  it("nameLikePattern: wildcards stay literal, an apostrophe is one any-character", () => {
    expect(nameLikePattern(" O'Brien ")).toBe("%O_Brien%");
    expect(nameLikePattern("O’Brien")).toBe("%O_Brien%");
    expect(nameLikePattern("100%_a")).toBe("%100\\%\\_a%");
  });
  it("matchCompanies: name or alias, apostrophe-insensitive; names before aliases; alias set only when the name missed", () => {
    expect(matchCompanies(COMPANIES, "panel town").map((m) => [m.company.id, m.alias])).toEqual([["k-panel", null]]);
    expect(matchCompanies(COMPANIES, "Yogi's").map((m) => [m.company.id, m.alias])).toEqual([["k-yogi", "Yogi’s Bar & Grill"]]);
    expect(matchCompanies(COMPANIES, "yogi’s bar").map((m) => m.company.id)).toEqual(["k-yogi"]);
    expect(matchCompanies(COMPANIES, "sha").map((m) => m.company.id)).toEqual(["k-shaffer", "k-big"]);
    expect(matchCompanies(COMPANIES, "columbus").map((m) => m.company.id)).toEqual(["k-cck", "k-yogi"]);
    expect(matchCompanies(COMPANIES, "  ")).toEqual([]);
    expect(matchCompanies(COMPANIES, "nobody")).toEqual([]);
  });
  it("orderContacts: default, backup only, confirm before use, no role; then A-Z", () => {
    const rows = [
      { full_name: "Zed", contractor_role: null },
      { full_name: "Amy", contractor_role: "confirm_before_use" as const },
      { full_name: "Bob", contractor_role: "backup_only" as const },
      { full_name: "Cal", contractor_role: "confirmed_default" as const },
      { full_name: "Abe", contractor_role: null },
    ];
    expect(orderContacts(rows).map((r) => r.full_name)).toEqual(["Cal", "Bob", "Amy", "Abe", "Zed"]);
  });
  it("groupHeader: several contacts and no default tells staff to pick", () => {
    expect(groupHeader({ company: "Shaffer Construction", size: 3, hasDefault: false, alias: null })).toBe(
      "Shaffer Construction · 3 contacts · no default — pick the one for this job",
    );
    expect(groupHeader({ company: "614 Exteriors", size: 2, hasDefault: true, alias: null })).toBe("614 Exteriors · 2 contacts");
    expect(groupHeader({ company: "NICC", size: 1, hasDefault: false, alias: null })).toBe("NICC");
    expect(groupHeader({ company: "Columbus Tavern Group", size: 1, hasDefault: false, alias: "Yogi’s" })).toBe(
      "Columbus Tavern Group (matched “Yogi’s”)",
    );
  });
  it("addressesWithCompanyDefault: company default first and marked, its duplicate dropped, 3 booking addresses after", () => {
    const a = addressesWithCompanyDefault("5550 Britton Pkwy, Dublin, OH 43016", [
      "9 Other Rd, Dublin, OH 43017",
      "5550 britton pkwy,  dublin, oh 43016",
      "1 Test St, Columbus, OH 43004",
      "5 Fifth Ave, Worthington, OH 43085",
      "6 Six St, Columbus, OH 43004",
    ]);
    expect(a.map((o) => [o.label, o.companyDefault ?? false])).toEqual([
      ["5550 Britton Pkwy, Dublin, OH 43016", true],
      ["9 Other Rd, Dublin, OH 43017", false],
      ["1 Test St, Columbus, OH 43004", false],
      ["5 Fifth Ave, Worthington, OH 43085", false],
    ]);
    expect(a[0].parts).toEqual({ street: "5550 Britton Pkwy", city: "Dublin", state: "OH", zip: "43016" });
    // No company address: exactly the old behaviour, no marker key at all.
    const plain = addressesWithCompanyDefault(null, ["1 Test St, Columbus, OH 43004"]);
    expect(plain).toEqual([{ label: "1 Test St, Columbus, OH 43004", parts: { street: "1 Test St", city: "Columbus", state: "OH", zip: "43004" } }]);
    expect(plain[0]).not.toHaveProperty("companyDefault");
    expect(addressesWithCompanyDefault("   ", [])).toEqual([]);
  });
  it("rankWithGroups: a block goes in whole or not at all; the first block always whole; loose hits stop at 8", () => {
    const r = (id: string) => ({ id, full_name: id });
    const big = Array.from({ length: 10 }, (_, i) => r(`big${i}`));
    const out1 = rankWithGroups([], [{ key: "big", rows: big }], [], "x");
    expect(out1).toHaveLength(10); // first block, larger than 8, still whole
    const out2 = rankWithGroups([r("p1")], [{ key: "a", rows: [r("a1"), r("a2"), r("a3")] }, { key: "big", rows: big }, { key: "c", rows: [r("c1"), r("c2")] }], [r("n1"), r("n2"), r("n3")], "n");
    expect(out2.map((o) => o.row.id)).toEqual(["a1", "a2", "a3", "c1", "c2", "p1", "n1", "n2"]);
    expect(out2.filter((o) => o.group?.key === "big")).toEqual([]);
    expect(out2.filter((o) => o.group?.first).map((o) => o.row.id)).toEqual(["a1", "c1"]);
    // a phone hit that belongs to a listed block shows inside the block, once
    const out3 = rankWithGroups([r("a2")], [{ key: "a", rows: [r("a1"), r("a2")] }], [r("a1")], "a");
    expect(out3.map((o) => [o.row.id, o.group?.key ?? null])).toEqual([
      ["a1", "a"],
      ["a2", "a"],
    ]);
  });
  it("customerListFilter: same filter as before when nothing matches a company; company ids appended; apostrophes any-character", () => {
    expect(customerListFilter("Smith, John (x)", [])).toBe(
      "full_name.ilike.%Smith  John  x %,email.ilike.%Smith  John  x %,phone.ilike.%Smith  John  x %,company_name.ilike.%Smith  John  x %",
    );
    expect(customerListFilter("50%_off", [])).toContain("full_name.ilike.%50\\%\\_off%");
    expect(customerListFilter("Yogi’s", [])).toContain("company_name.ilike.%Yogi_s%");
    const id = "11111111-1111-4111-8111-111111111111";
    expect(customerListFilter("TRS", [id, "not-a-uuid),or(x"]).endsWith(`,contractor_company_id.in.(${id})`)).toBe(true);
  });
});

describe("searchCustomers with the contractor directory", () => {
  it("a company with several contacts and no default: all of them, one block, nobody chosen", async () => {
    const hits = await searchCustomers("Shaffer");
    expect(ids(hits)).toEqual(["s-2", "s-3", "s-1"]); // Chuck, Greg, Travis: A-Z, no role
    expect(hits.map((h) => h.group?.first)).toEqual([true, false, false]);
    for (const h of hits) {
      expect(h.group).toMatchObject({ companyId: "k-shaffer", company: "Shaffer Construction", size: 3, hasDefault: false, alias: null });
      expect(h.contractor).toEqual({ companyId: "k-shaffer", company: "Shaffer Construction", role: null });
    }
    expect(groupHeader(hits[0].group!)).toContain("no default — pick the one for this job");
  });
  it("Panel Town (name) and Columbus Custom Kitchens & Bath (alias): every contact listed", async () => {
    expect(ids(await searchCustomers("panel town")).sort()).toEqual(contactsOf("k-panel").sort());
    const ck = await searchCustomers("Kitchens & Bath");
    expect(ids(ck).sort()).toEqual(contactsOf("k-cck").sort());
    expect(ck[0].group).toMatchObject({ alias: "Columbus Custom Kitchens & Bath", size: 2, hasDefault: false });
  });
  it("a company with a default: the default first and labelled, the backup after; still nothing chosen", async () => {
    const hits = await searchCustomers("Exteriors");
    expect(ids(hits)).toEqual(["x-2", "x-1"]);
    expect(hits.map((h) => h.contractor?.role)).toEqual(["confirmed_default", "backup_only"]);
    expect(hits[0].group).toMatchObject({ size: 2, hasDefault: true });
  });
  it("straight and curly apostrophes find the same company alias and the same customer name", async () => {
    for (const t of ["Yogi's", "Yogi’s", "YOGI‘S BAR"]) expect(ids(await searchCustomers(t)), t).toEqual(["y-1"]);
    for (const t of ["O'Brien", "o’brien", "Dan OʼBrien"]) expect(ids(await searchCustomers(t)), t).toEqual(["c-02"]);
    expect(ids(await searchCustomers("OxBrien"))).toEqual(["c-03"]); // and "O'Brien" above never returned it
  });
  it("a block is never cut by the limit: the first block whole even past 8; a later one that doesn't fit is left out whole", async () => {
    const big = await searchCustomers("Big Crew");
    expect(big).toHaveLength(9);
    expect(ids(big).sort()).toEqual(contactsOf("k-big").sort());
    const sha = await searchCustomers("sha"); // Shaffer (3) by name, Big Crew (9) by alias "Shady Crew"
    expect(ids(sha).sort()).toEqual(contactsOf("k-shaffer").sort());
    // Every term: each company that appears appears with ALL its contacts.
    for (const t of ["co", "columbus", "crew", "panel", "nicc", "sha", "ex", "Big"]) {
      const hits = await searchCustomers(t);
      const shown = new Map<string, string[]>();
      for (const h of hits) if (h.group) shown.set(h.group.companyId, [...(shown.get(h.group.companyId) ?? []), h.id]);
      for (const [co, list] of Array.from(shown.entries())) expect(list.sort(), `${t}: ${co}`).toEqual(contactsOf(co).sort());
    }
  });
  it("Homdi's shared number: both rows, each labelled with its own company; no block, nothing merged", async () => {
    const hits = await searchCustomers("614-555-0301");
    expect(ids(hits).sort()).toEqual(["n-1", "p-1"]);
    expect(hits.map((h) => h.contractor?.company).sort()).toEqual(["NICC", "Panel Town Flooring"]);
    expect(hits.every((h) => !h.group)).toBe(true);
  });
  it("a contact's own name: that contact, labelled with company and role; no block", async () => {
    const [h, ...rest] = await searchCustomers("Dakota");
    expect(rest).toEqual([]);
    expect(h).toMatchObject({ id: "x-2", contractor: { company: "614 Exteriors", role: "confirmed_default" } });
    expect(h.group).toBeUndefined();
  });
  it("ordinary customers come back exactly as before: no contractor or group key", async () => {
    for (const t of ["Pat Example", "614-555-0142"]) {
      const hits = await searchCustomers(t);
      expect(hits, t).toEqual([{ id: "c-01", name: "Pat Example", phone: "614-555-0142", company: "Example Roofing", bookings: 0 }]);
      expect(hits[0]).not.toHaveProperty("contractor");
      expect(hits[0]).not.toHaveProperty("group");
    }
  });
  it("a company name with digits (\"614 Ext\"): the company block first, then the partial-phone hits its digits also find", async () => {
    const hits = await searchCustomers("614 Ext");
    expect(ids(hits).slice(0, 2)).toEqual(["x-2", "x-1"]);
    expect(hits.slice(0, 2).every((h) => h.group?.companyId === "k-614")).toBe(true);
    expect(hits).toHaveLength(SEARCH_LIMIT);
    expect(hits.slice(2).every((h) => !h.group && h.phone?.replace(/D/g, "").includes("614"))).toBe(true);
  });
  it("with no company matched, the order is exactly rankHits (phone hits, then names)", () => {
    const r = (id: string) => ({ id, full_name: id });
    expect(rankWithGroups([r("p1"), r("p2")], [], [r("nb"), r("na"), r("p1")], "n").map((o) => o.row.id)).toEqual(["p1", "p2", "na", "nb"]);
  });
  it("a phone-only search reads the directory for labels but matches no company by digits", async () => {
    const hits = await searchCustomers("614");
    expect(hits.every((h) => !h.group)).toBe(true);
  });
  it("the directory read failing throws a code with no term in it", async () => {
    failOn = (t) => (t === "contractor_companies" ? { code: "42501", message: "denied for Shaffer" } : null);
    const err = await searchCustomers("Shaffer").then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toBe("customer search failed (companies_42501)");
  });
  it("not staff: refused before any read, the directory included", async () => {
    staff = false;
    await expect(searchCustomers("Shaffer")).rejects.toThrow();
    expect(fake.calls).toEqual([]);
  });
});

describe("pickCustomer for a contractor contact", () => {
  it("company default address first and marked, booking addresses after (its duplicate dropped); company, role and notes for the banner", async () => {
    const p = await pickCustomer("n-1");
    expect(p!.addresses.map((a) => [a.label, a.companyDefault ?? false])).toEqual([
      ["5550 Britton Pkwy, Dublin, OH 43016", true],
      ["9 Other Rd, Dublin, OH 43017", false],
      ["1 Test St, Columbus, OH 43004", false],
      ["5 Fifth Ave, Worthington, OH 43085", false],
    ]);
    expect(p!.contractor).toEqual({ company: "NICC", role: null, notes: [] });
    expect(p!.company).toBe("NICC");
  });
  it("no company address: booking addresses only; notes and role carried", async () => {
    const p = await pickCustomer("x-1");
    expect(p!.addresses).toEqual([]);
    expect(p!.contractor).toEqual({ company: "614 Exteriors", role: "backup_only", notes: ["Use Bill only when Daniel specifies Bill."] });
  });
  it("reads only the company's name, address and notes", async () => {
    await pickCustomer("p-1");
    expect(fake.calls.filter((c) => c.table === "contractor_companies" && c.op === "select").map((c) => c.args[0])).toEqual([
      "id, name, default_address, notes",
    ]);
  });
  it("an ordinary customer: no contractor key and no directory read", async () => {
    const p = await pickCustomer("c-01");
    expect(p).not.toHaveProperty("contractor");
    expect(fake.calls.some((c) => c.table === "contractor_companies")).toBe(false);
  });
  it("the company read failing throws a code", async () => {
    failOn = (t) => (t === "contractor_companies" ? { code: "XX000", message: "x" } : null);
    await expect(pickCustomer("n-1")).rejects.toThrow("customer search failed (company_XX000)");
  });
});

it("SEARCH_LIMIT is still 8", () => expect(SEARCH_LIMIT).toBe(8));
