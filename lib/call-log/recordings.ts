import type { QuoClient } from "./quo-api";
import { QuoApiError } from "./quo-api";

/**
 * "Listen to call" on /call-log: staff hear a call's recording through the
 * app, never through Quo's own link.
 *
 * Quo (API 2026-03-30) lists a call's recordings at GET /calls/{id}/recordings:
 * [{ id, status, startTime, duration, url, type }]. The url is a share.quo.com
 * link with a signature that works for anyone who has it, with no login, and
 * that Quo marks cacheable for 4 hours. So that link is a secret: it is fetched
 * on the server for each request, never stored, never logged and never sent to
 * the browser. The audio is passed through to the staff member's browser with
 * their Range header (so seeking works) and "no-store".
 *
 * Every function here takes its dependencies, so tests fake Quo, the database
 * and the staff check. Log lines carry a short code only.
 */

export const RECORDING_HOST = "share.quo.com";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** One plain byte range, as browsers send for <audio>: "bytes=0-", "bytes=100-199", "bytes=-500". */
const RANGE = /^bytes=(\d{1,15}-\d{0,15}|-\d{1,15})$/;
/** More parts than this would be a malformed answer, not a real call. */
export const MAX_PARTS = 20;

export interface QuoRecording {
  id?: string | null;
  status?: string | null;
  startTime?: string | null;
  duration?: number | null;
  url?: string | null;
  type?: string | null;
}

/** What the popup is told: never the url. */
export interface RecordingPart {
  part: number;
  duration: number | null;
  startTime: string | null;
}

export class RecordingError extends Error {
  constructor(
    readonly code:
      | "not_staff"
      | "bad_id"
      | "bad_part"
      | "no_call"
      | "past_retention"
      | "not_configured"
      | "no_recording"
      | "quo_unavailable"
      | "bad_recording_url"
      | "upstream_failed",
    readonly status: number,
  ) {
    super(`recording ${code}`);
    this.name = "RecordingError";
  }
}

/** Only https on Quo's share host, default port, no credentials in the URL. */
export function isAllowedRecordingUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return u.protocol === "https:" && u.hostname === RECORDING_HOST && u.port === "" && !u.username && !u.password;
}

/** Completed recordings that have a link, oldest first. */
export function playableRecordings(list: QuoRecording[]): QuoRecording[] {
  return list
    .filter((r) => r && r.status === "completed" && typeof r.url === "string" && r.url !== "")
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (Date.parse(a.r.startTime ?? "") || 0) - (Date.parse(b.r.startTime ?? "") || 0) || a.i - b.i)
    .map(({ r }) => r)
    .slice(0, MAX_PARTS);
}

export interface RecordingDeps {
  /** Throws if the caller is not office staff (owner or staff role). */
  assertStaff: () => Promise<unknown>;
  /**
   * Our call_transcripts row, read with the staff member's own session (RLS):
   * its quo_call_id, and whether it is past the retention period as the
   * database computes it (call_past_retention, the same rule as the purge).
   * null when there is no such row (or it can't be read).
   */
  callFor: (rowId: string) => Promise<{ quoCallId: string; pastRetention: boolean } | null>;
  quoKey: () => string | null;
  quoClient: (key: string) => QuoClient;
  fetch: (url: string, init: { method: string; headers: Record<string, string>; redirect: "manual"; signal?: AbortSignal }) => Promise<Response>;
}

