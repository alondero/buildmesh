import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CaptureIdea from "../../src/mobile/screens/CaptureIdea";
import NodeOverview from "../../src/mobile/screens/NodeOverview";
import NodeList from "../../src/mobile/screens/NodeList";
import type { AgentNode, Mesh, Provider } from "../../src/mobile/api";
import startPending from '../../android/app/src/test/resources/mobile-wire/create_node_outcome_start_pending.json';
import startFailed from '../../android/app/src/test/resources/mobile-wire/create_node_outcome_start_failed.json';
import { pullRequestFeed } from './helpers/pullRequestFeed';
const emptyPulls = pullRequestFeed();

const mesh = { id: 1, name: "Buildmesh" } as Mesh;
const provider = {
  id: "anthropic",
  label: "Claude Code",
  capabilities: { supports_prefill: true, accepts_initial_prompt: true, requires_attention_hook: true, supports_passive_turn_watcher: false, is_plain_terminal: false },
} as Provider;
const node = {
  id: 7,
  mesh_id: 1,
  name: "Fix search",
  provider: "anthropic",
  status: "idle",
} as AgentNode;
const callbacks = () => ({ onStarted: vi.fn(), onAuthFailed: vi.fn() });
const response = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/**
 * Issue #2331: `/api/nodes/create` answers a typed outcome, not a bare node,
 * because the server may commit the node row and then fail to start the
 * process. Tests that mock a *successful* launch must return `active`.
 */
const created = (launched: AgentNode = node) => ({
  outcome: "active",
  node: launched,
  operation_key: "op-test",
});

it('restores a question from the node snapshot without waiting for a WebSocket event', async () => {
  const waiting = { ...node, status: 'awaiting_input', lifecycle: {
    session_id: 7, status: 'awaiting_input', kind: 'question_requested', message: 'Which branch should I use?',
    semantic_turn: null, signal_health: 'ok', timestamp: '2026-09-29T12:00:00Z',
  } } as AgentNode;
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(response(
    url === '/api/nodes' ? [waiting] : url.includes('/pulls') ? emptyPulls : { ticket: 'test' },
  ))));
  render(<NodeOverview node={waiting} visitId={1} onBack={vi.fn()} onTerminal={vi.fn()}
    onChanges={vi.fn()} onAuthFailed={vi.fn()} />);
  expect(await screen.findByText('Which branch should I use?')).toBeTruthy();
  expect(screen.getByText(/Needs an answer/)).toBeTruthy();
});

