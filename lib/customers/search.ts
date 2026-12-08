import "server-only";
import { createClient } from "@/lib/supabase/server";
import { assertStaff } from "@/lib/auth/requireStaff";
import {
  addressesWithCompanyDefault,
  CANDIDATE_LIMIT,
  escapeLike,
  matchCompanies,
  nameLikePattern,
  orderContacts,
  phoneLikePattern,
  phoneMatches,
  rankWithGroups,
  searchMode,
  textMatches,
  type CompanyRow,
  type ContractorRole,
  type CustomerHit,
  type PickedCustomer,
} from "./search-shared";

/**
 * Staff customer search for /bookings/new. Staff session only (never
 * service_role): assertStaff() runs before any query, because RLS alone would
 * still show a driver the customers on their own jobs.
 *
 * Errors carry a code, never the search term or any customer data, so callers
 * can log them safely.
 */

export class CustomerSearchError extends Error {
  constructor(readonly code: string) {
    super(`customer search failed (${code})`);
    this.name = "CustomerSearchError";
  }
}

const CUSTOMER_COLUMNS =
  "id, full_name, phone, email, company_name, sms_consent, contractor_company_id, contractor_role";
const COMPANY_COLUMNS = "id, name, aliases";
/** The whole directory is small (41 companies at import); read it once per search. */
const COMPANY_LIMIT = 1000;
/** A company has a handful of contacts; this only bounds a runaway. */
const CONTACTS_PER_SEARCH = 200;

type Row = {
  id: string;
  full_name: string;
  phone: string | null;
  email: string | null;
  company_name: string | null;
  sms_consent: boolean;
  contractor_company_id: string | null;
  contractor_role: ContractorRole | null;
};

const NONE = { data: [] as Row[], error: null };

/**
 * Name, phone, and (for contractor contacts) company name or alias. A
 * company match lists ALL of that company's contacts as one block, default
 * first, and never picks one: staff choose.
 */
export async function searchCustomers(rawTerm: string): Promise<CustomerHit[]> {
  await assertStaff();
  const mode = searchMode(rawTerm);
  if (!mode.name && !mode.digits) return [];
  const supabase = createClient();

  const [byName, byPhone, dir] = await Promise.all([
    mode.name
      ? supabase
          .from("customers")
          .select(CUSTOMER_COLUMNS)
          .ilike("full_name", nameLikePattern(mode.name))
          .order("full_name", { ascending: true })
          .limit(CANDIDATE_LIMIT)
      : Promise.resolve(NONE),
    mode.digits
      ? supabase.from("customers").select(CUSTOMER_COLUMNS).ilike("phone", phoneLikePattern(mode.digits)).limit(CANDIDATE_LIMIT)
      : Promise.resolve(NONE),
    supabase.from("contractor_companies").select(COMPANY_COLUMNS).order("name", { ascending: true }).limit(COMPANY_LIMIT),
  ]);
  if (byName.error) throw new CustomerSearchError(`name_${byName.error.code ?? "read"}`);
  if (byPhone.error) throw new CustomerSearchError(`phone_${byPhone.error.code ?? "read"}`);
  if (dir.error) throw new CustomerSearchError(`companies_${dir.error.code ?? "read"}`);

  const companies = (dir.data ?? []) as CompanyRow[];
  const companyById = new Map(companies.map((c) => [c.id, c]));
  const matched = mode.name ? matchCompanies(companies, mode.name) : [];

  let contacts: Row[] = [];
  if (matched.length) {
    const { data, error } = await supabase
      .from("customers")
      .select(CUSTOMER_COLUMNS)
      .in(
        "contractor_company_id",
        matched.map((m) => m.company.id),
      )
      .limit(CONTACTS_PER_SEARCH);
    if (error) throw new CustomerSearchError(`contacts_${error.code ?? "read"}`);
    contacts = (data ?? []) as Row[];
  }
  const groups = matched.map((m) => ({
    key: m.company.id,
    rows: orderContacts(contacts.filter((r) => r.contractor_company_id === m.company.id)),
  }));
  const aliasOf = new Map(matched.map((m) => [m.company.id, m.alias]));
  const hasDefault = (companyId: string) =>
    contacts.some((r) => r.contractor_company_id === companyId && r.contractor_role === "confirmed_default");

  const phoneHits = ((byPhone.data ?? []) as Row[]).filter((r) => phoneMatches(r.phone, mode.digits ?? ""));
  const nameHits = ((byName.data ?? []) as Row[]).filter((r) => textMatches(r.full_name, mode.name ?? ""));
  const top = rankWithGroups(phoneHits, groups, nameHits, rawTerm);
  if (top.length === 0) return [];

  const { data: counts, error: cErr } = await supabase
    .from("bookings")
    .select("customer_id")
    .in(
      "customer_id",
      top.map((t) => t.row.id),
    );
  if (cErr) throw new CustomerSearchError(`counts_${cErr.code ?? "read"}`);
  const n = new Map<string, number>();
  for (const b of (counts ?? []) as Array<{ customer_id: string }>) n.set(b.customer_id, (n.get(b.customer_id) ?? 0) + 1);

  return top.map(({ row: r, group }) => {
    const hit: CustomerHit = {
      id: r.id,
      name: r.full_name,
      phone: r.phone,
      company: r.company_name,
      bookings: n.get(r.id) ?? 0,
    };
    const co = r.contractor_company_id ? companyById.get(r.contractor_company_id) : undefined;
    if (co) hit.contractor = { companyId: co.id, company: co.name, role: r.contractor_role ?? null };
    if (group && co)
      hit.group = {
        companyId: co.id,
        company: co.name,
        size: group.size,
        hasDefault: hasDefault(co.id),
        alias: aliasOf.get(co.id) ?? null,
        first: group.first,
      };
    return hit;
  });
}

