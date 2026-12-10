/**
 * Moving a booking end to end, against the live database, inside ONE
 * transaction that is always rolled back.
 *
 * A throwaway staff booking far in the future is created and moved by
 * staff_create_booking / staff_move_booking, called as role `authenticated`
 * with the seed owner's id in the JWT claims (the path the staff page takes
 * through PostgREST), never as service_role or the superuser. Then the real
 * notifyBookingMoved runs on the saved move, with the service client pointed
 * at the same transaction, so its booking read and its notifications_log
 * rows (type booking_moved) are real and are rolled back too.
 *
 * NOTHING CAN BE SENT, three ways over:
 *  - fetch is replaced by a recorder before anything runs and is never the
 *    real one while this file runs; the recorder never touches the network;
 *  - the provider keys are replaced by fake ones for this file (restored
 *    after), so even a real request would be refused by the providers;
 *  - the throwaway customer has only a .test email (a reserved TLD that
 *    cannot be delivered), a reserved 614-555-01xx phone the send layer
 *    refuses, and no text consent.
 * There is no "live" switch: this test never sends.
 *
 * Afterwards the row counts are identical to before and no row carries the
 * marker.
 *
 *   CL_RUN_DB_TESTS=1 npx vitest run lib/bookings/move.integration.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { Client } from "pg";
import { parseMoveResult, type MoveResult } from "./move-shared";
import type { BookingMovedNotice } from "@/lib/notifications/notify";

const RUN = process.env.CL_RUN_DB_TESTS === "1";
const MARKER = `__booking_move_test__${Date.now()}`;
const SIZE = "10yd";
const EMAIL = `move-${Date.now()}@crazylarrys.test`;

// --- the send layer can't reach anything ---------------------------------
const sent: Array<{ url: string; auth: string | null; body: string }> = [];
const recorder = vi.fn(async (url: string | URL, init?: RequestInit) => {
  const h = new Headers(init?.headers);
  sent.push({ url: String(url), auth: h.get("authorization"), body: String(init?.body ?? "") });
  return new Response(JSON.stringify(String(url).includes("quo") ? { data: { id: "fake" } } : { id: "fake" }), { status: 202 });
});
const ENV_KEYS = [
  "CL_NOTIFICATIONS_ENABLED",
  "CL_NOTIFICATIONS_TEST_TO",
  "CL_NOTIFICATIONS_TEST_PHONE",
  "CL_NOTIFICATIONS_TEST_EMAIL",
  "RESEND_API_KEY",
  "RESEND_FROM",
  "QUO_API_KEY",
  "QUO_FROM_NUMBER",
] as const;
const savedEnv: Record<string, string | undefined> = {};

// --- the service client, inside this test's transaction ------------------
let c: Client;
vi.mock("@/lib/supabase/service", () => ({
  createServiceClient: () => ({
    from(table: string) {
      if (table === "bookings") {
        let id: unknown;
        const chain = {
          select: () => chain,
          eq: (_col: string, v: unknown) => ((id = v), chain),
          maybeSingle: async () => {
            const r = await c.query(
              `select b.id, b.size_requested::text as size_requested, b.delivery_date::text as delivery_date,
                      b.pickup_date::text as pickup_date, b.delivery_address, b.placement_notes, b.total,
                      b.payment_status::text as payment_status,
                      json_build_object('full_name', cu.full_name, 'email', cu.email, 'phone', cu.phone,
                                        'sms_consent', cu.sms_consent) as customers
                 from public.bookings b left join public.customers cu on cu.id = b.customer_id
                where b.id = $1`,
              [id],
            );
            return { data: r.rows[0] ?? null, error: null };
          },
        };
        return chain;
      }
      if (table === "notifications_log") {
        return {
          insert: async (row: Record<string, unknown>) => {
            const cols = Object.keys(row).map((k) => `"${k.replace(/"/g, "")}"`).join(", ");
            try {
              await c.query(
                `insert into public.notifications_log (${cols})
                 select ${cols} from jsonb_populate_record(null::public.notifications_log, $1::jsonb)`,
                [JSON.stringify(row)],
              );
              return { error: null };
            } catch (e) {
              return { error: { code: (e as { code?: string }).code ?? null, message: (e as Error).message } };
            }
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name !== "sms_block_status") throw new Error(`unexpected rpc ${name}`);
      const r = await c.query(`select public.sms_block_status($1) as v`, [args.p_phone]);
      return { data: r.rows[0].v, error: null };
    },
  }),
}));

type Counts = Record<string, number>;

describe.skipIf(!RUN)("moving a booking: database move + customer message (rolled back, nothing sent)", () => {
  let before: Counts;
  let after: Counts;
  let leftovers: number;
  const r: {
    d0: string;
    d1: string;
    created?: { delivery_date: string; pickup_date: string };
    move?: MoveResult;
    replay?: MoveResult;
    moved?: { delivery_date: string; pickup_date: string; job_date: string; job_status: string; driver_id: string | null };
    moveRows?: number;
    notice?: BookingMovedNotice;
    logRows?: Array<{ type: string; channel: string; delivery_status: string; failure_category: string | null; body: string | null }>;
    fetchWasStub?: boolean;
  } = { d0: "", d1: "" };

  const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows as T[];
  const counts = async () =>
    (
      await q<Counts>(
        `select (select count(*) from public.bookings)::int as bookings,
                (select count(*) from public.customers)::int as customers,
                (select count(*) from public.jobs)::int as jobs,
                (select count(*) from public.booking_moves)::int as booking_moves,
                (select count(*) from public.notifications_log)::int as notifications_log,
                (select count(*) from public.status_log)::int as status_log`,
      )
    )[0];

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

  beforeAll(async () => {
    // Before anything else: no real fetch, no real keys, no redirect targets.
    vi.stubGlobal("fetch", recorder);
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    for (const k of ["CL_NOTIFICATIONS_TEST_TO", "CL_NOTIFICATIONS_TEST_PHONE", "CL_NOTIFICATIONS_TEST_EMAIL"]) delete process.env[k];
    process.env.CL_NOTIFICATIONS_ENABLED = "1";
    process.env.RESEND_API_KEY = "not-a-real-key";
    process.env.RESEND_FROM = "Move Test <noreply@crazylarrys.test>";
    process.env.QUO_API_KEY = "not-a-real-key";
    process.env.QUO_FROM_NUMBER = "+16145550199";

    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
    const ownerEmail = process.env.CL_TEST_STAFF_EMAIL ?? process.env.SEED_OWNER_EMAIL;
    if (!ownerEmail) throw new Error("Need CL_TEST_STAFF_EMAIL or SEED_OWNER_EMAIL (a staff account) for the JWT sub.");
    c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await c.connect();
    before = await counts();
    await c.query("begin");
    try {
      const [{ sub }] = await q<{ sub: string }>(`select id::text as sub from auth.users where lower(email) = lower($1)`, [ownerEmail]);
      const [{ d0, d1 }] = await q<{ d0: string; d1: string }>(
        `select (public.yard_today() + 150)::text as d0, (public.yard_today() + 153)::text as d1`,
      );
      r.d0 = d0;
      r.d1 = d1;

      const [{ id }] = await asStaff(sub, () =>
        q<{ id: string }>(
          `select public.staff_create_booking(
             p_size => $1::dumpster_size, p_delivery_date => $2::date,
             p_delivery_address => $3, p_contact_name => $4, p_rental_days => 7,
             p_contact_email => $5, p_contact_phone => '6145550100', p_sms_consent => false) as id`,
          [SIZE, d0, `1 ${MARKER} St, Columbus, OH 43004`, `Move Test ${MARKER}`, EMAIL],
        ),
      );
      [r.created] = await q<{ delivery_date: string; pickup_date: string }>(
        `select delivery_date::text, pickup_date::text from public.bookings where id = $1`,
        [id],
      );

      const [{ key }] = await q<{ key: string }>(`select gen_random_uuid()::text as key`);
      const call = () =>
        asStaff(sub, () =>
          q<{ r: unknown }>(
            `select public.staff_move_booking($1::uuid, $2::date, $3::date, $4, true, $5::uuid) as r`,
            [id, d1, d0, `Integration test ${MARKER}`, key],
          ),
        );
      r.move = parseMoveResult((await call())[0].r);
      r.replay = parseMoveResult((await call())[0].r);

      [r.moved] = await q<NonNullable<typeof r.moved>>(
        `select b.delivery_date::text, b.pickup_date::text, j.scheduled_date::text as job_date, j.status::text as job_status, j.driver_id
           from public.bookings b join public.jobs j on j.booking_id = b.id and j.type = 'delivery'
          where b.id = $1`,
        [id],
      );
      r.moveRows = (await q<{ n: number }>(`select count(*)::int as n from public.booking_moves where booking_id = $1`, [id]))[0].n;

      // The real message code, on the saved move.
      r.fetchWasStub = globalThis.fetch === (recorder as unknown as typeof fetch);
      const { notifyBookingMoved } = await import("@/lib/notifications/notify");
      r.notice = await notifyBookingMoved(r.move);
      r.logRows = await q(
        `select type::text, channel::text, delivery_status::text, failure_category, body
           from public.notifications_log where booking_id = $1 order by channel`,
        [id],
      );
    } finally {
      await c.query("rollback");
    }
    after = await counts();
    leftovers = (
      await q<{ n: number }>(
        `select ((select count(*) from public.bookings where delivery_address like $1)
               + (select count(*) from public.customers where email = $2))::int as n`,
        [`%${MARKER}%`, EMAIL],
      )
    )[0].n;
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    await c?.end();
  });

  it("created as a 7-day staff booking", () => {
    expect(r.created).toEqual({ delivery_date: r.d0, pickup_date: addDays(r.d0, 7) });
  });

  it("moved: delivery and its job on the new date, pickup moved with it, job unassigned", () => {
    expect(r.move).toMatchObject({
      replayed: false,
      oldDeliveryDate: r.d0,
      oldPickupDate: addDays(r.d0, 7),
      newDeliveryDate: r.d1,
      newPickupDate: addDays(r.d1, 7),
      rentalDays: 7,
      notifyCustomer: true,
      clearedDriverId: null,
      livePayLink: false,
    });
    expect(r.moved).toEqual({ delivery_date: r.d1, pickup_date: addDays(r.d1, 7), job_date: r.d1, job_status: "unassigned", driver_id: null });
  });

  it("the same request again returns the first move and adds no row", () => {
    expect(r.replay).toMatchObject({ replayed: true, moveId: r.move!.moveId, newDeliveryDate: r.d1 });
    expect(r.moveRows).toBe(1);
  });

  it("the message used the saved move: logged as booking_moved with the new dates; text skipped (no consent)", () => {
    expect(r.notice).toMatchObject({ sent: true });
    const email = r.logRows!.find((x) => x.channel === "email")!;
    const sms = r.logRows!.find((x) => x.channel === "sms")!;
    expect(email).toMatchObject({ type: "booking_moved", delivery_status: "sent" });
    expect(sms).toMatchObject({ type: "booking_moved", delivery_status: "skipped", failure_category: "no_consent" });
    expect(r.logRows).toHaveLength(2);
  });

  it("nothing left the machine: the only request went to the recorder, with a fake key, to a .test address", () => {
    expect(r.fetchWasStub).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].auth).toBe("Bearer not-a-real-key");
    expect(sent[0].body).toContain(EMAIL);
    expect(EMAIL.endsWith(".test")).toBe(true);
    expect(sent.some((s) => s.url.includes("quo"))).toBe(false);
  });

  it("rolled back: row counts unchanged, no row with the marker", () => {
    expect(after).toEqual(before);
    expect(leftovers).toBe(0);
  });
});

function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
