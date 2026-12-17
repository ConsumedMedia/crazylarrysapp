/**
 * Unit test — no network, no database. fetch is stubbed; the service client
 * is a fake that serves one booking and captures notifications_log rows.
 * "Booking moved": the dates come from the saved move, nothing is sent when
 * the booking no longer carries them, and the usual channel rules hold
 * (SMS only with consent, STOP list, test redirect).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SavedMove } from "./notify";

const inserted: Record<string, unknown>[] = [];
const rpcCalls: string[] = [];
let customer: Record<string, unknown>;
let booking: Record<string, unknown> | null;
let blocked: string | null;

const MOVE: SavedMove = {
  bookingId: "00000000-0000-0000-0000-0000000000b2",
  oldDeliveryDate: "2026-12-14",
  oldPickupDate: "2026-12-21",
  newDeliveryDate: "2026-12-17",
  newPickupDate: "2026-12-24",
};

vi.mock("@/lib/supabase/service", () => ({
  createServiceClient: () => ({
    rpc: async (name: string) => {
      rpcCalls.push(name);
      return name === "sms_block_status" ? { data: blocked, error: null } : { data: null, error: { code: "unexpected_rpc", message: name } };
    },
    from: (table: string) => {
      if (table === "notifications_log") {
        return {
          insert: async (row: Record<string, unknown>) => {
            inserted.push(row);
            return { error: null };
          },
        };
      }
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => ({ data: booking === null ? null : { ...booking, customers: customer }, error: null }),
      };
      return chain;
    },
  }),
}));

const ENV = [
  "CL_NOTIFICATIONS_ENABLED",
  "CL_NOTIFICATIONS_TEST_TO",
  "CL_NOTIFICATIONS_TEST_PHONE",
  "CL_NOTIFICATIONS_TEST_EMAIL",
  "QUO_API_KEY",
  "QUO_FROM_NUMBER",
  "RESEND_API_KEY",
  "RESEND_FROM",
  "CL_YARD_PHONE",
] as const;
const saved: Record<string, string | undefined> = {};
const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
  void _init;
  return new Response(JSON.stringify(String(url).includes("quo") ? { data: { id: "q1" } } : { id: "r1" }), { status: 202 });
});

beforeEach(() => {
  inserted.length = 0;
  rpcCalls.length = 0;
  fetchMock.mockClear();
  for (const k of ENV) saved[k] = process.env[k];
  process.env.CL_NOTIFICATIONS_ENABLED = "1";
  for (const k of ["CL_NOTIFICATIONS_TEST_TO", "CL_NOTIFICATIONS_TEST_PHONE", "CL_NOTIFICATIONS_TEST_EMAIL"]) delete process.env[k];
  process.env.QUO_API_KEY = "k";
  process.env.QUO_FROM_NUMBER = "+13805550000";
  process.env.RESEND_API_KEY = "k";
  process.env.RESEND_FROM = "T <noreply@crazylarrys.test>";
  customer = { full_name: "Pat <b>Smith</b>", email: "pat@crazylarrys.test", phone: "614-555-0200", sms_consent: true };
  booking = {
    id: MOVE.bookingId,
    size_requested: "20yd",
    delivery_date: MOVE.newDeliveryDate,
    pickup_date: MOVE.newPickupDate,
    delivery_address: "1 Test St, Columbus, OH 43004",
    placement_notes: null,
    total: 401.05,
    payment_status: "paid",
  };
  blocked = null;
  vi.stubGlobal("fetch", fetchMock);
  // The yard day is 2026-12-10 unless a test says otherwise (only Date is faked).
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-10T15:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const bodies = () => fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) }));
const emailBody = () => bodies().find((b) => !b.url.includes("quo"))!.body as { to: string | string[]; subject: string; text: string; html: string };
const smsBody = () => bodies().find((b) => b.url.includes("quo"))!.body as Record<string, unknown>;

describe("notifyBookingMoved", () => {
  it("sends email and SMS with the new and the old dates; logs both as booking_moved", async () => {
    const { notifyBookingMoved } = await import("./notify");
    const r = await notifyBookingMoved(MOVE);
    expect(r).toEqual({
      sent: true,
      outcomes: expect.arrayContaining([
        { channel: "email", status: "sent", category: null, redirected: false },
        { channel: "sms", status: "sent", category: null, redirected: false },
      ]),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const email = emailBody();
    expect(email.subject).toBe("Your dumpster delivery has moved — Thu, Dec 17");
    expect(email.text).toContain("New delivery: Thu, Dec 17");
    expect(email.text).toContain("New pickup:   Thu, Dec 24");
    expect(email.text).toContain("Previously: delivery Mon, Dec 14, pickup Mon, Dec 21.");
    expect(JSON.stringify(smsBody())).toContain("New delivery Thu, Dec 17, pickup Thu, Dec 24 (was Mon, Dec 14 and Mon, Dec 21)");
    expect(inserted.map((r) => [r.type, r.channel, r.delivery_status])).toEqual(
      expect.arrayContaining([
        ["booking_moved", "email", "sent"],
        ["booking_moved", "sms", "sent"],
      ]),
    );
    expect(inserted).toHaveLength(2);
  });

  it("a move onto the yard's today says (today) next to the new delivery date, nowhere else", async () => {
    vi.setSystemTime(new Date("2026-12-17T15:00:00Z")); // 10 AM in the yard
    const { notifyBookingMoved } = await import("./notify");
    await notifyBookingMoved(MOVE);
    const email = emailBody();
    expect(email.subject).toBe("Your dumpster delivery has moved — Thu, Dec 17 (today)");
    expect(email.text).toContain("New delivery: Thu, Dec 17 (today)");
    expect(email.text).toContain("New pickup:   Thu, Dec 24\n");
    expect(email.text).toContain("Previously: delivery Mon, Dec 14, pickup Mon, Dec 21.");
    expect(email.html).toContain("Thu, Dec 17 (today)");
    expect(JSON.stringify(smsBody())).toContain("New delivery Thu, Dec 17 (today), pickup Thu, Dec 24 (was Mon, Dec 14 and Mon, Dec 21)");
    // subject, text, HTML and SMS: once each
    expect(JSON.stringify(bodies()).match(/\(today\)/g)).toHaveLength(4);
  });

  it("(today) follows the yard's day, not UTC: 9 PM on Dec 17 in the yard is Dec 18 in UTC", async () => {
    vi.setSystemTime(new Date("2026-12-18T02:00:00Z"));
    const { notifyBookingMoved } = await import("./notify");
    await notifyBookingMoved(MOVE);
    expect(emailBody().subject).toBe("Your dumpster delivery has moved — Thu, Dec 17 (today)");
  });

  it("the evening before in the yard (already Dec 17 in UTC): no (today)", async () => {
    vi.setSystemTime(new Date("2026-12-17T04:30:00Z")); // 11:30 PM Dec 16 in the yard
    const { notifyBookingMoved } = await import("./notify");
    await notifyBookingMoved(MOVE);
    expect(JSON.stringify(bodies())).not.toContain("(today)");
  });

  it("says nothing about price or payment", async () => {
    const { notifyBookingMoved } = await import("./notify");
    await notifyBookingMoved(MOVE);
    const all = JSON.stringify(bodies());
    expect(all).not.toMatch(/\$\d|paid|refund|price|invoice/i);
  });

  it("escapes the customer's name in the HTML email", async () => {
    const { notifyBookingMoved } = await import("./notify");
    await notifyBookingMoved(MOVE);
    expect(emailBody().html).toContain("Pat &lt;b&gt;Smith&lt;/b&gt;");
    expect(emailBody().html).not.toContain("<b>Smith</b>");
  });

  it("no SMS consent: email sent, SMS logged as skipped no_consent, never sent", async () => {
    customer = { ...customer, sms_consent: false };
    const { notifyBookingMoved } = await import("./notify");
    const r = await notifyBookingMoved(MOVE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bodies()[0].url).not.toContain("quo");
    expect(inserted.find((x) => x.channel === "sms")).toMatchObject({ delivery_status: "skipped", failure_category: "no_consent", type: "booking_moved" });
    expect(r.sent && r.outcomes.find((o) => o.channel === "sms")).toMatchObject({ status: "skipped", category: "no_consent" });
  });

  it("the number replied STOP: SMS skipped as opted_out after checking the list", async () => {
    blocked = "opted_out";
    const { notifyBookingMoved } = await import("./notify");
    await notifyBookingMoved(MOVE);
    expect(rpcCalls).toContain("sms_block_status");
    expect(bodies().some((b) => b.url.includes("quo"))).toBe(false);
    expect(inserted.find((x) => x.channel === "sms")).toMatchObject({ delivery_status: "skipped", failure_category: "opted_out" });
  });

  it("no email on file: email logged as recipient_missing; SMS still goes", async () => {
    customer = { ...customer, email: null };
    const { notifyBookingMoved } = await import("./notify");
    await notifyBookingMoved(MOVE);
    expect(inserted.find((x) => x.channel === "email")).toMatchObject({ delivery_status: "failed", failure_category: "recipient_missing" });
    expect(bodies().map((b) => b.url.includes("quo"))).toEqual([true]);
  });

  it("test mode: both channels go only to the test targets, never the customer", async () => {
    process.env.CL_NOTIFICATIONS_TEST_PHONE = "6145559999";
    process.env.CL_NOTIFICATIONS_TEST_EMAIL = "tester@crazylarrys.test";
    const { notifyBookingMoved } = await import("./notify");
    const r = await notifyBookingMoved(MOVE);
    const all = JSON.stringify(bodies());
    expect(all).not.toContain("pat@crazylarrys.test");
    expect(all).not.toContain("6145550200");
    expect(all).toContain("tester@crazylarrys.test");
    expect(r.sent && r.outcomes.every((o) => o.redirected)).toBe(true);
    expect(inserted.find((x) => x.channel === "email")).toMatchObject({ recipient: "tester@crazylarrys.test", original_recipient: "pat@crazylarrys.test", redirected_via: "CL_NOTIFICATIONS_TEST_EMAIL" });
  });

  it("the booking no longer has the moved dates: nothing sent, nothing logged", async () => {
    booking = { ...booking, delivery_date: "2026-12-18", pickup_date: "2026-12-25" };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { notifyBookingMoved } = await import("./notify");
    expect(await notifyBookingMoved(MOVE)).toEqual({ sent: false, reason: "booking_changed" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(0);
  });

  it("same delivery but a different pickup: also not sent", async () => {
    booking = { ...booking, pickup_date: "2026-12-22" };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { notifyBookingMoved } = await import("./notify");
    expect(await notifyBookingMoved(MOVE)).toEqual({ sent: false, reason: "booking_changed" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("booking gone: not_found, nothing sent", async () => {
    booking = null;
    const { notifyBookingMoved } = await import("./notify");
    expect(await notifyBookingMoved(MOVE)).toEqual({ sent: false, reason: "not_found" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never throws: a broken send layer comes back as error", async () => {
    customer = null as unknown as Record<string, unknown>;
    booking = { ...booking, delivery_address: undefined as unknown as string };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { notifyBookingMoved } = await import("./notify");
    const r = await notifyBookingMoved(MOVE);
    expect(r.sent === false ? r.reason : "sent").toBe("error");
  });
});
