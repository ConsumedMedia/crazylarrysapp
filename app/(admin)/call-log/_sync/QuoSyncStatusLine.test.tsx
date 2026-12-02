/**
 * The "last checked" line rendered to HTML. Auth and the status read are
 * mocked; the line logic itself is covered by lib/call-log/sync-status.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { QuoSyncStatus } from "@/lib/call-log/sync-status";

const NOW = Date.parse("2026-12-01T15:00:00.000Z");
const minAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
let status: QuoSyncStatus | null = null;
let staffChecks = 0;

vi.mock("@/lib/call-log/sync-status-server", () => ({
  readQuoSyncStatus: async () => {
    staffChecks++;
    return status;
  },
}));

let saved: string | undefined;
beforeEach(() => {
  staffChecks = 0;
  saved = process.env.CL_QUO_BACKFILL_ENABLED;
  process.env.CL_QUO_BACKFILL_ENABLED = "1";
});
afterEach(() => {
  if (saved === undefined) delete process.env.CL_QUO_BACKFILL_ENABLED;
  else process.env.CL_QUO_BACKFILL_ENABLED = saved;
});

async function html() {
  const { QuoSyncStatusLine } = await import("./QuoSyncStatusLine");
  return renderToStaticMarkup(await QuoSyncStatusLine({ nowMs: NOW }));
}

describe("QuoSyncStatusLine", () => {
  it("fresh: the line, no warning; the read went through the staff-checked reader", async () => {
    status = { last_backfill_at: minAgo(4), last_backfill_ok: true, last_backfill_error: null, last_webhook_at: minAgo(120) };
    const h = await html();
    expect(h).toContain("Quo: last checked 4 min ago · last call event 2 h ago");
    expect(h).not.toContain("quo-sync-warning");
    expect(staffChecks).toBe(1);
  });

  it("stale: a visible warning", async () => {
    status = { last_backfill_at: minAgo(45), last_backfill_ok: true, last_backfill_error: null, last_webhook_at: null };
    const h = await html();
    expect(h).toContain('data-testid="quo-sync-warning"');
    expect(h).toContain("checked for over 30 minutes");
  });

  it("failed: the warning names the code", async () => {
    status = { last_backfill_at: minAgo(3), last_backfill_ok: false, last_backfill_error: "quo_http_500", last_webhook_at: null };
    expect(await html()).toContain("The last check failed (quo_http_500).");
  });

  it("flag off: says automatic checks are off", async () => {
    process.env.CL_QUO_BACKFILL_ENABLED = "";
    status = { last_backfill_at: minAgo(3), last_backfill_ok: true, last_backfill_error: null, last_webhook_at: null };
    expect(await html()).toContain("Automatic checks are off.");
  });

  it("unreadable status: says so, with a warning", async () => {
    status = null;
    const h = await html();
    expect(h).toContain("Quo: status unavailable");
    expect(h).toContain('data-testid="quo-sync-warning"');
  });
});
