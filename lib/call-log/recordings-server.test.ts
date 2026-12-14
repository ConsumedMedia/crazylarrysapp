/**
 * Unit test: the recording routes' real row lookup reads quo_call_id and the
 * database's call_past_retention with the staff member's own session (a fake
 * here). Anything but an explicit false counts as past retention, so Quo is
 * never asked for an old call.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

let reply: { data: unknown; error: { code?: string } | null };
const selects: string[] = [];

vi.mock("@/lib/auth/requireStaff", () => ({ assertStaff: async () => ({ userId: "s", role: "staff" }) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({
    from: () => {
      const chain: Record<string, unknown> = {
        select: (cols: string) => {
          selects.push(cols);
          return chain;
        },
        eq: () => chain,
        maybeSingle: async () => reply,
      };
      return chain;
    },
  }),
}));

import { recordingDeps } from "./recordings-server";

beforeEach(() => {
  selects.length = 0;
});

describe("recordingDeps().callFor", () => {
  it("reads quo_call_id and call_past_retention", async () => {
    reply = { data: { quo_call_id: "ACx", call_past_retention: false }, error: null };
    expect(await recordingDeps().callFor("r")).toEqual({ quoCallId: "ACx", pastRetention: false });
    expect(selects).toEqual(["quo_call_id, call_past_retention"]);
  });

  it("true, null or missing: past retention", async () => {
    for (const data of [
      { quo_call_id: "ACx", call_past_retention: true },
      { quo_call_id: "ACx", call_past_retention: null },
      { quo_call_id: "ACx" },
    ]) {
      reply = { data, error: null };
      expect(await recordingDeps().callFor("r")).toEqual({ quoCallId: "ACx", pastRetention: true });
    }
  });

  it("no row, an error, or no Quo id: null (404)", async () => {
    for (const r of [
      { data: null, error: null },
      { data: null, error: { code: "42501" } },
      { data: { quo_call_id: "", call_past_retention: false }, error: null },
    ]) {
      reply = r;
      expect(await recordingDeps().callFor("r")).toBeNull();
    }
  });
});
