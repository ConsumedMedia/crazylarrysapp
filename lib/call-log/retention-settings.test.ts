/**
 * Unit test: Settings → Call transcripts, read, previewed and saved through a
 * fake session client (never service_role). The database's own limits, RLS,
 * history trigger and count are proven by scripts/probe-call-retention.mjs.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

type Reply = { data: unknown; error: { code?: string } | null };
const ops: string[] = [];
let replies: Record<string, Reply[]>;
const assertOwner = vi.fn(async () => ({ userId: "owner-1", role: "owner" }));
const assertStaff = vi.fn(async () => ({ userId: "staff-1", role: "staff" }));

/** Each awaited query on a table takes the next reply queued for it. */
function next(key: string): Reply {
  const q = replies[key];
  if (!q || q.length === 0) throw new Error(`no reply queued for ${key}`);
  return q.length > 1 ? q.shift()! : q[0];
}

vi.mock("@/lib/auth/requireStaff", () => ({ assertOwner: () => assertOwner(), assertStaff: () => assertStaff() }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({
    rpc: async (name: string, args: unknown) => {
      ops.push(`rpc ${name} ${JSON.stringify(args)}`);
      return next(`rpc ${name}`);
    },
    from: (table: string) => {
      ops.push(`from ${table}`);
      const chain: Record<string, unknown> = {};
      for (const m of ["select", "update", "eq", "in", "order", "limit"]) {
        chain[m] = (...a: unknown[]) => {
          ops.push(`${m} ${JSON.stringify(a)}`);
          return chain;
        };
      }
      chain.maybeSingle = async () => next(table);
      chain.then = (res: (r: Reply) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(next(table)).then(res, rej);
      return chain;
    },
  }),
}));

import { getCallRetentionSettings, previewCallRetention, saveCallRetention, StaleRetentionError } from "./retention-settings";

const OWNER = "11111111-1111-4111-8111-111111111111";
beforeEach(() => {
  ops.length = 0;
  assertOwner.mockClear();
  assertStaff.mockClear();
  replies = {};
});

describe("getCallRetentionSettings", () => {
  it("staff read the setting, the last 5 changes newest first, and the names they may see", async () => {
    replies = {
      cl_call_log_settings: [{ data: { transcript_retention_days: 90, updated_at: "2026-12-11T15:00:00Z", updated_by: OWNER }, error: null }],
      cl_call_log_settings_changes: [
        {
          data: [
            { old_days: 180, new_days: 90, transcripts_due: 4, changed_by: OWNER, changed_at: "2026-12-11T15:00:00Z" },
            { old_days: 30, new_days: 180, transcripts_due: 0, changed_by: null, changed_at: "2026-12-10T15:00:00Z" },
            { old_days: 60, new_days: 30, transcripts_due: 2, changed_by: "22222222-2222-4222-8222-222222222222", changed_at: "2026-12-09T15:00:00Z" },
          ],
          error: null,
        },
      ],
      profiles: [{ data: [{ id: OWNER, full_name: "Larry" }], error: null }],
    };
    expect(await getCallRetentionSettings()).toEqual({
      days: 90,
      updated_at: "2026-12-11T15:00:00Z",
      updated_by_name: "Larry",
      changes: [
        { old_days: 180, new_days: 90, transcripts_due: 4, changed_by_name: "Larry", outside_app: false, changed_at: "2026-12-11T15:00:00Z" },
        { old_days: 30, new_days: 180, transcripts_due: 0, changed_by_name: null, outside_app: true, changed_at: "2026-12-10T15:00:00Z" },
        { old_days: 60, new_days: 30, transcripts_due: 2, changed_by_name: null, outside_app: false, changed_at: "2026-12-09T15:00:00Z" },
      ],
    });
    expect(assertStaff).toHaveBeenCalledTimes(1);
    expect(ops).toContain('order ["changed_at",{"ascending":false}]');
    expect(ops).toContain("limit [5]");
    expect(ops).toContain('in ["id",["11111111-1111-4111-8111-111111111111","22222222-2222-4222-8222-222222222222"]]');
  });

  it("not readable, or an invalid number: null (the panel says it couldn't be read)", async () => {
    replies = { cl_call_log_settings: [{ data: null, error: { code: "42P01" } }] };
    expect(await getCallRetentionSettings()).toBeNull();
    replies = { cl_call_log_settings: [{ data: { transcript_retention_days: 5 }, error: null }] };
    expect(await getCallRetentionSettings()).toBeNull();
  });

  it("history unreadable: the setting still shows, changes null", async () => {
    replies = {
      cl_call_log_settings: [{ data: { transcript_retention_days: 180, updated_at: "2026-12-11T15:00:00Z", updated_by: null }, error: null }],
      cl_call_log_settings_changes: [{ data: null, error: { code: "42501" } }],
    };
    expect(await getCallRetentionSettings()).toEqual({ days: 180, updated_at: "2026-12-11T15:00:00Z", updated_by_name: null, changes: null });
  });

  it("a signed-out or non-staff caller is refused before any read", async () => {
    assertStaff.mockRejectedValueOnce(new Error("Staff access required"));
    await expect(getCallRetentionSettings()).rejects.toThrow("Staff access required");
    expect(ops).toEqual([]);
  });
});

