import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { act } from "react";
import TerminalScreen from "../../src/mobile/screens/TerminalScreen";
import { setDisplayPreferences } from "../../src/mobile/displayPreferences";
import type { AgentNode } from "../../src/mobile/api";

let sockets: FakeWebSocket[] = [];

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;
  binaryType = "";
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: unknown) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    sockets.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
  simulateOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
}

const node: AgentNode = {
  id: 1,
  mesh_id: 1,
  name: "node-1",
  path: "/tmp/wt",
  branch: null,
  provider: "anthropic",
  status: "running",
  cli_session_id: null,
  created_at: "2026-06-11T00:00:00Z",
};

const noop = () => {};

async function mountAndConnect() {
  const utils = render(<TerminalScreen node={node} onBack={noop} onAuthFailed={noop} />);
  await waitFor(() => expect(sockets.length).toBe(1));
  act(() => sockets[0].simulateOpen());
  return utils;
}

describe("mobile terminal key input", () => {
  beforeEach(() => {
    sockets = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ticket: "x" }),
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("does not render the whole-line composer as the primary input", async () => {
    const utils = await mountAndConnect();
    expect(document.querySelector('[data-testid="terminal-input"]')).toBeNull();
    expect(document.querySelector('[data-testid="terminal-send"]')).toBeNull();
    expect(document.querySelector('[data-testid="terminal-key-input"]')).toBeTruthy();
    utils.unmount();
  });

  it("sends typed characters as they arrive", async () => {
    const utils = await mountAndConnect();
    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="terminal-key-input"]');
    expect(input).toBeTruthy();
    fireEvent.input(input!, { target: { value: "/" } });
    fireEvent.input(input!, { target: { value: "s" } });
    expect(sockets[0].sent).toEqual(expect.arrayContaining(["/", "s"]));
    expect(input!.value).toBe("");
    utils.unmount();
  });

  it("the type button focuses the agent input", async () => {
    const utils = await mountAndConnect();
    fireEvent.click(document.querySelector('[data-testid="terminal-type"]')!);
    expect(document.activeElement).toBe(document.querySelector('[data-testid="terminal-key-input"]'));
    utils.unmount();
  });

  it("compose sheet inserts text into the agent input", async () => {
    const utils = await mountAndConnect();
    fireEvent.click(document.querySelector('[data-testid="terminal-compose"]')!);
    fireEvent.change(document.querySelector('[data-testid="terminal-compose-text"]')!, {
      target: { value: "line one\nline two" },
    });
    fireEvent.click(document.querySelector('[data-testid="terminal-compose-insert"]')!);
    expect(sockets[0].sent).toContain("line one\rline two");
    expect(document.querySelector('[data-testid="terminal-compose-text"]')).toBeNull();
    utils.unmount();
  });

  it("keeps terminal copy-mode output at the fixed terminal font size", async () => {
    setDisplayPreferences({ theme: "system", textScalePercent: 150, reducedMotion: false });
    try {
      const utils = await mountAndConnect();
      fireEvent.click(document.querySelector('[data-testid="terminal-copy"]')!);
      const pre = document.querySelector<HTMLPreElement>('[data-testid="copy-buffer"]');
      expect(pre).toBeTruthy();
      expect(pre!.style.fontSize).toBe("13px");
      utils.unmount();
    } finally {
      setDisplayPreferences({ theme: "system", textScalePercent: 100, reducedMotion: false });
    }
  });
});