/** Everything the form needs after staff pick a customer. Never fills anything by itself. */
export async function pickCustomer(id: string): Promise<PickedCustomer | null> {
  await assertStaff();
  const supabase = createClient();
  const { data: c, error } = await supabase.from("customers").select(CUSTOMER_COLUMNS).eq("id", id).maybeSingle();
  if (error) throw new CustomerSearchError(`pick_${error.code ?? "read"}`);
  if (!c) return null;
  const row = c as Row;

  const [addr, count, consent, company] = await Promise.all([
    supabase
      .from("bookings")
      .select("delivery_address, delivery_date")
      .eq("customer_id", id)
      .order("delivery_date", { ascending: false })
      .limit(20),
    supabase.from("bookings").select("id", { count: "exact", head: true }).eq("customer_id", id),
    supabase
      .from("consent_records")
      .select("granted, source, recorded_at")
      .eq("customer_id", id)
      .order("recorded_at", { ascending: false })
      .limit(1),
    row.contractor_company_id
      ? supabase.from("contractor_companies").select("id, name, default_address, notes").eq("id", row.contractor_company_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);
  if (addr.error) throw new CustomerSearchError(`addresses_${addr.error.code ?? "read"}`);
  if (count.error) throw new CustomerSearchError(`count_${count.error.code ?? "read"}`);
  if (consent.error) throw new CustomerSearchError(`consent_${consent.error.code ?? "read"}`);
  if (company.error) throw new CustomerSearchError(`company_${company.error.code ?? "read"}`);

  const co = company.data as { name: string; default_address: string | null; notes: string[] | null } | null;
  const last = ((consent.data ?? []) as Array<{ granted: boolean; source: string; recorded_at: string }>)[0];
  const picked: PickedCustomer = {
    id: row.id,
    name: row.full_name,
    email: row.email,
    phone: row.phone,
    company: row.company_name,
    bookings: count.count ?? 0,
    addresses: addressesWithCompanyDefault(
      co?.default_address,
      ((addr.data ?? []) as Array<{ delivery_address: string }>).map((b) => b.delivery_address),
    ),
    consent: {
      onFile: row.sms_consent === true,
      last: last ? { granted: last.granted, source: last.source, recordedAt: last.recorded_at } : null,
    },
  };
  if (co) picked.contractor = { company: co.name, role: row.contractor_role ?? null, notes: co.notes ?? [] };
  return picked;
}

/**
 * Another customer already using this email (case-insensitive exact match),
 * other than the picked one. Returns the name only.
 */
export async function otherCustomerWithEmail(email: string, pickedId: string): Promise<string | null> {
  await assertStaff();
  const e = email.trim();
  if (!e) return null;
  const supabase = createClient();
  const { data, error } = await supabase
    .from("customers")
    .select("full_name")
    .ilike("email", escapeLike(e))
    .neq("id", pickedId)
    .order("created_at", { ascending: true })
    .limit(1);
  if (error) throw new CustomerSearchError(`email_${error.code ?? "read"}`);
  return ((data ?? []) as Array<{ full_name: string }>)[0]?.full_name ?? null;
}