describe("previewCallRetention", () => {
  it("owners only; asks the database for the count at that number", async () => {
    replies = { "rpc call_transcript_retention_preview": [{ data: 42, error: null }] };
    expect(await previewCallRetention(60)).toBe(42);
    expect(ops).toEqual(['rpc call_transcript_retention_preview {"p_days":60}']);
    assertOwner.mockRejectedValueOnce(new Error("Owner access required"));
    ops.length = 0;
    await expect(previewCallRetention(60)).rejects.toThrow("Owner access required");
    expect(ops).toEqual([]);
  });

  it("out of range never reaches the database; database refusals become plain messages", async () => {
    await expect(previewCallRetention(29)).rejects.toThrow("Enter a whole number of days from 30 to 730.");
    expect(ops).toEqual([]);
    replies = { "rpc call_transcript_retention_preview": [{ data: null, error: { code: "42501" } }] };
    await expect(previewCallRetention(60)).rejects.toThrow("Only an owner can change how long transcripts are kept.");
    replies = { "rpc call_transcript_retention_preview": [{ data: -1, error: null }] };
    await expect(previewCallRetention(60)).rejects.toThrow("The count couldn't be worked out. Try again.");
  });
});

describe("saveCallRetention", () => {
  it("owners only; updates the one column, only while it still holds the reviewed value", async () => {
    replies = { cl_call_log_settings: [{ data: [{ transcript_retention_days: 60 }], error: null }] };
    await saveCallRetention(60, 180);
    expect(ops).toEqual([
      "from cl_call_log_settings",
      'update [{"transcript_retention_days":60}]',
      'eq ["id",true]',
      'eq ["transcript_retention_days",180]',
      'select ["transcript_retention_days"]',
    ]);
    expect(assertOwner).toHaveBeenCalledTimes(1);
  });

  it("changed by someone else since the review: StaleRetentionError naming the new value, nothing saved", async () => {
    replies = {
      cl_call_log_settings: [
        { data: [], error: null },
        { data: { transcript_retention_days: 90 }, error: null },
      ],
    };
    const e = await saveCallRetention(60, 180).catch((x) => x);
    expect(e).toBeInstanceOf(StaleRetentionError);
    expect(e.message).toBe("Someone changed it to 90 days since you reviewed this. Nothing was saved; review again.");
  });

  it("RLS let nothing through (not an owner in the database's eyes): owner-only message", async () => {
    replies = {
      cl_call_log_settings: [
        { data: [], error: null },
        { data: { transcript_retention_days: 180 }, error: null },
      ],
    };
    await expect(saveCallRetention(60, 180)).rejects.toThrow("Only an owner can change how long transcripts are kept.");
  });

  it("refused before the database: not an owner, the same value, or out of range", async () => {
    assertOwner.mockRejectedValueOnce(new Error("Owner access required"));
    await expect(saveCallRetention(60, 180)).rejects.toThrow("Owner access required");
    await expect(saveCallRetention(180, 180)).rejects.toThrow("That's already the setting.");
    await expect(saveCallRetention(731, 180)).rejects.toThrow("Enter a whole number of days from 30 to 730.");
    await expect(saveCallRetention(60, 20)).rejects.toThrow("Enter a whole number of days from 30 to 730.");
    expect(ops).toEqual([]);
  });

  it("database errors become plain messages", async () => {
    replies = { cl_call_log_settings: [{ data: null, error: { code: "23514" } }] };
    await expect(saveCallRetention(60, 180)).rejects.toThrow("Enter a whole number of days from 30 to 730.");
    replies = { cl_call_log_settings: [{ data: null, error: { code: "42501" } }] };
    await expect(saveCallRetention(60, 180)).rejects.toThrow("Only an owner can change how long transcripts are kept.");
    replies = { cl_call_log_settings: [{ data: null, error: { code: "08006" } }] };
    await expect(saveCallRetention(60, 180)).rejects.toThrow("The setting couldn't be saved. Try again.");
  });
});
