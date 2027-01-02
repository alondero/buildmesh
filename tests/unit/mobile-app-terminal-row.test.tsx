import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import App from "../../src/mobile/App";
import type { AgentNode, Provider } from "../../src/mobile/api";

const terminal = vi.hoisted(() => ({
  props: null as null | {
    node: AgentNode;
    providers?: Provider[];
    onNodeChange?: (node: AgentNode) => void;
    onBack: () => void;
  },
}));

const running = {
  id: 7, mesh_id: 1, name: "node-7", path: "/repo", branch: "main", provider: "kimi",
  status: "running", cli_session_id: "sess-1", created_at: "2026-06-11T00:00:00Z", process_running: true,
} as AgentNode;
const resumed = { ...running, status: "spawning", process_running: false } as AgentNode;
const ended = { ...running, status: "idle", process_running: false } as AgentNode;
const provider = { id: "kimi", harness_id: "kimi", label: "Kimi Code" } as Provider;
const exit = {
  type: "agent-lifecycle", session_id: 7, provider: null, kind: "session_exited", status: "idle",
  message: "agent process exited cleanly", timestamp: "2026-09-29T12:00:00Z", signal_health: "ok", semantic_turn: null,
};

vi.mock("../../src/mobile/screens/NodeList", () => ({
  default: (props: { onOpenNode: (node: AgentNode) => void }) =>
    createElement("button", { "data-testid": "open-node", onClick: () => props.onOpenNode(running) }),
}));
vi.mock("../../src/mobile/screens/NodeOverview", () => ({
  default: (props: { onTerminal: (node: AgentNode) => void }) => [running, resumed].map((node) =>
    createElement("button", {
      key: node.status, "data-testid": `open-terminal-${node.status}`, onClick: () => props.onTerminal(node),
    })),
}));
vi.mock("../../src/mobile/screens/TerminalScreen", () => ({
  default: (props: NonNullable<typeof terminal.props>) => {
    terminal.props = props;
    return createElement("p", { "data-testid": "terminal" });
  },
}));

const sockets: Array<{ onmessage?: (event: { data: string }) => void }> = [];
const report = (event: object) =>
  act(() => sockets.forEach((socket) => socket.onmessage?.({ data: JSON.stringify(event) })));
const poll = () => act(async () => { window.dispatchEvent(new Event("online")); });
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve)));

type Read = (init?: RequestInit) => Promise<Response>;
let nodes: Read;
let harnesses: Read;
const json = (body: unknown, status = 200): Read => () => Promise.resolve(new Response(JSON.stringify(body), { status }));
const rows = (...list: AgentNode[]) => json(list);
const refused: Read = () => Promise.resolve(new Response(null, { status: 401 }));

function pendingRead() {
  const started: Array<{ signal?: AbortSignal | null; answer: (response: Promise<Response>) => void }> = [];
  const read: Read = (init) => new Promise((answer) => { started.push({ signal: init?.signal, answer }); });
  return { started, read };
}

async function openTerminal(node = running) {
  render(<App />);
  await screen.findByTestId("open-node");
  await act(async () => screen.getByTestId("open-node").click());
  await act(async () => screen.getByTestId(`open-terminal-${node.status}`).click());
  await screen.findByTestId("terminal");
}

async function pollRow(name: string) {
  nodes = rows({ ...ended, name });
  await poll();
  await waitFor(() => expect(terminal.props?.node.name).toBe(name));
}

async function leaveTerminal() {
  act(() => terminal.props?.onBack());
  await screen.findByTestId("open-terminal-running");
}

