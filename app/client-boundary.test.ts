/**
 * Unit test — source scan, no rendering. A server file (no "use client")
 * that imports a FUNCTION or constant from a "use client" file gets a client
 * reference at runtime, not the value: calling it throws "... is not a
 * function". Vitest doesn't apply that boundary, so render tests pass anyway.
 * That's how /schedule and /dispatch crashed on any time-window calendar
 * block (fmtTimeOfDay lived in the client BlocksPanel; now in
 * lib/availability/block-time.ts).
 *
 * Rule: a server file may import only components (PascalCase) and types
 * from a "use client" file. Helpers go in a plain module both can import.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sourceFiles(p);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : [];
  });
}

const isClient = (src: string) => /^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*["']use client["']/.test(src);

function resolve(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = path.join(ROOT, spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(from), spec);
  else return null;
  for (const ext of ["", ".tsx", ".ts", "/index.tsx", "/index.ts"]) {
    const p = base + ext;
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

/** Value (non-type) names a file imports from `spec`, as written in the source. */
export function valueImports(src: string): Array<{ spec: string; names: string[] }> {
  const out: Array<{ spec: string; names: string[] }> = [];
  const re = /import\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/g;
  for (const m of Array.from(src.matchAll(re))) {
    if (m[1]) continue; // import type { ... }
    const clause = m[2];
    const names: string[] = [];
    const def = /^([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause.trim());
    if (def) names.push(def[1]);
    const braces = /\{([\s\S]*)\}/.exec(clause);
    if (braces) {
      for (const part of braces[1].split(",")) {
        const t = part.trim();
        if (!t || /^type\s/.test(t)) continue;
        names.push(t.split(/\s+as\s+/)[0].trim());
      }
    }
    out.push({ spec: m[3], names });
  }
  return out;
}

function offenders(): string[] {
  const out: string[] = [];
  for (const file of [...sourceFiles(path.join(ROOT, "app")), ...sourceFiles(path.join(ROOT, "lib"))]) {
    const src = fs.readFileSync(file, "utf8");
    if (isClient(src)) continue;
    for (const { spec, names } of valueImports(src)) {
      const target = resolve(file, spec);
      if (!target || !isClient(fs.readFileSync(target, "utf8"))) continue;
      for (const n of names) {
        if (!/^[A-Z]/.test(n)) out.push(`${path.relative(ROOT, file)}: ${n} from ${spec}`);
      }
    }
  }
  return out;
}

describe("server files import only components and types from \"use client\" files", () => {
  it("reads import clauses the way the scan needs (self-check)", () => {
    expect(valueImports('import { BlocksPanel, fmtTimeOfDay } from "./_components/BlocksPanel";')).toEqual([
      { spec: "./_components/BlocksPanel", names: ["BlocksPanel", "fmtTimeOfDay"] },
    ]);
    expect(valueImports('import { type X, Y as Z } from "./a";\nimport type { Q } from "./b";\nimport D, { e } from "./c";')).toEqual([
      { spec: "./a", names: ["Y"] },
      { spec: "./c", names: ["D", "e"] },
    ]);
    expect(isClient('"use client";\nimport x from "y";')).toBe(true);
    expect(isClient('// note\n"use client";')).toBe(true);
    expect(isClient('import x from "y";\n"use client";')).toBe(false);
  });

  it("finds none in app/ or lib/", () => {
    expect(offenders()).toEqual([]);
  });
});
