/**
 * Unit test for the daily transcript purge job. No database: the RPC is a fake.
 * The flag (CL_CALL_TRANSCRIPT_PURGE_ENABLED) is only ever passed in here as a
 * test env object; process.env is never read or written.
 */
import { describe, it, expect } from "vitest";
import { runTranscriptPurge, PURGE_BATCH_SIZE, PURGE_MAX_BATCHES, type PurgeRpc } from "./purge";

const ON = { CL_CALL_TRANSCRIPT_PURGE_ENABLED: "1" };
type Reply = Awaited<ReturnType<PurgeRpc>> | Error;

/** Answers each call with the next reply; the last one repeats. */
function fakeRpc(...replies: Reply[]) {
  const calls: Array<[string, unknown]> = [];
  const rpc: PurgeRpc = async (name, args) => {
    calls.push([name, args]);
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { rpc, calls };
}
const batch = (purged: number, more: boolean, retention_days = 180) => ({ data: { retention_days, purged, more }, error: null });
const CALL = ["purge_call_transcripts_due", { p_limit: 500 }];

describe("runTranscriptPurge", () => {
  it("batches of 500, at most 20 a run", () => {
    expect(PURGE_BATCH_SIZE).toBe(500);
    expect(PURGE_MAX_BATCHES).toBe(20);
  });

  it("flag off (unset, or anything but '1'): ok, nothing called", async () => {
    for (const env of [{}, { CL_CALL_TRANSCRIPT_PURGE_ENABLED: "true" }, { CL_CALL_TRANSCRIPT_PURGE_ENABLED: "0" }, { CL_CALL_TRANSCRIPT_PURGE_ENABLED: " 1" }]) {
      const f = fakeRpc(batch(9, false));
      expect(await runTranscriptPurge(f.rpc, env)).toEqual({ ok: true, enabled: false, retention_days: null, purged: 0, batches: 0, more: false });
      expect(f.calls).toEqual([]);
    }
  });

  it("flag on, one batch is enough: one call with p_limit 500 and no number of days; reports what the database used", async () => {
    const f = fakeRpc(batch(3, false, 90));
    expect(await runTranscriptPurge(f.rpc, ON)).toEqual({ ok: true, enabled: true, retention_days: 90, purged: 3, batches: 1, more: false });
    expect(f.calls).toEqual([CALL]);
  });

  it("keeps calling while the database says more, then stops", async () => {
    const f = fakeRpc(batch(500, true), batch(500, true), batch(12, false));
    expect(await runTranscriptPurge(f.rpc, ON)).toEqual({ ok: true, enabled: true, retention_days: 180, purged: 1012, batches: 3, more: false });
    expect(f.calls).toEqual([CALL, CALL, CALL]);
  });

  it("stops after 20 batches and says more are left", async () => {
    const f = fakeRpc(batch(500, true));
    const r = await runTranscriptPurge(f.rpc, ON);
    expect(r).toEqual({ ok: true, enabled: true, retention_days: 180, purged: 10_000, batches: 20, more: true });
    expect(f.calls).toHaveLength(20);
  });

  it("nothing purged while more is due (rows locked elsewhere): stops instead of spinning", async () => {
    const f = fakeRpc(batch(0, true));
    expect(await runTranscriptPurge(f.rpc, ON)).toEqual({ ok: true, enabled: true, retention_days: 180, purged: 0, batches: 1, more: true });
    expect(f.calls).toHaveLength(1);
  });

  it("database error: ok:false with the code only, never the message; earlier batches still reported", async () => {
    const f = fakeRpc(batch(500, true), { data: null, error: { code: "42883", message: "function does not exist: secret detail" } });
    const r = await runTranscriptPurge(f.rpc, ON);
    expect(r).toEqual({ ok: false, enabled: true, retention_days: 180, purged: 500, batches: 1, more: true, error: "purge_failed 42883" });
    expect(JSON.stringify(r)).not.toContain("secret detail");
  });

  it("the client throwing: ok:false, does not throw", async () => {
    const f = fakeRpc(new Error("fetch failed: secret"));
    const r = await runTranscriptPurge(f.rpc, ON);
    expect(r).toMatchObject({ ok: false, error: "purge_failed network", purged: 0 });
    expect(JSON.stringify(r)).not.toContain("secret");
  });

  it("a reply that isn't {retention_days 30..730, purged 0..500, more boolean}: ok:false, no further batch", async () => {
    for (const data of [
      null,
      3,
      { retention_days: 180, purged: -1, more: false },
      { retention_days: 180, purged: 2.5, more: false },
      { retention_days: 180, purged: 501, more: false },
      { retention_days: 29, purged: 1, more: false },
      { retention_days: 731, purged: 1, more: false },
      { retention_days: "180", purged: 1, more: false },
      { retention_days: 180, purged: 1, more: "no" },
      { retention_days: 180, purged: 1 },
    ]) {
      const f = fakeRpc({ data, error: null }, batch(1, false));
      const r = await runTranscriptPurge(f.rpc, ON);
      expect(r).toMatchObject({ ok: false, error: "purge_bad_result", purged: 0, batches: 0 });
      expect(f.calls).toHaveLength(1);
    }
  });
});
