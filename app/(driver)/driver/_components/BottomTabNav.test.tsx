/**
 * Unit test — the driver app's bottom tabs: Calendar sits after Jobs, and
 * each tab is active on its own pages only.
 */
import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

let pathname = "/driver";
vi.mock("next/navigation", () => ({ usePathname: () => pathname }));

import { BottomTabNav } from "./BottomTabNav";

const tabs = () =>
  Array.from(renderToStaticMarkup(<BottomTabNav />).matchAll(/<a\s([^>]*)>[\s\S]*?<\/svg>([^<]*)<\/a>/g)).map((m) => ({
    href: /href="([^"]*)"/.exec(m[1])![1],
    current: /aria-current="page"/.test(m[1]),
    tall: /min-h-14/.test(m[1]),
    label: m[2],
  }));

describe("bottom tabs", () => {
  it("Jobs, Calendar, Map, Done, Me, each at least 56px tall", () => {
    pathname = "/driver";
    expect(tabs().map((t) => [t.label, t.href])).toEqual([
      ["Jobs", "/driver"],
      ["Calendar", "/driver/calendar"],
      ["Map", "/driver/map"],
      ["Done", "/driver/done"],
      ["Me", "/driver/me"],
    ]);
    expect(tabs().every((t) => t.tall)).toBe(true);
  });

  it("only the calendar tab is active on the calendar", () => {
    pathname = "/driver/calendar";
    expect(tabs().filter((t) => t.current).map((t) => t.label)).toEqual(["Calendar"]);
  });

  it("only Jobs is active on /driver", () => {
    pathname = "/driver";
    expect(tabs().filter((t) => t.current).map((t) => t.label)).toEqual(["Jobs"]);
  });

  it("a job page activates no tab (unchanged)", () => {
    pathname = "/driver/7f1c0000-0000-0000-0000-000000000000";
    expect(tabs().filter((t) => t.current)).toEqual([]);
  });
});
