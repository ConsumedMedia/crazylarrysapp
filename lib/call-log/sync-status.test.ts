/**
 * The "last checked" line on /call-log and the two never-throw status writers.
 * Pure: the rpc is a fake; nothing reaches the database.
 */
import { describe, it, expect } from "vitest";
import {
  ago,
  backfillRunStatus,
  quoSyncLine,
  recordBackfillRun,
  recordWebhookHeard,
  QUO_STALE_AFTER_MINUTES,
  type QuoSyncStatus,
} from "./sync-status";
import type { BackfillResult } from "./backfill";

const NOW = Date.parse("2026-12-01T15:00:00.000Z");
const minAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
const base = (r: Partial<BackfillResult>): BackfillResult => ({
  ok: true,
  enabled: true,
  calls_seen: 0,
  written: 0,
  already_complete: 0,
  skipped_not_final: 0,
  skipped_purged: 0,
  transcripts_fetched: 0,
  transcripts_pending: 0,
  requests: 0,
  ...r,
});
const status = (s: Partial<QuoSyncStatus>): QuoSyncStatus => ({
  last_webhook_at: null,
  last_backfill_at: null,
  last_backfill_ok: null,
  last_backfill_error: null,
  ...s,
});

describe("ago", () => {
  it.each([
    [0, "just now"],
    [0.9, "just now"],
    [1, "1 min ago"],
    [4, "4 min ago"],
    [59, "59 min ago"],
    [60, "1 h ago"],
    [120, "2 h ago"],
    [47 * 60, "47 h ago"],
    [48 * 60, "2 days ago"],
    [10 * 24 * 60, "10 days ago"],
  ])("%s minutes -> %s", (m, want) => {
    expect(ago(minAgo(m), NOW)).toBe(want);
  });

  it("a time in the future, or no time at all, reads just now", () => {
    expect(ago(minAgo(-30), NOW)).toBe("just now");
    expect(ago("not a date", NOW)).toBe("just now");
  });
});

describe("quoSyncLine", () => {
  it("fresh and healthy: both times, no warning", () => {
    expect(quoSyncLine(status({ last_backfill_at: minAgo(4), last_backfill_ok: true, last_webhook_at: minAgo(120) }), NOW, true)).toEqual({
      text: "Quo: last checked 4 min ago · last call event 2 h ago",
      warning: null,
    });
  });

  it("exactly 30 minutes is still fresh; a minute more warns", () => {
    expect(quoSyncLine(status({ last_backfill_at: minAgo(QUO_STALE_AFTER_MINUTES), last_backfill_ok: true }), NOW, true).warning).toBeNull();
    const stale = quoSyncLine(status({ last_backfill_at: minAgo(31), last_backfill_ok: true }), NOW, true);
    expect(stale.text).toBe("Quo: last checked 31 min ago · no call events yet");
    expect(stale.warning).toBe("Quo hasn't been checked for over 30 minutes. New calls may be missing.");
  });

  it("a failed last check warns with its code, however recent", () => {
    const r = quoSyncLine(status({ last_backfill_at: minAgo(2), last_backfill_ok: false, last_backfill_error: "quo_unauthorized_401" }), NOW, true);
    expect(r.warning).toBe("The last check failed (quo_unauthorized_401). New calls may be missing.");
  });

  it("never checked warns", () => {
    const r = quoSyncLine(status({ last_webhook_at: minAgo(5) }), NOW, true);
    expect(r).toEqual({ text: "Quo: never checked · last call event 5 min ago", warning: "Quo hasn't been checked yet. New calls may be missing." });
  });

  it("flag off warns that nothing checks Quo, even with a fresh stored time", () => {
    const r = quoSyncLine(status({ last_backfill_at: minAgo(1), last_backfill_ok: true }), NOW, false);
    expect(r.warning).toBe("Automatic checks are off. Calls the webhook misses won't be filled in.");
  });

  it("status unreadable: says so and warns", () => {
    expect(quoSyncLine(null, NOW, true)).toEqual({
      text: "Quo: status unavailable",
      warning: "Can't tell when Quo was last checked. New calls may be missing.",
    });
  });

  it("a stored check time that isn't a date warns", () => {
    expect(quoSyncLine(status({ last_backfill_at: "garbage", last_backfill_ok: true }), NOW, true).warning).toMatch(/over 30 minutes/);
  });
});

describe("backfillRunStatus", () => {
  it("flag off: nothing to record", () => {
    expect(backfillRunStatus(base({ enabled: false }))).toBeNull();
  });
  it("ok run", () => {
    expect(backfillRunStatus(base({ ok: true, stopped: "time_cap" }))).toEqual({ ok: true, error: null });
  });
  it("failed run keeps a clean code, lower-cased", () => {
    expect(backfillRunStatus(base({ ok: false, error: "quo_http_500" }))).toEqual({ ok: false, error: "quo_http_500" });
    expect(backfillRunStatus(base({ ok: false, error: "db_42P01" }))).toEqual({ ok: false, error: "db_42p01" });
  });
  it("failed run with no code, or an odd one, is unknown", () => {
    expect(backfillRunStatus(base({ ok: false }))).toEqual({ ok: false, error: "unknown" });
    expect(backfillRunStatus(base({ ok: false, error: "bad code!" }))).toEqual({ ok: false, error: "unknown" });
  });
});

describe("writers", () => {
  const fakeRpc = (behaviour: "ok" | "error" | "throw") => {
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const rpc = async (name: string, args?: Record<string, unknown>) => {
      calls.push([name, args]);
      if (behaviour === "throw") throw new Error("network");
      return { error: behaviour === "error" ? { code: "42501" } : null };
    };
    return { rpc, calls };
  };

  it("recordWebhookHeard calls record_quo_webhook_heard with no arguments", async () => {
    const f = fakeRpc("ok");
    expect(await recordWebhookHeard(f.rpc)).toBe(true);
    expect(f.calls).toEqual([["record_quo_webhook_heard", undefined]]);
  });

  it("recordWebhookHeard never throws", async () => {
    expect(await recordWebhookHeard(fakeRpc("error").rpc)).toBe(false);
    expect(await recordWebhookHeard(fakeRpc("throw").rpc)).toBe(false);
  });

  it("recordBackfillRun sends ok and code", async () => {
    const f = fakeRpc("ok");
    expect(await recordBackfillRun(f.rpc, base({ ok: false, error: "quo_rate_limited_429" }))).toBe("recorded");
    expect(f.calls).toEqual([["record_quo_backfill_run", { p_ok: false, p_error: "quo_rate_limited_429" }]]);
  });

  it("recordBackfillRun skips a run that didn't happen", async () => {
    const f = fakeRpc("ok");
    expect(await recordBackfillRun(f.rpc, base({ enabled: false }))).toBe("skipped");
    expect(f.calls).toEqual([]);
  });

  it("recordBackfillRun never throws", async () => {
    expect(await recordBackfillRun(fakeRpc("error").rpc, base({}))).toBe("failed");
    expect(await recordBackfillRun(fakeRpc("throw").rpc, base({}))).toBe("failed");
  });
});
