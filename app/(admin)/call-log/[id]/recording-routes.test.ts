/**
 * Unit test: the two /call-log recording routes turn the library's answers
 * into HTTP. The library's dependencies are fakes (no Quo, no database). The
 * server log gets a short code only: never the row id, Quo's link or text.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import type { RecordingDeps } from "@/lib/call-log/recordings";

const ROW = "11111111-1111-4111-8111-111111111111";
const LINK = "https://share.quo.com/v1/resource/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb?sig=SECRETSIG";

const f = vi.hoisted(() => ({ deps: null as unknown as RecordingDeps }));
vi.mock("@/lib/call-log/recordings-server", () => ({ recordingDeps: () => f.deps }));

import { GET as listGET } from "./recordings/route";
import { GET as audioGET } from "./recording/route";

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
  f.deps = {
    assertStaff: async () => ({}),
    callFor: async (id) => (id === ROW ? { quoCallId: "ACcall", pastRetention: false } : null),
    quoKey: () => "KEY",
    quoClient: () => ({
      requests: 0,
      getPage: async <T,>() => ({
        data: [{ status: "completed", startTime: "2026-11-30T20:35:49.000Z", duration: 30, url: LINK, type: "audio/mpeg" }] as T[],
        nextCursor: null,
      }),
    }),
    fetch: async (_u, init) =>
      new Response("ID3", {
        status: init.headers.Range ? 206 : 200,
        headers: { "content-type": "audio/mpeg", "content-length": "3", ...(init.headers.Range ? { "content-range": "bytes 0-2/3" } : {}) },
      }),
  };
});
afterEach(() => vi.restoreAllMocks());

const req = (path: string, headers: Record<string, string> = {}) => new NextRequest(new URL(path, "https://app.example"), { headers });

describe("GET /call-log/<id>/recordings", () => {
  it("lists parts, never cached, never the link", async () => {
    const res = await listGET(req(`/call-log/${ROW}/recordings`), { params: { id: ROW } });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: true, parts: [{ part: 0, duration: 30, startTime: "2026-11-30T20:35:49.000Z" }] });
    expect(text).not.toContain("share.quo.com");
    expect(text).not.toContain("SECRETSIG");
  });
  it("not staff: 403 with a plain message, and the log says only the code", async () => {
    f.deps.assertStaff = async () => Promise.reject(new Error("You are signed out"));
    const res = await listGET(req(`/call-log/${ROW}/recordings`), { params: { id: ROW } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, message: "Only office staff can listen to calls." });
    expect(logs).toEqual(["[call-log recording] list failed: not_staff"]);
  });
  it("an unexpected throw is a 502 with the generic message, logged as a code", async () => {
    f.deps.callFor = async () => {
      throw new Error(`db down for ${ROW}`);
    };
    const res = await listGET(req(`/call-log/${ROW}/recordings`), { params: { id: ROW } });
    expect(res.status).toBe(502);
    expect((await res.json()).message).toBe("Couldn't reach Quo for this recording. Try again in a minute.");
    expect(logs).toEqual(["[call-log recording] list failed: quo_unavailable"]);
    expect(logs.join(" ")).not.toContain(ROW);
  });
});

describe("a call past retention", () => {
  it("both routes answer 410 with a plain message; Quo is never asked and nothing is fetched", async () => {
    const asked: string[] = [];
    f.deps.callFor = async () => ({ quoCallId: "ACcall", pastRetention: true });
    f.deps.quoKey = () => {
      asked.push("key");
      return "KEY";
    };
    f.deps.quoClient = () => {
      asked.push("client");
      throw new Error("Quo must not be asked");
    };
    f.deps.fetch = async () => {
      asked.push("fetch");
      throw new Error("nothing may be fetched");
    };
    const list = await listGET(req(`/call-log/${ROW}/recordings`), { params: { id: ROW } });
    expect(list.status).toBe(410);
    expect(await list.json()).toEqual({
      ok: false,
      message: "This call is older than the transcript retention period, so it can't be played here.",
    });
    const audio = await audioGET(req(`/call-log/${ROW}/recording?part=0`), { params: { id: ROW } });
    expect(audio.status).toBe(410);
    expect(asked).toEqual([]);
    expect(logs.every((l) => l.endsWith("past_retention"))).toBe(true);
  });
});

describe("GET /call-log/<id>/recording", () => {
  it("streams the audio with the browser's Range, never cached", async () => {
    const res = await audioGET(req(`/call-log/${ROW}/recording?part=0`, { range: "bytes=0-" }), { params: { id: ROW } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    expect(res.headers.get("content-range")).toBe("bytes 0-2/3");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.text()).toBe("ID3");
  });
  it("no part given: the first one", async () => {
    const res = await audioGET(req(`/call-log/${ROW}/recording`), { params: { id: ROW } });
    expect(res.status).toBe(200);
  });
  it("failures are an empty body with the status, logged as a code only", async () => {
    const res = await audioGET(req(`/call-log/${ROW}/recording?part=5`), { params: { id: ROW } });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(logs).toEqual(["[call-log recording] audio failed: no_recording"]);
  });
  it("a row the staff member can't see: 404, and Quo's link is never fetched", async () => {
    const fetch = vi.fn(f.deps.fetch);
    f.deps.fetch = fetch;
    const other = "22222222-2222-4222-8222-222222222222";
    const res = await audioGET(req(`/call-log/${other}/recording`), { params: { id: other } });
    expect(res.status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });
});
