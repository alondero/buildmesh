import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { rows, instances } = vi.hoisted(() => ({
  rows: [] as Array<{ text: string; isWrapped: boolean }>,
  instances: [] as Array<{ options: { fontSize?: number } }>,
}));
const fit = vi.hoisted(() => vi.fn());

vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit = fit; } }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options: { fontSize?: number };
    onResize = vi.fn();
    onScroll = vi.fn();
    open = vi.fn();
    loadAddon = vi.fn();
    modes = { applicationCursorKeysMode: false, bracketedPasteMode: false };
    buffer = {
      active: {
        viewportY: 0,
        baseY: 0,
        get length() { return rows.length; },
        getLine: (y: number) => rows[y] && {
          isWrapped: rows[y].isWrapped,
          translateToString: (trim: boolean) => (trim ? rows[y].text.trimEnd() : rows[y].text),
        },
      },
    };
    constructor(options: { fontSize?: number }) {
      this.options = { ...options };
      instances.push(this);
    }
  },
}));

type Page = Window & { buildmeshText(limit: number): string; buildmeshFontSize(px: number): void };
const page = window as unknown as Page;

describe("Android terminal tools", () => {
  beforeEach(async () => {
    rows.length = 0;
    instances.length = 0;
    fit.mockClear();
    document.body.innerHTML = '<div id="terminal"></div>';
    vi.stubGlobal("BuildmeshTerminal", {
      ready: vi.fn(), modes: vi.fn(), scrollState: vi.fn(), resize: vi.fn(), openUrl: vi.fn(), focusInput: vi.fn(),
    });
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.resetModules();
    await import("../../android/terminal/terminal.js");
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("joins a wrapped command back into the one line that was printed", () => {
    rows.push(
      { text: "$ npm run ", isWrapped: false },
      { text: "verify    ", isWrapped: true },
      { text: "done      ", isWrapped: false },
      { text: "          ", isWrapped: false },
    );
    expect(page.buildmeshText(100)).toBe("$ npm run verify\ndone");
  });

  it("returns the newest lines when there are more than asked for", () => {
    for (const text of ["one", "two", "three"]) rows.push({ text, isWrapped: false });
    expect(page.buildmeshText(2)).toBe("two\nthree");
  });

  it("refits the grid when the text size changes, and only then", () => {
    fit.mockClear();
    page.buildmeshFontSize(18);
    expect(instances[0].options.fontSize).toBe(18);
    expect(fit).toHaveBeenCalledTimes(1);
    page.buildmeshFontSize(18);
    expect(fit).toHaveBeenCalledTimes(1);
  });
});
