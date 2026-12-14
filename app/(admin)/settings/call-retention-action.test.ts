/**
 * Unit test: the Settings → Call transcripts server action's three steps
 * (review, confirm, back). The settings library is a fake: nothing reaches
 * the database, and nothing here runs the purge or touches its flag.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const revalidatePath = vi.fn();
const previewCallRetention = vi.fn<(days: number) => Promise<number>>(async () => 42);
const saveCallRetention = vi.fn<(days: number, expected: number) => Promise<void>>(async () => {});

vi.mock("next/cache", () => ({ revalidatePath: (p: string) => revalidatePath(p) }));
vi.mock("@/lib/call-log/retention-settings", async () => {
  const shared = await import("@/lib/call-log/retention-settings-shared");
  class StaleRetentionError extends Error {
    constructor(readonly current: number) {
      super(`Someone changed it to ${current} days since you reviewed this. Nothing was saved; review again.`);
    }
  }
  return {
    ...shared,
    StaleRetentionError,
    previewCallRetention: (d: number) => previewCallRetention(d),
    saveCallRetention: (d: number, e: number) => saveCallRetention(d, e),
  };
});
vi.mock("@/lib/bookings/pricing", () => ({}));
vi.mock("@/lib/pay-links/settings", () => ({}));
vi.mock("@/lib/bookings/cutoff-settings", () => ({}));

import { callRetentionAction } from "./actions";
import { StaleRetentionError } from "@/lib/call-log/retention-settings";

const fd = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
const EDIT = { stage: "edit" as const };

beforeEach(() => {
  revalidatePath.mockClear();
  previewCallRetention.mockClear();
  saveCallRetention.mockClear();
});

describe("callRetentionAction", () => {
  it("review: asks for the count, saves nothing, returns the review step", async () => {
    expect(await callRetentionAction(EDIT, fd({ intent: "review", days: "60", expected: "180" }))).toEqual({
      stage: "review",
      days: 60,
      expected: 180,
      due: 42,
    });
    expect(previewCallRetention).toHaveBeenCalledWith(60);
    expect(saveCallRetention).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("confirm: saves with the reviewed value as the stale-value check, refreshes Settings and the call log", async () => {
    expect(await callRetentionAction(EDIT, fd({ intent: "confirm", days: "60", expected: "180" }))).toEqual({
      stage: "edit",
      message: "Saved — transcripts are kept 60 days.",
    });
    expect(saveCallRetention).toHaveBeenCalledWith(60, 180);
    expect(previewCallRetention).not.toHaveBeenCalled();
    expect(revalidatePath.mock.calls.map((c) => c[0])).toEqual(["/settings", "/call-log"]);
  });

  it("back: returns to editing, nothing asked or saved", async () => {
    expect(await callRetentionAction({ stage: "review", days: 60, expected: 180, due: 4 }, fd({ intent: "back" }))).toEqual(EDIT);
    expect(previewCallRetention).not.toHaveBeenCalled();
    expect(saveCallRetention).not.toHaveBeenCalled();
  });

  it("no intent, or an unknown one: nothing asked or saved", async () => {
    for (const intent of ["", "save", "purge"]) {
      expect((await callRetentionAction(EDIT, fd({ intent, days: "60", expected: "180" }))).stage).toBe("edit");
    }
    expect(previewCallRetention).not.toHaveBeenCalled();
    expect(saveCallRetention).not.toHaveBeenCalled();
  });

  it("out of range or the same value: an error, never the database", async () => {
    expect(await callRetentionAction(EDIT, fd({ intent: "review", days: "29", expected: "180" }))).toEqual({
      stage: "edit",
      error: "Enter a whole number of days from 30 to 730.",
    });
    expect(await callRetentionAction(EDIT, fd({ intent: "confirm", days: "180", expected: "180" }))).toEqual({
      stage: "edit",
      error: "That's already the setting.",
    });
    expect(previewCallRetention).not.toHaveBeenCalled();
    expect(saveCallRetention).not.toHaveBeenCalled();
  });

  it("not an owner: the library's message, back to editing", async () => {
    previewCallRetention.mockRejectedValueOnce(new Error("Only an owner can change how long transcripts are kept."));
    expect(await callRetentionAction(EDIT, fd({ intent: "review", days: "60", expected: "180" }))).toEqual({
      stage: "edit",
      error: "Only an owner can change how long transcripts are kept.",
    });
  });

  it("changed by someone else since the review: says so and refreshes Settings to show the new value; a plain error doesn't refresh", async () => {
    saveCallRetention.mockRejectedValueOnce(new StaleRetentionError(90));
    expect(await callRetentionAction(EDIT, fd({ intent: "confirm", days: "60", expected: "180" }))).toEqual({
      stage: "edit",
      error: "Someone changed it to 90 days since you reviewed this. Nothing was saved; review again.",
    });
    expect(revalidatePath.mock.calls.map((c) => c[0])).toEqual(["/settings"]);
    revalidatePath.mockClear();
    saveCallRetention.mockRejectedValueOnce(new Error("The setting couldn't be saved. Try again."));
    await callRetentionAction(EDIT, fd({ intent: "confirm", days: "60", expected: "180" }));
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});
