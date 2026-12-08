/**
 * Customer search for staff bookings: the pure parts (no I/O), shared by the
 * server library, the form and the tests.
 *
 * Phones are stored in several formats (614-555-0142, 6145550142,
 * +1 (614) 555-0142), so matching is on digits: a full number compares the
 * last 10 digits; a partial one must appear as a run of digits.
 */

export const SEARCH_LIMIT = 8;
/** Rows fetched per query before the exact digit filter and ranking. */
export const CANDIDATE_LIMIT = 50;
export const MIN_NAME_CHARS = 2;
export const MIN_PHONE_DIGITS = 3;
export const MAX_TERM_LENGTH = 100;

/** customers.contractor_role (migration 20261207000000). NULL = no preference: staff pick per job. */
export type ContractorRole = "confirmed_default" | "backup_only" | "confirm_before_use";

export const ROLE_LABEL: Record<ContractorRole, string> = {
  confirmed_default: "Default",
  backup_only: "Backup only",
  confirm_before_use: "Confirm before use",
};
const ROLE_RANK: Record<string, number> = { confirmed_default: 0, backup_only: 1, confirm_before_use: 2 };
export const roleRank = (r: ContractorRole | null | undefined): number => (r ? ROLE_RANK[r] ?? 3 : 3);

export interface ContractorTag {
  companyId: string;
  company: string;
  role: ContractorRole | null;
}

/** Set on every hit that came from a company (name or alias) match; the whole company is always listed. */
export interface CompanyGroupTag {
  companyId: string;
  company: string;
  /** How many of the company's contacts are listed (all of them). */
  size: number;
  hasDefault: boolean;
  /** The alias that matched, when the company's own name didn't. */
  alias: string | null;
  /** First row of its group: the header goes above it. */
  first: boolean;
}

export interface CustomerHit {
  id: string;
  name: string;
  phone: string | null;
  company: string | null;
  bookings: number;
  /** Only on contractor contacts; absent for everyone else. */
  contractor?: ContractorTag;
  group?: CompanyGroupTag;
}

export interface AddressOption {
  /** As stored on the booking (or the company's default address). */
  label: string;
  /** null = can't be split into street/city/state/ZIP: shown greyed, "type it". */
  parts: { street: string; city: string; state: string; zip: string } | null;
  /** The contractor company's default address; always offered first. Absent otherwise. */
  companyDefault?: true;
}

export interface PickedCustomer {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  company: string | null;
  bookings: number;
  addresses: AddressOption[];
  consent: {
    /** customers.sms_consent: the answer the next booking would keep or change. */
    onFile: boolean;
    /** Latest consent_records row, if any. */
    last: { granted: boolean; source: string; recordedAt: string } | null;
  };
  /** Only for contractor contacts: staff-only details shown in the picked banner. */
  contractor?: { company: string; role: ContractorRole | null; notes: string[] };
}

/** A contractor_companies row as the search reads it. */
export interface CompanyRow {
  id: string;
  name: string;
  aliases: string[];
}

export const digitsOf = (s: string | null | undefined): string => String(s ?? "").replace(/\D/g, "");
export const last10 = (s: string | null | undefined): string => digitsOf(s).slice(-10);

/** Letters left after removing digits and phone punctuation. */
const nameCharsOf = (term: string) => term.replace(/[\d\s()+\-.]/g, "");

/** Which searches a term triggers. */
export function searchMode(raw: string): { name: string | null; digits: string | null } {
  const term = raw.trim().slice(0, MAX_TERM_LENGTH);
  const d = digitsOf(term);
  return {
    name: nameCharsOf(term).length >= MIN_NAME_CHARS ? term : null,
    digits: d.length >= MIN_PHONE_DIGITS ? d : null,
  };
}