it('replaces a WebSocket request with the current request after reconnect polling', async () => {
  const sockets: Array<{ onmessage?: (event: { data: string }) => void }> = [];
  vi.stubGlobal('WebSocket', class {
    onmessage?: (event: { data: string }) => void;
    constructor() { sockets.push(this); }
    close() {}
  });
  const lifecycle = { type: 'agent-lifecycle', session_id: 7, status: 'awaiting_input',
    kind: 'question_requested', message: 'Request A', semantic_turn: null,
    signal_health: 'ok', timestamp: '2026-09-29T12:00:00Z' };
  let current = { ...node, status: 'awaiting_input', lifecycle };
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(response(
    url === '/api/nodes' ? [current] : url === '/api/meshes' ? [mesh]
      : url === '/api/providers' ? [provider] : { ticket: 'test' },
  ))));
  render(<NodeList onOpenNode={vi.fn()} onOpenAgentNodes={vi.fn()} onOpenIssues={vi.fn()}
    onOffline={vi.fn()} onAuthFailed={vi.fn()} />);
  await waitFor(() => expect(sockets[0]?.onmessage).toBeTypeOf('function'));
  act(() => sockets[0].onmessage?.({ data: JSON.stringify(lifecycle) }));
  expect(await screen.findByText('Request A')).toBeTruthy();
  current = { ...current, lifecycle: { ...lifecycle, message: 'Request B', timestamp: '2026-09-29T12:01:00Z' } };
  act(() => window.dispatchEvent(new Event('online')));
  expect(await screen.findByText('Request B')).toBeTruthy();
  expect(screen.queryByText('Request A')).toBeNull();
});

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("mobile idea capture", () => {
  it("keeps a draft across remounts and sends the selected mesh and initial prompt", async () => {
    const cb = callbacks();
    const fetcher = vi.fn().mockResolvedValue(response(created()));
    vi.stubGlobal("fetch", fetcher);
    const first = render(
      <CaptureIdea meshes={[mesh]} providers={[provider]} {...cb} />,
    );
    expect(screen.getByRole("heading", { name: "New idea" })).toBeTruthy();
    expect(screen.queryByText("What should we build?")).toBeNull();
    fireEvent.change(screen.getByLabelText("Your idea"), {
      target: { value: "Fix search\nKeep keyboard support." },
    });
    first.unmount();
    render(<CaptureIdea meshes={[mesh]} providers={[provider]} {...cb} />);
    expect(
      (screen.getByLabelText("Your idea") as HTMLTextAreaElement).value,
    ).toBe("Fix search\nKeep keyboard support.");
    fireEvent.click(screen.getByText("Start working on this"));
    await waitFor(() => expect(cb.onStarted).toHaveBeenCalledWith(node));
    expect(fetcher.mock.calls[0][0]).toBe("/api/nodes/create");
    const body = JSON.parse(fetcher.mock.calls[0][1].body);
    expect(body).toMatchObject({
      rows: 24,
      cols: 80,
      mesh_id: 1,
      provider: "anthropic",
      prompt: "Fix search\nKeep keyboard support.",
    });
    // Issue #2331: the client mints one key per submission so a retry resolves
    // to the same node instead of creating a duplicate.
    expect(typeof body.operation_key).toBe("string");
    expect(body.operation_key.length).toBeGreaterThan(0);
    expect(localStorage.getItem("buildmesh_mobile_idea")).toBeNull();
    // A successful launch retires the key.
    expect(
      localStorage.getItem("buildmesh_mobile_idea_operation"),
    ).toBeNull();
  });

  it("reuses one operation key across retries of the same submission", async () => {
    const cb = callbacks();
    // First attempt: the response is lost (network failure).
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response({ error: "gateway timeout" }, 504))
      .mockResolvedValue(response(created()));
    vi.stubGlobal("fetch", fetcher);
    render(<CaptureIdea meshes={[mesh]} providers={[provider]} {...cb} />);
    fireEvent.change(screen.getByLabelText("Your idea"), {
      target: { value: "Retryable idea" },
    });

    fireEvent.click(screen.getByText("Start working on this"));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringContaining("gateway timeout"),
    );
    fireEvent.click(screen.getByText("Start working on this"));
    await waitFor(() => expect(cb.onStarted).toHaveBeenCalledWith(node));

    const firstKey = JSON.parse(fetcher.mock.calls[0][1].body).operation_key;
    const secondKey = JSON.parse(fetcher.mock.calls[1][1].body).operation_key;
    expect(secondKey).toBe(firstKey);
  });

  it("starts a new submission when the idea changes so the key is not reused for different content", async () => {
    const fetcher = vi.fn().mockResolvedValue(response({ error: "boom" }, 500));
    vi.stubGlobal("fetch", fetcher);
    render(<CaptureIdea meshes={[mesh]} providers={[provider]} {...callbacks()} />);
    const textarea = screen.getByLabelText("Your idea");

    fireEvent.change(textarea, { target: { value: "First idea" } });
    fireEvent.click(screen.getByText("Start working on this"));
    await screen.findByRole("alert");

    fireEvent.change(textarea, { target: { value: "A different idea" } });
    fireEvent.click(screen.getByText("Start working on this"));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));

    const firstKey = JSON.parse(fetcher.mock.calls[0][1].body).operation_key;
    const secondKey = JSON.parse(fetcher.mock.calls[1][1].body).operation_key;
    expect(secondKey).not.toBe(firstKey);
  });

  it.each([
    { status: 202, outcome: startPending, reason: "App not ready yet" },
    { status: 207, outcome: startFailed, reason: "claude CLI not found" },
  ])("keeps the committed node reachable after HTTP $status", async ({ status, outcome, reason }) => {
    // Issue #2331: the node row exists, so the user must be told that and
    // offered the node — the old copy was identical to a "nothing happened"
    // failure, which invited a duplicate retry.
    const cb = callbacks();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response(outcome, status)),
    );
    render(<CaptureIdea meshes={[mesh]} providers={[provider]} {...cb} />);
    fireEvent.change(screen.getByLabelText("Your idea"), {
      target: { value: "An idea whose CLI is missing" },
    });
    fireEvent.click(screen.getByText("Start working on this"));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Node created but not started");
    expect(alert.textContent).toContain(reason);
    // Staying on this screen is deliberate: `onStarted` navigates away and
    // would take the reason with it.
    expect(cb.onStarted).not.toHaveBeenCalled();
    const open = screen.getByText("Open the node");
    expect(open).toBeTruthy();
    fireEvent.click(open);
    expect(cb.onStarted).toHaveBeenCalledWith(outcome.node);
    // The draft is cleared: the work exists, re-sending it would duplicate it.
    expect(localStorage.getItem("buildmesh_mobile_idea")).toBeNull();
  });

  it("retains text and prevents duplicate launches while pending, then exposes a failure", async () => {
    let resolve!: (value: Response) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<Response>((r) => {
          resolve = r;
        }),
    );
    vi.stubGlobal("fetch", fetcher);
    render(
      <CaptureIdea meshes={[mesh]} providers={[provider]} {...callbacks()} />,
    );
    fireEvent.change(screen.getByLabelText("Your idea"), {
      target: { value: "A useful idea" },
    });
    fireEvent.click(screen.getByText("Start working on this"));
    fireEvent.click(screen.getByText("Starting agent…"));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => resolve(response({ error: "Launch failed" }, 503)));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringContaining("Launch failed"),
    );
    expect(localStorage.getItem("buildmesh_mobile_idea")).toBe("A useful idea");
  });

  it("excludes agents without prompt support and keeps the draft through auth expiry", async () => {
    const cb = callbacks();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ error: "expired" }, 401)),
    );
    render(
      <CaptureIdea
        meshes={[mesh]}
        providers={[
          provider,
          {
            ...provider,
            id: "terminal",
            label: "Terminal",
            capabilities: { supports_prefill: false, accepts_initial_prompt: false },
          } as Provider,
        ]}
        {...cb}
      />,
    );
    expect(screen.queryByRole("option", { name: "Terminal" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Your idea"), {
      target: { value: "Persist this idea" },
    });
    fireEvent.click(screen.getByText("Start working on this"));
    await waitFor(() => expect(cb.onAuthFailed).toHaveBeenCalledOnce());
    expect(localStorage.getItem("buildmesh_mobile_idea")).toBe(
      "Persist this idea",
    );
    expect(cb.onStarted).not.toHaveBeenCalled();
  });
});

