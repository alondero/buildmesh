import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import App from "../../src/mobile/App";
import { ScreenCache } from "../../src/mobile/screenCache";
import type { AgentNode } from "../../src/mobile/api";

const wire = (name: string) => JSON.parse(readFileSync(`android/app/src/test/resources/mobile-wire/${name}.json`, "utf8"));
const [mesh] = wire("meshes");
const [row] = wire("nodes");
const [pull] = wire("pulls_feed").items;
const node = (over: Partial<AgentNode> = {}) =>
  ({ ...row, id: 7, mesh_id: mesh.id, name: "fix-uploads", provider: "kimi", launch_configuration: null, status: "running", process_running: true, ...over }) as AgentNode;
const asking = node({
  status: "awaiting_input",
  lifecycle: {
    session_id: 7, provider: "claude", kind: "permission_requested", status: "awaiting_input", message: "Run tests?",
    provider_event: "PermissionRequest", provider_session_id: null, completion_reason: null, transcript_path: null,
    timestamp: "2026-06-11T00:00:00Z", signal_health: "ok", semantic_turn: null,
  } as AgentNode["lifecycle"],
});

type Answer = () => Response | Promise<Response>;
const json = (body: unknown, status = 200): Answer => () => new Response(JSON.stringify(body), { status });
const unreachable: Answer = () => Promise.reject(new TypeError("Failed to fetch"));
function held(body: unknown) {
  const waiting: (() => void)[] = [];
  const answer: Answer = () => new Promise((resolve) => waiting.push(() => resolve(new Response(JSON.stringify(body)))));
  return { answer, waiting };
}

let answers: Record<string, Answer>;
let calls: string[];
const sockets: { onmessage?: (event: { data: string }) => void }[] = [];
const emit = (event: object) =>
  act(async () => { for (const socket of sockets) socket.onmessage?.({ data: JSON.stringify(event) }); });
const poll = () => act(async () => { window.dispatchEvent(new Event("online")); });
const count = (path: string) => calls.filter((call) => call === path).length;

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  sockets.length = 0;
  calls = [];
  answers = {
    "/api/session": () => new Response(null, { status: 204 }),
    "/api/ws-ticket": json({ ticket: "x" }),
    "/api/meshes": json([mesh]),
    "/api/nodes": json([node()]),
    "/api/providers": json(wire("providers")),
    "/api/gh/auth": json({ ok: true }),
  };
  vi.stubGlobal("WebSocket", class {
    onmessage?: (event: { data: string }) => void;
    constructor() { sockets.push(this); }
    close() {}
  });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = url.split("?")[0];
    calls.push(path);
    if (path.endsWith("/glance")) return new Response(JSON.stringify(wire("node_glance_unsupported")));
    return (answers[path] ?? json([]))();
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function openList() {
  render(<App />);
  await screen.findByTestId("node-list");
}
const openAgent = () => fireEvent.click(screen.getByTestId("node-7"));
const back = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
};

describe("returning to the agent list", () => {
  it("shows the last list at once, with the search kept, while the new read is out", async () => {
    await openList();
    fireEvent.change(screen.getByLabelText("Search agents"), { target: { value: "uploads" } });
    openAgent();
    await screen.findByRole("button", { name: "Review changes" });

    const slow = held([node({ name: "renamed-elsewhere uploads" })]);
    answers["/api/nodes"] = slow.answer;
    await back();
    expect(screen.queryByTestId("nodelist-loading")).toBeNull();
    expect(screen.getByTestId("node-7").textContent).toContain("fix-uploads");
    expect((screen.getByLabelText("Search agents") as HTMLInputElement).value).toBe("uploads");

    await act(async () => slow.waiting.forEach((answer) => answer()));
    await waitFor(() => expect(screen.getByTestId("node-7").textContent).toContain("renamed-elsewhere"));
  });

  it("holds Approve until this visit has read the request", async () => {
    answers["/api/nodes"] = json([asking]);
    await openList();
    expect((screen.getByTestId("attn-approve-7") as HTMLButtonElement).disabled).toBe(false);
    openAgent();
    await screen.findByRole("button", { name: "Review changes" });

    const slow = held([asking]);
    answers["/api/nodes"] = slow.answer;
    await back();
    const approve = screen.getByTestId("attn-approve-7") as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.click(approve);
    expect(count("/api/nodes/7/input")).toBe(0);
    await act(async () => slow.waiting.forEach((answer) => answer()));
    await waitFor(() => expect((screen.getByTestId("attn-approve-7") as HTMLButtonElement).disabled).toBe(false));
  });

  it("holds Approve again when a refresh fails, until a read confirms the request", async () => {
    answers["/api/nodes"] = json([asking]);
    await openList();
    const approve = () => screen.getByTestId("attn-approve-7") as HTMLButtonElement;
    expect(approve().disabled).toBe(false);
    for (const failure of [unreachable, json({ error: "busy" }, 503)]) {
      answers["/api/nodes"] = failure;
      await poll();
      await waitFor(() => expect(approve().disabled).toBe(true));
      answers["/api/nodes"] = json([asking]);
      await poll();
      await waitFor(() => expect(approve().disabled).toBe(false));
    }
  });

  it("drops a closed agent from the cached list", () => {
    const cache = new ScreenCache();
    cache.set("list", { meshes: [mesh], nodes: [node(), node({ id: 8 })], circuitRuns: new Map(), providers: [] });
    cache.removeNode(7);
    expect(cache.get("list")?.nodes.map(({ id }) => id)).toEqual([8]);
    cache.clear();
    expect(cache.get("list")).toBeUndefined();
  });
});

