/**
 * Unit test for runReminders — no network, no database. The service client
 * is a fake with a small notifications_log; the real alreadyNotified reads
 * it. A reminder already sent today (yard day) is not sent again; one sent
 * yesterday — for a booking's old date, before it was moved — does not hold
 * back tomorrow's.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

let deliveries: Array<{ id: string }>;
let pickups: Array<{ id: string }>;
let log: Array<{ booking_id: string; type: string; created_at: string }>;
const logQueries: Array<Record<string, unknown>> = [];

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/service", () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      const f: Record<string, unknown> = {};
      const chain = {
        select: () => chain,
        eq: (c: string, v: unknown) => ((f[c] = v), chain),
        in: (c: string, v: unknown) => ((f[c] = v), chain),
        gte: (c: string, v: unknown) => ((f[`${c}>=`] = v), chain),
        then: (res: (v: unknown) => unknown) => {
          if (table === "notifications_log") {
            logQueries.push({ ...f });
            const count = log.filter((r) => r.booking_id === f.booking_id && r.type === f.type && r.created_at >= String(f["created_at>="])).length;
            return res({ count, error: null });
          }
          return res({ data: f.delivery_date ? deliveries : pickups, error: null });
        },
      };
      return chain;
    },
  }),
}));
const notifyDeliveryReminder = vi.fn(async (id: string) => void id);
const notifyPickupReminder = vi.fn(async (id: string) => void id);
vi.mock("@/lib/notifications/notify", async (orig) => ({
  ...(await orig<object>()),
  notifyDeliveryReminder: (id: string) => notifyDeliveryReminder(id),
  notifyPickupReminder: (id: string) => notifyPickupReminder(id),
}));
vi.mock("@/lib/quickbooks/tokens", () => ({ getValidAccessToken: vi.fn() }));
vi.mock("@/lib/quickbooks/invoices", () => ({ syncInvoiceForBooking: vi.fn() }));
vi.mock("@/lib/quickbooks/invoice-payments", () => ({ reconcileInvoicePayments: vi.fn() }));
vi.mock("@/lib/quickbooks/config", () => ({ quickBooksConfigured: () => false, missingQuickBooksEnv: () => [] }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // 7:00 AM EST Thu Dec 10 (the daily cron's time); the yard's day began 05:00 UTC.
  vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
  deliveries = [{ id: "moved" }, { id: "fresh" }, { id: "rerun" }];
  pickups = [{ id: "p-moved" }, { id: "p-rerun" }];
  log = [
    // Sent yesterday for the old date (Dec 10); the booking now delivers Dec 11.
    { booking_id: "moved", type: "delivery_reminder", created_at: "2026-12-09T12:00:05.000Z" },
    { booking_id: "p-moved", type: "pickup_reminder", created_at: "2026-12-09T12:00:05.000Z" },
    // Already sent by an earlier run today.
    { booking_id: "rerun", type: "delivery_reminder", created_at: "2026-12-10T05:00:00.000Z" },
    { booking_id: "p-rerun", type: "pickup_reminder", created_at: "2026-12-10T11:59:00.000Z" },
  ];
  logQueries.length = 0;
  notifyDeliveryReminder.mockClear();
  notifyPickupReminder.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("runReminders: one reminder per yard day", () => {
  it("yesterday's reminder (old date) does not hold back today's; today's does", async () => {
    const { runReminders } = await import("./jobs");
    const out = await runReminders();
    expect(out.date).toBe("2026-12-11");
    expect(notifyDeliveryReminder.mock.calls.map((c) => c[0])).toEqual(["moved", "fresh"]);
    expect(notifyPickupReminder.mock.calls.map((c) => c[0])).toEqual(["p-moved"]);
    expect(out.delivery_reminders).toEqual({ sent: 2, skipped: 1 });
    expect(out.pickup_reminders).toEqual({ sent: 1, skipped: 1 });
  });

  it("the window starts at the yard's midnight, not 48 hours back", async () => {
    const { runReminders } = await import("./jobs");
    await runReminders();
    expect(new Set(logQueries.map((q) => q["created_at>="]))).toEqual(new Set(["2026-12-10T05:00:00.000Z"]));
  });

  it("late in the yard day (UTC already tomorrow): still the yard's day", async () => {
    vi.setSystemTime(new Date("2026-12-11T04:30:00Z")); // 11:30 PM EST Dec 10
    const { runReminders } = await import("./jobs");
    await runReminders();
    expect(new Set(logQueries.map((q) => q["created_at>="]))).toEqual(new Set(["2026-12-10T05:00:00.000Z"]));
  });

  it("summer time: midnight is 04:00 UTC", async () => {
    vi.setSystemTime(new Date("2027-07-01T12:00:00Z"));
    const { runReminders } = await import("./jobs");
    await runReminders();
    expect(new Set(logQueries.map((q) => q["created_at>="]))).toEqual(new Set(["2027-07-01T04:00:00.000Z"]));
  });
});
