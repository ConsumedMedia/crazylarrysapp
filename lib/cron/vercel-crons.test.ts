/**
 * vercel.json crons: the daily jobs once a day, the Quo backfill every 10
 * minutes (Vercel Pro), and each path has a route that exports GET.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";

const config = JSON.parse(fs.readFileSync("vercel.json", "utf8")) as { crons: Array<{ path: string; schedule: string }> };

describe("vercel.json crons", () => {
  it("exactly the two entries", () => {
    expect(config.crons).toEqual([
      { path: "/api/cron/daily", schedule: "0 12 * * *" },
      { path: "/api/cron/quo-backfill", schedule: "*/10 * * * *" },
    ]);
  });

  it.each(["daily", "quo-backfill"])("app/api/cron/%s/route.ts exists and exports GET", (name) => {
    const src = fs.readFileSync(`app/api/cron/${name}/route.ts`, "utf8");
    expect(src).toMatch(/export async function GET\(/);
  });
});