describe("mobile work details", () => {
  it("sends a reply without opening the terminal and enforces the encoded body limit", async () => {
    const fetcher = vi.fn((url: string) =>
      Promise.resolve(response(url === "/api/nodes" ? [node] : url.includes('/pulls') ? emptyPulls : { ok: true })),
    );
    vi.stubGlobal("fetch", fetcher);
    const onTerminal = vi.fn();
    render(
      <NodeOverview
        node={node}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={onTerminal}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Reply or give direction"), {
      target: { value: "Continue with the fix" },
    });
    fireEvent.click(screen.getByText("Send reply"));
    expect(
      await screen.findByText("Reply delivered to the terminal."),
    ).toBeTruthy();
    const inputCall = fetcher.mock.calls.find((call) =>
      call[0].endsWith("/input"),
    );
    expect(inputCall?.[0]).toBe("/api/nodes/7/input");
    expect(onTerminal).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Reply or give direction"), {
      target: { value: "🙂".repeat(260) },
    });
    expect(screen.getByText("Send reply")).toHaveProperty("disabled", true);
    expect(screen.getByRole("alert").textContent).toContain("too long");
  });

  it("names the agent once, in the bar, with its status beneath", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(response(url === "/api/nodes" ? [node] : url === "/api/providers" ? [provider] : url.includes('/pulls') ? emptyPulls : [])),
      ),
    );
    const onBack = vi.fn();
    render(
      <NodeOverview
        node={node}
        visitId={1}
        onBack={onBack}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    expect(screen.queryByText("Work details")).toBeNull();
    // The bar is the one visible title; the page heading is for assistive
    // technology only.
    expect(document.querySelector(".appbar-title")?.textContent).toBe("Fix search");
    const subtitle = document.querySelector(".appbar-sub") as HTMLElement;
    expect(subtitle.textContent?.trim()).toBe("Idle");
    expect(subtitle.querySelector('[data-testid="status-glyph"]')?.getAttribute("data-shape")).toBe("ring");
    const headings = screen.getAllByRole("heading", { level: 1 });
    expect(headings.map((h) => h.textContent)).toEqual(["Fix search"]);
    expect(headings[0].className).toContain("visually-hidden");
    expect(screen.getAllByText("Fix search").filter((el) => !el.className.includes("visually-hidden"))).toHaveLength(1);

    // Back is an icon with its accessible name intact.
    const back = screen.getByRole("button", { name: "Back" });
    expect(back.textContent).toBe("");
    expect(back.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);

    // Start review sits with the other actions, beside Open terminal.
    const grid = document.querySelector(".action-grid") as HTMLElement;
    expect(Array.from(grid.querySelectorAll(":scope > button"), (b) => b.textContent)).toEqual([
      "Review changes",
      "Open terminal",
      "Start review…",
    ]);
  });

  it("pins the reply composer under the page, labelled and described off-screen", async () => {
    let current = node;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(response(url === "/api/nodes" ? [current] : url.includes('/pulls') ? emptyPulls : [])),
      ),
    );
    const view = render(
      <NodeOverview
        node={node}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    const main = screen.getByRole("main");
    const form = document.querySelector("form.reply-panel") as HTMLFormElement;
    // A sibling after the scroller, not a child of it.
    expect(main.contains(form)).toBe(false);
    expect(main.nextElementSibling).toBe(form);

    const reply = screen.getByLabelText("Reply or give direction") as HTMLTextAreaElement;
    expect(reply.id).toBe("agent-reply");
    expect(form.contains(reply)).toBe(true);
    expect(form.querySelector('label[for="agent-reply"]')?.className).toContain("visually-hidden");
    const hint = document.getElementById("agent-reply-hint") as HTMLElement;
    expect(reply.getAttribute("aria-describedby")).toBe("agent-reply-hint");
    expect(hint.className).toContain("visually-hidden");
    expect(hint.textContent).toBe("Sends text followed by Enter to this agent's terminal.");
    expect(reply.placeholder).toBe("Tell the agent what to do next…");
    expect(reply.disabled).toBe(false);

    // A working agent cannot be replied to, and the placeholder says when.
    view.unmount();
    current = { ...node, status: "running" };
    render(
      <NodeOverview
        node={current}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    const blocked = screen.getByLabelText("Reply or give direction") as HTMLTextAreaElement;
    expect(blocked.placeholder).toBe("Available when idle or waiting");
    expect(blocked.disabled).toBe(true);
    expect(document.getElementById("agent-reply-hint")?.textContent).toBe(
      "Replies become available when the agent is idle or waiting for input.",
    );
  });

  it("disables replies when a refreshed agent has disappeared", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(response([]))),
    );
    render(
      <NodeOverview
        node={node}
        visitId={1}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringContaining("no longer available"),
    );
    expect(screen.getByText("Send reply")).toHaveProperty("disabled", true);
  });

  it("clears a persisted reply if delivery finishes after details unmount", async () => {
    let resolveInput!: (value: Response) => void;
    const inputResponse = new Promise<Response>((resolve) => {
      resolveInput = resolve;
    });
    const fetcher = vi.fn((url: string) =>
      url.endsWith("/input")
        ? inputResponse
        : Promise.resolve(response(url.includes('/pulls') ? emptyPulls : [node])),
    );
    vi.stubGlobal("fetch", fetcher);
    const onDraftChange = vi.fn();
    const onReplySendingChange = vi.fn();
    const onReplyNoticeChange = vi.fn();
    const view = render(
      <NodeOverview
        node={node}
        visitId={1}
        draft="Check the deployment logs"
        replySending={false}
        replyNotice=""
        onDraftChange={onDraftChange}
        onReplySendingChange={onReplySendingChange}
        onReplyNoticeChange={onReplyNoticeChange}
        onBack={vi.fn()}
        onTerminal={vi.fn()}
        onChanges={vi.fn()}
        onAuthFailed={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText("Send reply"));
    await waitFor(() =>
      expect(onReplySendingChange).toHaveBeenCalledWith(true, node.id, 1),
    );
    view.unmount();

    await act(async () => resolveInput(response({ ok: true })));

    expect(onDraftChange).toHaveBeenLastCalledWith("", node.id, 1);
    expect(onReplyNoticeChange).toHaveBeenLastCalledWith(
      "Reply delivered to the terminal.",
      node.id,
      1,
    );
    expect(onReplySendingChange).toHaveBeenLastCalledWith(false, node.id, 1);
  });
});


