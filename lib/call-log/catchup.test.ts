/**
 * The manual catch-up (scripts/quo-backfill-catchup.ts): argument rules, the
 * dry run never writing, the write run going through the real ingest once per
 * call, a second run writing nothing, and the 10-day window reaching a call the
 * 3-day cron can't (the 11-24 call). Quo and the database are fakes.
 */
import { describe, it, expect } from "vitest";
import { parseCatchupArgs, catchupDeps, describeWrite } from "./catchup";
import { backfillOnce, existingRowsFrom, BackfillDbError, type BackfillDeps, type BackfillEvent } from "./backfill";
import { QUO_YARD_PHONE_NUMBER_ID } from "./config";
import type { QuoRestCall, QuoRestTranscript } from "./quo-rest";

const NOW = Date.parse("2026-12-01T15:00:00.000Z");
const DAY = 86_400_000;
const CARD = "4111 1111 1111 1111";
const CALLER = "+16145559876";

const call = (id: string, ageMs: number, over: Partial<QuoRestCall> = {}): QuoRestCall => ({
  id,
  phoneNumberId: QUO_YARD_PHONE_NUMBER_ID,
  direction: "incoming",
  status: "completed",
  participants: [
    { phoneNumber: "+16145550100", actorId: "USlarry" },
    { phoneNumber: CALLER, actorId: null },
  ],
  createdAt: new Date(NOW - ageMs).toISOString(),
  completedAt: new Date(NOW - ageMs + 206_000).toISOString(),
  duration: 206,
  summary: { status: "completed", summary: [`Summary for ${id}`, `Read ${CARD}`], nextSteps: ["Call back"] },
  ...over,
});
const transcript = (id: string, lines: number): QuoRestTranscript[] => [
  {
    recordingId: `CR_${id}`,
    status: "completed",
    startTime: new Date(NOW - 7 * DAY).toISOString(),
    createdAt: new Date(NOW - 7 * DAY + 300_000).toISOString(),
    duration: 206,
    dialogue: Array.from({ length: lines }, (_, i) => ({
      actorId: i % 2 ? null : "USlarry",
      identifier: i % 2 ? CALLER : "+16145550100",
      content: `line ${i} ${CARD}`,
      start: i,
      end: i + 1,
    })),
  },
];

/** Quo fake: filters /calls by the createdAt window, like the real API. */
function fakeQuo(calls: QuoRestCall[], transcripts: Record<string, QuoRestTranscript[]>) {
  let requests = 0;
  const client: BackfillDeps["client"] = {
    get requests() {
      return requests;
    },
    async getPage<T>(path: string, query: Record<string, string | undefined> = {}) {
      requests++;
      if (path === "/calls") {
        const from = Date.parse(query["createdAt[gte]"] ?? "");
        const to = Date.parse(query["createdAt[lte]"] ?? "");
        const data = calls.filter((c) => Date.parse(c.createdAt as string) >= from && Date.parse(c.createdAt as string) <= to);
        return { data: data as unknown as T[], nextCursor: null };
      }
      return { data: (transcripts[decodeURIComponent(path.split("/")[2])] ?? []) as unknown as T[], nextCursor: null };
    },
  };
  return client;
}

/** Fill-only database fake (same rule as ingest_quo_call_event with p_source 'backfill'). */
function fakeDb(initial: Record<string, Record<string, unknown>> = {}) {
  const rows = new Map(Object.entries(structuredClone(initial)));
  const ingests: string[] = [];
  let failNext = false;
  return {
    rows,
    ingests,
    failOnce: () => (failNext = true),
    readRows: (async (ids) =>
      existingRowsFrom(ids.filter((id) => rows.has(id)).map((id) => ({ quo_call_id: id, ...rows.get(id) })))) as BackfillDeps["readRows"],
    ingest: (async (callId: string, _run: string, event: BackfillEvent) => {
      if (failNext) {
        failNext = false;
        throw new BackfillDbError("40001");
      }
      ingests.push(callId);
      const next = { ...(rows.get(callId) ?? {}) };
      for (const [k, v] of Object.entries(event)) if (k === "transcript_segments" || next[k] == null) next[k] = v;
      rows.set(callId, next);
    }) as BackfillDeps["ingest"],
  };
}

const realDeps = (client: BackfillDeps["client"], db: ReturnType<typeof fakeDb>): BackfillDeps => ({
  client,
  readRows: db.readRows,
  ingest: db.ingest,
  now: () => NOW,
});

const complete = {
  call_status: "answered",
  summary: "done",
  transcript: "x",
  transcript_segments: [{ recording_id: "CR_old", lines: [] }],
};

describe("parseCatchupArgs", () => {
  it.each([
    [["--days", "10", "--dry-run"], { days: 10, mode: "dry-run" }],
    [["--dry-run", "--days", "10"], { days: 10, mode: "dry-run" }],
    [["--days=10", "--write"], { days: 10, mode: "write" }],
    [["--", "--days", "1", "--write"], { days: 1, mode: "write" }],
    [["--days", "30", "--dry-run"], { days: 30, mode: "dry-run" }],
  ])("%j -> %j", (argv, want) => {
    expect(parseCatchupArgs(argv)).toEqual(want);
  });

  it.each([
    [[], "give exactly one of --dry-run or --write"],
    [["--days", "10"], "give exactly one of --dry-run or --write"],
    [["--days", "10", "--dry-run", "--write"], "give exactly one of --dry-run or --write"],
    [["--dry-run"], "--days is required"],
    [["--days"], "--days needs a number"],
    [["--days", "0", "--dry-run"], "--days must be 1 to 30"],
    [["--days", "31", "--dry-run"], "--days must be 1 to 30"],
    [["--days", "1.5", "--dry-run"], "--days must be a whole number"],
    [["--days", "-3", "--dry-run"], "--days must be a whole number"],
    [["--days", "ten", "--dry-run"], "--days must be a whole number"],
    [["--days", "10", "--days", "3", "--dry-run"], "--days given twice"],
    [["--days", "10", "--dryrun"], "unknown argument: --dryrun"],
  ])("%j refused: %s", (argv, error) => {
    expect(parseCatchupArgs(argv)).toEqual({ error });
  });
});