/** Escape LIKE wildcards so a typed % or _ matches itself. */
export const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/** Straight and curly apostrophes (and look-alikes) are the same letter to search. */
const APOSTROPHES = /['\u2018\u2019\u02BC\u0060\u00B4]/g;

/** Lower case, one kind of apostrophe, single spaces: how search compares text. */
export const foldForMatch = (s: string | null | undefined): string =>
  String(s ?? "")
    .replace(APOSTROPHES, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/**
 * ILIKE prefilter for a name: wildcards escaped, and any apostrophe becomes
 * `_` (one character) so a straight one finds a curly one and back. The exact
 * rule is applied afterwards with foldForMatch.
 */
export const nameLikePattern = (term: string): string => `%${escapeLike(term.trim()).replace(APOSTROPHES, "_")}%`;

/** Does `text` contain `term`, ignoring case, spacing and apostrophe style? */
export const textMatches = (text: string | null | undefined, term: string): boolean => {
  const t = foldForMatch(term);
  return !!t && foldForMatch(text).includes(t);
};

/**
 * Companies whose name or an alias contains the term. Name matches before
 * alias matches, names starting with the term first, then A-Z. `alias` is set
 * only when the name itself didn't match.
 */
export function matchCompanies(companies: CompanyRow[], term: string): Array<{ company: CompanyRow; alias: string | null }> {
  const t = foldForMatch(term);
  if (!t) return [];
  const out: Array<{ company: CompanyRow; alias: string | null; rank: number }> = [];
  for (const c of companies) {
    const n = foldForMatch(c.name);
    if (n.includes(t)) {
      out.push({ company: c, alias: null, rank: n.startsWith(t) ? 0 : 1 });
      continue;
    }
    const a = (c.aliases ?? []).find((x) => foldForMatch(x).includes(t));
    if (a !== undefined) out.push({ company: c, alias: a, rank: foldForMatch(a).startsWith(t) ? 2 : 3 });
  }
  return out
    .sort((x, y) => x.rank - y.rank || x.company.name.localeCompare(y.company.name))
    .map(({ company, alias }) => ({ company, alias }));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * PostgREST .or() filter for the /customers list: the term in name, email,
 * phone or company_name, or the contact belongs to one of `companyIds` (the
 * companies whose name or alias matched). "," and "()" are .or() syntax, so
 * they become spaces; % and _ typed are literal; an apostrophe matches any
 * one character (so straight finds curly and back).
 */
export function customerListFilter(term: string, companyIds: string[]): string {
  const esc = term
    .trim()
    .replace(/[,()]/g, " ")
    .replace(/[%_]/g, (c) => `\\${c}`)
    .replace(APOSTROPHES, "_");
  const parts = [`full_name.ilike.%${esc}%`, `email.ilike.%${esc}%`, `phone.ilike.%${esc}%`, `company_name.ilike.%${esc}%`];
  const ids = companyIds.filter((id) => UUID_RE.test(id));
  if (ids.length) parts.push(`contractor_company_id.in.(${ids.join(",")})`);
  return parts.join(",");
}

/** A company's contacts in pick order: default, backup only, confirm before use, everyone else; then A-Z. */
export function orderContacts<T extends { full_name: string; contractor_role: ContractorRole | null }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => roleRank(a.contractor_role) - roleRank(b.contractor_role) || a.full_name.localeCompare(b.full_name));
}

/** Header above a company group in the results. Several contacts and no default: staff must choose. */
export function groupHeader(g: Pick<CompanyGroupTag, "company" | "size" | "hasDefault" | "alias">): string {
  const parts = [g.company + (g.alias ? ` (matched “${g.alias}”)` : "")];
  if (g.size > 1) parts.push(`${g.size} contacts`);
  if (g.size > 1 && !g.hasDefault) parts.push("no default — pick the one for this job");
  return parts.join(" · ");
}

/**
 * Company default address first (marked), then up to `n` distinct booking
 * addresses newest first, skipping the company's own. Nothing is ever filled
 * from here: staff click one.
 */
export function addressesWithCompanyDefault(companyDefault: string | null | undefined, newestFirst: string[], n = 3): AddressOption[] {
  const key = (a: string) => a.trim().toLowerCase().replace(/\s+/g, " ");
  const d = companyDefault?.trim();
  if (!d) return distinctAddresses(newestFirst, n);
  const rest = distinctAddresses(newestFirst.filter((a) => key(a) !== key(d)), n);
  return [{ label: d, parts: parseAddress(d), companyDefault: true }, ...rest];
}

/**
 * ILIKE pattern for a phone prefilter: the typed digits (last 10) in order with
 * anything between them, so every stored format matches. The exact rule is
 * applied afterwards by phoneMatches.
 */
export const phoneLikePattern = (typedDigits: string): string =>
  `%${typedDigits.slice(-10).split("").join("%")}%`;

/** Exact rule: 10+ typed digits compare the last 10; fewer must appear as a run. */
export function phoneMatches(stored: string | null, typedDigits: string): boolean {
  if (!stored || !typedDigits) return false;
  return typedDigits.length >= 10 ? last10(stored) === typedDigits.slice(-10) : digitsOf(stored).includes(typedDigits);
}

const ADDRESS = /^(.+), ([^,]+), ([A-Z]{2}) (\d{5}(?:-\d{4})?)$/;

/** Split "street, city, ST 12345" (how normalizeBookingInput builds it) back into parts. */
export function parseAddress(stored: string): AddressOption["parts"] {
  const m = stored.trim().match(ADDRESS);
  return m ? { street: m[1], city: m[2], state: m[3], zip: m[4] } : null;
}

/** Newest-first booking addresses -> up to `n` distinct options. */
export function distinctAddresses(newestFirst: string[], n = 3): AddressOption[] {
  const seen = new Set<string>();
  const out: AddressOption[] = [];
  for (const a of newestFirst) {
    const key = a.trim().toLowerCase().replace(/\s+/g, " ");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ label: a.trim(), parts: parseAddress(a) });
    if (out.length === n) break;
  }
  return out;
}