it('shows a static live-status limit in work details without a fault warning', async () => {
  const limitedNode = { ...node, provider: 'perch', signal_health: 'unavailable' } as AgentNode;
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(response(
    url === '/api/providers'
      ? [{ ...provider, id: 'perch', label: 'Perch', capabilities: { requires_attention_hook: false, supports_passive_turn_watcher: false, is_plain_terminal: false } }]
      : url === '/api/nodes'
        ? [limitedNode]
        : url.includes('/pulls')
          ? emptyPulls
          : { ticket: 'test' },
  ))));
  render(<NodeOverview node={limitedNode} visitId={1} onBack={vi.fn()} onTerminal={vi.fn()}
    onChanges={vi.fn()} onAuthFailed={vi.fn()} />);
  expect(await screen.findByText('Limited live status')).toBeTruthy();
  expect(Array.from(document.querySelectorAll('.health-note')).some((el) => el.textContent?.includes('Live status'))).toBe(false);
});

it("surfaces errors and degraded signals before normal work, and searches agents by mesh", async () => {
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
  const nodes = [
    { ...node, status: "awaiting_input" },
    { ...node, id: 8, mesh_id: 2, name: "Deploy Preview", status: "error" },
    { ...node, id: 9, name: "Missing signals", signal_health: "unavailable" },
    { ...node, id: 10, provider: "perch", name: "Limited status", signal_health: "unavailable" },
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      Promise.resolve(
        response(
          url === "/api/nodes"
            ? nodes
            : url === "/api/meshes"
              ? [mesh, { ...mesh, id: 2, name: "Website" }]
              : url === "/api/providers"
                ? [provider, { ...provider, id: "perch", label: "Perch", capabilities: { requires_attention_hook: false, supports_passive_turn_watcher: false, is_plain_terminal: false } }]
                : { ticket: "test" },
        ),
      ),
    ),
  );
  render(
    <NodeList
      onOpenNode={vi.fn()}
      onOpenAgentNodes={vi.fn()}
      onOpenIssues={vi.fn()}
      onOffline={vi.fn()}
      onAuthFailed={vi.fn()}
    />,
  );
  await screen.findByTestId("node-list");
  // One list, one title: the old Overview and Work screens are merged.
  expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual(["Agents"]);
  expect(screen.queryByRole("button", { name: "Overview", exact: true })).toBeNull();
  expect(screen.queryByRole("button", { name: "Work", exact: true })).toBeNull();
  // Rows outside their mesh's own section name the mesh, without a prefix.
  expect(screen.getByTestId("node-8").textContent).toContain(" · Website");
  expect(screen.getByTestId("node-8").textContent).not.toContain("Mesh:");
  expect(screen.getByTestId("attn-card-7").querySelector(".node-attention-meta")?.textContent).toBe(
    "Buildmesh · No branch reported · Claude Code",
  );
  expect(
    screen.getByRole("region", { name: "Problems" }).textContent,
  ).toContain("Deploy Preview");
  expect(
    screen.getByRole("region", { name: "Problems" }).textContent,
  ).toContain("Missing signals");
  expect(
    screen.getByRole("region", { name: "Problems" }).textContent,
  ).not.toContain("Limited status");
  fireEvent.change(screen.getByLabelText("Search agents"), {
    target: { value: "nothing matches" },
  });
  expect(screen.queryByTestId("node-7")).toBeNull();
  expect(screen.getByText("No agents match. Try another search or filter.")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Search agents"), {
    target: { value: "Buildmesh" },
  });
  // A search lists plain rows under their mesh, attention nodes included,
  // and leaves out the mesh with no match.
  expect(screen.getByTestId("mesh-section-1").contains(screen.getByTestId("node-7"))).toBe(true);
  expect(screen.queryByTestId("attn-card-7")).toBeNull();
  expect(screen.queryByRole("region", { name: "Problems" })).toBeNull();
  expect(screen.queryByTestId("mesh-section-2")).toBeNull();
});

