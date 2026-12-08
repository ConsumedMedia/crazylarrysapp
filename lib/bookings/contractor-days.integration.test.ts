/**
 * Contractor days (7) vs homeowner days (5) on a staff booking, against the
 * live database, inside ONE transaction that is always rolled back.
 *
 * staff_create_booking is called as role `authenticated` with the seed
 * owner's id in the JWT claims (the same path the staff form takes through
 * PostgREST), never as service_role or the superuser, so the is_staff()
 * guard and the grants are the real ones.
 *
 * Proves, for throwaway bookings far in the future:
 *  - a 7-day booking's pickup is delivery + 7, and it occupies the delivery
 *    day through day 7 inclusive. Day 7 is the buffer day (no same-day
 *    turnaround): nothing can be delivered on it; day 8 is free;
 *  - a 5-day booking is unchanged: pickup = delivery + 5, occupies day 0-5;
 *  - the price doesn't follow the days: both have the same subtotal/tax/total.
 *
 * Nothing can send an SMS or email: this calls the database only (sending
 * is app code, never a trigger), and the notifications_log count is checked
 * unchanged inside the transaction. Afterwards a confirming query finds no
 * row with the marker and the row counts are identical to before.
 *
 *   CL_RUN_DB_TESTS=1 npx vitest run lib/bookings/contractor-days.integration.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "pg";

const RUN = process.env.CL_RUN_DB_TESTS === "1";
const MARKER = `__contractor_days_test__${Date.now()}`;
const SIZE = "10yd";

type Counts = Record<string, number>;
type Booking = { id: string; delivery_date: string; pickup_date: string; subtotal: string; tax: string; total: string };

describe.skipIf(!RUN)("contractor days: 7-day vs 5-day staff bookings (rolled back)", () => {
  let c: Client;
  let before: Counts;
  let after: Counts;
  let leftovers: number;
  const r: {
    d7: string;
    d5: string;
    b7?: Booking;
    b5?: Booking;
    /** committed delta (after - before) per day, occupancy only (rentalDays 0) */
    occ7: Record<number, number>;
    occ5: Record<number, number>;
    /** delta for a NEW 5-day delivery on day k relative to the 7-day booking */
    newDelivery: Record<number, number>;
    notesDelta: number;
  } = { d7: "", d5: "", occ7: {}, occ5: {}, newDelivery: {}, notesDelta: NaN };

  const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows as T[];
  const counts = async () =>
    (
      await q<Counts>(
        `select (select count(*) from public.bookings)::int as bookings,
                (select count(*) from public.customers)::int as customers,
                (select count(*) from public.jobs)::int as jobs,
                (select count(*) from public.notifications_log)::int as notifications_log,
                (select count(*) from public.status_log)::int as status_log`,
      )
    )[0];

  /** committed per day for [from, from+span], with a given window length. */
  async function committed(from: string, span: number, rentalDays: number): Promise<number[]> {
    const rows = await q<{ committed: number }>(
      `select committed from public.size_availability($1::dumpster_size, $2::date, $2::date + $3::int, $4::int) order by day`,
      [SIZE, from, span, rentalDays],
    );
    return rows.map((x) => x.committed);
  }

  async function asStaff<T>(sub: string, fn: () => Promise<T>): Promise<T> {
    await c.query("set local role authenticated");
    await q(`select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`, [
      JSON.stringify({ sub, role: "authenticated", aud: "authenticated" }),
      sub,
    ]);
    try {
      return await fn();
    } finally {
      await c.query("reset role");
      await q(`select set_config('request.jwt.claims', '', true), set_config('request.jwt.claim.sub', '', true)`);
    }
  }

  const book = (date: string, days: number) =>
    q<{ id: string }>(
      `select public.staff_create_booking(
         p_size => $1::dumpster_size, p_delivery_date => $2::date,
         p_delivery_address => $3, p_contact_name => $4, p_rental_days => $5::int,
         p_contact_email => null, p_contact_phone => '6145550100', p_sms_consent => false) as id`,
      [SIZE, date, `1 ${MARKER} St, Columbus, OH 43004`, `Contractor Days ${MARKER}`, days],
    );

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
    const ownerEmail = process.env.CL_TEST_STAFF_EMAIL ?? process.env.SEED_OWNER_EMAIL;
    if (!ownerEmail) throw new Error("Need CL_TEST_STAFF_EMAIL or SEED_OWNER_EMAIL (a staff account) for the JWT sub.");
    c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await c.connect();
    before = await counts();
    await c.query("begin");
    try {
      const [{ sub }] = await q<{ sub: string }>(`select id::text as sub from auth.users where lower(email) = lower($1)`, [ownerEmail]);
      // Far out, 60 days apart, so the two throwaway bookings never meet.
      const [{ d7, d5 }] = await q<{ d7: string; d5: string }>(
        `select (public.yard_today() + 300)::text as d7, (public.yard_today() + 360)::text as d5`,
      );
      r.d7 = d7;
      r.d5 = d5;

      const occ7Before = await committed(addDays(d7, -2), 12, 0);
      const new7Before = await committed(addDays(d7, -7), 17, 5);
      const occ5Before = await committed(addDays(d5, -2), 10, 0);
      const notesBefore = (await counts()).notifications_log;

      const [{ id: id7 }] = await asStaff(sub, () => book(d7, 7));
      const [{ id: id5 }] = await asStaff(sub, () => book(d5, 5));
      const rows = await q<Booking>(
        `select id::text, delivery_date::text, pickup_date::text, subtotal::text, tax::text, total::text
         from public.bookings where id = any($1::uuid[])`,
        [[id7, id5]],
      );
      r.b7 = rows.find((x) => x.id === id7);
      r.b5 = rows.find((x) => x.id === id5);

      const occ7After = await committed(addDays(d7, -2), 12, 0);
      const new7After = await committed(addDays(d7, -7), 17, 5);
      const occ5After = await committed(addDays(d5, -2), 10, 0);
      occ7After.forEach((v, i) => (r.occ7[i - 2] = v - occ7Before[i]));
      new7After.forEach((v, i) => (r.newDelivery[i - 7] = v - new7Before[i]));
      occ5After.forEach((v, i) => (r.occ5[i - 2] = v - occ5Before[i]));
      r.notesDelta = (await counts()).notifications_log - notesBefore;
    } finally {
      await c.query("rollback");
    }
    after = await counts();
    leftovers = (
      await q<{ n: number }>(
        `select ((select count(*) from public.bookings where delivery_address like $1)
               + (select count(*) from public.customers where full_name like $1))::int as n`,
        [`%${MARKER}%`],
      )
    )[0].n;
  });

  afterAll(async () => {
    if (c) await c.end();
  });

  it("7 days: pickup = delivery + 7", () => {
    expect(r.b7).toBeDefined();
    expect(r.b7!.delivery_date).toBe(r.d7);
    expect(r.b7!.pickup_date).toBe(addDays(r.d7, 7));
  });

  it("7 days: occupies the delivery day through day 7 (the buffer day), not the day before or day 8", () => {
    expect(r.occ7).toEqual({ [-2]: 0, [-1]: 0, 0: 1, 1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 0, 9: 0, 10: 0 });
  });

  it("7 days: a new 5-day delivery clashes from day -5 through day 7 (no same-day turnaround); day -6 and day 8 are free", () => {
    const want: Record<number, number> = {};
    for (let k = -7; k <= 10; k++) want[k] = k >= -5 && k <= 7 ? 1 : 0;
    expect(r.newDelivery).toEqual(want);
  });

  it("5 days unchanged: pickup = delivery + 5, occupies day 0 through day 5", () => {
    expect(r.b5!.pickup_date).toBe(addDays(r.d5, 5));
    expect(r.occ5).toEqual({ [-2]: 0, [-1]: 0, 0: 1, 1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 0, 7: 0, 8: 0 });
  });

  it("the price doesn't follow the days: same subtotal, tax and total", () => {
    expect([r.b7!.subtotal, r.b7!.tax, r.b7!.total]).toEqual([r.b5!.subtotal, r.b5!.tax, r.b5!.total]);
  });

  it("nothing was queued or logged for sending inside the transaction", () => {
    expect(r.notesDelta).toBe(0);
  });

  it("rolled back: row counts identical, and the confirming query finds no marker row", () => {
    expect(after).toEqual(before);
    expect(leftovers).toBe(0);
  });
});

function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
