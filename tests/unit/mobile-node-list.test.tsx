/**
 * NodeList: archived nodes are hidden, awaiting-input nodes are pinned in
 * the attention section with a readable status label, and an auth failure
 * (revoked token) routes to onAuthFailed instead of the offline overlay.
 * Issue #815 — the spawn picker consumes the live `listProviders()` rows
 * (First-class / Proxied providers, harness ordering) rather than a
 * hardcoded fallback, so newly-configured harnesses reach mobile.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import startPending from '../../android/app/src/test/resources/mobile-wire/create_node_outcome_start_pending.json';
import startFailed from '../../android/app/src/test/resources/mobile-wire/create_node_outcome_start_failed.json';
import NodeList, { NodeRow } from "../../src/mobile/screens/NodeList";
import { getMeshColor } from "../../src/lib/meshColors";
import type {
  AgentNode,
  Mesh,
  NodeStatus,
  Provider,
} from "../../src/mobile/api";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

let sockets: FakeWebSocket[] = [];

class FakeWebSocket {
  url: string;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: unknown) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    sockets.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
}

const mesh: Mesh = {
  id: 1,
  name: "buildmesh",
  path: "/tmp/repo",
  created_at: "2026-06-11T00:00:00Z",
  scratchpad: "",
  sandbox: false,
};

function makeNode(id: number, status: NodeStatus): AgentNode {
  return {
    id,
    mesh_id: 1,
    name: `node-${id}`,
    path: "/tmp/wt",
    branch: null,
    provider: "anthropic",
    status,
    cli_session_id: null,
    created_at: "2026-06-11T00:00:00Z",
  };
}

/**
 * An awaiting-input node carrying the lifecycle observation that decides its
 * reply controls (issue #1966). Without one the card cannot claim a yes/no
 * decision, so a test that exercises the approval chips must say the harness
 * asked for a permission.
 */
function waitingNode(
  id: number,
  overrides: Partial<NonNullable<AgentNode["lifecycle"]>> = {},
  status: NodeStatus = "awaiting_input",
): AgentNode {
  return {
    ...makeNode(id, status),
    lifecycle: {
      session_id: id,
      provider: "anthropic",
      kind: "permission_requested",
      message: "Allow npm install?",
      provider_event: "PermissionRequest",
      provider_session_id: null,
      completion_reason: null,
      transcript_path: null,
      timestamp: "2026-06-11T00:00:00Z",
      signal_health: "ok",
      semantic_turn: null,
      ...overrides,
      status,
    },
  };
}