it("keeps Capture mounted until a pending launch is confirmed", async () => {
  let finish!: (value: Response) => void;
  const onOpenNode = vi.fn();
  const onOpenUsage = vi.fn();
  const fetcher = vi.fn((url: string) => {
    if (url === "/api/nodes/create")
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    return Promise.resolve(
      response(
        url === "/api/nodes"
          ? [node]
          : url === "/api/meshes"
            ? [mesh]
            : url === "/api/providers"
              ? [provider]
              : { ticket: "test" },
      ),
    );
  });
  vi.stubGlobal("fetch", fetcher);
  render(
    <NodeList
      onOpenNode={onOpenNode}
      onOpenUsage={onOpenUsage}
      onOpenAgentNodes={vi.fn()}
      onOpenIssues={vi.fn()}
      onOffline={vi.fn()}
      onAuthFailed={vi.fn()}
    />,
  );
  await screen.findByTestId("node-list");
  fireEvent.click(screen.getByRole("button", { name: "Capture", exact: true }));
  fireEvent.change(screen.getByLabelText("Your idea"), {
    target: { value: "Do this once" },
  });
  fireEvent.click(screen.getByText("Start working on this"));
  const work = screen.getByRole("button", { name: "Agents", exact: true });
  expect(work).toHaveProperty("disabled", true);
  const usage = screen.getByRole("button", { name: "Usage", exact: true });
  expect(usage).toHaveProperty("disabled", true);
  fireEvent.click(usage);
  expect(onOpenUsage).not.toHaveBeenCalled();
  fireEvent.click(work);
  expect(screen.getByLabelText("Your idea")).toBeTruthy();
  await act(async () => finish(response(created())));
  expect(onOpenNode).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem("buildmesh_mobile_idea")).toBeNull();
  expect(work).toHaveProperty("disabled", false);
  expect(usage).toHaveProperty("disabled", false);
});