describe("a desktop that stops answering", () => {
  it("keeps the list on screen and says it is the last known one", async () => {
    await openList();
    answers["/api/nodes"] = unreachable;
    await poll();
    expect((await screen.findByTestId("stale-notice")).textContent).toContain("Can't reach the desktop app");
    expect(screen.getByTestId("node-7")).toBeTruthy();
    expect(screen.queryByTestId("offline-overlay")).toBeNull();

    answers["/api/nodes"] = json([node()]);
    await poll();
    await waitFor(() => expect(screen.queryByTestId("stale-notice")).toBeNull());
  });

  it("still shows the full overlay when there is no list to keep", async () => {
    answers["/api/nodes"] = unreachable;
    render(<App />);
    expect(await screen.findByTestId("offline-overlay")).toBeTruthy();
  });
});

describe("a slow link with a steady stream of events", () => {
  it("commits a read that events overtook, keeps the event's status, and coalesces the rest", async () => {
    const slow = held([node({ status: "running" })]);
    await openList();
    await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
    answers["/api/nodes"] = slow.answer;
    answers["/api/meshes"] = json([{ ...mesh, name: "renamed-mesh" }]);
    const before = count("/api/nodes");
    const ready = {
      type: "agent-lifecycle", session_id: 7, provider: "claude", kind: "turn_completed", status: "ready", message: null,
      timestamp: "2026-06-11T00:00:01Z", signal_health: "ok", semantic_turn: null,
    };
    for (let i = 0; i < 5; i += 1) await emit(ready);
    expect(count("/api/nodes") - before).toBe(1);

    await act(async () => slow.waiting.shift()!());
    await waitFor(() => expect(screen.getByText("renamed-mesh")).toBeTruthy());
    expect(within(screen.getByTestId("node-7")).queryByText(/Ready/)).toBeTruthy();
    expect(count("/api/nodes") - before).toBe(2);
  });
});

describe("Changes", () => {
  it("lists files while the GitHub check is still out", async () => {
    answers["/api/agents/7/git/status"] = json([{ path: "src/upload.ts", status: "M" }]);
    answers["/api/agents/7/git/branch"] = json({ branch: "fix-uploads" });
    answers["/api/gh/auth"] = held({ ok: true }).answer;
    await openList();
    openAgent();
    fireEvent.click(await screen.findByRole("button", { name: "Review changes" }));
    expect(await screen.findByText("src/upload.ts")).toBeTruthy();
    expect((screen.getByTestId("open-create-pr") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("renaming an agent", () => {
  async function submit(name: string) {
    await openList();
    openAgent();
    fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
    fireEvent.change(screen.getByDisplayValue("fix-uploads"), { target: { value: name } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
  }
  const title = () => screen.getByRole("heading", { level: 1 }).textContent;

  it("shows the new name before the desktop answers", async () => {
    answers["/api/nodes/7/rename"] = held(node({ name: "retry-uploads" })).answer;
    await submit("retry-uploads");
    expect(title()).toContain("retry-uploads");
    await poll();
    expect(title()).toContain("retry-uploads");
  });

  it("puts the old name back and reopens the form as typed when refused", async () => {
    answers["/api/nodes/7/rename"] = json({ error: "Name already in use" }, 409);
    await submit("retry-uploads");
    expect(await screen.findByText("Name already in use")).toBeTruthy();
    expect(title()).toContain("fix-uploads");
    expect(screen.getByDisplayValue("retry-uploads")).toBeTruthy();
  });
});

describe("pull requests", () => {
  const open = async () => {
    fireEvent.click(screen.getByTestId(`mesh-actions-${mesh.id}`));
    fireEvent.click(await screen.findByRole("button", { name: /pull requests/i }));
  };
  it("keeps the rows through a failed refresh and never mixes the two filters", async () => {
    const path = `/api/meshes/${mesh.id}/pulls`;
    answers[path] = json({ ...wire("pulls_feed"), items: [{ ...pull, title: "Open one" }] });
    await openList();
    await open();
    expect(await screen.findByText(/Open one/)).toBeTruthy();

    answers[path] = json({ error: "GitHub is down" }, 502);
    fireEvent.click(screen.getByRole("button", { name: "Refresh PR status" }));
    expect((await screen.findByRole("alert")).textContent).toContain("showing the last known pull requests");
    expect(screen.getByText(/Open one/)).toBeTruthy();

    answers[path] = held({}).answer;
    fireEvent.click(screen.getByRole("button", { name: "Closed" }));
    expect(screen.queryByText(/Open one/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByText(/Open one/)).toBeTruthy();
  });
});

describe("Jump", () => {
  it("finds agents while GitHub is still answering, and does not claim there is no match", async () => {
    answers[`/api/meshes/${mesh.id}/issues`] = held({ items: [] }).answer;
    answers[`/api/meshes/${mesh.id}/pulls`] = held({ items: [] }).answer;
    await openList();
    fireEvent.click(screen.getByTestId("open-jump"));
    const search = await screen.findByLabelText("Jump to");
    fireEvent.change(search, { target: { value: "uploads" } });
    expect(screen.getByTestId("jump-result-node:7")).toBeTruthy();
    fireEvent.change(search, { target: { value: "nothing-like-this" } });
    expect(await screen.findByTestId("jump-searching")).toBeTruthy();
    expect(screen.queryByText(/No matches/)).toBeNull();
  });
});
