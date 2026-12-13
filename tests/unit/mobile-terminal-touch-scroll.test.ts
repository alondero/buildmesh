import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(__dirname, "../..");

const SHARED_MODULE = "src/components/Terminal/attachTouchPan.ts";

function sourcesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourcesUnder(full));
    else if (/\.(ts|tsx|js|css)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const repoRelative = (path: string) => relative(root, path).replace(/\\/g, "/");

/**
 * The lines of `source` that carry `needle` as code.
 *
 * A commented-out call would satisfy a plain `toContain`, so a guard that
 * watches for the wiring has to ignore comments — otherwise reverting the call
 * to a comment would still pass. A prose mention of the same word is ignored
 * for the same reason: the guard is about code, not about wording.
 */
function liveLines(source: string, needle: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const raw of source.split("\n")) {
    // Strip block comments, carrying the state across lines; `//` comments are
    // removed with the line.
    let line = raw;
    for (;;) {
      if (inBlock) {
        const end = line.indexOf("*/");
        if (end === -1) {
          line = "";
          break;
        }
        line = line.slice(end + 2);
        inBlock = false;
      }
      const start = line.indexOf("/*");
      if (start === -1) break;
      const end = line.indexOf("*/", start + 2);
      if (end === -1) {
        line = line.slice(0, start);
        inBlock = true;
        break;
      }
      line = line.slice(0, start) + line.slice(end + 2);
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//")) continue;
    if (line.includes(needle)) out.push(raw);
  }
  return out;
}

describe("mobile terminal touch scrolling", () => {
  it("has one owner for the touch → scrollLines mapping", () => {
    const owners = [...sourcesUnder(join(root, "src")), ...sourcesUnder(join(root, "android/terminal"))]
      .filter(path => liveLines(readFileSync(path, "utf8"), "scrollLines(").length > 0)
      .map(repoRelative);
    expect(owners).toEqual([SHARED_MODULE]);
  });
});
