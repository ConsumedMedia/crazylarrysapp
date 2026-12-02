/**
 * readQuoSyncStatus: staff check first, reads only the four columns of row 1,
 * and any failure is null (the page shows "status unavailable").
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const order: string[] = [];
let result: { data: unknown; error: unknown } | "throw" = { data: null, error: null };
const selects: Array<{ table: string; cols: string; eq: [string, unknown] }> = [];

vi.mock("@/lib/auth/requireStaff", () => ({
  requireStaff: async () => {
    order.push("staff");
  },
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({
    from: (table: string) => ({
      select: (cols: string) => ({
        eq: (col: string, v: unknown) => ({
          maybeSingle: async () => {
            order.push("read");
            selects.push({ table, cols, eq: [col, v] });
            if (result === "throw") throw new Error("network");
            return result;
          },
        }),
      }),
    }),
  }),
}));

beforeEach(() => {
  order.length = 0;
  selects.length = 0;
});

describe("readQuoSyncStatus", () => {
  it("staff check, then one read of row 1", async () => {
    const row = { last_webhook_at: null, last_backfill_at: "2026-12-01T15:00:00Z", last_backfill_ok: true, last_backfill_error: null };
    result = { data: row, error: null };
    const { readQuoSyncStatus } = await import("./sync-status-server");
    expect(await readQuoSyncStatus()).toEqual(row);
    expect(order).toEqual(["staff", "read"]);
    expect(selects).toEqual([
      { table: "quo_sync_status", cols: "last_webhook_at, last_backfill_at, last_backfill_ok, last_backfill_error", eq: ["id", 1] },
    ]);
  });

  it.each([
    ["an error (e.g. table not there yet)", { data: null, error: { code: "42P01" } }],
    ["an error that still came with data", { data: { last_webhook_at: null }, error: { code: "PGRST116" } }],
    ["no row (non-staff under RLS)", { data: null, error: null }],
    ["a thrown error", "throw"],
  ] as const)("%s: null", async (_l, r) => {
    result = r as typeof result;
    const { readQuoSyncStatus } = await import("./sync-status-server");
    expect(await readQuoSyncStatus()).toBeNull();
  });
});
