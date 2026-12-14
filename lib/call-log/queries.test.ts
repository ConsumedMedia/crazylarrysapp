/**
 * Unit test: the call log's reads, through a fake staff session (no
 * database). Pins that each row carries the database's call_past_retention
 * (anything but an explicit false counts as past) and that the retention
 * number is checked before it is shown.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

type Reply = { data: unknown; error: { code?: string; message?: string } | null };
let listReply: Reply;
let rpcReply: Reply;
const selects: string[] = [];
const rpcs: string[] = [];

vi.mock("@/lib/auth/requireStaff", () => ({ requireStaff: async () => ({ userId: "s", role: "staff" }) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({
    rpc: async (name: string) => {
      rpcs.push(name);
      return rpcReply;
    },
    from: () => {
      const chain: Record<string, unknown> = {
        select: (cols: string) => {
          selects.push(cols);
          return chain;
        },
        order: () => chain,
        limit: async () => listReply,
        in: async () => ({ data: [], error: null }),
      };
      return chain;
    },
  }),
}));

import { getCallRetentionDays, listCallTranscripts } from "./queries";

const row = (id: string, past: unknown) => ({
  id,
  quo_call_id: `AC${id}`,
  received_at: "2026-12-01T12:00:00Z",
  match_status: "none",
  ...(past === "missing" ? {} : { call_past_retention: past }),
});

beforeEach(() => {
  selects.length = 0;
  rpcs.length = 0;
});

describe("listCallTranscripts", () => {
  it("selects call_past_retention; only an explicit false is within retention", async () => {
    listReply = { data: [row("a", false), row("b", true), row("c", null), row("d", "missing")], error: null };
    const rows = await listCallTranscripts();
    expect(selects[0]).toContain("call_past_retention");
    expect(rows.map((r) => [r.id, r.past_retention])).toEqual([
      ["a", false],
      ["b", true],
      ["c", true],
      ["d", true],
    ]);
  });
});

describe("getCallRetentionDays", () => {
  it("asks call_transcript_retention_days with the staff session; a valid number comes back", async () => {
    rpcReply = { data: 90, error: null };
    expect(await getCallRetentionDays()).toBe(90);
    expect(rpcs).toEqual(["call_transcript_retention_days"]);
  });

  it("an error or a number outside 30..730: null (the line says it couldn't be read)", async () => {
    for (const r of [
      { data: null, error: { code: "42501" } },
      { data: 5, error: null },
      { data: 731, error: null },
      { data: "90", error: null },
    ]) {
      rpcReply = r;
      expect(await getCallRetentionDays()).toBeNull();
    }
  });
});
