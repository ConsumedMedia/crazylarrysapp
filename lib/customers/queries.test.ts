/**
 * /customers list search: a contractor company's name or alias lists its
 * contacts; apostrophe style doesn't matter; with no company matched the
 * filter is exactly the one it always was. Staff only. No database: the
 * client records the filter it is given.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const calls: Array<{ table: string; op: string; args: unknown[] }> = [];
let companies: Array<{ id: string; name: string; aliases: string[] }> = [];
let companyError: { message: string } | null = null;
function builder(table: string) {
  const b: Record<string, unknown> = {};
  for (const op of ["select", "order", "limit", "or", "eq", "in"])
    b[op] = (...args: unknown[]) => (calls.push({ table, op, args }), b);
  b.then = (res: (v: unknown) => unknown) =>
    Promise.resolve(table === "contractor_companies" ? { data: companies, error: companyError } : { data: [], error: null }).then(res);
  return b;
}
vi.mock("@/lib/supabase/server", () => ({ createClient: () => ({ from: (t: string) => builder(t) }) }));
let staff = true;
vi.mock("@/lib/auth/requireStaff", () => ({
  requireStaff: async () => {
    if (!staff) throw new Error("Staff access required");
    return { userId: "s", role: "staff" };
  },
}));

import { listCustomers } from "./queries";

const PANEL = "22222222-2222-4222-8222-222222222222";
const TRS = "33333333-3333-4333-8333-333333333333";
const YOGI = "44444444-4444-4444-8444-444444444444";
const orArg = () => calls.find((c) => c.table === "customers" && c.op === "or")?.args[0] as string | undefined;

beforeEach(() => {
  calls.length = 0;
  staff = true;
  companyError = null;
  companies = [
    { id: PANEL, name: "Panel Town Flooring", aliases: ["Panel Town"] },
    { id: TRS, name: "TRS Rentals", aliases: ["TRS"] },
    { id: YOGI, name: "Columbus Tavern Group", aliases: ["Yogi’s Bar & Grill"] },
  ];
});

describe("listCustomers search", () => {
  it("no company matched: the same filter as before", async () => {
    await listCustomers("Pat");
    expect(orArg()).toBe("full_name.ilike.%Pat%,email.ilike.%Pat%,phone.ilike.%Pat%,company_name.ilike.%Pat%");
  });
  it("an alias lists that company's contacts too", async () => {
    await listCustomers("trs");
    expect(orArg()?.endsWith(`,contractor_company_id.in.(${TRS})`)).toBe(true);
    calls.length = 0;
    await listCustomers("Panel Town");
    expect(orArg()).toContain(`contractor_company_id.in.(${PANEL})`);
  });
  it("straight apostrophe finds the curly alias (and the text columns match either style)", async () => {
    await listCustomers("Yogi's");
    expect(orArg()).toContain(`contractor_company_id.in.(${YOGI})`);
    expect(orArg()).toContain("company_name.ilike.%Yogi_s%");
  });
  it("no term: no directory read and no filter", async () => {
    await listCustomers();
    expect(calls.some((c) => c.table === "contractor_companies")).toBe(false);
    expect(orArg()).toBeUndefined();
  });
  it("the directory read failing is an error, not a silent narrower list", async () => {
    companyError = { message: "denied" };
    await expect(listCustomers("trs")).rejects.toThrow("listCustomers companies: denied");
  });
  it("not staff: refused before any read", async () => {
    staff = false;
    await expect(listCustomers("trs")).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});