async function recordingsFor(rowId: string, deps: RecordingDeps): Promise<QuoRecording[]> {
  try {
    await deps.assertStaff();
  } catch {
    throw new RecordingError("not_staff", 403);
  }
  if (!UUID.test(rowId)) throw new RecordingError("bad_id", 400);
  const call = await deps.callFor(rowId);
  if (!call) throw new RecordingError("no_call", 404);
  // Past retention: refused here, before the Quo key is read or Quo is asked,
  // so neither the recording nor its share link is ever fetched.
  if (call.pastRetention) throw new RecordingError("past_retention", 410);
  const callId = call.quoCallId;
  const key = deps.quoKey();
  if (!key) throw new RecordingError("not_configured", 503);
  try {
    const page = await deps.quoClient(key).getPage<QuoRecording>(`/calls/${encodeURIComponent(callId)}/recordings`);
    return playableRecordings(page.data);
  } catch (e) {
    if (e instanceof QuoApiError && e.kind === "not_found") return [];
    throw new RecordingError("quo_unavailable", 502);
  }
}

/** The popup's list: part numbers and lengths only. */
export async function listRecordingParts(rowId: string, deps: RecordingDeps): Promise<RecordingPart[]> {
  const recs = await recordingsFor(rowId, deps);
  return recs.map((r, part) => ({
    part,
    duration: typeof r.duration === "number" && Number.isFinite(r.duration) ? r.duration : null,
    startTime: typeof r.startTime === "string" ? r.startTime : null,
  }));
}

/** Response headers passed to the browser. Nothing else from Quo is forwarded. */
const PASS_HEADERS = ["content-length", "content-range"] as const;

/**
 * Stream one part of a call's recording. `range` is the browser's Range header,
 * forwarded only when it is one plain byte range.
 */
export async function streamRecordingPart(
  rowId: string,
  partRaw: string | null,
  range: string | null,
  deps: RecordingDeps,
): Promise<{ status: number; headers: Record<string, string>; body: ReadableStream<Uint8Array> | null }> {
  const part = partRaw === null || partRaw === "" ? 0 : /^\d{1,2}$/.test(partRaw) ? Number(partRaw) : NaN;
  if (!Number.isInteger(part)) throw new RecordingError("bad_part", 400);
  const recs = await recordingsFor(rowId, deps);
  const rec = recs[part];
  if (!rec) throw new RecordingError("no_recording", 404);
  if (!isAllowedRecordingUrl(rec.url)) throw new RecordingError("bad_recording_url", 502);

  const headers: Record<string, string> = {};
  if (range && RANGE.test(range.trim())) headers.Range = range.trim();
  let up: Response;
  try {
    // No API key here: the share link needs none, and the key must not reach another host.
    up = await deps.fetch(rec.url, { method: "GET", headers, redirect: "manual" });
  } catch {
    throw new RecordingError("upstream_failed", 502);
  }
  if (up.status === 416) {
    return { status: 416, headers: noStore({ "content-range": up.headers.get("content-range") ?? "bytes */*" }), body: null };
  }
  if (up.status !== 200 && up.status !== 206) {
    try {
      await up.body?.cancel();
    } catch {}
    throw new RecordingError("upstream_failed", 502);
  }
  const type = up.headers.get("content-type") ?? "";
  const out: Record<string, string> = { "content-type": /^audio\/[a-z0-9.+-]+$/i.test(type) ? type : "audio/mpeg", "accept-ranges": "bytes" };
  for (const h of PASS_HEADERS) {
    const v = up.headers.get(h);
    if (v) out[h] = v;
  }
  return { status: up.status, headers: noStore(out), body: up.body };
}

function noStore(h: Record<string, string>): Record<string, string> {
  return {
    ...h,
    "cache-control": "private, no-store",
    "content-disposition": "inline",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
}

/** What staff read in the popup for each failure. Never Quo's text. */
export function recordingErrorMessage(code: RecordingError["code"]): string {
  switch (code) {
    case "no_recording":
    case "no_call":
      return "There's no recording for this call.";
    case "not_staff":
      return "Only office staff can listen to calls.";
    case "not_configured":
      return "Listening to calls isn't set up on this site.";
    case "past_retention":
      return "This call is older than the transcript retention period, so it can't be played here.";
    default:
      return "Couldn't reach Quo for this recording. Try again in a minute.";
  }
}