describe("the Agent Node row of an open mobile terminal", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("buildmesh_token", "device-token");
    window.history.replaceState(null, "", "/");
    terminal.props = null;
    sockets.length = 0;
    nodes = rows(running);
    harnesses = json([provider]);
    vi.stubGlobal("WebSocket", class {
      onmessage?: (event: { data: string }) => void;
      constructor() { sockets.push(this); }
      close() {}
    });
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/nodes") return nodes(init);
      if (url === "/api/providers") return harnesses(init);
      if (url === "/api/ws-ticket") return Promise.resolve(new Response(JSON.stringify({ ticket: "x" })));
      return Promise.resolve(new Response(null, { status: 204 }));
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("follows the poll, and keeps the last row when the agent is no longer listed", async () => {
    await openTerminal();
    expect(terminal.props?.node.status).toBe("running");
    nodes = rows(ended);
    await poll();
    await waitFor(() => expect(terminal.props?.node).toMatchObject({ status: "idle", process_running: false }));
    nodes = rows();
    await poll();
    await settle();
    expect(terminal.props?.node).toMatchObject({ status: "idle", process_running: false });
  });

  it("opens with the row of the detail screen", async () => {
    nodes = () => new Promise(() => {});
    await openTerminal(resumed);
    expect(terminal.props?.node.status).toBe("spawning");
  });

  it("hands over the harnesses once the agent has ended", async () => {
    await openTerminal();
    nodes = rows(ended);
    await poll();
    await waitFor(() => expect(terminal.props?.providers).toEqual([provider]));
  });

  it("follows a live exit, which a poll that started earlier does not undo", async () => {
    await openTerminal();
    let answerPoll!: () => void;
    nodes = () => new Promise((resolve) => { answerPoll = () => void rows(running)().then(resolve); });
    await poll();
    const early = answerPoll;
    await settle();
    report(exit);
    expect(terminal.props?.node).toMatchObject({ status: "idle", lifecycle: { kind: "session_exited" } });
    early();
    await settle();
    expect(terminal.props?.node.status).toBe("idle");
  });

  it("reads the row again after a live event, and ignores the events of other agents", async () => {
    nodes = rows({ ...running, name: "listed" });
    await openTerminal();
    await waitFor(() => expect(terminal.props?.node.name).toBe("listed"));
    await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
    nodes = rows(ended);
    report({ ...exit, session_id: 8 });
    await settle();
    expect(terminal.props?.node.status).toBe("running");
    report(exit);
    await waitFor(() => expect(terminal.props?.node.process_running).toBe(false), { timeout: 2000 });
  });

  it("forgets an older false when a live event says that the agent works again", async () => {
    nodes = rows(ended);
    await openTerminal();
    await waitFor(() => expect(terminal.props?.node.process_running).toBe(false));
    nodes = () => new Promise(() => {});
    report({ ...exit, kind: "signal_unavailable", status: "running" });
    expect(terminal.props?.node.process_running).toBe(false);
    report({ ...exit, kind: "turn_completed", status: "ready" });
    expect(terminal.props?.node.status).toBe("ready");
    expect(terminal.props?.node.process_running).toBeUndefined();
  });

  it("takes the row a restart answered with, which a poll that started earlier does not undo", async () => {
    await openTerminal();
    let answerPoll!: () => void;
    nodes = () => new Promise((resolve) => { answerPoll = () => void rows(ended)().then(resolve); });
    await poll();
    act(() => terminal.props?.onNodeChange?.({ ...running, status: "spawning" } as AgentNode));
    expect(terminal.props?.node.status).toBe("spawning");
    answerPoll();
    await settle();
    expect(terminal.props?.node.status).toBe("spawning");
  });

  it("cancels the read that a live event started when the screen is left", async () => {
    await openTerminal();
    await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
    await settle();
    const { started, read } = pendingRead();
    nodes = read;
    report(exit);
    expect(started).toHaveLength(1);
    await leaveTerminal();
    expect(started[0].signal?.aborted).toBe(true);
  });

  it("stays on the detail screen when that read is refused after the terminal was left", async () => {
    await openTerminal();
    await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
    await settle();
    const { started, read } = pendingRead();
    nodes = read;
    report(exit);
    expect(started).toHaveLength(1);
    await leaveTerminal();
    nodes = refused;
    started[0].answer(refused());
    await settle();
    expect(screen.queryByTestId("connect-notice")).toBeNull();
    expect(screen.queryByTestId("open-terminal-running")).not.toBeNull();
  });

  it("reads the harnesses once while the answer is pending", async () => {
    const { started, read } = pendingRead();
    harnesses = read;
    await openTerminal();
    await pollRow("first");
    await pollRow("second");
    await pollRow("third");
    expect(started).toHaveLength(1);
  });

  it("asks for a new connection when the desktop refuses the harnesses", async () => {
    harnesses = refused;
    await openTerminal();
    await pollRow("first");
    await waitFor(() => expect(screen.queryByTestId("connect-notice")).not.toBeNull(), { timeout: 2000 });
  });

  it("cancels the read of the harnesses when the screen is left, and ignores a late refusal", async () => {
    const { started, read } = pendingRead();
    harnesses = read;
    await openTerminal();
    await pollRow("first");
    expect(started).toHaveLength(1);
    await leaveTerminal();
    expect(started[0].signal?.aborted).toBe(true);
    harnesses = refused;
    started[0].answer(refused());
    await settle();
    expect(screen.queryByTestId("connect-notice")).toBeNull();
    expect(screen.queryByTestId("open-terminal-running")).not.toBeNull();
  });

  it("reads the harnesses again with the next row after a failure", async () => {
    harnesses = json({ error: "The desktop is busy" }, 500);
    await openTerminal();
    await pollRow("first");
    await settle();
    expect(terminal.props?.providers).toBeUndefined();
    harnesses = json([provider]);
    await pollRow("second");
    await waitFor(() => expect(terminal.props?.providers).toEqual([provider]), { timeout: 2000 });
  });

  it("hands over harnesses that took longer than two polls", async () => {
    const { started, read } = pendingRead();
    harnesses = read;
    await openTerminal();
    await pollRow("first");
    harnesses = () => new Promise(() => {});
    await pollRow("second");
    await pollRow("third");
    started[0].answer(json([provider])());
    await waitFor(() => expect(terminal.props?.providers).toEqual([provider]), { timeout: 2000 });
  });

  it("reads the harnesses again when 15 seconds bring no answer, and not before", async () => {
    const { started, read } = pendingRead();
    harnesses = read;
    await openTerminal();
    await settle();
    vi.useFakeTimers();
    const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const showRow = async (name: string) => {
      nodes = rows({ ...ended, name });
      await poll();
      await flush(0);
      expect(terminal.props?.node.name).toBe(name);
      nodes = () => new Promise(() => {});
    };
    await showRow("at the start");
    expect(started).toHaveLength(1);
    await flush(14_999);
    await showRow("just before the limit");
    expect(started).toHaveLength(1);
    await flush(1);
    await showRow("at the limit");
    expect(started).toHaveLength(2);
    started[1].answer(json([provider])());
    await flush(0);
    expect(terminal.props?.providers).toEqual([provider]);
  });
});
