/**
 * /api/cron/quo-backfill: same Bearer check as the other cron routes, runs the
 * backfill once, stores the run in quo_sync_status only when it happened (flag
 * on), and a failed status write never changes the result. The backfill and
 * the service client are fakes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import type { BackfillResult } from "@/lib/call-log/backfill";

let result: BackfillResult;
let runs = 0;
const rpcCalls: Array<[string, unknown]> = [];
let rpcBehaviour: "ok" | "error" | "throw" = "ok";
let clientsMade = 0;
let clientThrows = false;

vi.mock("@/lib/cron/jobs", () => ({
  runQuoBackfill: async () => {
    runs++;
    return result;
  },
}));
vi.mock("@/lib/supabase/service", () => ({
  createServiceClient: () => {
    clientsMade++;
    if (clientThrows) throw new Error("SUPABASE_SERVICE_ROLE_KEY missing");
    return {
    rpc: async (name: string, args: unknown) => {
      rpcCalls.push([name, args]);
      if (rpcBehaviour === "throw") throw new Error("network");
      return { data: null, error: rpcBehaviour === "error" ? { code: "42501" } : null };
    },
    };
  },
}));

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
  requests: 1,
  ...r,
});

let saved: string | undefined;
beforeEach(() => {
  runs = 0;
  rpcCalls.length = 0;
  rpcBehaviour = "ok";
  clientsMade = 0;
  clientThrows = false;
  result = base({});
  saved = process.env.CL_CRON_SECRET;
  process.env.CL_CRON_SECRET = "test-secret";
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  if (saved === undefined) delete process.env.CL_CRON_SECRET;
  else process.env.CL_CRON_SECRET = saved;
  vi.restoreAllMocks();
});

async function run(auth: string | null = "Bearer test-secret") {
  const { GET } = await import("./route");
  const headers: Record<string, string> = auth === null ? {} : { authorization: auth };
  const res = await GET(new NextRequest("http://localhost/api/cron/quo-backfill", { headers }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("/api/cron/quo-backfill", () => {
  it.each([["Bearer nope"], [null], ["test-secret"]])("bad or missing auth (%s): 401, no run, no write", async (auth) => {
    expect((await run(auth)).status).toBe(401);
    expect(runs).toBe(0);
    expect(rpcCalls).toEqual([]);
  });

  it("no CL_CRON_SECRET set: 401 even for 'Bearer undefined'", async () => {
    delete process.env.CL_CRON_SECRET;
    expect((await run("Bearer undefined")).status).toBe(401);
    expect(runs).toBe(0);
  });

  it("ok run: one backfill, recorded as ok", async () => {
    const r = await run();
    expect(r.status).toBe(200);
    expect(runs).toBe(1);
    expect(r.body).toMatchObject({ ok: true, status: "recorded" });
    expect(rpcCalls).toEqual([["record_quo_backfill_run", { p_ok: true, p_error: null }]]);
  });

  it("failed run: recorded with its code, ok:false in the answer", async () => {
    result = base({ ok: false, error: "quo_unauthorized_401" });
    const r = await run();
    expect(r.body).toMatchObject({ ok: false, status: "recorded" });
    expect(rpcCalls).toEqual([["record_quo_backfill_run", { p_ok: false, p_error: "quo_unauthorized_401" }]]);
  });

  it("flag off: no status write, so 'last checked' keeps showing the truth", async () => {
    result = base({ enabled: false });
    const r = await run();
    expect(r.body).toMatchObject({ ok: true, status: "skipped" });
    expect(rpcCalls).toEqual([]);
    expect(clientsMade).toBe(0);
  });

  it("service client can't be made (env missing): status failed, the run's answer still 200", async () => {
    clientThrows = true;
    const r = await run();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, status: "failed" });
  });

  it.each(["error", "throw"] as const)("status write %s: the run's own result is unchanged", async (b) => {
    rpcBehaviour = b;
    const r = await run();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, status: "failed" });
  });

  it("allows longer than the backfill's own 60-second cap", async () => {
    const mod = await import("./route");
    expect(mod.maxDuration).toBeGreaterThan(60);
    expect(mod.dynamic).toBe("force-dynamic");
  });
});