/** Phone hits first, then name hits; names starting with the term before the rest; deduped; at most 8. */
export function rankHits<T extends { id: string; full_name: string }>(phoneHits: T[], nameHits: T[], term: string): T[] {
  const t = term.trim().toLowerCase();
  const byName = [...nameHits].sort((a, b) => {
    const pa = a.full_name.toLowerCase().startsWith(t) ? 0 : 1;
    const pb = b.full_name.toLowerCase().startsWith(t) ? 0 : 1;
    return pa - pb || a.full_name.localeCompare(b.full_name);
  });
  const seen = new Set<string>();
  const out: T[] = [];
  for (const r of [...phoneHits, ...byName]) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
    if (out.length === SEARCH_LIMIT) break;
  }
  return out;
}

/**
 * Order with company groups: each matched company's contacts as one block
 * (a term naming a company, like "614 Ext", is a company search even though
 * its digits also run the phone search), then phone hits, then name hits;
 * each customer once (a contact inside a listed company shows in its block).
 * A company's block is never cut: it goes in whole when it fits within
 * SEARCH_LIMIT rows, and the first block always goes in whole even if it
 * alone is larger. A block that doesn't fit is left out entirely (staff type
 * more). Phone and name hits stop at SEARCH_LIMIT. With no company matched
 * this is exactly rankHits.
 */
export function rankWithGroups<T extends { id: string; full_name: string }>(
  phoneHits: T[],
  groups: Array<{ key: string; rows: T[] }>,
  nameHits: T[],
  term: string,
): Array<{ row: T; group: { key: string; size: number; first: boolean } | null }> {
  const out: Array<{ row: T; group: { key: string; size: number; first: boolean } | null }> = [];
  const placed = new Set<string>();
  const kept = groups.filter((g) => g.rows.length > 0);
  const loose = (r: T) => !placed.has(r.id);

  let anyGroup = false;
  for (const g of kept) {
    const rows = g.rows;
    if (anyGroup && out.length + rows.length > SEARCH_LIMIT) continue;
    anyGroup = true;
    rows.forEach((r, i) => {
      placed.add(r.id);
      out.push({ row: r, group: { key: g.key, size: rows.length, first: i === 0 } });
    });
  }
  for (const r of phoneHits) {
    if (out.length >= SEARCH_LIMIT) break;
    if (!loose(r)) continue;
    placed.add(r.id);
    out.push({ row: r, group: null });
  }
  const loneNames = rankHits([], nameHits.filter(loose), term);
  for (const r of loneNames) {
    if (out.length >= SEARCH_LIMIT) break;
    placed.add(r.id);
    out.push({ row: r, group: null });
  }
  return out;
}

/** Last 4 digits only, for warnings ("…0142"). */
export const phoneTail = (s: string | null | undefined): string => {
  const d = digitsOf(s);
  return d ? `…${d.slice(-4)}` : "none";
};
