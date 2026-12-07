/**
 * Unit test: the driver app's "Call customer" sheet, driven through
 * test/mini-render (the real component, its state and handlers; no browser).
 * Checks: nothing renders without a number, the trigger opens a labelled
 * sheet with the formatted number, Copy number copies it and confirms, a
 * failed copy says so, the Call link dials the number, and Close / Esc / a tap
 * outside close it. The number is never logged or fetched.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement } from "react";
import { mount, type Host } from "@/test/mini-render";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("react", async (orig) => {
  const { hooks } = await import("@/test/mini-render");
  return { ...(await orig<object>()), ...hooks };
});

import { CallCustomer, copyText, displayPhone, telHref } from "./CallCustomer";

type Props = Parameters<typeof CallCustomer>[0];
function setup(over: Partial<Props> = {}) {
  const props: Props = { phone: "6145550123", name: "Pat Example", variant: "icon", copy: async () => true, ...over };
  const m = mount(() => createElement(CallCustomer, props));
  const dialog = () => m.hosts().find((h) => h.props.role === "dialog");
  const overlay = () => m.hosts().find((h) => typeof h.props.onKeyDown === "function") as Host;
  const trigger = () => m.hosts().find((h) => h.props["aria-haspopup"] === "dialog") as Host;
  const openIt = () => {
    (trigger().props.onClick as () => void)();
    m.hosts();
  };
  const number = () => m.hosts().find((h) => h.props["data-testid"] === "call-customer-number");
  const callLink = () => m.hosts().find((h) => h.type === "a" && String(h.props.href).startsWith("tel:"));
  const status = () => m.hosts().find((h) => h.props.role === "status")!.text;
  return { m, dialog, overlay, trigger, openIt, number, callLink, status };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("phone formatting", () => {
  it("US numbers in any stored shape read (614) 555-0123", () => {
    for (const raw of ["6145550123", "614-555-0123", "(614) 555-0123", "+16145550123", "1 614 555 0123", " 614.555.0123 "]) {
      expect(displayPhone(raw)).toBe("(614) 555-0123");
    }
  });
  it("anything else is shown as stored, not guessed", () => {
    expect(displayPhone("555-0123")).toBe("555-0123");
    expect(displayPhone("+44 20 7946 0958")).toBe("+44 20 7946 0958");
  });
  it("Call dials E.164 for US numbers, the stored digits otherwise", () => {
    expect(telHref("(614) 555-0123")).toBe("tel:+16145550123");
    expect(telHref("555-0123")).toBe("tel:5550123");
  });
});

describe("CallCustomer", () => {
  it("no phone, a blank phone or one with no digits: renders nothing, so the sheet can't open", () => {
    for (const phone of [null, undefined, "", "   ", "n/a"]) {
      for (const variant of ["icon", "number"] as const) {
        const { m } = setup({ phone, variant });
        expect(m.hosts()).toEqual([]);
        expect(renderToStaticMarkup(createElement(CallCustomer, { phone, name: "x", variant }))).toBe("");
      }
    }
  });

  it("closed: icon variant is a labelled button, not a tel: link, and no sheet", () => {
    const { m, trigger, dialog, callLink } = setup();
    expect(trigger().type).toBe("button");
    expect(trigger().props["aria-label"]).toBe("Call customer");
    expect(dialog()).toBeUndefined();
    expect(callLink()).toBeUndefined();
    expect(m.hosts().some((h) => h.type === "a")).toBe(false);
  });

  it("closed: number variant shows the formatted number as a button", () => {
    const { trigger, dialog } = setup({ variant: "number", phone: "614-555-0123" });
    expect(trigger().type).toBe("button");
    expect(trigger().text).toBe("(614) 555-0123");
    expect(dialog()).toBeUndefined();
  });

  it("opens a labelled modal sheet: customer name, big formatted number, Copy, Call and Close", () => {
    const { m, dialog, openIt, number, callLink } = setup();
    openIt();
    const d = dialog()!;
    expect(d.props["aria-modal"]).toBe("true");
    expect(m.hosts().find((h) => h.props.id === d.props["aria-labelledby"])?.text).toBe("Pat Example");
    expect(number()?.text).toBe("(614) 555-0123");
    expect(String(number()?.props.className)).toContain("cl-nums");
    expect(m.hasButton("Copy number")).toBe(true);
    expect(m.button("Close").props.autoFocus).toBe(true);
    expect(callLink()?.props.href).toBe("tel:+16145550123");
    expect(callLink()?.text).toContain("Call");
  });

  it("the number variant opens the same sheet", () => {
    const { dialog, openIt, number, callLink } = setup({ variant: "number" });
    openIt();
    expect(dialog()).toBeDefined();
    expect(number()?.text).toBe("(614) 555-0123");
    expect(callLink()?.props.href).toBe("tel:+16145550123");
  });

  it("Copy number copies the formatted number and confirms; the confirmation clears after 2 s", async () => {
    vi.useFakeTimers();
    const copy = vi.fn(async () => true);
    const { m, openIt, status } = setup({ copy });
    openIt();
    expect(status()).toBe("");
    await (m.button("Copy number").props.onClick as () => Promise<void>)();
    m.hosts();
    expect(copy).toHaveBeenCalledWith("(614) 555-0123");
    expect(m.hasButton("Copied")).toBe(true);
    expect(status()).toBe("Number copied.");
    vi.advanceTimersByTime(2000);
    m.hosts();
    expect(m.hasButton("Copy number")).toBe(true);
    expect(status()).toBe("");
  });

  it("a refused or failed copy says so and points to press-and-hold", async () => {
    for (const copy of [async () => false, async () => Promise.reject(new Error("denied"))]) {
      const { m, openIt, status } = setup({ copy });
      openIt();
      await (m.button("Copy number").props.onClick as () => Promise<void>)();
      m.hosts();
      expect(status()).toBe("Couldn't copy. Press and hold the number to copy it.");
      expect(m.hasButton("Copied")).toBe(false);
    }
  });

  it("reopening starts without the old 'Copied'", async () => {
    const { m, openIt } = setup();
    openIt();
    await (m.button("Copy number").props.onClick as () => Promise<void>)();
    m.click("Close");
    openIt();
    expect(m.hasButton("Copy number")).toBe(true);
  });

  it("Close shuts it", () => {
    const { m, dialog, openIt } = setup();
    openIt();
    m.click("Close");
    expect(dialog()).toBeUndefined();
  });

  it("Esc shuts it; other keys don't", () => {
    const { m, dialog, overlay, openIt } = setup();
    openIt();
    (overlay().props.onKeyDown as (e: unknown) => void)({ key: "Enter" });
    expect(dialog()).toBeDefined();
    (overlay().props.onKeyDown as (e: unknown) => void)({ key: "Escape" });
    m.hosts();
    expect(dialog()).toBeUndefined();
  });

  it("a tap outside the sheet shuts it; a tap inside does not", () => {
    const { m, dialog, overlay, openIt } = setup();
    openIt();
    const o = overlay();
    (o.props.onClick as (e: unknown) => void)({ target: "inner", currentTarget: o });
    expect(dialog()).toBeDefined();
    (o.props.onClick as (e: unknown) => void)({ target: o, currentTarget: o });
    m.hosts();
    expect(dialog()).toBeUndefined();
  });

  it("phone: a bottom sheet; sm and up (iPad): a centred box", () => {
    const { overlay, dialog, openIt } = setup();
    openIt();
    const oc = String(overlay().props.className);
    expect(oc).toContain("items-end");
    expect(oc).toContain("sm:items-center");
    expect(String(dialog()!.props.className)).toContain("sm:max-w-md");
  });

  it("the number never reaches a log or the network", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}));
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { m, openIt } = setup({ copy: async () => false });
    openIt();
    await (m.button("Copy number").props.onClick as () => Promise<void>)();
    m.click("Close");
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("server-rendered markup is only the trigger: no sheet and no tel: link until tapped", () => {
    const html = renderToStaticMarkup(createElement(CallCustomer, { phone: "6145550123", name: "Pat", variant: "icon" }));
    expect(html).toContain('aria-label="Call customer"');
    expect(html).not.toContain("tel:");
    expect(html).not.toContain('role="dialog"');
  });
});

describe("copyText", () => {
  it("uses the Clipboard API when it works", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    expect(await copyText("(614) 555-0123")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("(614) 555-0123");
  });

  it("falls back to select-and-copy when the Clipboard API refuses", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => Promise.reject(new Error("NotAllowed"))) } });
    const ta = { value: "", style: {} as Record<string, string>, setAttribute: vi.fn(), select: vi.fn(), setSelectionRange: vi.fn() };
    const execCommand = vi.fn(() => true);
    const body = { appendChild: vi.fn(), removeChild: vi.fn() };
    vi.stubGlobal("document", { createElement: () => ta, execCommand, body });
    expect(await copyText("(614) 555-0123")).toBe(true);
    expect(ta.value).toBe("(614) 555-0123");
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(body.removeChild).toHaveBeenCalledWith(ta);
  });

  it("reports failure when neither way works", async () => {
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("document", undefined);
    expect(await copyText("x")).toBe(false);
  });
});
