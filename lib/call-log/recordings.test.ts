/**
 * Unit test: "Listen to call" server side. Quo, the database and the staff
 * check are fakes; nothing reaches Quo or the database. Pins that Quo's
 * share link (a bearer link) never leaves the server, that only Quo's share
 * host is ever fetched, without the API key, and that seeking (Range) works.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  isAllowedRecordingUrl,
  listRecordingParts,
  playableRecordings,
  RecordingError,
  recordingErrorMessage,
  streamRecordingPart,
  type QuoRecording,
  type RecordingDeps,
} from "./recordings";
import { QuoApiError, type QuoClient } from "./quo-api";

const ROW = "11111111-1111-4111-8111-111111111111";
const CALL = "ACtest-recording-call-1";
const URL1 = "https://share.quo.com/v1/resource/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb?sig=SECRETSIG1";
const URL2 = "https://share.quo.com/v1/resource/cccccccccccccccc/dddddddddddddddd?sig=SECRETSIG2";
const REC1: QuoRecording = { id: "CR1", status: "completed", startTime: "2026-11-30T20:35:49.000Z", duration: 30, url: URL1, type: "audio/mpeg" };
const REC2: QuoRecording = { id: "CR2", status: "completed", startTime: "2026-11-30T20:37:00.000Z", duration: 12, url: URL2, type: "audio/mpeg" };

type Fetched = { url: string; init: Parameters<RecordingDeps["fetch"]>[1] };

function setup(over: Partial<RecordingDeps> & { recordings?: QuoRecording[]; quoError?: unknown; upstream?: () => Response } = {}) {
  const fetched: Fetched[] = [];
  const quoPaths: string[] = [];
  const keysUsed: string[] = [];
  const client = (key: string): QuoClient => {
    keysUsed.push(key);
    return {
      requests: 0,
      getPage: async <T,>(path: string) => {
        quoPaths.push(path);
        if (over.quoError) throw over.quoError;
        return { data: (over.recordings ?? [REC1]) as T[], nextCursor: null };
      },
    };
  };
  const deps: RecordingDeps = {
    assertStaff: async () => ({}),
    callFor: async (id) => (id === ROW ? { quoCallId: CALL, pastRetention: false } : null),
    quoKey: () => "QUO-KEY-123",
    quoClient: client,
    fetch: async (url, init) => {
      fetched.push({ url, init });
      return over.upstream
        ? over.upstream()
        : new Response("ID3audio", {
            status: init.headers.Range ? 206 : 200,
            headers: {
              "content-type": "audio/mpeg",
              "content-length": "8",
              ...(init.headers.Range ? { "content-range": "bytes 0-7/118073" } : {}),
              "accept-ranges": "bytes",
              "cache-control": "public, max-age=14400",
              "access-control-allow-origin": "*",
              "set-cookie": "quo=1",
            },
          });
    },
    ...over,
  };
  return { deps, fetched, quoPaths, keysUsed };
}

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return "no error";
  } catch (e) {
    return e instanceof RecordingError ? `${e.code} ${e.status}` : `other: ${(e as Error).message}`;
  }
};

describe("who can ask", () => {
  it("not office staff: 403, Quo is never asked", async () => {
    const s = setup({ assertStaff: async () => Promise.reject(new Error("signed out")) });
    expect(await codeOf(listRecordingParts(ROW, s.deps))).toBe("not_staff 403");
    expect(await codeOf(streamRecordingPart(ROW, "0", null, s.deps))).toBe("not_staff 403");
    expect(s.quoPaths).toEqual([]);
    expect(s.fetched).toEqual([]);
  });
  it("a malformed row id: 400 before any lookup", async () => {
    const lookup = vi.fn(async () => ({ quoCallId: CALL, pastRetention: false }));
    const s = setup({ callFor: lookup });
    for (const id of ["", "x", "../../calls", `${ROW}/x`, "AC123"]) {
      expect(await codeOf(listRecordingParts(id, s.deps))).toBe("bad_id 400");
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(s.quoPaths).toEqual([]);
  });
  it("a row the staff member can't see (or that doesn't exist): 404", async () => {
    const s = setup();
    expect(await codeOf(listRecordingParts("22222222-2222-4222-8222-222222222222", s.deps))).toBe("no_call 404");
    expect(s.quoPaths).toEqual([]);
  });
  it("a call past retention: 410 before the Quo key is read, Quo is asked or anything is fetched", async () => {
    const quoKey = vi.fn(() => "QUO-KEY-123");
    const s = setup({ callFor: async () => ({ quoCallId: CALL, pastRetention: true }), quoKey });
    expect(await codeOf(listRecordingParts(ROW, s.deps))).toBe("past_retention 410");
    expect(await codeOf(streamRecordingPart(ROW, "0", "bytes=0-", s.deps))).toBe("past_retention 410");
    expect(quoKey).not.toHaveBeenCalled();
    expect(s.keysUsed).toEqual([]);
    expect(s.quoPaths).toEqual([]);
    expect(s.fetched).toEqual([]);
    expect(recordingErrorMessage("past_retention")).toBe("This call is older than the transcript retention period, so it can't be played here.");
  });
  it("no Quo key on this site: 503", async () => {
    const s = setup({ quoKey: () => null });
    expect(await codeOf(listRecordingParts(ROW, s.deps))).toBe("not_configured 503");
  });
});

describe("the popup's list", () => {
  it("asks Quo for this call's recordings, with the key, and returns parts without any link", async () => {
    const s = setup({ recordings: [REC2, REC1] });
    const parts = await listRecordingParts(ROW, s.deps);
    expect(s.quoPaths).toEqual([`/calls/${CALL}/recordings`]);
    expect(s.keysUsed).toEqual(["QUO-KEY-123"]);
    expect(parts).toEqual([
      { part: 0, duration: 30, startTime: REC1.startTime },
      { part: 1, duration: 12, startTime: REC2.startTime },
    ]);
    const json = JSON.stringify(parts);
    for (const secret of ["share.quo.com", "sig", "SECRETSIG", "CR1", CALL]) expect(json).not.toContain(secret);
  });
  it("only completed recordings with a link count", async () => {
    const s = setup({
      recordings: [
        { ...REC1, status: "processing" },
        { ...REC1, url: null },
        { ...REC1, url: "" },
        REC2,
      ],
    });
    expect((await listRecordingParts(ROW, s.deps)).map((p) => p.duration)).toEqual([12]);
  });
  it("Quo has none, or doesn't know the call (404): an empty list, not an error", async () => {
    expect(await listRecordingParts(ROW, setup({ recordings: [] }).deps)).toEqual([]);
    expect(await listRecordingParts(ROW, setup({ quoError: new QuoApiError("not_found", 404, "/calls/x/recordings") }).deps)).toEqual([]);
  });
  it("any other Quo failure: 502", async () => {
    for (const kind of ["unauthorized", "rate_limited", "http", "network", "timeout", "bad_response"] as const) {
      expect(await codeOf(listRecordingParts(ROW, setup({ quoError: new QuoApiError(kind, null, "/x") }).deps))).toBe("quo_unavailable 502");
    }
    expect(await codeOf(listRecordingParts(ROW, setup({ quoError: new Error("boom") }).deps))).toBe("quo_unavailable 502");
  });
  it("odd durations come through as null", async () => {
    const s = setup({ recordings: [{ ...REC1, duration: Number.NaN }, { ...REC2, duration: undefined }] });
    expect((await listRecordingParts(ROW, s.deps)).map((p) => p.duration)).toEqual([null, null]);
  });
});

describe("the audio", () => {
  it("fetches Quo's link on the server, WITHOUT the API key, no redirects, and passes the audio through", async () => {
    const s = setup();
    const r = await streamRecordingPart(ROW, "0", null, s.deps);
    expect(s.fetched).toHaveLength(1);
    expect(s.fetched[0].url).toBe(URL1);
    expect(s.fetched[0].init.redirect).toBe("manual");
    expect(JSON.stringify(s.fetched[0].init)).not.toContain("QUO-KEY-123");
    expect(r.status).toBe(200);
    expect(await new Response(r.body).text()).toBe("ID3audio");
  });
  it("only safe headers reach the browser: never cached, never Quo's cache/CORS/cookies, never the link", async () => {
    const r = await streamRecordingPart(ROW, "0", null, setup().deps);
    expect(r.headers).toEqual({
      "content-type": "audio/mpeg",
      "accept-ranges": "bytes",
      "content-length": "8",
      "cache-control": "private, no-store",
      "content-disposition": "inline",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    expect(JSON.stringify(r.headers)).not.toContain("share.quo.com");
  });
  it("seeking: a plain byte range is passed on, and the 206 comes back with its content-range", async () => {
    const s = setup();
    const r = await streamRecordingPart(ROW, "0", "bytes=0-", s.deps);
    expect(s.fetched[0].init.headers).toEqual({ Range: "bytes=0-" });
    expect(r.status).toBe(206);
    expect(r.headers["content-range"]).toBe("bytes 0-7/118073");
    await streamRecordingPart(ROW, "0", "bytes=1000-1999", s.deps);
    expect(s.fetched[1].init.headers).toEqual({ Range: "bytes=1000-1999" });
  });
  it("anything but one plain byte range is dropped, not forwarded", async () => {
    const s = setup();
    for (const bad of ["bytes=0-1,5-9", "items=0-1", "bytes=0-1\r\nX-Evil: 1", "bytes=-", "bytes=abc", "bytes=0-99999999999999999"]) {
      await streamRecordingPart(ROW, "0", bad, s.deps);
    }
    expect(s.fetched).toHaveLength(6);
    expect(s.fetched.map((f) => f.init.headers)).toEqual(Array.from({ length: 6 }, () => ({})));
  });
  it("a suffix range (the last N bytes, which some players ask for) is passed on", async () => {
    const s = setup();
    await streamRecordingPart(ROW, "0", "bytes=-500", s.deps);
    expect(s.fetched[0].init.headers).toEqual({ Range: "bytes=-500" });
  });
  it("part picks the recording in time order; default is the first", async () => {
    const s = setup({ recordings: [REC2, REC1] });
    await streamRecordingPart(ROW, null, null, s.deps);
    await streamRecordingPart(ROW, "", null, s.deps);
    await streamRecordingPart(ROW, "1", null, s.deps);
    expect(s.fetched.map((f) => f.url)).toEqual([URL1, URL1, URL2]);
  });
  it("a bad or missing part: 400 / 404, nothing fetched", async () => {
    const s = setup();
    for (const p of ["-1", "x", "1.5", "007", " 1"]) expect(await codeOf(streamRecordingPart(ROW, p, null, s.deps))).toBe("bad_part 400");
    expect(await codeOf(streamRecordingPart(ROW, "1", null, s.deps))).toBe("no_recording 404");
    expect(await codeOf(streamRecordingPart(ROW, "0", null, setup({ recordings: [] }).deps))).toBe("no_recording 404");
    expect(s.fetched).toEqual([]);
  });
  it("a link that isn't https on Quo's share host is never fetched", async () => {
    for (const url of [
      "http://share.quo.com/v1/resource/a/b?sig=x",
      "https://evil.example/v1/resource/a/b",
      "https://share.quo.com.evil.example/a",
      "https://share.quo.com:8443/a",
      "https://user:pw@share.quo.com/a",
      "https://api.quo.com/calls",
      "file:///etc/passwd",
      "not a url",
    ]) {
      const s = setup({ recordings: [{ ...REC1, url }] });
      expect(await codeOf(streamRecordingPart(ROW, "0", null, s.deps))).toBe("bad_recording_url 502");
      expect(s.fetched).toEqual([]);
    }
  });
  it("Quo's link answers with a redirect or an error: 502, nothing passed on", async () => {
    for (const status of [301, 302, 403, 404, 500]) {
      const s = setup({ upstream: () => new Response(status >= 400 ? "nope" : null, { status, headers: { location: "https://evil.example/" } }) });
      expect(await codeOf(streamRecordingPart(ROW, "0", null, s.deps))).toBe("upstream_failed 502");
    }
    const s = setup({
      fetch: async () => {
        throw new Error("socket hang up");
      },
    });
    expect(await codeOf(streamRecordingPart(ROW, "0", null, s.deps))).toBe("upstream_failed 502");
  });
  it("a range past the end: Quo's 416 comes back as 416, no body", async () => {
    const s = setup({ upstream: () => new Response(null, { status: 416, headers: { "content-range": "bytes */118073" } }) });
    const r = await streamRecordingPart(ROW, "0", "bytes=999999-", s.deps);
    expect(r.status).toBe(416);
    expect(r.body).toBeNull();
    expect(r.headers["content-range"]).toBe("bytes */118073");
    expect(r.headers["cache-control"]).toBe("private, no-store");
  });
  it("a non-audio content type from Quo is not passed on", async () => {
    const s = setup({ upstream: () => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }) });
    expect((await streamRecordingPart(ROW, "0", null, s.deps)).headers["content-type"]).toBe("audio/mpeg");
  });
});