describe("catch-up run", () => {
  const old = call("AC956e4d", 7 * DAY); // the 11-24 call: 7 days back
  const recent = call("ACa439fe", 1 * DAY);

  it("the 3-day cron window can't reach a 7-day-old call; a 10-day catch-up can", async () => {
    const db = fakeDb({ ACa439fe: complete });
    const client = fakeQuo([old, recent], { AC956e4d: transcript("AC956e4d", 80) });
    const cron = await backfillOnce(realDeps(client, db));
    expect(cron).toMatchObject({ ok: true, calls_seen: 1, written: 0 });
    const c = catchupDeps(realDeps(client, db), "write");
    const r = await backfillOnce(c.deps, { lookbackDays: 10 });
    expect(r).toMatchObject({ ok: true, calls_seen: 2, written: 1, already_complete: 1, stopped: "done" });
    expect(db.ingests).toEqual(["AC956e4d"]);
  });

  it("dry run: reads everything, writes nothing, lists the call it would write", async () => {
    const db = fakeDb({ ACa439fe: complete });
    const c = catchupDeps(realDeps(fakeQuo([old, recent], { AC956e4d: transcript("AC956e4d", 80) }), db), "dry-run");
    const r = await backfillOnce(c.deps, { lookbackDays: 10 });
    expect(r).toMatchObject({ ok: true, written: 1, transcripts_fetched: 1 });
    expect(db.ingests).toEqual([]);
    expect(db.rows.has("AC956e4d")).toBe(false);
    expect(c.writes).toEqual([
      expect.objectContaining({ callId: "AC956e4d", newRow: true, segments: [80] }),
    ]);
    expect(c.writes[0].fields).toEqual(expect.arrayContaining(["summary", "call_status"]));
  });

  it("the listing carries no call text, card numbers or phone numbers", async () => {
    const c = catchupDeps(realDeps(fakeQuo([old], { AC956e4d: transcript("AC956e4d", 3) }), fakeDb()), "dry-run");
    await backfillOnce(c.deps, { lookbackDays: 10 });
    const line = describeWrite(c.writes[0]);
    expect(line).toBe(`AC956e4d  NEW ROW   transcript: 1 segment(s), 3 line(s)  fields: ${c.writes[0].fields.join(", ")}`);
    for (const bad of ["4111", "line 0", "Summary for", "614555", "Call back"]) expect(line).not.toContain(bad);
  });

  it("the written event went through the webhook's redaction", async () => {
    const db = fakeDb();
    const c = catchupDeps(realDeps(fakeQuo([old], { AC956e4d: transcript("AC956e4d", 4) }), db), "write");
    await backfillOnce(c.deps, { lookbackDays: 10 });
    expect(JSON.stringify(db.rows.get("AC956e4d"))).not.toContain("4111 1111 1111 1111");
  });

  it("safe to run twice: the second write run finds nothing to do", async () => {
    const db = fakeDb();
    const client = fakeQuo([old], { AC956e4d: transcript("AC956e4d", 80) });
    const first = catchupDeps(realDeps(client, db), "write");
    expect(await backfillOnce(first.deps, { lookbackDays: 10 })).toMatchObject({ written: 1 });
    const second = catchupDeps(realDeps(client, db), "write");
    expect(await backfillOnce(second.deps, { lookbackDays: 10 })).toMatchObject({ ok: true, written: 0, already_complete: 1 });
    expect(second.writes).toEqual([]);
    expect(db.ingests).toEqual(["AC956e4d"]);
  });

  it("a row that exists but lacks the transcript is a fill-in, not a new row", async () => {
    const db = fakeDb({ AC956e4d: { call_status: "answered", summary: "s" } });
    const c = catchupDeps(realDeps(fakeQuo([old], { AC956e4d: transcript("AC956e4d", 2) }), db), "dry-run");
    await backfillOnce(c.deps, { lookbackDays: 10 });
    expect(c.writes).toEqual([expect.objectContaining({ callId: "AC956e4d", newRow: false, segments: [2] })]);
  });

  it("a failed write is not listed and the run reports ok:false", async () => {
    const db = fakeDb();
    db.failOnce();
    const c = catchupDeps(realDeps(fakeQuo([old], { AC956e4d: transcript("AC956e4d", 2) }), db), "write");
    const r = await backfillOnce(c.deps, { lookbackDays: 10 });
    expect(r).toMatchObject({ ok: false, error: "db_40001", written: 0 });
    expect(c.writes).toEqual([]);
  });
});

describe("retention", () => {
  it("passes the real retention reader through, so a catch-up never reaches past the setting", async () => {
    const reader = async () => 45;
    const c = catchupDeps({ ...realDeps(fakeQuo([], {}), fakeDb()), retentionDays: reader }, "dry-run");
    expect(c.deps.retentionDays).toBe(reader);
    const q = fakeQuo([], {});
    const r = await backfillOnce(catchupDeps({ ...realDeps(q, fakeDb()), retentionDays: async () => 30 }, "dry-run").deps, { lookbackDays: 30 });
    expect(Date.parse(r.window!.from)).toBe(NOW - 29 * 86_400_000);
  });
});
