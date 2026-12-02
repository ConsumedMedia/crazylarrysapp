/**
 * /api/webhooks/quo route: only a STORED call event stamps
 * quo_sync_status.last_webhook_at, and that write never changes what Quo is
 * answered. The handler and the service client are fakes; signature checks and
 * mapping are covered by lib/call-log/quo-webhook.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import type { QuoWebhookResult } from "@/lib/call-log/quo-webhook";

let handled: QuoWebhookResult;
const rpcCalls: string[] = [];
let rpcBehaviour: "ok" | "error" | "throw" = "ok";
let clientThrows = false;

vi.mock("@/lib/call-log/quo-webhook", () => ({
  handleQuoWebhook: async (_req: unknown, deps: { ingest: unknown }) => {
    expect(typeof deps.ingest).toBe("function");
    return handled;
  },
}));
vi.mock("@/lib/supabase/service", () => ({
  createServiceClient: () => {
    if (clientThrows) throw new Error("SUPABASE_SERVICE_ROLE_KEY missing");
    return {
      rpc: async (name: string) => {
        rpcCalls.push(name);
        if (rpcBehaviour === "throw") throw new Error("network");
        return { data: null, error: rpcBehaviour === "error" ? { code: "42501" } : null };
      },
    };
  },
}));

beforeEach(() => {
  rpcCalls.length = 0;
  rpcBehaviour = "ok";
  clientThrows = false;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

async function post() {
  const { POST } = await import("./route");
  const res = await POST(new NextRequest("http://localhost/api/webhooks/quo", { method: "POST", body: "{}" }));
  return { status: res.status, body: await res.json() };
}

const stored: QuoWebhookResult = { status: 200, body: { ok: true }, log: { outcome: "stored", deliveryId: "msg_1", callId: "AC1" } };

describe("/api/webhooks/quo: last call event", () => {
  it("a stored call event stamps last_webhook_at once", async () => {
    handled = stored;
    expect(await post()).toEqual({ status: 200, body: { ok: true } });
    expect(rpcCalls).toEqual(["record_quo_webhook_heard"]);
  });

  it.each([
    ["disabled", { status: 503, body: { error: "unavailable" }, log: { outcome: "disabled" } }],
    ["rejected signature", { status: 401, body: { error: "unauthorized" }, log: { outcome: "rejected", reason: "bad_signature" } }],
    ["org mismatch (test samples)", { status: 200, body: { ok: true, ignored: "org_mismatch" }, log: { outcome: "ignored", reason: "org_mismatch" } }],
    ["ignored type", { status: 200, body: { ok: true, ignored: "unhandled_type" }, log: { outcome: "ignored", reason: "unhandled_type" } }],
    ["bad json", { status: 400, body: { error: "bad_json" }, log: { outcome: "bad_json" } }],
    ["ingest failed", { status: 500, body: { error: "retry" }, log: { outcome: "ingest_failed" } }],
  ] as Array<[string, QuoWebhookResult]>)("%s: no stamp, answer unchanged", async (_label, r) => {
    handled = r;
    expect(await post()).toEqual({ status: r.status, body: r.body });
    expect(rpcCalls).toEqual([]);
  });

  it.each(["error", "throw"] as const)("status write %s: Quo still gets 200 ok", async (b) => {
    handled = stored;
    rpcBehaviour = b;
    expect(await post()).toEqual({ status: 200, body: { ok: true } });
    expect(rpcCalls).toEqual(["record_quo_webhook_heard"]);
  });

  it("service client can't be made for the stamp: Quo still gets 200 ok", async () => {
    handled = stored;
    clientThrows = true;
    expect(await post()).toEqual({ status: 200, body: { ok: true } });
  });
});
