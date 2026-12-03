/**
 * Unit test: the "Listen to call" popup, driven through test/mini-render (the
 * real component, its state and handlers; no browser). Loading the list is a
 * fake. Checks: it opens with the player for part 1, Close / Esc / a click
 * outside close it and remove the player (which stops playback), a click
 * inside doesn't, several parts can be picked, and every failure shows a
 * plain message.
 */
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { mount, type Host } from "@/test/mini-render";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("react", async (orig) => {
  const { hooks } = await import("@/test/mini-render");
  return { ...(await orig<object>()), ...hooks };
});

import { ListenToCall, type RecordingPartInfo } from "./ListenToCall";

const ID = "11111111-1111-4111-8111-111111111111";
const ONE: RecordingPartInfo[] = [{ part: 0, duration: 30, startTime: "2026-11-30T20:35:49.000Z" }];
const TWO: RecordingPartInfo[] = [...ONE, { part: 1, duration: 75, startTime: "2026-11-30T20:37:00.000Z" }];

type Load = Parameters<typeof ListenToCall>[0]["load"];
function setup(load: Load) {
  const m = mount(() => createElement(ListenToCall, { callId: ID, title: "Pat Example · Nov 30, 3:35 PM", load }));
  const audio = () => m.hosts().filter((h) => h.type === "audio");
  const dialog = () => m.hosts().find((h) => h.props.role === "dialog");
  const overlay = () => m.hosts().find((h) => typeof h.props.onKeyDown === "function") as Host;
  const openIt = async () => {
    const p = (m.button("Listen to call").props.onClick as () => Promise<void>)();
    m.hosts();
    await p;
    m.hosts();
  };
  return { m, audio, dialog, overlay, openIt };
}

describe("ListenToCall", () => {
  it("closed: just the button, no popup and no player", () => {
    const { m, audio, dialog } = setup(async () => ({ ok: true, parts: ONE }));
    expect(m.hasButton("Listen to call")).toBe(true);
    expect(dialog()).toBeUndefined();
    expect(audio()).toEqual([]);
  });

  it("opens: a labelled modal popup with a Close button and the player for part 1, served by this app", async () => {
    const load = vi.fn(async () => ({ ok: true as const, parts: ONE }));
    const { m, audio, dialog, openIt } = setup(load);
    await openIt();
    expect(load).toHaveBeenCalledWith(ID);
    const d = dialog()!;
    expect(d.props["aria-modal"]).toBe("true");
    expect(m.hosts().find((h) => h.props.id === d.props["aria-labelledby"])?.text).toBe("Pat Example · Nov 30, 3:35 PM");
    expect(m.button("Close").props.autoFocus).toBe(true);
    expect(audio()).toHaveLength(1);
    expect(audio()[0].props).toMatchObject({ controls: true, src: `/call-log/${ID}/recording?part=0` });
    expect(m.text()).not.toContain("Part 1");
  });

  it("shows a loading line while Quo is asked", () => {
    const { m } = setup(() => new Promise(() => {}));
    (m.button("Listen to call").props.onClick as () => void)();
    expect(m.text()).toContain("Getting the recording from Quo");
  });

  it("Close removes the popup and the player (that stops playback)", async () => {
    const { m, audio, dialog, openIt } = setup(async () => ({ ok: true, parts: ONE }));
    await openIt();
    m.click("Close");
    expect(dialog()).toBeUndefined();
    expect(audio()).toEqual([]);
  });

  it("Esc closes it; other keys don't", async () => {
    const { audio, overlay, openIt, m } = setup(async () => ({ ok: true, parts: ONE }));
    await openIt();
    (overlay().props.onKeyDown as (e: unknown) => void)({ key: "Enter" });
    expect(audio()).toHaveLength(1);
    (overlay().props.onKeyDown as (e: unknown) => void)({ key: "Escape" });
    m.hosts();
    expect(audio()).toEqual([]);
  });

  it("a click outside the box closes it; a click inside does not", async () => {
    const { audio, overlay, openIt, m } = setup(async () => ({ ok: true, parts: ONE }));
    await openIt();
    const o = overlay();
    (o.props.onClick as (e: unknown) => void)({ target: "inner", currentTarget: o });
    expect(audio()).toHaveLength(1);
    (o.props.onClick as (e: unknown) => void)({ target: o, currentTarget: o });
    m.hosts();
    expect(audio()).toEqual([]);
  });

  it("several parts: buttons for each, part 1 first, picking part 2 switches the player", async () => {
    const { m, audio, openIt } = setup(async () => ({ ok: true, parts: TWO }));
    await openIt();
    expect(m.button("Part 1").props["aria-pressed"]).toBe(true);
    expect(m.button("Part 2").text).toContain("1:15");
    m.click("Part 2");
    expect(audio()[0].props.src).toBe(`/call-log/${ID}/recording?part=1`);
    expect(m.button("Part 2").props["aria-pressed"]).toBe(true);
  });

  it("reopening starts again at part 1", async () => {
    const { m, audio, openIt } = setup(async () => ({ ok: true, parts: TWO }));
    await openIt();
    m.click("Part 2");
    m.click("Close");
    await openIt();
    expect(audio()[0].props.src).toBe(`/call-log/${ID}/recording?part=0`);
  });

  it("no recording: says so, no player", async () => {
    const { m, audio, openIt } = setup(async () => ({ ok: true, parts: [] }));
    await openIt();
    expect(m.text()).toContain("There's no recording for this call.");
    expect(audio()).toEqual([]);
  });

  it("the server's message is shown as an alert; a missing message or a failed request gets the plain fallback", async () => {
    const a = setup(async () => ({ ok: false, message: "Only office staff can listen to calls." }));
    await a.openIt();
    expect(a.m.hosts().find((h) => h.props.role === "alert")?.text).toBe("Only office staff can listen to calls.");
    for (const load of [async () => ({ ok: false as const }), async () => Promise.reject(new Error("offline"))]) {
      const b = setup(load);
      await b.openIt();
      expect(b.m.hosts().find((h) => h.props.role === "alert")?.text).toBe("Couldn't reach Quo for this recording. Try again in a minute.");
      expect(b.audio()).toEqual([]);
    }
  });

  it("server-rendered markup is only the button (no player is loaded until staff ask)", () => {
    const html = renderToStaticMarkup(createElement(ListenToCall, { callId: ID, title: "x" }));
    expect(html).toContain("Listen to call");
    expect(html).not.toContain("<audio");
    expect(html).not.toContain("recording?part");
  });
});