describe("helpers", () => {
  it("isAllowedRecordingUrl", () => {
    expect(isAllowedRecordingUrl(URL1)).toBe(true);
    expect(isAllowedRecordingUrl("https://SHARE.QUO.COM/a")).toBe(true);
    expect(isAllowedRecordingUrl(null)).toBe(false);
    expect(isAllowedRecordingUrl(42)).toBe(false);
  });
  it("playableRecordings keeps Quo's order when times tie or are missing, and caps the list", () => {
    const a = { ...REC1, id: "a", startTime: null };
    const b = { ...REC1, id: "b", startTime: null };
    expect(playableRecordings([a, b]).map((r) => r.id)).toEqual(["a", "b"]);
    expect(playableRecordings(Array.from({ length: 30 }, () => REC1))).toHaveLength(20);
  });
  it("error messages are plain and never Quo's own text", () => {
    expect(recordingErrorMessage("no_recording")).toBe("There's no recording for this call.");
    expect(recordingErrorMessage("no_call")).toBe("There's no recording for this call.");
    expect(recordingErrorMessage("not_staff")).toBe("Only office staff can listen to calls.");
    expect(recordingErrorMessage("not_configured")).toBe("Listening to calls isn't set up on this site.");
    expect(recordingErrorMessage("quo_unavailable")).toBe("Couldn't reach Quo for this recording. Try again in a minute.");
  });
});

beforeEach(() => {
  vi.restoreAllMocks();
});
