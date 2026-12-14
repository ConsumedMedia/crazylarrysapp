/** Unit test — pure display helpers. */
import { describe, it, expect } from "vitest";
import { isMissedCall, summaryLines, callLabel } from "./display";

describe("call-log display helpers", () => {
  it.each(["missed", "unanswered", "abandoned", "no-answer"])("incoming %s is a missed call", (s) => {
    expect(isMissedCall("incoming", s)).toBe(true);
  });

  it("answered, outgoing, or unknown calls are not missed", () => {
    expect(isMissedCall("incoming", "answered")).toBe(false);
    expect(isMissedCall("outgoing", "unanswered")).toBe(false);
    expect(isMissedCall(null, "missed")).toBe(false);
    expect(isMissedCall("incoming", null)).toBe(false);
  });

  it("labels", () => {
    expect(callLabel("incoming", "missed", true)).toBe("Missed · voicemail");
    expect(callLabel("incoming", "abandoned", null)).toBe("Missed");
    expect(callLabel("incoming", "answered", false)).toBe("Incoming");
    expect(callLabel("outgoing", "answered", false)).toBe("Outgoing");
    expect(callLabel(null, null, null)).toBe("Call");
  });

  it("summary lines drop blanks", () => {
    expect(summaryLines("One.\n\n Two. \n")).toEqual(["One.", "Two."]);
    expect(summaryLines(null)).toEqual([]);
  });
});

describe("transcriptRemovedText", () => {
  it("gives the day it was removed, in the yard's time, not a number of days", async () => {
    const { transcriptRemovedText } = await import("./display");
    expect(transcriptRemovedText("2027-04-27T12:00:00.000Z")).toBe("Transcript removed on Apr 27, 2027");
    // 12:00 UTC is still the day before in Ohio until 4 or 5 AM UTC.
    expect(transcriptRemovedText("2027-01-01T03:30:00.000Z")).toBe("Transcript removed on Dec 31, 2026");
    expect(transcriptRemovedText("2027-07-01T03:30:00.000Z")).toBe("Transcript removed on Jun 30, 2027");
  });
});

describe("retentionLine", () => {
  it("the number, that older calls can't be played, and whether removal is on", async () => {
    const { retentionLine } = await import("./display");
    expect(retentionLine(180, false)).toBe("Transcripts are kept 180 days; calls older than that can't be played here. Automatic removal is off.");
    expect(retentionLine(60, true)).toBe("Transcripts are kept 60 days; calls older than that can't be played here. Automatic removal is on.");
    expect(retentionLine(null, false)).toBe("How long transcripts are kept couldn't be read just now.");
  });
});