it("remembers the chosen destination when returning to a captured idea", () => {
  const props = {
    meshes: [mesh, { ...mesh, id: 2, name: "Website" }],
    providers: [provider],
    ...callbacks(),
  };
  const first = render(<CaptureIdea {...props} />);
  fireEvent.change(screen.getByLabelText("Work in"), {
    target: { value: "2" },
  });
  fireEvent.change(screen.getByLabelText("Your idea"), {
    target: { value: "Improve the website" },
  });
  first.unmount();
  render(<CaptureIdea {...props} />);
  expect(screen.getByLabelText("Work in")).toHaveProperty("value", "2");
  expect(screen.getByLabelText("Your idea")).toHaveProperty(
    "value",
    "Improve the website",
  );
});

it("makes stale destinations explicit and allows choosing the only available replacement", () => {
  localStorage.setItem(
    "buildmesh_mobile_idea_destination",
    JSON.stringify({ meshId: "99", providerId: "deleted" }),
  );
  localStorage.setItem(
    "buildmesh_mobile_idea",
    "An idea for the replacement mesh",
  );
  render(
    <CaptureIdea meshes={[mesh]} providers={[provider]} {...callbacks()} />,
  );
  expect(
    screen.getByText("Previous mesh unavailable — choose a mesh"),
  ).toBeTruthy();
  expect(
    screen.getByText("Previous agent unavailable — choose an agent"),
  ).toBeTruthy();
  expect(screen.getByText("Start working on this")).toHaveProperty(
    "disabled",
    true,
  );
  fireEvent.change(screen.getByLabelText("Work in"), {
    target: { value: "1" },
  });
  fireEvent.change(screen.getByLabelText("Agent"), {
    target: { value: "anthropic" },
  });
  expect(screen.getByText("Start working on this")).toHaveProperty(
    "disabled",
    false,
  );
});
