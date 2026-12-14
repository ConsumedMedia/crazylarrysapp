/**
 * Unit test — the backfill's real dependencies read the retention setting
 * through call_transcript_retention_days() with the service client they were
 * given. The client is a fake; nothing reaches the database or Quo.
 */
import { describe, it, expect } from "vitest";
import { serviceBackfillDeps } from "./backfill-service";
import { BackfillDbError, backfillRetentionDays } from "./backfill";

function fakeService(reply: { data: unknown; error: { code?: string } | null }) {
  const calls: Array<[string, unknown]> = [];
  const service = {
    rpc: async (name: string, args?: unknown) => {
      calls.push([name, args]);
      return reply;
    },
    from: () => {
      throw new Error("no table read expected");
    },
  };
  return { service: service as unknown as Parameters<typeof serviceBackfillDeps>[0], calls };
}

describe("serviceBackfillDeps().retentionDays", () => {
  it("calls call_transcript_retention_days with no arguments and returns its number", async () => {
    const f = fakeService({ data: 45, error: null });
    const deps = serviceBackfillDeps(f.service, "KEY");
    expect(await deps.retentionDays!()).toBe(45);
    expect(f.calls).toEqual([["call_transcript_retention_days", undefined]]);
  });

  it("a database error is a BackfillDbError with the code only, and the run then uses 30", async () => {
    const f = fakeService({ data: null, error: { code: "42501" } });
    const deps = serviceBackfillDeps(f.service, "KEY");
    await expect(deps.retentionDays!()).rejects.toEqual(new BackfillDbError("42501"));
    expect(await backfillRetentionDays(deps)).toBe(30);
  });
});