function mockApi(
  nodes: AgentNode[],
  opts?: { status?: number; providers?: Provider[]; meshes?: Mesh[] },
) {
  const status = opts?.status ?? 200;
  const providers = opts?.providers;
  const fn = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const ok = status >= 200 && status < 300;
    let body: unknown;
    if (url.includes("/api/ws-ticket")) body = { ticket: "t" };
    else if (url.includes("/api/meshes")) body = opts?.meshes ?? [mesh];
    else if (url.includes("/api/nodes/") && url.includes("/input")) body = { ok: true };
    else if (url.includes("/api/nodes")) body = nodes;
    else if (url.includes("/api/providers")) body = providers ?? [];
    else body = [];
    // Suppress the unused-init lint while keeping init visible to test
    // assertions (it carries the POST body for the /input route).
    void init;
    return {
      ok,
      status,
      json: async () => (ok ? body : { error: "nope" }),
    };
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

const noop = () => {};

const QUICK_NODE = makeNode(31, "idle");

/**
 * A fetch stub whose `/api/nodes/create` responses are supplied in order, so a
 * test can drive a quick-create failure and then its retry (issue #2331).
 */
function quickCreateFetch(createResponses: { ok: boolean; status: number; json: () => Promise<unknown> }[]) {
  let create = 0;
  const fn = vi.fn().mockImplementation(async (url: string) => {
    if (url.includes("/api/nodes/create")) {
      const next = createResponses[Math.min(create, createResponses.length - 1)];
      create += 1;
      return next;
    }
    if (url.includes("/api/ws-ticket")) return { ok: true, status: 200, json: async () => ({ ticket: "t" }) };
    if (url.includes("/api/meshes")) return { ok: true, status: 200, json: async () => [mesh] };
    if (url.includes("/api/nodes")) return { ok: true, status: 200, json: async () => [] };
    if (url.includes("/api/providers"))
      return { ok: true, status: 200, json: async () => [QUICK_PROVIDER] };
    return { ok: true, status: 200, json: async () => ({}) };
  });
  vi.stubGlobal("fetch", fn);
  return { fetch: fn, mesh, provider: QUICK_PROVIDER };
}

const QUICK_PROVIDER = {
  id: "claude",
  label: "Claude Code",
  provider_id: "anthropic",
  is_proxied: false,
  capabilities: { supports_prefill: true, accepts_initial_prompt: true },
} as unknown as Provider;

describe("NodeList", () => {
  beforeEach(() => {
    localStorage.clear();
    sockets = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * The real-SPA driver in `tests/integration/ui-shot-node-status.steps.mjs`
   * needs a running dev backend, so nothing in the automated suite proves its
   * selectors resolve. That gap once shipped a driver whose positive
   * assertions could only time out and whose `toHaveCount(0)` negatives passed
   * vacuously (#1966 review) — Playwright's `getByTestId` matches the whole
   * attribute, so `attn-approve` never matches the rendered
   * `attn-approve-2`.
   *
   * This test closes that gap: it renders each request kind for real, collects
   * the `data-testid` values actually in the DOM, and checks every selector the
   * driver uses against them. A positive assertion must name an element that
   * exists; a `toHaveCount(0)` must name one that does not. Renaming a testid
   * in the component without updating the driver now fails here.
   */
  it("keeps the real-SPA driver's selectors in sync with the rendered cards (issue #1966)", async () => {
    const CARDS = [
      {
        driver: "questionCard",
        node: "question",
        id: 3,
        lifecycle: {
          kind: "question_requested" as const,
          provider_event: "PreToolUse",
          message: "Should the deployment target staging or production?",
          request: { choices: ["Staging", "Production"] },
        },
      },
      {
        driver: "permissionCard",
        node: "permission",
        id: 4,
        lifecycle: { kind: "permission_requested" as const },
      },
      {
        driver: "unknownCard",
        node: "unknown",
        id: 5,
        // Mirrors the driver's raw Notification body: the route cannot
        // classify it, so the observation commits `input_required` at degraded
        // health — a request the user is needed for, with no kind to justify
        // yes/no chips.
        lifecycle: { kind: "input_required", signal_health: "degraded" },
      },
    ];

    // The driver's own source, read so the check below cannot drift from it.
    const source = readFileSync(
      path.join(REPO_ROOT, "tests", "integration", "ui-shot-node-status.steps.mjs"),
      "utf8",
    );

    for (const card of CARDS) {
      // Collect the driver's lines for this card: from its `const <driver> =`
      // declaration until a line that scopes to a different card. A line
      // belongs to this card only if every `*Card` handle it mentions is this
      // one — so the replacement-request section, which goes back to
      // `questionCard`, correctly re-attaches to the question card instead of
      // being swallowed by whichever block it happens to follow.
      const lines = source.split("\n");
      const start = lines.findIndex((line) =>
        line.includes(`const ${card.driver} =`),
      );
      expect(
        start,
        `${card.driver} must still be declared in the driver`,
      ).toBeGreaterThan(-1);
      const owned: string[] = [];
      for (const line of lines.slice(start)) {
        const handles = Array.from(
          line.matchAll(/\b(\w+Card)\b/g),
          (m) => m[1],
        );
        if (handles.some((handle) => handle !== card.driver)) break;
        owned.push(line);
      }

      mockApi([waitingNode(card.id, card.lifecycle)]);
      render(
        <NodeList
          onOpenNode={noop}
          onOpenAgentNodes={noop}
          onOpenIssues={noop}
          onOffline={noop}
          onAuthFailed={noop}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId(`attn-card-${card.id}`)).toBeTruthy();
      });
      const rendered = new Set(
        Array.from(document.querySelectorAll("[data-testid]"), (el) =>
          el.getAttribute("data-testid") as string,
        ),
      );
      const unrender = () => {
        act(() => cleanup());
        sockets = [];
      };

      // Resolve the driver's template literal, e.g. `attn-approve-${question.id}`.
      // Every `${<node>.id}` is substituted from the fixture ids, so a selector
      // that is cross-wired to the wrong node still resolves to a real
      // element and is checked honestly. An unresolvable placeholder is a
      // failure, not a skip: a selector that cannot be evaluated must never
      // pass as "correctly absent".
      const ids = Object.fromEntries(CARDS.map((c) => [c.node, String(c.id)]));
      const resolve = (raw: string) =>
        raw.replaceAll(/\$\{(\w+)\.id\}/g, (_m, node: string) => ids[node] ?? `«unresolved:${node}»`);

      // Each driver assertion is one line. A line whose matcher is
      // `toHaveCount(0)` claims the card does NOT render that element; every
      // other matcher claims it does.
      //
      // Both quote styles are matched. An earlier version of this test only
      // recognised backticks and therefore skipped every single-quoted selector
      // — which is exactly how the broken locators slipped through, so the
      // filter has to be a superset of what the driver can write.
      const assertionLines = owned
        .map((line) => line.trim())
        .filter((line) => line.includes("getByTestId("));

      expect(
        assertionLines.length,
        `${card.driver} has assertions to check`,
      ).toBeGreaterThan(0);

      for (const line of assertionLines) {
        const match = line.match(/getByTestId\((['`])([^'`]+)\1\)/);
        expect(
          match,
          `could not read the selector out of: ${line}`,
        ).not.toBeNull();
        const selector = resolve(match![2]);
        expect(
          selector,
          `selector in "${line}" references a node the fixture does not define`,
        ).not.toMatch(/«unresolved:/);
        const absent = /toHaveCount\(\s*0\s*\)/.test(line);
        const found = rendered.has(selector);
        if (absent) {
          expect(
            found,
            `${card.driver}: driver asserts ${selector} is absent, but the card renders it`,
          ).toBe(false);
        } else {
          expect(
            found,
            `${card.driver}: driver asserts on ${selector}, which the card does not render (rendered: ${[...rendered].join(", ")})`,
          ).toBe(true);
        }
      }
      unrender();
    }
  });

  it("hides archived nodes and pins awaiting-input nodes in the attention section", async () => {
    mockApi([
      makeNode(1, "running"),
      makeNode(2, "archived"),
      makeNode(3, "awaiting_input"),
    ]);

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("node-list")).toBeTruthy();
    });

    // Archived node never renders.
    expect(screen.queryByTestId("node-2")).toBeNull();
    // Awaiting-input node is pinned in the attention section with a readable
    // status label.
    const attention = screen.getByTestId("attention-section");
    expect(attention.textContent).toContain("node-3");
    // The section heading states why these agents are pinned above the
    // regular mesh groups.
    expect(attention.textContent).toContain("Waiting for input");
    // …and it appears EXACTLY ONCE overall — it must NOT also be rendered
    // under its mesh bucket (regression for the duplicate-row bug, #807).
    expect(screen.getAllByTestId("node-3")).toHaveLength(1);
    // Running node renders normally.
    expect(screen.getByTestId("node-1")).toBeTruthy();
  });

  it("triage card shows repo, branch, prompt placeholder and one-tap chips (issue #1377)", async () => {
    mockApi([{ ...waitingNode(3), branch: "feature/deck" }]);

    const onOpenNode = vi.fn();
    render(
      <NodeList
        onOpenNode={onOpenNode}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("attention-deck")).toBeTruthy();
    });

    // Repo (mesh name) + branch on the card body.
    const body = screen.getByTestId("node-3");
    expect(body.querySelector(".node-attention-meta")?.textContent).toBe(
      "buildmesh · feature/deck · anthropic",
    );
    expect(body.textContent).not.toContain("Mesh:");
    expect(body.textContent).not.toContain("⎇");
    // A permission observation carries the request text.
    expect(screen.getByTestId("attn-prompt-3").textContent).toContain(
      "Allow npm install?",
    );
    // The two action chips, because the harness asked for a decision.
    expect(screen.getByTestId("attn-approve-3").textContent).toContain(
      "Approve (Y)",
    );
    expect(screen.getByTestId("attn-reject-3").textContent).toContain(
      "Reject (N)",
    );
    expect(screen.queryByTestId("attn-open-3")).toBeNull();

    // Focus (card body) opens the node's terminal.
    fireEvent.click(screen.getByTestId("node-3"));
    expect(onOpenNode).toHaveBeenCalledTimes(1);
    expect(onOpenNode.mock.calls[0][0].id).toBe(3);
  });

  it("offers an open-to-answer action and no yes/no chips for a question (issue #1966)", async () => {
    mockApi([
      waitingNode(3, {
        kind: "question_requested",
        provider_event: "PreToolUse",
        message: "Should the deployment target staging or production?",
      }),
    ]);

    const onOpenNode = vi.fn();
    render(
      <NodeList
        onOpenNode={onOpenNode}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("attention-deck")).toBeTruthy();
    });

    // The question text is on the card…
    expect(screen.getByTestId("attn-prompt-3").textContent).toContain(
      "Should the deployment target staging or production?",
    );
    // …and the ONLY control is the explicit open-to-answer action. Approving
    // or rejecting a question would send y/n at a prompt Buildmesh never read.
    expect(screen.queryByTestId("attn-approve-3")).toBeNull();
    expect(screen.queryByTestId("attn-reject-3")).toBeNull();
    const open = screen.getByTestId("attn-open-3");
    expect(open.textContent).toContain("Open to answer");
    // No choice list without a request schema from the harness.
    expect(screen.queryByTestId("attn-choices-3")).toBeNull();

    fireEvent.click(open);
    expect(onOpenNode).toHaveBeenCalledTimes(1);
    expect(onOpenNode.mock.calls[0][1]).toContain("staging or production");
  });

  it("tapping an enumerated answer prefills the composer without sending a keystroke (issue #3170)", async () => {
    const fetch = mockApi([
      waitingNode(3, {
        kind: "question_requested",
        provider_event: "PreToolUse",
        message: "Where should this deploy?",
        request: { choices: ["Staging", "Production"] },
      }),
    ]);
    const onOpenNode = vi.fn();

    render(
      <NodeList
        onOpenNode={onOpenNode}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("attention-deck")).toBeTruthy();
    });

    const choices = screen.getByTestId("attn-choices-3");
    expect(choices.textContent).toContain("Staging");
    expect(choices.textContent).toContain("Production");
    expect(choices.querySelectorAll("button")).toHaveLength(2);
    fireEvent.click(within(choices).getByText("Staging"));
    expect(onOpenNode).toHaveBeenCalledTimes(1);
    expect(onOpenNode.mock.calls[0][0].id).toBe(3);
    expect(onOpenNode.mock.calls[0][1]).toContain("Where should this deploy?");
    expect(onOpenNode.mock.calls[0][2]).toBe("Staging");
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/input"))).toBe(false);
    expect(screen.getByTestId("attn-open-3")).toBeTruthy();
  });

  it("never infers yes/no semantics for an unclassified input request (issue #1966)", async () => {
    // A node marked awaiting_input with no observation at all: the user is
    // needed, but nothing says what for. Less evidence than a question, so
    // the same refusal to guess.
    mockApi([makeNode(3, "awaiting_input")]);

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("attention-deck")).toBeTruthy();
    });

    expect(screen.queryByTestId("attn-approve-3")).toBeNull();
    expect(screen.queryByTestId("attn-reject-3")).toBeNull();
    expect(screen.getByTestId("attn-open-3").textContent).toContain(
      "Open to respond",
    );
  });

  it("Approve/Reject chips POST y/n+Enter to /api/nodes/{id}/input (issue #1377)", async () => {
    // The chips send a one-shot POST — not a terminal WS — because the
    //    previous WS-based path was racing the server's read loop and could
    //    drop the keystroke before delivery. The 200 OK on the POST is the
    //    delivery proof. (#1377, post-review rewrite)
    const fetch = mockApi([waitingNode(3)]);

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("attention-deck")).toBeTruthy();
    });

    // Approve: the chip must POST `{"seq":"y\r"}` to the dedicated input
    // route — the `\r` is what makes the server autoclear the attention state.
    fireEvent.click(screen.getByTestId("attn-approve-3"));
    let approveCall: { url: string; body: unknown } | undefined;
    await waitFor(() => {
      const call = fetch.mock.calls.find(
        (c) => typeof c[0] === "string" && c[0].includes("/api/nodes/3/input"),
      );
      expect(call).toBeTruthy();
      approveCall = call as unknown as { url: string; body: unknown };
    });
    const [url, init] = approveCall! as [string, RequestInit];
    expect(url).toBe("/api/nodes/3/input");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ seq: "y\r" });
    // Delivered → the chip flips to the action-specific success label.
    // Issue #1377, post-review: the chip tracks WHICH action was sent (not
    // a boolean "Sent ✓" that masquerades on both buttons), and BOTH chips
    // are disabled once any action has been delivered.
    await waitFor(() => {
      expect(screen.getByTestId("attn-approve-3").textContent).toContain(
        "Approved",
      );
    });
    expect(
      (screen.getByTestId("attn-approve-3") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByTestId("attn-reject-3") as HTMLButtonElement).disabled,
    ).toBe(true);
    // Critical: NO terminal WS was opened for this one-shot tap.
    expect(
      sockets.find((s) => s.url.includes("/ws/terminal/3")),
    ).toBeUndefined();
  });

  it("Reject chip POSTs n+Enter to /api/nodes/{id}/input (issue #1377)", async () => {
    const fetch = mockApi([waitingNode(5)]);

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("attention-deck")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("attn-reject-5"));
    await waitFor(() => {
      expect(
        fetch.mock.calls.find(
          (c) => typeof c[0] === "string" && c[0].includes("/api/nodes/5/input"),
        ),
      ).toBeTruthy();
    });
    const [url, init] = fetch.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].includes("/api/nodes/5/input"),
    ) as [string, RequestInit];
    expect(url).toBe("/api/nodes/5/input");
    expect(JSON.parse(String(init.body))).toEqual({ seq: "n\r" });
    // No terminal WS opened.
    expect(
      sockets.find((s) => s.url.includes("/ws/terminal/5")),
    ).toBeUndefined();
  });

  it("keeps request text with its authoritative snapshot until the node resumes (issue #1377)", async () => {
    const node = makeNode(3, "awaiting_input");
    mockApi([node]);
    render(<NodeList onOpenNode={noop} onOpenAgentNodes={noop} onOpenIssues={noop} onOffline={noop} onAuthFailed={noop} />);
    await waitFor(() => expect(screen.getByTestId("attention-deck")).toBeTruthy());
    const eventsSocket = sockets.find((s) => s.url.includes("/ws/events"));
    expect(eventsSocket).toBeTruthy();
    node.lifecycle = {
      session_id: 3, provider: "anthropic", kind: "permission_requested",
      status: "awaiting_input", message: "Allow npm install?", provider_event: "PermissionRequest",
      provider_session_id: null, completion_reason: null, transcript_path: null,
      timestamp: "2026-06-11T00:00:00Z", signal_health: "ok",
      semantic_turn: { node_id: 3, kind: "permission_request", description: "Allow npm install?" },
    };
    await act(async () => {
      eventsSocket!.onmessage?.({ data: JSON.stringify({ type: "agent-lifecycle", ...node.lifecycle }) });
    });
    expect(screen.getByTestId("attn-prompt-3").textContent).toContain("Allow npm install?");
    // A delayed legacy clear cannot erase the current authoritative request.
    await act(async () => {
      eventsSocket!.onmessage?.({ data: JSON.stringify({ type: "attention-cleared", session_id: 3 }) });
    });
    expect(screen.getByTestId("attn-prompt-3").textContent).toContain("Allow npm install?");
    node.status = "running";
    node.lifecycle = { ...node.lifecycle, status: "running", kind: "work_resumed", semantic_turn: null };
    await act(async () => {
      eventsSocket!.onmessage?.({ data: JSON.stringify({ type: "agent-lifecycle", ...node.lifecycle }) });
    });
    expect(screen.queryByTestId("attn-prompt-3")).toBeNull();
  });

  it("pull-to-refresh refetches the node list (issue #1377)", async () => {
    let nodesCalls = 0;
    const fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/nodes")) {
        nodesCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => [makeNode(1, "running")],
        };
      }
      if (url.includes("/api/meshes")) {
        return { ok: true, status: 200, json: async () => [mesh] };
      }
      if (url.includes("/api/ws-ticket")) {
        return { ok: true, status: 200, json: async () => ({ ticket: "t" }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    });
    vi.stubGlobal("fetch", fetch);

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("node-list")).toBeTruthy();
    });
    const before = nodesCalls;
    expect(before).toBeGreaterThanOrEqual(1);

    // Drag down 200px at the top of the list — damped to 80px, past the
    // 64px threshold. jsdom keeps scrollTop at 0, exactly the "at top"
    // precondition.
    const scroller = screen.getByTestId("node-list");
    fireEvent.touchStart(scroller, { touches: [{ clientY: 200 }] });
    fireEvent.touchMove(scroller, { touches: [{ clientY: 400 }] });
    // Mid-pull the indicator shows the release affordance.
    expect(screen.getByTestId("pull-indicator-label").textContent).toBe(
      "Release to refresh",
    );
    fireEvent.touchEnd(scroller, { changedTouches: [{ clientY: 400 }] });

    await waitFor(() => {
      expect(nodesCalls).toBeGreaterThan(before);
    });
  });

  it("small vertical drags do not trigger pull-to-refresh (issue #1377)", async () => {
    let nodesCalls = 0;
    const fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/nodes")) {
        nodesCalls += 1;
        return { ok: true, status: 200, json: async () => [] };
      }
      if (url.includes("/api/meshes")) {
        return { ok: true, status: 200, json: async () => [mesh] };
      }
      if (url.includes("/api/ws-ticket")) {
        return { ok: true, status: 200, json: async () => ({ ticket: "t" }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    });
    vi.stubGlobal("fetch", fetch);

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("node-list")).toBeTruthy();
    });
    const before = nodesCalls;

    const scroller = screen.getByTestId("node-list");
    // 100px raw → 40px damped, below the 64px threshold.
    fireEvent.touchStart(scroller, { touches: [{ clientY: 200 }] });
    fireEvent.touchMove(scroller, { touches: [{ clientY: 300 }] });
    fireEvent.touchEnd(scroller, { changedTouches: [{ clientY: 300 }] });

    await act(async () => {
      await Promise.resolve();
    });
    expect(nodesCalls).toBe(before);
  });

  it("ignores horizontal strokes on the deck (axis lock, issue #1377 review)", async () => {
    // The attention deck is a horizontal carousel — a slight downward
    // diagonal on the deck must NOT hijack the gesture into a refresh.
    // The pull-to-refresh hook now anchors on (x, y) and requires dy to
    // dominate dx by DOMINANT_RATIO before engaging.
    let nodesCalls = 0;
    const fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/nodes")) {
        nodesCalls += 1;
        return { ok: true, status: 200, json: async () => [] };
      }
      if (url.includes("/api/meshes")) {
        return { ok: true, status: 200, json: async () => [mesh] };
      }
      if (url.includes("/api/ws-ticket")) {
        return { ok: true, status: 200, json: async () => ({ ticket: "t" }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    });
    vi.stubGlobal("fetch", fetch);

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("node-list")).toBeTruthy();
    });
    const before = nodesCalls;

    const scroller = screen.getByTestId("node-list");
    // Start at (100, 100), end at (260, 140) — dx=160 (horizontal) clearly
    // dominates dy=40 (vertical). Pre-fix this would have triggered a
    // partial pull (~16px damped) which would have re-rendered the deck on
    // every touchmove. Post-fix the hook drops the anchor.
    fireEvent.touchStart(scroller, { touches: [{ clientX: 100, clientY: 100 }] });
    fireEvent.touchMove(scroller, { touches: [{ clientX: 260, clientY: 140 }] });
    fireEvent.touchEnd(scroller, {
      changedTouches: [{ clientX: 260, clientY: 140 }],
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(nodesCalls).toBe(before);
    // The pull indicator must NOT have rendered for a horizontal stroke.
    expect(screen.queryByTestId("pull-indicator")).toBeNull();
  });

  it("refreshes the list on a vertical drag (axis-locked pull-to-refresh, issue #1377)", async () => {
    // Companion to the axis-lock test: a vertical stroke (dy dominates dx
    // by 5x) MUST still trigger the refresh. The lock is one-sided — it
    // only DROPS the anchor when horizontal wins.
    let nodesCalls = 0;
    const fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/nodes")) {
        nodesCalls += 1;
        return { ok: true, status: 200, json: async () => [] };
      }
      if (url.includes("/api/meshes")) {
        return { ok: true, status: 200, json: async () => [mesh] };
      }
      if (url.includes("/api/ws-ticket")) {
        return { ok: true, status: 200, json: async () => ({ ticket: "t" }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    });
    vi.stubGlobal("fetch", fetch);

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("node-list")).toBeTruthy();
    });
    const before = nodesCalls;

    const scroller = screen.getByTestId("node-list");
    // 200px down, 5px sideways — dy=200 clearly dominates dx=5. Damp to
    // 80px, past the 64px threshold.
    fireEvent.touchStart(scroller, {
      touches: [{ clientX: 100, clientY: 200 }],
    });
    fireEvent.touchMove(scroller, {
      touches: [{ clientX: 105, clientY: 400 }],
    });
    fireEvent.touchEnd(scroller, {
      changedTouches: [{ clientX: 105, clientY: 400 }],
    });

    await waitFor(() => {
      expect(nodesCalls).toBeGreaterThan(before);
    });
  });

  it("doesn't warn when the refresh finishes after the component unmounts (issue #1377 review)", async () => {
    // The previous build's pull-to-refresh called setRefreshing(false)
    // inside the refresh promise's `.finally`. If the user tapped a node
    // row mid-refresh and NodeList unmounted, the late setState would
    // log a React warning. Post-fix the hook guards the post-refresh
    // setState with a mountedRef.
    let resolveRefresh: (() => void) | null = null;
    const refreshPromise = new Promise<void>((resolve) => {
      resolveRefresh = resolve;
    });
    const fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/nodes")) {
        return { ok: true, status: 200, json: async () => [mesh] };
      }
      if (url.includes("/api/meshes")) {
        return { ok: true, status: 200, json: async () => [mesh] };
      }
      if (url.includes("/api/ws-ticket")) {
        return { ok: true, status: 200, json: async () => ({ ticket: "t" }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    });
    void fetch;
    // Override usePullToRefresh via a wrapper would be heavy — instead we
    // exercise the path directly through a long-lived refresh by
    // hanging on /api/nodes. First call returns OK (initial mount);
    // second call (the pull-to-refresh) hangs.
    let nodesCallCount = 0;
    const fetchWithHangingRefresh = vi
      .fn()
      .mockImplementation(async (url: string) => {
        if (url.includes("/api/nodes")) {
          nodesCallCount += 1;
          if (nodesCallCount >= 2) return refreshPromise;
          return { ok: true, status: 200, json: async () => [] };
        }
        if (url.includes("/api/meshes")) {
          return { ok: true, status: 200, json: async () => [mesh] };
        }
        if (url.includes("/api/ws-ticket")) {
          return { ok: true, status: 200, json: async () => ({ ticket: "t" }) };
        }
        return { ok: true, status: 200, json: async () => [] };
      });
    vi.stubGlobal("fetch", fetchWithHangingRefresh);

    const warnSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const utils = render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("node-list")).toBeTruthy();
    });

    const scroller = screen.getByTestId("node-list");
    fireEvent.touchStart(scroller, {
      touches: [{ clientX: 100, clientY: 200 }],
    });
    fireEvent.touchMove(scroller, {
      touches: [{ clientX: 100, clientY: 400 }],
    });
    fireEvent.touchEnd(scroller, {
      changedTouches: [{ clientX: 100, clientY: 400 }],
    });

    // The hanging refresh is in flight. Unmount the screen BEFORE it
    // resolves — this is the unmount-mid-refresh case.
    utils.unmount();
    // Now resolve the hanging refresh.
    resolveRefresh!();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // No React "state update on unmounted component" warning.
    const warned = warnSpy.mock.calls.some((c) =>
      String(c[0] ?? "").includes("unmounted"),
    );
    expect(warned).toBe(false);
    warnSpy.mockRestore();
  });

  it("prunes keySent + lastPrompts when the node leaves awaiting_input via plain HTTP polling (issue #1377 review)", async () => {
    // The previous build's WS-event path cleared these maps on
    // `agent-lifecycle` / `attention-cleared`, but the reconciliation
    // contract is broader: a node can also leave `awaiting_input` via
    // plain HTTP polling (reconnect, missed event, refetch on tab
    // return). The new `useEffect` keyed on the awaiting-id set must
    // drop stale `keySent` + `lastPrompts` entries on the polling path
    // too — and the next time the same node returns to
    // `awaiting_input` (a fresh tool call from the agent), the card
    // must render with the FRESH "Approve" / "Reject" labels, NOT the
    // sticky "Approved ✓" / stale prompt from the previous turn.
    //
    // Round-2 review: the previous version of this test fired an
    // `agent-lifecycle` WebSocket event to flip the node's status —
    // that's the WS-event path the original code already handled. A
    // real polling reconciliation MUST go through `listNodes()` (the
    // plain HTTP path), so the test below:
    //   * never fires any `agent-lifecycle` / `attention-cleared` event
    //   * changes the next `/api/nodes` response to return `running`
    //   * asserts the deck disappears (reconciliation ran)
    //   * flips `/api/nodes` back to `awaiting_input` and asserts the
    //     card reappears with the chip labels reset to "Approve (Y)"
    //     / "Reject (N)" — the stale "Approved ✓" must be gone
    let nodeStatus: "awaiting_input" | "running" = "awaiting_input";
    const fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/nodes")) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            { ...waitingNode(3, {}, nodeStatus), branch: "feature/deck" },
          ],
        };
      }
      if (url.includes("/api/meshes")) {
        return { ok: true, status: 200, json: async () => [mesh] };
      }
      if (url.includes("/api/ws-ticket")) {
        return { ok: true, status: 200, json: async () => ({ ticket: "t" }) };
      }
      if (url.includes("/api/providers")) {
        return { ok: true, status: 200, json: async () => [] };
      }
      return { ok: true, status: 200, json: async () => [] };
    });
    vi.stubGlobal("fetch", fetch);

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("attention-deck")).toBeTruthy();
    });

    // Approve the node → POST the input, keySent picks up "approve".
    fireEvent.click(screen.getByTestId("attn-approve-3"));
    await waitFor(() => {
      expect(screen.getByTestId("attn-approve-3").textContent).toContain(
        "Approved",
      );
    });
    // Both chips must be disabled — that's the post-send contract
    // that we're about to prove gets RESET on re-entry.
    expect(
      (screen.getByTestId("attn-approve-3") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByTestId("attn-reject-3") as HTMLButtonElement).disabled,
    ).toBe(true);

    // The same node is then polled as `running` — purely via the next
    // `/api/nodes` response, NO `agent-lifecycle` WS event. The
    // reconciliation effect must drop the stale keySent + lastPrompts
    // entries when the awaiting-id set changes.
    nodeStatus = "running";
    // Drive a refresh through the pull-to-refresh path — this is the
    // purest "polling only, no events" trigger since PTR doesn't go
    // through useWsEvents.
    const scroller = screen.getByTestId("node-list");
    fireEvent.touchStart(scroller, {
      touches: [{ clientX: 100, clientY: 200 }],
    });
    fireEvent.touchMove(scroller, {
      touches: [{ clientX: 100, clientY: 400 }],
    });
    fireEvent.touchEnd(scroller, {
      changedTouches: [{ clientX: 100, clientY: 400 }],
    });

    // Deck disappears once the polled refresh lands — node 3 is no
    // longer `awaiting_input`.
    await waitFor(() => {
      expect(screen.queryByTestId("attention-deck")).toBeNull();
    });

    // Now flip the same node back to `awaiting_input` via a SECOND
    // polling refresh. The card must reappear with FRESH labels (no
    // sticky "Approved ✓"), FRESH enabled state (both chips enabled),
    // and the placeholder prompt (no stale WS-event prompt seeded
    // — the polling path never seeded one in the first place, so
    // the test also pins that the empty-prompt default is restored).
    nodeStatus = "awaiting_input";
    fireEvent.touchStart(scroller, {
      touches: [{ clientX: 100, clientY: 200 }],
    });
    fireEvent.touchMove(scroller, {
      touches: [{ clientX: 100, clientY: 400 }],
    });
    fireEvent.touchEnd(scroller, {
      changedTouches: [{ clientX: 100, clientY: 400 }],
    });

    await waitFor(() => {
      expect(screen.getByTestId("attention-deck")).toBeTruthy();
    });
    const approveChip = screen.getByTestId("attn-approve-3");
    const rejectChip = screen.getByTestId("attn-reject-3");
    // Sticky success label cleared — the chip shows the fresh
    // "Approve (Y)" label, NOT "Approved ✓".
    expect(approveChip.textContent).toContain("Approve (Y)");
    expect(approveChip.textContent).not.toContain("Approved");
    expect(rejectChip.textContent).toContain("Reject (N)");
    // Both chips enabled again — the disable-after-send state did
    // NOT survive the polling-driven reconcile.
    expect((approveChip as HTMLButtonElement).disabled).toBe(false);
    expect((rejectChip as HTMLButtonElement).disabled).toBe(false);
    // Prompt placeholder restored — no stale WS-event prompt carried
    // over from the previous turn.
    expect(screen.getByTestId("attn-prompt-3").textContent).toContain(
      "Allow npm install?",
    );
  });

  it("clears the sent action when the harness replaces the request on the same node (issue #1966)", async () => {
    // The node never leaves `awaiting_input` across this boundary, so no
    // lifecycle transition and no `attention-cleared` event fires — the
    // status-keyed sweep from the previous test cannot notice anything. Only
    // a request-keyed marker can tell the two asks apart.
    //
    // Both requests are permission decisions on purpose: only a permission
    // card has the chips whose `disabled` state the marker controls. A
    // question card has no quick action, so it could not demonstrate the
    // stale state at all — and asserting on its (never-disabled) open-to-answer
    // button would prove nothing.
    let message = "Allow the deploy to run?";
    let timestamp = "2026-06-11T00:00:00Z";
    const fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/nodes")) {
        return {
          ok: true,
          status: 200,
          json: async () => [waitingNode(3, { message, timestamp })],
        };
      }
      if (url.includes("/api/meshes")) {
        return { ok: true, status: 200, json: async () => [mesh] };
      }
      if (url.includes("/api/ws-ticket")) {
        return { ok: true, status: 200, json: async () => ({ ticket: "t" }) };
      }
      if (url.includes("/api/providers")) {
        return { ok: true, status: 200, json: async () => [] };
      }
      return { ok: true, status: 200, json: async () => [] };
    });
    vi.stubGlobal("fetch", fetch);

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("attention-deck")).toBeTruthy();
    });

    // Answer the first request. The POST returning 200 is the delivery proof
    // that a marker now exists for this request.
    fireEvent.click(screen.getByTestId("attn-approve-3"));
    await waitFor(() => {
      expect(screen.getByTestId("attn-approve-3").textContent).toContain(
        "Approved",
      );
    });
    expect(
      fetch.mock.calls.some(([url]: [string]) => String(url).includes("/input")),
    ).toBe(true);
    // The marker disables BOTH chips for this request.
    expect(
      (screen.getByTestId("attn-approve-3") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByTestId("attn-reject-3") as HTMLButtonElement).disabled,
    ).toBe(true);

    // The harness answers that and immediately asks a second time. Same node,
    // still `awaiting_input`, no intermediate running event — only the
    // observation's timestamp changes, which is what the request key is built
    // from.
    message = "Allow the migration to run?";
    timestamp = "2026-06-11T00:05:00Z";
    const scroller = screen.getByTestId("node-list");
    fireEvent.touchStart(scroller, { touches: [{ clientX: 100, clientY: 200 }] });
    fireEvent.touchMove(scroller, { touches: [{ clientX: 100, clientY: 400 }] });
    fireEvent.touchEnd(scroller, {
      changedTouches: [{ clientX: 100, clientY: 400 }],
    });

    // The replacement request is actionable: its own text, its own fresh chip
    // labels, and live chips. An id-keyed marker would still be disabling them
    // here, because node 3 never stopped being `awaiting_input`.
    await waitFor(() => {
      expect(screen.getByTestId("attn-prompt-3").textContent).toContain(
        "Allow the migration to run?",
      );
    });
    const approve = screen.getByTestId("attn-approve-3") as HTMLButtonElement;
    const reject = screen.getByTestId("attn-reject-3") as HTMLButtonElement;
    expect(approve.textContent).toContain("Approve (Y)");
    expect(approve.textContent).not.toContain("Approved");
    expect(approve.disabled).toBe(false);
    expect(reject.disabled).toBe(false);
  });

  it("keeps a sent permission action disabled while the same request is outstanding (issue #1966)", async () => {
    // The other half of the contract: a marker must not evaporate on an
    // unrelated re-render either, or a user could double-approve.
    const fetch = mockApi([waitingNode(7)]);

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("attention-deck")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("attn-approve-7"));
    await waitFor(() => {
      expect(screen.getByTestId("attn-approve-7").textContent).toContain(
        "Approved",
      );
    });

    // The POST-triggered refetch returns the SAME observation, so the same
    // request is still outstanding and both chips stay disabled.
    expect(fetch.mock.calls.some(([url]: [string]) => String(url).includes("/input"))).toBe(true);
    expect(
      (screen.getByTestId("attn-approve-7") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByTestId("attn-reject-7") as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("disables BOTH action chips after a successful send (issue #1377 review)", async () => {
    // The previous build's `sent: boolean` flipped BOTH chips to "Sent ✓"
    // AND left them enabled — the user could tap the "Sent ✓" Reject
    // button and fire an `n\r` immediately after approving. Post-review:
    // `sent` is an enum ("approve" | "reject"), both chips disable on
    // any send, the active chip shows the action-specific label.
    mockApi([waitingNode(7)]);

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("attention-deck")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("attn-approve-7"));
    await waitFor(() => {
      expect(screen.getByTestId("attn-approve-7").textContent).toContain(
        "Approved",
      );
    });
    // BOTH chips disabled.
    expect(
      (screen.getByTestId("attn-approve-7") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByTestId("attn-reject-7") as HTMLButtonElement).disabled,
    ).toBe(true);
    // The approve chip's label is the action-specific one (NOT the old
    // shared "Sent ✓" string that could appear on either button).
    expect(screen.getByTestId("attn-approve-7").textContent).toContain(
      "Approved",
    );
    // Reject chip must NOT show "Approved" — that label belongs to the
    // approve chip specifically. (Pre-fix, both showed "Sent ✓".)
    expect(screen.getByTestId("attn-reject-7").textContent).not.toContain(
      "Approved",
    );
  });

  it("resolves the initial list when mounted through the production StrictMode wrapper", async () => {
    // This kills the cleanup-only mounted guard mutation: React StrictMode
    // re-runs effects without recreating refs, so cleanup must not leave the
    // committed component permanently marked as unmounted.
    mockApi([makeNode(1, "running")]);

    render(
      <StrictMode>
        <NodeList
          onOpenNode={noop}
          onOpenAgentNodes={noop}
          onOpenIssues={noop}
          onOffline={noop}
          onAuthFailed={noop}
        />
      </StrictMode>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("node-list")).not.toBeNull();
    });
    expect(screen.getByTestId("node-1")).toBeTruthy();
  });

  it("returns to the unfiltered list when Agents is reopened from another pane", async () => {
    mockApi([makeNode(1, "running")]);
    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );
    await waitFor(() => expect(screen.queryByTestId("node-list")).not.toBeNull());
    expect(screen.getByRole("searchbox", { name: "Search agents" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("summary-running"));
    expect(screen.getByTestId("summary-running").getAttribute("aria-pressed")).toBe("true");
    const nav = screen.getByRole("navigation", { name: "Main navigation" });
    fireEvent.click(within(nav).getByRole("button", { name: "Capture" }));
    fireEvent.click(within(nav).getByRole("button", { name: "Agents" }));
    await waitFor(() => expect(screen.getByTestId("summary-all").getAttribute("aria-pressed")).toBe("true"));
    expect(screen.getByTestId("summary-running").getAttribute("aria-pressed")).toBe("false");
  });

  it("NodeRow shows the friendly provider label and shared status hex (issue #815)", async () => {
    // The live list maps `"claude"` → `"Claude Code"`, distinct from the
    // raw provider id a node carries. Issue #815's "row subtitle should
    // show the label, not the id" only holds if this lookup wins — and
    // (The node's `provider` field is overridden to `"claude"` so the
    // lookup hits the live row; otherwise the `?? node.provider` fallback
    // branch fires and the test would be passing for the wrong reason.)
    mockApi(
      [
        { ...makeNode(1, "running"), provider: "claude" },
        { ...makeNode(3, "awaiting_input"), provider: "claude" },
      ],
      {
        providers: [
          {
            id: "claude",
            label: "Claude Code",
            color: "#1d7cfc",
            icon: "A",
            resumable: true,
            harness_id: "claude",
            provider_id: null,
            is_proxied: false,
            group_key: "claude",
          },
        ],
      },
    );

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("node-list")).toBeTruthy();
    });

    // branch in NodeRow).
    const row1 = screen.getByTestId("node-1");
    const avatar = () => row1.querySelector('[data-testid="node-avatar"]');
    await waitFor(() => {
      expect(avatarTitle(row1)).toBe("Claude Code");
    });
    expect(row1.lastElementChild).toBe(avatar());
    expect(row1.querySelector(".node-row-text")?.textContent).toBe("node-1Running");
    expect(screen.getByTestId("node-3").textContent).toContain("Claude Code");

    const glyph = row1.firstElementChild as HTMLElement;
    expect(glyph.getAttribute("data-testid")).toBe("status-glyph");
    expect(glyph.getAttribute("data-shape")).toBe("solid"); // running
    expect(glyph.style.color).toBe(hexToRgbString("#00d4ff"));
    expect(screen.getByTestId("node-status-1").style.color).toBe(hexToRgbString("#00d4ff"));
    // Issue #1377: the awaiting-input node renders as a triage-deck card
    expect(screen.getByTestId("attn-card-3")).toBeTruthy();
  });

  it("routes a 401 to onAuthFailed, not the offline overlay", async () => {
    mockApi([], { status: 401 });
    const onOffline = vi.fn();
    const onAuthFailed = vi.fn();

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={onOffline}
        onAuthFailed={onAuthFailed}
      />,
    );

    await waitFor(() => {
      expect(onAuthFailed).toHaveBeenCalled();
    });
    expect(onOffline).not.toHaveBeenCalled();
  });

  it("keeps the normal offline state for a non-auth 404 response", async () => {
    // A 404 is a definite answer from a reachable desktop, but it is not a
    // transport failure either, so it keeps the ordinary offline handling.
    mockApi([], { status: 404 });
    const onOffline = vi.fn();
    const onAuthFailed = vi.fn();

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={onOffline}
        onAuthFailed={onAuthFailed}
      />,
    );

    await waitFor(() => {
      expect(onOffline).toHaveBeenCalled();
    });
    expect(onAuthFailed).not.toHaveBeenCalled();
  });

  it("does not claim the desktop is unreachable for a 5xx it answered", async () => {
    // Issue #2330: a 5xx means the desktop answered but could not read its
    // state. The full-screen "can't reach the desktop" overlay would be a
    // false claim — and it would cover the last-known list, which is exactly
    // the data the client must keep. The stale notice says what is true.
    mockApi([], { status: 500 });
    const onOffline = vi.fn();
    const onAuthFailed = vi.fn();

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={onOffline}
        onAuthFailed={onAuthFailed}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("stale-notice")).not.toBeNull();
    });
    expect(onOffline).not.toHaveBeenCalled();
    expect(onAuthFailed).not.toHaveBeenCalled();
  });

  /**
   * Issue #2330, client half: a `503` means the desktop answered but could not
   * read authoritative state. It is not a verdict about the workspace, so the
   * visible snapshot must survive it — and because the desktop demonstrably
   * answered, a stale offline overlay has to clear when the next read succeeds.
   *
   * Pre-fix this could not be observed at all, because the server answered
   * `200 []` on a failed read: the client received a *success*, replaced a
   * populated workspace with an empty one, and there was no error to react to.
   * Both halves of the fix are asserted here — the poll that fails, and the
   * one after it that succeeds.
   */
  it("keeps the last-known list through a 503 and converges on the next successful poll", async () => {
    vi.useFakeTimers();
    let nodeCalls = 0;
    const fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/nodes")) {
        nodeCalls += 1;
        // The WS-fallback poll fires on mount and every 5s; make the *second*
        // one fail so the list is populated, then degraded, then restored.
        if (nodeCalls === 2) {
          return {
            ok: false,
            status: 503,
            json: async () => ({ error: "Failed to read authoritative state" }),
          };
        }
        return { ok: true, status: 200, json: async () => [makeNode(7, "idle")] };
      }
      if (url.includes("/api/meshes")) return { ok: true, status: 200, json: async () => [mesh] };
      if (url.includes("/api/providers")) return { ok: true, status: 200, json: async () => [] };
      if (url.includes("/api/ws-ticket"))
        return { ok: true, status: 200, json: async () => ({ ticket: "t" }) };
      return { ok: true, status: 200, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetch);
    const onReachable = vi.fn();
    const onOffline = vi.fn();

    try {
      render(
        <NodeList
          onOpenNode={noop}
          onOpenAgentNodes={noop}
          onOpenIssues={noop}
          onOffline={onOffline}
          onReachable={onReachable}
          onAuthFailed={noop}
        />,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      // The first successful poll is what put the node on screen.
      expect(screen.queryByTestId("node-7")).not.toBeNull();

      // The failing poll must not remove it, and must not claim the desktop
      // is unreachable — it answered; it just could not read its state.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(nodeCalls).toBeGreaterThanOrEqual(2);
      expect(
        screen.queryByTestId("node-7"),
        "a 503 must not blank a list the client already has",
      ).not.toBeNull();
      expect(onOffline).not.toHaveBeenCalled();
      expect(screen.queryByTestId("stale-notice")).not.toBeNull();

      // The next successful poll converges and reports reachability, so the
      // shell can retire an offline overlay raised while reads were failing.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(nodeCalls).toBeGreaterThanOrEqual(3);
      expect(screen.queryByTestId("node-7")).not.toBeNull();
      expect(onReachable).toHaveBeenCalled();
      expect(
        screen.queryByTestId("stale-notice"),
        "the stale notice must retire once a read succeeds",
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("routes an auth failure during the 5-second poll to onAuthFailed", async () => {
    vi.useFakeTimers();
    let nodeListCalls = 0;
    const fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/nodes")) {
        nodeListCalls += 1;
        if (nodeListCalls > 1) return { ok: false, status: 401, json: async () => ({ error: "expired" }) };
        return { ok: true, status: 200, json: async () => [] };
      }
      if (url.includes("/api/meshes")) {
        return { ok: true, status: 200, json: async () => [mesh] };
      }
      if (url.includes("/api/providers")) {
        return { ok: true, status: 200, json: async () => [] };
      }
      if (url.includes("/api/ws-ticket")) {
        return { ok: true, status: 200, json: async () => ({ ticket: "events" }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetch);
    const onAuthFailed = vi.fn();

    try {
      render(
        <NodeList
          onOpenNode={noop}
          onOpenAgentNodes={noop}
          onOpenIssues={noop}
          onOffline={noop}
          onAuthFailed={onAuthFailed}
        />,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId("node-list")).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(onAuthFailed).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("routes an auth failure from the background provider refresh to onAuthFailed", async () => {
    const fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/providers")) {
        return { ok: false, status: 401, json: async () => ({ error: "expired" }) };
      }
      if (url.includes("/api/meshes")) {
        return { ok: true, status: 200, json: async () => [mesh] };
      }
      if (url.includes("/api/nodes")) {
        return { ok: true, status: 200, json: async () => [] };
      }
      if (url.includes("/api/ws-ticket")) {
        return { ok: true, status: 200, json: async () => ({ ticket: "events" }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetch);
    const onAuthFailed = vi.fn();

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={onAuthFailed}
      />,
    );

    await waitFor(() => expect(screen.getByTestId("node-list")).toBeTruthy());
    await waitFor(() => expect(onAuthFailed).toHaveBeenCalledTimes(1));
  });

  it("routes an expired create-node request to onAuthFailed", async () => {
    const provider: Provider = {
      id: "claude",
      label: "Claude Code",
      color: "#1d7cfc",
      icon: "A",
      resumable: true,
      harness_id: "claude",
      provider_id: null,
      is_proxied: false,
      group_key: "claude",
    };
    const fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/nodes/create")) {
        return { ok: false, status: 401, json: async () => ({ error: "expired" }) };
      }
      if (url.includes("/api/meshes")) {
        return { ok: true, status: 200, json: async () => [mesh] };
      }
      if (url.includes("/api/nodes")) {
        return { ok: true, status: 200, json: async () => [] };
      }
      if (url.includes("/api/providers")) {
        return { ok: true, status: 200, json: async () => [provider] };
      }
      if (url.includes("/api/ws-ticket")) {
        return { ok: true, status: 200, json: async () => ({ ticket: "events" }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetch);
    const onAuthFailed = vi.fn();

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={onAuthFailed}
      />,
    );

    fireEvent.click(await screen.findByTestId("mesh-actions-1"));
    fireEvent.click(screen.getByTestId("new-node-1"));
    fireEvent.click(await screen.findByTestId("provider-claude"));

    await waitFor(() => expect(onAuthFailed).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("create-error")).toBeNull();
  });

  // Issue #2331 review finding 3: quick-create claimed retry safety in a
  // comment but minted a fresh key on every invocation, so a retry after a
  // lost response created a duplicate node.
  it("quick-create reuses one operation key across retries of the same submission", async () => {
    const { fetch, mesh, provider } = quickCreateFetch([
      { ok: false, status: 504, json: async () => ({ error: "gateway timeout" }) },
      { ok: true, status: 200, json: async () => ({ outcome: "active", node: QUICK_NODE, operation_key: "op-1" }) },
    ]);
    vi.stubGlobal("fetch", fetch);
    const onOpenNode = vi.fn();
    render(
      <NodeList
        onOpenNode={onOpenNode}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    const clickCreate = async () => {
      fireEvent.click(await screen.findByTestId(`mesh-actions-${mesh.id}`));
      fireEvent.click(screen.getByTestId(`new-node-${mesh.id}`));
      fireEvent.click(await screen.findByTestId(`provider-${provider.id}`));
    };
    await clickCreate();
    await waitFor(() => expect(screen.getByTestId("create-error")).toBeTruthy());
    await clickCreate();
    await waitFor(() => expect(onOpenNode).toHaveBeenCalledWith(QUICK_NODE));

    const createCalls = fetch.mock.calls.filter(([url]) => String(url).includes("/api/nodes/create"));
    expect(createCalls).toHaveLength(2);
    const first = JSON.parse(createCalls[0][1].body).operation_key;
    const second = JSON.parse(createCalls[1][1].body).operation_key;
    expect(second).toBe(first);
  });

  // Issue #2331 review finding 3: quick-create set an error and then navigated,
  // which unmounts NodeList and drops the message before it is ever seen.
  it.each([
    { status: 202, outcome: startPending, reason: "App not ready yet" },
    { status: 207, outcome: startFailed, reason: "claude CLI not found" },
  ])("quick-create keeps the committed node reachable after HTTP $status", async ({ status, outcome, reason }) => {
    const { mesh, provider } = quickCreateFetch([Response.json(outcome, { status })]);
    const onOpenNode = vi.fn();
    render(
      <NodeList
        onOpenNode={onOpenNode}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    fireEvent.click(await screen.findByTestId(`mesh-actions-${mesh.id}`));
    fireEvent.click(screen.getByTestId(`new-node-${mesh.id}`));
    fireEvent.click(await screen.findByTestId(`provider-${provider.id}`));

    const toast = await screen.findByTestId("create-error");
    expect(toast.textContent).toContain("Node created but not started");
    expect(toast.textContent).toContain(reason);
    expect(onOpenNode).not.toHaveBeenCalled();
    // The node is reachable, just not by an unmounting navigation.
    fireEvent.click(screen.getByText("Open"));
    expect(onOpenNode).toHaveBeenCalledWith(outcome.node);
  });

  it("pauses the 5s poll while document.hidden and refreshes on becoming visible (issue #1261)", async () => {
    // The polling lifecycle lives in `useVisibilityPolling`. This test
    // pins it end-to-end through NodeList: the hook must not start the
    // 5s tick when mounted with `document.hidden === true`, must fire
    // ONE refresh immediately on becoming visible, and must stop the
    // tick again when re-hidden.
    //
    // jsdom defaults `document.hidden` to false. Save the existing
    // descriptor (so other tests / the afterEach unstub don't have to
    // know we ever touched it) and force it true BEFORE render so the
    // mount-time `if (visibilityState === "visible")` guard skips the
    // initial refresh + interval start.
    const originalHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    });

    vi.useFakeTimers();
    let nodesCalls = 0;
    const fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/nodes")) {
        nodesCalls += 1;
        return { ok: true, status: 200, json: async () => [] };
      }
      if (url.includes("/api/meshes")) {
        return { ok: true, status: 200, json: async () => [mesh] };
      }
      if (url.includes("/api/providers")) {
        return { ok: true, status: 200, json: async () => [] };
      }
      if (url.includes("/api/ws-ticket")) {
        return { ok: true, status: 200, json: async () => ({ ticket: "events" }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetch);

    // Local helpers — keep the assertions below free of microtask plumbing.
    // `drain()` flushes the pending microtasks without touching timers, which
    // is what we want after firing a `visibilitychange` event: the hook's
    // handler is synchronous, but the `await refresh()` inside it parks on
    // a microtask boundary before its fetch lands. Two hops cover the handler
    // + the fetch + `.json()` + the `Promise.all` join inside `refresh`.
    const drain = async () => {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    try {
      render(
        <NodeList
          onOpenNode={noop}
          onOpenAgentNodes={noop}
          onOpenIssues={noop}
          onOffline={noop}
          onAuthFailed={noop}
        />,
      );

      // Mount while hidden: the hook's `if (visibilityState === "visible")`
      // guard skips BOTH the initial refresh and the interval start. So
      // we expect zero fetches against /api/nodes — not even one.
      await drain();
      expect(nodesCalls).toBe(0);

      // 15s while hidden: still zero (the interval was never armed).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15000);
      });
      expect(nodesCalls).toBe(0);

      // Become visible: hook fires ONE refresh immediately + starts the
      // interval. The WS hook's reconnect (also triggered by
      // visibilitychange) only hits /api/ws-ticket, not /api/nodes,
      // so the count strictly increases by 1.
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => false,
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await drain();
      expect(nodesCalls).toBe(1);

      // Polling is active: the next 5s tick should fire ANOTHER refresh.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      await drain();
      expect(nodesCalls).toBe(2);

      // Background again → polling stops. Capture the baseline RIGHT
      // BEFORE the next tick — if the interval was cleared cleanly, the
      // 15s advance must not bump it.
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => true,
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      const baselineWhileHidden = nodesCalls;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15000);
      });
      expect(nodesCalls).toBe(baselineWhileHidden);
    } finally {
      vi.useRealTimers();
      // Restore the ORIGINAL descriptor — not a fresh `{ get: () => false }`
      // — so any other test in this file or any later suite sees the
      // same jsdom `document.hidden` it had at process start (other
      // paths may have set it via prototype chain, which a redefine
      // would silently drop).
      if (originalHidden) {
        Object.defineProperty(document, "hidden", originalHidden);
      } else {
        delete (document as { hidden?: unknown }).hidden;
      }
    }
  });

  it("aborts its in-flight poll on unmount instead of reporting the desktop offline (issue #1576)", async () => {
    // The disposal half of the polling lifecycle, proven at the fetch
    // boundary rather than at the hook: navigating away mid-request
    // must cancel the request NodeList actually issued, must not ask
    // for another one, and must NOT route the resulting AbortError to
    // `onOffline` — a cancelled request says nothing about the desktop.
    vi.useFakeTimers();
    const signals: Array<AbortSignal | null | undefined> = [];
    let nodesCalls = 0;
    const fetch = vi.fn().mockImplementation(
      (url: string, init?: RequestInit) => {
        if (url.includes("/api/nodes")) {
          nodesCalls += 1;
          signals.push(init?.signal ?? null);
          // Never settles on its own: like a real request, only the
          // caller's abort ends it.
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        const body = url.includes("/api/meshes")
          ? [mesh]
          : url.includes("/api/ws-ticket")
            ? { ticket: "events" }
            : [];
        return Promise.resolve({ ok: true, status: 200, json: async () => body });
      },
    );
    vi.stubGlobal("fetch", fetch);
    const onOffline = vi.fn();

    const drain = async () => {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    try {
      const mounted = render(
        <NodeList
          onOpenNode={noop}
          onOpenAgentNodes={noop}
          onOpenIssues={noop}
          onOffline={onOffline}
          onAuthFailed={noop}
        />,
      );
      await drain();
      expect(nodesCalls).toBe(1);
      expect(signals[0]?.aborted).toBe(false);

      mounted.unmount();
      // The request NodeList issued is cancelled, not abandoned.
      expect(signals[0]?.aborted).toBe(true);

      await drain();
      expect(onOffline).not.toHaveBeenCalled();

      // And the disposed screen never asks again.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000);
      });
      await drain();
      expect(nodesCalls).toBe(1);
      expect(onOffline).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats a network failure as offline", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("network")));
    const onOffline = vi.fn();
    const onAuthFailed = vi.fn();

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={onOffline}
        onAuthFailed={onAuthFailed}
      />,
    );

    await waitFor(() => {
      expect(onOffline).toHaveBeenCalled();
    });
    expect(onAuthFailed).not.toHaveBeenCalled();
  });

  it("renders the live backend-derived providers in the spawn picker (issue #815)", async () => {
    // The live list includes a saved MiniMax recipe absent from the old
    // hard-coded fallback. It belongs under the Claude harness disclosure;
    // the raw Proxied route is not itself a flat spawn choice.
    mockApi([], {
      providers: [
        {
          id: "claude",
          label: "Claude Code",
          color: "#1d7cfc",
          icon: "A",
          resumable: true,
          harness_id: "claude",
          provider_id: null,
          is_proxied: false,
          group_key: "claude",
        },
        {
          // Proxied rows carry the executor harness's color/icon
          // (`provider_info_for_pairing` in commands/agent.rs attributes
          // them to the executor adapter, not the proxied provider) — so a
          // `claude:minimax-prod` row reads as Claude-blue + "A", not
          // MiniMax-purple + "M". Matches the picker chip's existing
          // styling.
          id: "claude:minimax-prod",
          label: "MiniMax Pro Account",
          color: "#1d7cfc",
          icon: "A",
          resumable: false,
          harness_id: "claude",
          provider_id: "minimax-prod",
          is_proxied: true,
          group_key: "claude",
        },
        {
          id: "perch",
          label: "Perch",
          color: "#777",
          icon: "P",
          resumable: true,
          harness_id: "perch",
          provider_id: null,
          is_proxied: false,
          group_key: "perch",
          capabilities: {
            requires_attention_hook: false,
            supports_passive_turn_watcher: false,
            is_plain_terminal: false,
          } as Provider["capabilities"],
        },
        {
          id: "launch/claude:minimax-prod",
          label: "MiniMax Pro Account",
          color: "#1d7cfc",
          icon: "A",
          resumable: false,
          harness_id: "claude",
          provider_id: "minimax-prod",
          is_proxied: true,
          group_key: "claude",
          configuration: { id: "launch/claude:minimax-prod", name: "MiniMax Pro Account", spawn_option_id: "claude:minimax-prod", model: null, effort: null, extra_args: null },
        },
      ],
    });

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("node-list")).toBeTruthy();
    });

    // Open the spawn picker. The listProviders() fetch is async, so wait
    // for the picker to render — it'll be the live list once the fetch
    // resolves.
    fireEvent.click(screen.getByTestId("mesh-actions-1"));
    fireEvent.click(screen.getByTestId("new-node-1"));
    await waitFor(() => {
      expect(screen.getByTestId("provider-picker")).toBeTruthy();
    });

    expect(screen.queryByTestId("provider-claude:minimax-prod")).toBeNull();

    // The harness header row is also rendered from the live list.
    expect(screen.getByTestId("provider-claude")).toBeTruthy();

    // Harness grouping: the recipe is discoverable inside the parent.
    expect(screen.getByRole("region", { name: "Claude Code" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "MiniMax Pro Account" })).toBeTruthy();
    expect(screen.getByTestId("provider-perch").textContent).toContain("Limited live status");
  });

  it("NodeRow badge consumes the live listProviders() payload (issue #328)", async () => {
    // The badge's color comes from the live ProviderInfo for the node's
    // provider id (the same lookup that drives the row label). The brand
    // mark comes from `ProviderIcon`'s brand registry lookup keyed on
    // `providerId`. A regression that re-introduces a parallel map —
    // `providerIcon`/
    // `providerColor`, the deleted `FALLBACK_PROVIDERS`, or a stale
    // cache — would either fail the color match or drop the brand mark
    // in favour of the gray-dot fallback. The fallback case is also
    // pinned below (unknown provider id → deterministic grey chip with
    // no brand mark).
    mockApi(
      [
        // Known provider id — must hit the live row, so the chip is the
        // distinctive `#10b981` color and renders the brand mark.
        // (`agy` is the backend adapter id from `UiMeta::id`; the live
        // list mirrors it on `ProviderInfo.id`. `ProviderIcon`'s
        // brand registry is keyed off the adapter id, not the human label,
        // so a regression that drifted to the label would miss and fall through to the
        // gray-dot fallback — exactly the regression this test pins.)
        { ...makeNode(1, "running"), provider: "agy" },
        // Unknown provider id (e.g. a since-removed harness profile) —
        // the chip must render the deterministic fallback `'#555'` with
        // no brand mark rather than crashing or showing a stale brand
        // color.
        { ...makeNode(2, "running"), provider: "ghost-provider" },
      ],
      {
        providers: [
          {
            id: "agy",
            label: "Antigravity CLI",
            color: "#10b981",
            icon: "G",
            resumable: false,
            harness_id: "agy",
            provider_id: null,
            is_proxied: false,
            group_key: "agy",
          },
        ],
      },
    );

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    // Wait for both the node list AND the live listProviders() payload —
    // the badge only picks up `meta.color` after the fetch resolves, so
    // polling just `node-1` would race the badge's first render (and
    // trip the `'#555'` fallback path accidentally).
    await waitFor(() => {
      expect(avatarTitle(screen.getByTestId("node-1"))).toBe("Antigravity CLI");
    });

    // Live row: chip background is the live hex (jsdom normalises hex → rgb())
    // and the brand mark is rendered as an <img> (Antigravity's colour is
    // baked into the PNG).
    const liveAvatar = screen.getByTestId("node-1").querySelector(
      '[data-testid="node-avatar"]',
    ) as HTMLElement;
    expect(liveAvatar).toBeTruthy();
    expect(liveAvatar.style.background).toBe(hexToRgbString("#10b981"));
    // Brand mark is restored — `<img>` for the PNG-backed providers,
    // `<svg>` for the inline-icon providers. Antigravity is in the
    // PNG camp, so `<img>`. A regression that drops back to the
    // single-char letter (the pre-fix state) would render neither.
    expect(liveAvatar.querySelector("img, svg")).toBeTruthy();

    // Unknown row: chip is the deterministic fallback. Pulling from the same
    // avatar selector (rather than `firstElementChild.textContent`) keeps
    // the assertion robust to a future wrapper element. No brand mark
    // — the inner element is `ProviderIcon`'s gray-dot fallback `<span>`.
    const ghostAvatar = screen.getByTestId("node-2").querySelector(
      '[data-testid="node-avatar"]',
    ) as HTMLElement;
    expect(ghostAvatar).toBeTruthy();
    expect(ghostAvatar.style.background).toBe(hexToRgbString("#555"));
    expect(ghostAvatar.querySelector("img, svg")).toBeNull();
  });

  it("NodeRow keeps the wire icon letter for a custom Proxied account (issue #948)", async () => {
    // #950 restored the brand marks for every *built-in* provider, but a
    // custom Claude-compatible Proxied account (`claude:<slug>`) has no
    // registered brand — so its badge fell through to `ProviderIcon`'s
    // mute dot and dropped the wire
    // `meta.icon` letter the pre-#328 row used to render. The row must
    // pass that letter down as `fallbackGlyph`.
    // `provider_info_for_pairing` (commands/agent.rs) takes a proxied row's
    // colour + icon from the *executor* adapter, so a custom account on the
    // `claude` harness ships the Anthropic `#1d7cfc` / `"A"` pair. The glyph
    // here is `"X"` only so the assertion can't be satisfied by anything
    // else on the row.
    mockApi([{ ...makeNode(1, "running"), provider: "claude:custom-account" }], {
      providers: [
        {
          id: "claude:custom-account",
          label: "My Proxy",
          color: "#1d7cfc",
          icon: "X",
          resumable: true,
          harness_id: "claude",
          provider_id: "custom-account",
          is_proxied: true,
          group_key: "claude",
        },
      ],
    });

    render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
      />,
    );

    // Same race guard as the #328 test — the glyph only reaches the chip
    // once the live listProviders() payload has resolved.
    await waitFor(() => {
      expect(avatarTitle(screen.getByTestId("node-1"))).toBe("My Proxy");
    });

    const avatar = screen.getByTestId("node-1").querySelector(
      '[data-testid="node-avatar"]',
    ) as HTMLElement;
    expect(avatar).toBeTruthy();
    // No brand mark resolves for a custom slug…
    expect(avatar.querySelector("img, svg")).toBeNull();
    // …so the wire letter is what fills the chip, over the live colour.
    expect(avatar.textContent).toBe("X");
    expect(avatar.style.background).toBe(hexToRgbString("#1d7cfc"));
  });
});


describe("Agents screen", () => {
  const website: Mesh = { ...mesh, id: 2, name: "website" };

  beforeEach(() => {
    localStorage.clear();
    sockets = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderList(props: Partial<Parameters<typeof NodeList>[0]> = {}) {
    return render(
      <NodeList
        onOpenNode={noop}
        onOpenAgentNodes={noop}
        onOpenIssues={noop}
        onOffline={noop}
        onAuthFailed={noop}
        {...props}
      />,
    );
  }

  const precedes = (first: Element, second: Element) =>
    Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

  const pressed = () =>
    ["attention", "running", "all"].filter(
      (value) => screen.getByTestId(`summary-${value}`).getAttribute("aria-pressed") === "true",
    );

  function mockMixedWorkspace() {
    return mockApi(
      [
        makeNode(1, "running"),
        makeNode(2, "idle"),
        waitingNode(3),
        { ...makeNode(4, "error"), mesh_id: 2 },
      ],
      { meshes: [mesh, website] },
    );
  }

  it("names an empty workspace before it explains the empty workspace", async () => {
    mockApi([], { meshes: [] });
    renderList();

    const title = await screen.findByText("No meshes yet");
    expect(title.tagName).toBe("STRONG");
    expect(screen.getByText(/Add a repository in the desktop app/)).toBeTruthy();
  });

  it("lists attention first, then each mesh without the nodes already shown", async () => {
    mockMixedWorkspace();
    renderList();
    const list = await screen.findByTestId("node-list");

    expect(within(list).getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual(["Agents"]);
    expect(within(list).getByRole("heading", { level: 1 }).className).toContain("visually-hidden");

    const strip = screen.getByTestId("summary-strip");
    expect(within(strip).getAllByRole("button").map((b) => b.textContent)).toEqual([
      "2Need you",
      "1Running",
      "4All",
    ]);
    expect(pressed()).toEqual(["all"]);
    const search = screen.getByLabelText("Search agents");
    expect(precedes(strip, search)).toBe(true);

    const problems = screen.getByRole("region", { name: "Problems" });
    const waiting = screen.getByTestId("attention-section");
    const first = screen.getByTestId("mesh-section-1");
    const second = screen.getByTestId("mesh-section-2");
    expect(precedes(search, problems)).toBe(true);
    expect(precedes(problems, waiting)).toBe(true);
    expect(precedes(waiting, first)).toBe(true);
    expect(precedes(first, second)).toBe(true);

    expect(within(problems).getByText("Check these first")).toBeTruthy();
    expect(within(problems).getByTestId("node-4")).toBeTruthy();
    expect(within(waiting).getByTestId("attn-card-3")).toBeTruthy();
    expect(within(first).getByTestId("node-1")).toBeTruthy();
    expect(within(first).getByTestId("node-2")).toBeTruthy();
    expect(within(first).queryByTestId("node-3")).toBeNull();
    expect(within(second).queryByTestId("node-4")).toBeNull();
    expect(second.textContent).toContain("No other agents in this mesh");

    expect(screen.queryByRole("button", { name: /^Idle/ })).toBeNull();
    expect(screen.queryByText(/Capture an idea/)).toBeNull();
    expect(screen.queryByText(/all clear/i)).toBeNull();
  });

  it("narrows to the attention sections alone on Need you, and back on a second tap", async () => {
    mockMixedWorkspace();
    renderList();
    await screen.findByTestId("node-list");

    fireEvent.click(screen.getByTestId("summary-attention"));
    expect(pressed()).toEqual(["attention"]);
    expect(screen.getByRole("region", { name: "Problems" })).toBeTruthy();
    expect(screen.getByTestId("attn-card-3")).toBeTruthy();
    expect(screen.queryByTestId("mesh-section-1")).toBeNull();
    expect(screen.queryByTestId("mesh-section-2")).toBeNull();
    expect(screen.queryByTestId("node-1")).toBeNull();
    expect(screen.queryByText("Nothing needs you right now")).toBeNull();

    fireEvent.click(screen.getByTestId("summary-attention"));
    expect(pressed()).toEqual(["all"]);
    expect(screen.getByTestId("mesh-section-1")).toBeTruthy();
    expect(screen.getByTestId("node-1")).toBeTruthy();
  });

  it("lists plain rows under their mesh on Running or a search, hiding meshes with no match", async () => {
    mockMixedWorkspace();
    renderList();
    await screen.findByTestId("node-list");

    fireEvent.click(screen.getByTestId("summary-running"));
    expect(pressed()).toEqual(["running"]);
    const first = screen.getByTestId("mesh-section-1");
    expect(within(first).getAllByRole("button").filter((b) => /^node-\d+$/.test(b.dataset.testid ?? "")).map((b) => b.dataset.testid)).toEqual(["node-1"]);
    expect(screen.queryByTestId("mesh-section-2")).toBeNull();
    expect(screen.queryByRole("region", { name: "Problems" })).toBeNull();
    expect(screen.queryByTestId("attention-section")).toBeNull();

    fireEvent.click(screen.getByTestId("summary-all"));
    fireEvent.change(screen.getByLabelText("Search agents"), { target: { value: "NODE-3" } });
    expect(screen.queryByTestId("attention-section")).toBeNull();
    expect(screen.queryByTestId("attn-card-3")).toBeNull();
    const row = within(screen.getByTestId("mesh-section-1")).getByTestId("node-3");
    expect(row.className).toContain("node-row");
    expect(screen.queryByTestId("node-1")).toBeNull();
    expect(screen.queryByTestId("mesh-section-2")).toBeNull();

    fireEvent.change(screen.getByLabelText("Search agents"), { target: { value: "website" } });
    expect(within(screen.getByTestId("mesh-section-2")).getByTestId("node-4")).toBeTruthy();
    expect(screen.queryByTestId("mesh-section-1")).toBeNull();
    expect(screen.queryByRole("region", { name: "Problems" })).toBeNull();

    fireEvent.change(screen.getByLabelText("Search agents"), { target: { value: "no such agent" } });
    expect(screen.getByText("No agents match")).toBeTruthy();
    expect(screen.getByText("Try another search or filter.")).toBeTruthy();
    expect(screen.queryByTestId("mesh-section-1")).toBeNull();
  });

  it("says so when a filter leaves nothing to show", async () => {
    mockApi([makeNode(1, "idle")]);
    renderList();
    await screen.findByTestId("node-list");

    fireEvent.click(screen.getByTestId("summary-attention"));
    expect(screen.getByText("Nothing needs you right now")).toBeTruthy();
    expect(screen.getByText("New requests and problems appear here as they arrive.")).toBeTruthy();
    expect(screen.queryByTestId("node-1")).toBeNull();

    fireEvent.click(screen.getByTestId("summary-running"));
    expect(screen.getByText("No agents match")).toBeTruthy();
    expect(screen.getByText("Try another search or filter.")).toBeTruthy();
    expect(screen.queryByTestId("mesh-section-1")).toBeNull();
  });

  it("navigates with Agents, Capture and Usage, and offers Settings from the app bar", async () => {
    mockApi([makeNode(1, "running")]);
    const onOpenUsage = vi.fn();
    const onOpenSettings = vi.fn();
    const view = renderList({ onOpenUsage, onOpenSettings });
    await screen.findByTestId("node-list");

    const nav = screen.getByRole("navigation", { name: "Main navigation" });
    const buttons = within(nav).getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual(["Agents", "Capture", "Usage"]);
    for (const button of buttons) {
      expect(button.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    }
    expect(buttons.map((b) => b.getAttribute("aria-current"))).toEqual(["page", null, null]);
    expect(screen.getAllByRole("button", { name: "Usage" })).toEqual([buttons[2]]);

    const settings = screen.getByRole("button", { name: "Settings" });
    expect(settings.closest(".mobile-nav")).toBeNull();
    fireEvent.click(settings);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    fireEvent.click(buttons[2]);
    expect(onOpenUsage).toHaveBeenCalledTimes(1);
    expect(buttons[0].getAttribute("aria-current")).toBe("page");

    fireEvent.click(buttons[1]);
    expect(buttons.map((b) => b.getAttribute("aria-current"))).toEqual([null, "page", null]);
    expect(screen.queryByTestId("node-list")).toBeNull();
    fireEvent.click(buttons[0]);
    expect(await screen.findByTestId("node-list")).toBeTruthy();

    view.unmount();
    renderList();
    await screen.findByTestId("node-list");
    expect(screen.getByRole("button", { name: "Usage" })).toHaveProperty("disabled", true);
    expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
  });

  it("heads a mesh with its colour swatch, its name and one row of actions", async () => {
    const tinted: Mesh = { ...website, color: "#123456" };
    mockApi([makeNode(1, "running")], { meshes: [mesh, tinted] });
    renderList({ onOpenPulls: noop });
    await screen.findByTestId("node-list");

    const section = screen.getByTestId("mesh-section-1");
    const heading = section.firstElementChild as HTMLElement;
    const swatch = within(heading).getByTestId("mesh-swatch");
    expect(swatch.getAttribute("aria-hidden")).toBe("true");
    expect(swatch.style.background).toBe(hexToRgbString(getMeshColor(mesh.id).hex));
    expect(within(heading).getByRole("heading", { level: 2 }).textContent).toBe("buildmesh");
    expect(within(heading).getAllByRole("button").map((b) => b.dataset.testid)).toEqual([
      "mesh-spawn-1",
      "mesh-spawn-1-menu",
      "mesh-actions-1",
    ]);
    expect(within(heading).getByTestId("mesh-spawn-1").textContent).toBe("New agent");
    expect(within(heading).getByTestId("mesh-actions-1").getAttribute("aria-label")).toBe(
      "More actions for buildmesh",
    );
    expect(
      within(screen.getByTestId("mesh-section-2")).getByTestId("mesh-swatch").style.background,
    ).toBe(hexToRgbString("#123456"));

    for (const name of [/Pull requests/, /Issues/, /Archive/]) {
      expect(within(section).queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryByTestId("new-node-1")).toBeNull();
    expect(within(section).getByTestId("node-1").querySelector(".node-row-text")?.textContent).toBe(
      "node-1Running",
    );
  });

  it("offers a blank node and the mesh's other screens from the More sheet", async () => {
    mockApi([], { providers: [QUICK_PROVIDER] });
    const onOpenPulls = vi.fn();
    const onOpenIssues = vi.fn();
    const onOpenAgentNodes = vi.fn();
    renderList({ onOpenPulls, onOpenIssues, onOpenAgentNodes });
    await screen.findByTestId("node-list");

    fireEvent.click(screen.getByTestId("mesh-actions-1"));
    const sheet = screen.getByTestId("mesh-actions-sheet");
    expect(within(sheet).getAllByRole("button").map((b) => b.dataset.testid)).toEqual([
      "new-node-1",
      "mesh-sheet-pulls",
      "mesh-sheet-discovered-nodes",
      "mesh-sheet-issues",
    ]);
    expect(within(sheet).getByTestId("new-node-1").textContent).toContain("New blank node");
    expect(within(sheet).getByTestId("mesh-sheet-pulls").textContent).toContain("Pull requests");
    expect(within(sheet).getByTestId("mesh-sheet-discovered-nodes").textContent).toContain("Archive");
    expect(within(sheet).getByTestId("mesh-sheet-issues").textContent).toContain("GitHub Issues");

    fireEvent.click(within(sheet).getByTestId("new-node-1"));
    expect(screen.queryByTestId("mesh-actions-sheet")).toBeNull();
    expect(await screen.findByTestId("provider-picker")).toBeTruthy();
    expect(await screen.findByTestId(`provider-${QUICK_PROVIDER.id}`)).toBeTruthy();
    expect(onOpenPulls).not.toHaveBeenCalled();

    const handlers = [
      ["mesh-sheet-pulls", onOpenPulls],
      ["mesh-sheet-discovered-nodes", onOpenAgentNodes],
      ["mesh-sheet-issues", onOpenIssues],
    ] as const;
    for (const [testId, handler] of handlers) {
      cleanup();
      renderList({ onOpenPulls, onOpenIssues, onOpenAgentNodes });
      fireEvent.click(await screen.findByTestId("mesh-actions-1"));
      fireEvent.click(screen.getByTestId(testId));
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
      expect(screen.queryByTestId("mesh-actions-sheet")).toBeNull();
    }
  });

  it("leaves Pull requests out of the More sheet when the screen is not wired", async () => {
    mockApi([]);
    renderList();
    fireEvent.click(await screen.findByTestId("mesh-actions-1"));
    expect(screen.getByTestId("new-node-1")).toBeTruthy();
    expect(screen.queryByTestId("mesh-sheet-pulls")).toBeNull();
  });
});

describe("NodeRow", () => {
  const row = (node: AgentNode, meshName?: string) => {
    cleanup();
    render(<NodeRow node={node} onClick={noop} meshName={meshName} />);
    return screen.getByTestId(`node-${node.id}`);
  };

  it("leads with the status glyph for the node's status, then the name", () => {
    const shapes: Array<[NodeStatus, string, string]> = [
      ["running", "solid", "Running"],
      ["idle", "ring", "Idle"],
      ["awaiting_input", "target", "Needs attention"],
      ["error", "cross", "Error"],
    ];
    for (const [status, shape, label] of shapes) {
      const button = row(makeNode(1, status));
      const glyph = button.firstElementChild as HTMLElement;
      expect(glyph.tagName.toLowerCase()).toBe("svg");
      expect(glyph.getAttribute("data-testid")).toBe("status-glyph");
      expect(glyph.getAttribute("data-shape")).toBe(shape);
      expect(glyph.getAttribute("aria-hidden")).toBe("true");
      expect(button.querySelector(".node-row-name")?.textContent).toBe("node-1");
      expect(screen.getByTestId("node-status-1").textContent).toBe(label);
    }
  });

  it("puts status, then mesh only when one is passed, then branch on the second line", () => {
    const node = { ...makeNode(1, "idle"), branch: "feature/deck" };
    const meta = (button: HTMLElement) => button.querySelector(".node-row-meta")?.textContent;

    const inMesh = row(node);
    expect(meta(inMesh)).toBe("Idle · feature/deck");
    expect(inMesh.textContent).not.toContain("Mesh:");
    expect(inMesh.querySelector(".node-row-text")?.textContent).toBe("node-1Idle · feature/deck");
    expect(inMesh.lastElementChild?.getAttribute("data-testid")).toBe("node-avatar");
    expect(avatarTitle(inMesh)).toBe("anthropic");

    const elsewhere = row(node, "buildmesh");
    expect(meta(elsewhere)).toBe("Idle · buildmesh · feature/deck");
    expect(elsewhere.textContent).not.toContain("Mesh:");

    expect(meta(row(makeNode(2, "idle")))).toBe("Idle");
  });

  it("shows a renamed worktree node's display name beside its immutable branch slug", () => {
    const node = {
      ...makeNode(3, "idle"),
      name: "lanky-knotty-bank",
      path: "/repos/demo",
      branch: "origin/main",
      use_worktree: true,
      worktree_name: "upgraded-nipping-buzzard",
      worktree_path: "/repos/demo/.worktrees/upgraded-nipping-buzzard",
    } as AgentNode;
    const button = row(node);
    expect(button.querySelector(".node-row-name")?.textContent).toBe("lanky-knotty-bank");
    const meta = button.querySelector(".node-row-meta")?.textContent ?? "";
    expect(meta).toContain("branch: upgraded-nipping-buzzard");
    expect(meta).not.toContain("origin/main");
  });
});

function avatarTitle(row: HTMLElement): string | null {
  const chip = row.querySelector('[data-testid="node-avatar"]');
  return (
    chip?.querySelector("[title]")?.getAttribute("title") ??
    chip?.querySelector("title")?.textContent ??
    null
  );
}

function hexToRgbString(hex: string): string {
  // Accept both 6-digit and 3-digit shorthand (e.g. "#1d7cfc" / "#555").
  const m =
    /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex) ??
    /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(hex);
  if (!m) throw new Error(`bad hex: ${hex}`);
  const [r, g, b] = [m[1], m[2], m[3]].map((s) =>
    s.length === 1 ? s + s : s,
  );
  return `rgb(${parseInt(r, 16)}, ${parseInt(g, 16)}, ${parseInt(b, 16)})`;
}
