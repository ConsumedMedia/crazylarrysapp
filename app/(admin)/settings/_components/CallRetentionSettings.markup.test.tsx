/**
 * Settings → Call transcripts panel, rendered to HTML in each state: owner
 * (removal off and on), staff read-only, unreadable, the review step
 * (shortening and lengthening), the change history, and after a save.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { formHooksMock, formStateFor } from "@/test/form-hooks";
import type { CallRetentionSettings } from "@/lib/call-log/retention-settings-shared";

const action = vi.hoisted(() => ({ fn: () => {} }));
vi.mock("react-dom", async (orig) => formHooksMock(await orig<object>()));
vi.mock("../actions", () => ({ callRetentionAction: action.fn }));

import { CallRetentionPanel } from "./CallRetentionSettings";

const NEXT = "Dec 12, 7:00 AM Eastern";
const FRESH: CallRetentionSettings = { days: 180, updated_at: "2026-12-11T15:00:00Z", updated_by_name: null, changes: [] };
const CHANGED: CallRetentionSettings = {
  days: 90,
  updated_at: "2026-12-11T15:00:00Z",
  updated_by_name: "Larry",
  changes: [
    { old_days: 180, new_days: 90, transcripts_due: 4, changed_by_name: "Larry", outside_app: false, changed_at: "2026-12-11T15:00:00Z" },
    { old_days: 60, new_days: 180, transcripts_due: 1, changed_by_name: null, outside_app: true, changed_at: "2026-12-10T15:00:00Z" },
    { old_days: 180, new_days: 60, transcripts_due: 0, changed_by_name: null, outside_app: false, changed_at: "2026-12-09T15:00:00Z" },
  ],
};
const render = (p: Partial<Parameters<typeof CallRetentionPanel>[0]> = {}) =>
  renderToStaticMarkup(<CallRetentionPanel settings={FRESH} canEdit removalOn={false} nextRun={NEXT} {...p} />);
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

afterEach(() => formStateFor.clear());

describe("Call transcripts panel", () => {
  it("owner, as shipped: 180 days, removal off, what is and isn't removed, the review form", () => {
    const html = render();
    const t = text(html);
    expect(t).toContain("Removal off");
    expect(t).toContain("Transcripts are kept 180 days, counted from the call.");
    expect(t).toContain("the transcript text and voicemail transcripts are removed");
    expect(t).toContain("its time, number, length, customer, summary and next steps");
    expect(t).toContain("Recordings stay at Quo, but the call log no longer plays calls older than this.");
    expect(t).toContain("Automatic removal is off: nothing is removed until it is switched on.");
    expect(t).toContain(`(next: ${NEXT})`);
    expect(t).toContain("Changing the number here doesn't switch it on.");
    expect(t).toContain("Not changed since it was set up (180 days).");
    expect(html).toMatch(/<input type="hidden" name="intent" value="review"\/>/);
    expect(html).toMatch(/<input type="hidden" name="expected" value="180"\/>/);
    expect(html).toMatch(/<input type="number" name="days" min="30" max="730" step="1" required=""[^>]* value="180"\/>/);
    expect(t).toContain("Review change");
    expect(html).not.toContain("confirm(");
    expect(html).toMatchSnapshot();
  });

  it("removal on: the badge and the next run", () => {
    const t = text(render({ removalOn: true }));
    expect(t).toContain("Removal on");
    expect(t).toContain(`Automatic removal is on. It runs every day at 12:00 UTC; the next run is ${NEXT}.`);
  });

  it("last change and up to 5 recent changes, with who (or outside the app, or an owner the reader can't see)", () => {
    const html = render({ settings: CHANGED });
    const t = text(html);
    // The review form starts from the current value and carries it for the stale-value check.
    expect(html).toMatch(/<input type="hidden" name="expected" value="90"\/>/);
    expect(html).toMatch(/name="days"[^>]* value="90"\/>/);
    expect(t).toContain("Last changed Dec 11, 10:00 AM by Larry, from 180 to 90 days.");
    expect(t).toContain("Recent changes");
    expect(t).toContain("Dec 11, 10:00 AM · Larry: 180 → 90 days (4 calls past the new limit then)");
    expect(t).toContain("Dec 10, 10:00 AM · outside the app: 60 → 180 days (1 call past the new limit then)");
    expect(t).toContain("Dec 9, 10:00 AM · an owner: 180 → 60 days (0 calls past the new limit then)");
  });

  it("history unreadable: says so, the setting still shows", () => {
    const t = text(render({ settings: { ...CHANGED, changes: null } }));
    expect(t).toContain("Transcripts are kept 90 days");
    expect(t).toContain("Last changed Dec 11, 10:00 AM by Larry. The list of changes couldn't be read just now.");
    expect(t).not.toContain("Recent changes");
  });

  it("staff: read-only, no form", () => {
    const html = render({ canEdit: false, settings: CHANGED });
    expect(text(html)).toContain("Read-only — only an owner can change it.");
    expect(html).not.toContain("<form");
    expect(html).toMatchSnapshot();
  });

  it("unreadable: says so and that the database uses 180; no form", () => {
    const html = render({ settings: null });
    expect(text(html)).toContain("How long transcripts are kept couldn't be read just now. Until it can, the database uses 180 days.");
    expect(html).not.toContain("<form");
  });

  it("review, shortening with removal on: the count, the run time, can't be undone, Confirm and Back as separate forms", () => {
    formStateFor.set(action.fn, { stage: "review", days: 60, expected: 180, due: 42 });
    const html = render({ removalOn: true });
    const t = text(html);
    expect(t).toContain("Shortening from 180 to 60 days.");
    expect(t).toContain("42 calls have transcript text older than 60 days.");
    expect(t).toContain(`It will be removed at the next daily run (${NEXT}). Removed text can't be brought back.`);
    expect(t).toContain("Confirm: keep 60 days");
    expect(t).toContain("Back");
    expect(html.match(/<form/g)).toHaveLength(2);
    expect(html).toMatch(/name="intent" value="confirm"\/><input type="hidden" name="days" value="60"\/><input type="hidden" name="expected" value="180"\/>/);
    expect(html).toMatch(/name="intent" value="back"\/>/);
    expect(html).not.toContain('name="days" min=');
    expect(html).toMatchSnapshot();
  });

  it("review, shortening with removal off: nothing removed now", () => {
    formStateFor.set(action.fn, { stage: "review", days: 60, expected: 180, due: 2 });
    expect(text(render())).toContain("Automatic removal is off, so nothing is removed now.");
  });

  it("review, lengthening: removed text doesn't come back", () => {
    formStateFor.set(action.fn, { stage: "review", days: 365, expected: 180, due: 0 });
    const t = text(render({ removalOn: true }));
    expect(t).toContain("Lengthening from 180 to 365 days. Transcripts already removed don't come back.");
    expect(t).toContain("No call has transcript text older than 365 days right now.");
  });

  it("after a save or an error: the message under the form", () => {
    formStateFor.set(action.fn, { stage: "edit", message: "Saved — transcripts are kept 60 days." });
    expect(text(render())).toContain("Saved — transcripts are kept 60 days.");
    formStateFor.set(action.fn, { stage: "edit", error: "That's already the setting." });
    expect(text(render())).toContain("That's already the setting.");
  });

  it("staff never see the review step, even with a review state", () => {
    formStateFor.set(action.fn, { stage: "review", days: 60, expected: 180, due: 42 });
    const html = render({ canEdit: false });
    expect(html).not.toContain("<form");
    expect(text(html)).not.toContain("Confirm");
  });
});
