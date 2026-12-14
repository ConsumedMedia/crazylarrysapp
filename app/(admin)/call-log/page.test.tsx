/**
 * Unit test — renders the call-log server component to HTML with the query
 * and auth mocked. No database: the real query needs migration
 * 20261028000000_quo_call_log, and this checks the page logic before that is
 * applied.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { CallTranscriptRow } from "@/lib/call-log/queries";
import type { QuoSyncStatus } from "@/lib/call-log/sync-status";

const base: CallTranscriptRow = {
  id: "r0",
  quo_call_id: "AC0",
  caller_number: "+16145550142",
  customer_id: null,
  customer_name: null,
  matched_customers: [],
  match_status: "none",
  direction: "incoming",
  call_status: "answered",
  call_started_at: "2026-10-28T14:00:00.000Z",
  has_voicemail: false,
  duration_seconds: 55,
  summary: null,
  next_steps: [],
  transcript: null,
  transcript_dialogue: [],
  voicemail_transcript: null,
  transcript_purged_at: null,
  past_retention: false,
  received_at: "2026-10-28T14:01:00.000Z",
};

const ROWS: CallTranscriptRow[] = [
  {
    ...base,
    id: "r1",
    customer_id: "c1",
    customer_name: "Pat Example",
    match_status: "matched",
    summary: "Wants a 20 yard Friday.\nAsked about driveway boards.",
    next_steps: ["Call back with price"],
    transcript: "Staff: Hello\nCaller: Hi",
    transcript_dialogue: [
      { speaker: "staff", content: "Crazy Larry's, how can I help?", start: 0 },
      { speaker: "caller", content: "It's [card number removed], thanks.", start: 65 },
      { speaker: "unknown", content: "Line with no speaker ids.", start: 70.62, end: 71.4, user_id: null, has_identifier: false },
    ],
  },
  {
    ...base,
    id: "r2",
    call_status: "missed",
    has_voicemail: true,
    duration_seconds: null,
    match_status: "multiple",
    matched_customers: [
      { id: "c2", full_name: "Twin A" },
      { id: "c3", full_name: "Twin B" },
    ],
    voicemail_transcript: "Call me back about a pickup.",
  },
  { ...base, id: "r3", direction: "outgoing", caller_number: null, match_status: null },
  // Paused and resumed: two segments with a divider between them.
  {
    ...base,
    id: "r5",
    caller_number: "+16145550188",
    transcript: "Staff: First part\n— Call resumed —\nCaller: Second part",
    transcript_dialogue: [
      { speaker: "staff", content: "First part", start: 0 },
      { speaker: "divider", content: "Call resumed", start: null, end: null, user_id: null, has_identifier: false },
      { speaker: "caller", content: "Second part", start: 0 },
    ],
  },
  // Purged: text gone, summary kept.
  {
    ...base,
    id: "r4",
    caller_number: "+16145550177",
    summary: "Asked about a 10 yard.",
    transcript_purged_at: "2027-04-27T12:00:00.000Z",
  },
  // Past retention, not purged (removal off): summary shown, no Listen.
  {
    ...base,
    id: "r6",
    caller_number: "+16145550199",
    summary: "Old call about a 30 yard.",
    transcript: "Staff: old",
    past_retention: true,
  },
];

vi.mock("@/lib/auth/requireStaff", () => ({ requireStaff: async () => ({}) }));
// The popup has its own test (ListenToCall.test.tsx); here, only what the page hands it.
vi.mock("./_components/ListenToCall", () => ({
  ListenToCall: (p: { callId: string; title: string }) => (
    <button type="button" data-call-id={p.callId} data-title={p.title}>
      ▶ Listen to call
    </button>
  ),
}));
let retentionDays: number | null | "throw" = 180;
vi.mock("@/lib/call-log/queries", () => ({
  listCallTranscripts: async () => ROWS,
  getCallRetentionDays: async () => {
    if (retentionDays === "throw") throw new Error("db down");
    return retentionDays;
  },
}));
// The purge flag is read through this mock only: no test sets or reads the real variable.
let purgeFlag = false;
vi.mock("@/lib/call-log/config", async (orig) => {
  const real = await orig<typeof import("@/lib/call-log/config")>();
  return { ...real, readCallLogStage2Flags: (env?: Record<string, string | undefined>) => ({ ...real.readCallLogStage2Flags(env), purge: purgeFlag }) };
});
// The "last checked" line renders for real; only its staff read of quo_sync_status is mocked
// (the line's own cases are in _sync/QuoSyncStatusLine.test.tsx).
const FRESH: QuoSyncStatus = {
  last_backfill_at: new Date(Date.now() - 4 * 60_000).toISOString(),
  last_backfill_ok: true,
  last_backfill_error: null,
  last_webhook_at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
};
let readStatus: () => Promise<QuoSyncStatus | null> = async () => FRESH;
vi.mock("@/lib/call-log/sync-status-server", () => ({ readQuoSyncStatus: () => readStatus() }));

let savedFlag: string | undefined;
beforeEach(() => {
  readStatus = async () => FRESH;
  retentionDays = 180;
  purgeFlag = false;
  savedFlag = process.env.CL_QUO_BACKFILL_ENABLED;
  process.env.CL_QUO_BACKFILL_ENABLED = "1";
});
afterEach(() => {
  if (savedFlag === undefined) delete process.env.CL_QUO_BACKFILL_ENABLED;
  else process.env.CL_QUO_BACKFILL_ENABLED = savedFlag;
});

async function pageHtml() {
  const { default: CallLogPage } = await import("./page");
  return renderToStaticMarkup(await CallLogPage());
}

describe("/call-log page: Quo last-checked line", () => {
  it("shows the line under the heading and the on-file count, above the call list", async () => {
    const html = await pageHtml();
    expect(html).toContain('data-testid="quo-sync-status"');
    expect(html).toContain("Quo: last checked 4 min ago · last call event 3 h ago");
    expect(html).not.toContain("quo-sync-warning");
    const heading = html.indexOf("Call log</h1>");
    const count = html.indexOf("6 on file");
    const line = html.indexOf('data-testid="quo-sync-status"');
    const list = html.indexOf("<section");
    expect(heading).toBeGreaterThan(-1);
    expect(count).toBeGreaterThan(heading);
    expect(line).toBeGreaterThan(count);
    expect(list).toBeGreaterThan(line);
    // Inside the heading block, straight under the count line; the retention line follows it.
    expect(html).toMatch(
      /Call log<\/h1><p[^>]*>(?:(?!<\/p>)[\s\S])*<\/p><div class="mt-1\.5"><div[^>]*data-testid="quo-sync-status"[\s\S]*?<\/div><\/div><p[^>]*data-testid="retention-line">[^<]*<\/p><\/div><section/,
    );
    // Exactly once, and not inside the list.
    expect(html.match(/data-testid="quo-sync-status"/g)).toHaveLength(1);
  });

  it("status unreadable (reader returns null): the line says so and the list still renders", async () => {
    readStatus = async () => null;
    const html = await pageHtml();
    expect(html).toContain("Quo: status unavailable");
    expect(html).toContain("6 on file, 1 missed");
    expect(html).toContain("Pat Example");
    expect(html.match(/Listen to call/g)).toHaveLength(4);
  });

  it("status read throws: the page still renders the whole list, with the line saying status unavailable", async () => {
    readStatus = async () => {
      throw new Error("quo_sync_status exploded");
    };
    const html = await pageHtml();
    expect(html).toContain("Quo: status unavailable");
    expect(html).toContain('data-testid="quo-sync-warning"');
    expect(html).not.toContain("exploded");
    expect(html).toContain("6 on file, 1 missed");
    expect(html).toContain("Pat Example");
    expect(html).toContain("Call me back about a pickup.");
    expect(html.match(/Listen to call/g)).toHaveLength(4);
    expect(html.indexOf("<section")).toBeGreaterThan(html.indexOf("Quo: status unavailable"));
  });
});

describe("/call-log page", () => {
  it("renders caller, customer links, missed highlight, summary, next steps, voicemail and transcript", async () => {
    const { default: CallLogPage } = await import("./page");
    const html = renderToStaticMarkup(await CallLogPage());

    expect(html).toContain("6 on file, 1 missed");
    // Linked customer, with the number alongside.
    expect(html).toContain('href="/customers/c1"');
    expect(html).toContain("Pat Example");
    expect(html).toContain("(614) 555-0142");
    // Summary bullets + next steps.
    expect(html).toContain("<li>Wants a 20 yard Friday.</li>");
    expect(html).toContain("<li>Asked about driveway boards.</li>");
    expect(html).toContain("Call back with price");
    // Expandable transcript, staff/caller labelled, offsets shown.
    expect(html).toContain("<details");
    expect(html).toContain("Crazy Larry&#x27;s, how can I help?");
    expect(html).toContain("1:05");
    expect(html).toContain("[card number removed]");
    // A line with neither a userId nor an identifier says Unknown, not Caller; a fractional start shows whole seconds.
    expect(html).toMatch(/1:10<\/span><span[^>]*>Unknown<\/span><span[^>]*>Line with no speaker ids\./);
    // Missed call: highlighted + labelled, several customers listed, none linked as "the" customer.
    expect(html).toContain("Missed · voicemail");
    expect(html).toContain("border-l-orange");
    expect(html).toContain("2 customers share this number");
    expect(html).toContain('href="/customers/c2"');
    expect(html).toContain('href="/customers/c3"');
    expect(html).toContain("Call me back about a pickup.");
    // Outgoing call with no number.
    expect(html).toContain("Outgoing");
    expect(html).toContain("Unknown caller");
    // Only the missed row is highlighted.
    expect(html.match(/border-l-orange/g)).toHaveLength(1);
  });

  it("a divider line shows as a plain marker: no Staff, Caller or Unknown label and no time", async () => {
    const { default: CallLogPage } = await import("./page");
    const html = renderToStaticMarkup(await CallLogPage());
    const divider = html.match(/<li[^>]*data-divider=""[^>]*>([\s\S]*?)<\/li>/);
    expect(divider).not.toBeNull();
    expect(divider![1].replace(/<!-- -->/g, "").trim()).toBe("— Call resumed —");
    expect(divider![0]).not.toMatch(/Staff|Caller|Unknown|0:00/);
    // Exactly one divider, and the two spoken lines around it keep their labels.
    expect(html.match(/data-divider/g)).toHaveLength(1);
    expect(html).toMatch(/>Staff<\/span><span[^>]*>First part</);
    expect(html).toMatch(/>Caller<\/span><span[^>]*>Second part</);
  });

  it("a purged call says the day its transcript was removed, once, and keeps its summary", async () => {
    const { default: CallLogPage } = await import("./page");
    const html = renderToStaticMarkup(await CallLogPage());
    expect(html.match(/Transcript removed on Apr 27, 2027/g)).toHaveLength(1);
    expect(html).not.toContain("Transcript removed after");
    const r4 = html.slice(html.indexOf("(614) 555-0177"));
    expect(r4).toContain("Transcript removed on Apr 27, 2027");
    expect(r4).toContain("<li>Asked about a 10 yard.</li>");
    // Rows that were never purged don't say it, including r3 which simply has no transcript.
    expect(html.slice(0, html.indexOf("(614) 555-0177"))).not.toContain("Transcript removed");
  });

  it("Listen to call: on every answered call with a length, never on a missed one or one with no length; no Quo id or link on the page", async () => {
    const { default: CallLogPage } = await import("./page");
    const html = renderToStaticMarkup(await CallLogPage());
    // r1, r3, r5, r4 are answered with 55 s; r2 is missed (voicemail, no length); r6 is past retention.
    expect(html.match(/Listen to call/g)).toHaveLength(4);
    const r2 = html.slice(html.indexOf("Missed · voicemail"), html.indexOf("Call me back about a pickup."));
    expect(r2).not.toContain("Listen to call");
    // The popup asks for the recording by OUR row id; Quo's call id and links stay on the server.
    expect((html.match(/data-call-id="[^"]+"/g) ?? []).map((m) => m.slice(14, -1))).toEqual(["r1", "r3", "r5", "r4"]);
    expect(html).toContain('data-title="Pat Example · ');
    expect(html).toContain('data-title="(614) 555-0188 · ');
    expect(html).toContain('data-title="Unknown caller · ');
    expect(html).not.toContain("AC0");
    expect(html).not.toContain("quo.com");
    expect(html).not.toContain("<audio");
  });

  it("no Listen button on a call past retention (the database's call_past_retention); its summary still shows", async () => {
    const { default: CallLogPage } = await import("./page");
    const html = renderToStaticMarkup(await CallLogPage());
    const r6 = html.slice(html.indexOf("(614) 555-0199"));
    expect(r6).toContain("Old call about a 30 yard.");
    expect(r6.slice(0, r6.indexOf("</li>"))).not.toContain("Listen to call");
    expect(html).not.toContain('data-call-id="r6"');
  });

  it("the retention line under the heading: the number and whether removal is on; unreadable says so and the list still renders", async () => {
    const { default: CallLogPage } = await import("./page");
    const line = (h: string) => h.slice(h.indexOf('data-testid="retention-line"'), h.indexOf("</p>", h.indexOf('data-testid="retention-line"')));
    let html = renderToStaticMarkup(await CallLogPage());
    expect(line(html)).toContain("Transcripts are kept 180 days; calls older than that can&#x27;t be played here. Automatic removal is off.");
    expect(html.indexOf("retention-line")).toBeLessThan(html.indexOf("Pat Example"));
    retentionDays = 60;
    purgeFlag = true;
    html = renderToStaticMarkup(await CallLogPage());
    expect(line(html)).toContain("Transcripts are kept 60 days; calls older than that can&#x27;t be played here. Automatic removal is on.");
    retentionDays = null;
    html = renderToStaticMarkup(await CallLogPage());
    expect(line(html)).toContain("How long transcripts are kept couldn&#x27;t be read just now.");
    expect(html).toContain("Pat Example");
    // A read that throws costs only the line, never the call list.
    retentionDays = "throw";
    html = renderToStaticMarkup(await CallLogPage());
    expect(line(html)).toContain("How long transcripts are kept couldn&#x27;t be read just now.");
    expect(html).toContain("Pat Example");
  });

  it("no Listen button on a zero-length answered call, or on a missed call even if Quo gave it a length", async () => {
    ROWS.splice(
      0,
      ROWS.length,
      { ...base, id: "z1", duration_seconds: 0 },
      { ...base, id: "z2", duration_seconds: null },
      { ...base, id: "z3", call_status: "missed", duration_seconds: 20 },
    );
    vi.resetModules();
    const { default: CallLogPage } = await import("./page");
    const html = renderToStaticMarkup(await CallLogPage());
    expect(html).not.toContain("Listen to call");
  });
});
