/**
 * Mobile ChangesScreen: verify status badge rendering against the canonical
 * diff vocabulary in src/lib/status.ts.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ChangesScreen from "../../src/mobile/screens/ChangesScreen";
import type { AgentNode, GitStatusEntry } from "../../src/mobile/api";

const node: AgentNode = {
  id: 42,
  mesh_id: 1,
  name: "test-node",
  path: "/tmp/worktree",
  branch: "feature-branch",
  provider: "anthropic",
  status: "running",
  cli_session_id: null,
  created_at: "2026-06-11T00:00:00Z",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("mobile ChangesScreen status badges", () => {
  it("renders canonical diff badge letters and colors for each status variant", async () => {
    const fakeEntries: GitStatusEntry[] = [
      { path: "added.ts", status: "added", additions: 10, deletions: 0 },
      { path: "modified.ts", status: "modified", additions: 5, deletions: 2 },
      { path: "deleted.ts", status: "deleted", additions: 0, deletions: 8 },
      { path: "renamed.ts", status: "renamed", additions: 1, deletions: 1 },
      { path: "untracked.ts", status: "untracked", additions: 20, deletions: 0 },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/git/status")) {
          return {
            ok: true,
            status: 200,
            json: async () => fakeEntries,
          };
        }
        if (url.includes("/git/summary")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ added: 1, modified: 1, deleted: 1 }),
          };
        }
        if (url.includes("/git/branch")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ branch: "feature-branch" }),
          };
        }
        if (url.includes("/api/gh/auth")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ authenticated: true }),
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      }),
    );

    render(
      <ChangesScreen
        node={node}
        onBack={() => {}}
        onOpenDiff={() => {}}
        onOpenPr={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("changes-file-added.ts")).toBeTruthy();
    });

    const addedButton = screen.getByTestId("changes-file-added.ts");
    const addedBadge = addedButton.querySelector("span");
    expect(addedBadge?.textContent).toBe("A");
    expect(addedBadge?.style.color).toBe("rgb(34, 197, 94)"); // #22c55e

    const modifiedButton = screen.getByTestId("changes-file-modified.ts");
    const modifiedBadge = modifiedButton.querySelector("span");
    expect(modifiedBadge?.textContent).toBe("M");
    expect(modifiedBadge?.style.color).toBe("rgb(245, 158, 11)"); // #f59e0b

    const deletedButton = screen.getByTestId("changes-file-deleted.ts");
    const deletedBadge = deletedButton.querySelector("span");
    expect(deletedBadge?.textContent).toBe("D");
    expect(deletedBadge?.style.color).toBe("rgb(239, 68, 68)"); // #ef4444

    const renamedButton = screen.getByTestId("changes-file-renamed.ts");
    const renamedBadge = renamedButton.querySelector("span");
    expect(renamedBadge?.textContent).toBe("R");
    expect(renamedBadge?.style.color).toBe("rgb(196, 181, 253)");

    const untrackedButton = screen.getByTestId("changes-file-untracked.ts");
    const untrackedBadge = untrackedButton.querySelector("span");
    // Crucial check: untracked must render "?" and muted grey, NOT "M" and amber
    expect(untrackedBadge?.textContent).toBe("?");
    expect(untrackedBadge?.style.color).toBe("rgb(134, 144, 160)");
  });

  it("discloses the changed-file window when the desktop counted more files than it sent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/git/status")) {
          return {
            ok: true,
            status: 200,
            headers: {
              get: (name: string) =>
                name === "X-Buildmesh-Changed-Files-Total" ? "5" : null,
            },
            json: async () => [
              { path: "a.ts", status: "modified", additions: 1, deletions: 0 },
              { path: "b.ts", status: "modified", additions: 2, deletions: 1 },
            ],
          };
        }
        if (url.includes("/git/summary")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ added: 1, modified: 1, deleted: 1 }),
          };
        }
        if (url.includes("/git/branch")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ branch: "feature-branch" }),
          };
        }
        if (url.includes("/api/gh/auth")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ authenticated: true }),
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      }),
    );

    render(
      <ChangesScreen
        node={node}
        onBack={() => {}}
        onOpenDiff={() => {}}
        onOpenPr={() => {}}
      />,
    );

    const notice = await screen.findByTestId("changes-truncated");
    expect(notice.textContent).toContain("Showing the first 2 of 5 changed files.");
  });

  it("orders groups by review weight, collapses mechanical groups, and sizes the review", async () => {
    const headers: Record<string, string> = {
      "X-Buildmesh-Changed-Files-Total": "4",
      "X-Buildmesh-Review-Reading-Files": "2",
      "X-Buildmesh-Review-Reading-Additions": "17",
      "X-Buildmesh-Review-Reading-Deletions": "2",
      "X-Buildmesh-Review-Mechanical-Files": "2",
      "X-Buildmesh-Review-Mechanical-Additions": "490",
      "X-Buildmesh-Review-Mechanical-Deletions": "20",
      "X-Buildmesh-Review-Suggest-Split": "false",
    };
    const entries = [
      { path: "package-lock.json", status: "modified", additions: 400, deletions: 20, review_group: "lockfile", review_reason: "dependency lockfile" },
      { path: "src/app.test.ts", status: "added", additions: 10, deletions: 0, review_group: "tests", review_reason: "test file" },
      { path: "src/generated/api.ts", status: "modified", additions: 90, deletions: 0, review_group: "generated", review_reason: "generated or build output" },
      { path: "src/app.ts", status: "modified", additions: 7, deletions: 2, review_group: "source", review_reason: "hand-written source or configuration" },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/git/status")) {
          return { ok: true, status: 200, headers: { get: (name: string) => headers[name] ?? null }, json: async () => entries };
        }
        if (url.includes("/git/summary")) return { ok: true, status: 200, json: async () => ({ added: 1, modified: 2, deleted: 0 }) };
        if (url.includes("/git/branch")) return { ok: true, status: 200, json: async () => ({ branch: "feature-branch" }) };
        if (url.includes("/api/gh/auth")) return { ok: true, status: 200, json: async () => ({ ok: true }) };
        return { ok: true, status: 200, json: async () => ({}) };
      }),
    );

    const { container } = render(
      <ChangesScreen node={node} onBack={() => {}} onOpenDiff={() => {}} onOpenPr={() => {}} />,
    );

    expect(await screen.findByTestId("changes-file-src/app.ts")).toBeTruthy();
    expect(screen.getByTestId("changes-file-src/app.test.ts")).toBeTruthy();
    expect(screen.queryByTestId("changes-file-package-lock.json")).toBeNull();
    expect(screen.queryByTestId("changes-file-src/generated/api.ts")).toBeNull();
    const groups = Array.from(container.querySelectorAll('[data-testid^="changes-group-toggle-"]')).map(
      (element) => element.getAttribute("data-testid"),
    );
    expect(groups).toEqual([
      "changes-group-toggle-source",
      "changes-group-toggle-tests",
      "changes-group-toggle-generated",
      "changes-group-toggle-lockfile",
    ]);
    expect(screen.getByTestId("changes-group-toggle-lockfile").textContent).toContain("dependency lockfile");
    expect(screen.getByTestId("changes-review-reading").textContent).toContain("Needs reading: 2 files");
    expect(screen.getByTestId("changes-review-reading").textContent).toContain("+17");
    expect(screen.getByTestId("changes-review-mechanical").textContent).toContain("Mechanical: 2 files");
    expect(screen.getByTestId("changes-review-mechanical").textContent).toContain("+490");

    fireEvent.click(screen.getByTestId("changes-group-toggle-lockfile"));
    expect(await screen.findByTestId("changes-file-package-lock.json")).toBeTruthy();
  });

  it("sends the split prompt to the agent from a large change set warning", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const prompt = "This change set is large (20 files and 900 changed lines need reading). Please split it.";
    const headers: Record<string, string> = {
      "X-Buildmesh-Changed-Files-Total": "1",
      "X-Buildmesh-Review-Reading-Files": "20",
      "X-Buildmesh-Review-Reading-Additions": "500",
      "X-Buildmesh-Review-Reading-Deletions": "400",
      "X-Buildmesh-Review-Mechanical-Files": "0",
      "X-Buildmesh-Review-Mechanical-Additions": "0",
      "X-Buildmesh-Review-Mechanical-Deletions": "0",
      "X-Buildmesh-Review-Suggest-Split": "true",
      "X-Buildmesh-Review-Split-Prompt": prompt,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url.includes("/git/status")) {
          return {
            ok: true,
            status: 200,
            headers: { get: (name: string) => headers[name] ?? null },
            json: async () => [
              { path: "src/app.ts", status: "modified", additions: 500, deletions: 400, review_group: "source" },
            ],
          };
        }
        if (url.includes("/git/summary")) return { ok: true, status: 200, json: async () => ({ added: 0, modified: 1, deleted: 0 }) };
        if (url.includes("/git/branch")) return { ok: true, status: 200, json: async () => ({ branch: "feature-branch" }) };
        if (url.includes("/api/gh/auth")) return { ok: true, status: 200, json: async () => ({ ok: true }) };
        if (url.includes("/api/nodes/42/input")) return { ok: true, status: 200, json: async () => ({ ok: true }) };
        return { ok: true, status: 200, json: async () => ({}) };
      }),
    );

    render(<ChangesScreen node={node} onBack={() => {}} onOpenDiff={() => {}} onOpenPr={() => {}} />);

    expect(await screen.findByTestId("changes-split-warning")).toBeTruthy();
    fireEvent.click(screen.getByTestId("changes-ask-split"));
    await waitFor(() => {
      const inputCall = calls.find((call) => call.url.includes("/api/nodes/42/input"));
      expect(inputCall).toBeTruthy();
      expect(inputCall?.init?.method).toBe("POST");
      expect(JSON.parse(String(inputCall?.init?.body))).toEqual({ seq: `${prompt}\r` });
    });
    await waitFor(() => {
      expect(screen.getByTestId("changes-ask-split").textContent).toBe("Asked agent to split");
    });
  });

  it("shows the immutable branch identity before /git/branch resolves", () => {
    const renamed = {
      ...node,
      id: 43,
      name: "lanky-knotty-bank",
      path: "/repos/demo",
      branch: "origin/main",
      use_worktree: true,
      worktree_name: "upgraded-nipping-buzzard",
      worktree_path: "/repos/demo/.worktrees/upgraded-nipping-buzzard",
    } as AgentNode;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url.includes("/git/branch")) return new Promise(() => {});
        if (url.includes("/git/status")) {
          return Promise.resolve({ ok: true, status: 200, json: async () => [] });
        }
        if (url.includes("/git/summary")) {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ added: 0, modified: 0, deleted: 0 }) });
        }
        if (url.includes("/api/gh/auth")) {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
      }),
    );

    const view = render(<ChangesScreen node={renamed} onBack={() => {}} onOpenDiff={() => {}} onOpenPr={() => {}} />);

    expect(document.querySelector(".appbar-sub")?.textContent).toBe("branch: upgraded-nipping-buzzard");
    view.unmount();
  });

  it("names the display title and branch: <slug> alongside the loaded summary", async () => {
    const renamed = {
      ...node,
      id: 43,
      name: "lanky-knotty-bank",
      path: "/repos/demo",
      branch: "origin/main",
      use_worktree: true,
      worktree_name: "upgraded-nipping-buzzard",
      worktree_path: "/repos/demo/.worktrees/upgraded-nipping-buzzard",
    } as AgentNode;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/git/status")) {
          return { ok: true, status: 200, json: async () => [{ path: "src/app.ts", status: "modified", additions: 1, deletions: 0 }] };
        }
        if (url.includes("/git/summary")) return { ok: true, status: 200, json: async () => ({ added: 1, modified: 0, deleted: 0 }) };
        if (url.includes("/git/branch")) return { ok: true, status: 200, json: async () => ({ branch: "upgraded-nipping-buzzard" }) };
        if (url.includes("/api/gh/auth")) return { ok: true, status: 200, json: async () => ({ ok: true }) };
        return { ok: true, status: 200, json: async () => ({}) };
      }),
    );

    render(<ChangesScreen node={renamed} onBack={() => {}} onOpenDiff={() => {}} onOpenPr={() => {}} />);

    expect(await screen.findByTestId("changes-file-src/app.ts")).toBeTruthy();
    expect(document.querySelector(".appbar-title")?.textContent).toBe("lanky-knotty-bank");
    const subtitle = document.querySelector(".appbar-sub")?.textContent ?? "";
    expect(subtitle).toContain("branch: upgraded-nipping-buzzard");
    expect(subtitle).toContain("+1");
  });

  it("keeps the derived branch identity when /git/branch fails instead of showing detached HEAD", async () => {
    const renamed = {
      ...node,
      id: 45,
      name: "lanky-knotty-bank",
      path: "/repos/demo",
      branch: "origin/main",
      use_worktree: true,
      worktree_name: "upgraded-nipping-buzzard",
      worktree_path: "/repos/demo/.worktrees/upgraded-nipping-buzzard",
    } as AgentNode;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/git/branch")) throw new Error("branch lookup failed");
        if (url.includes("/git/status")) {
          return { ok: true, status: 200, json: async () => [{ path: "src/app.ts", status: "modified", additions: 1, deletions: 0 }] };
        }
        if (url.includes("/git/summary")) return { ok: true, status: 200, json: async () => ({ added: 1, modified: 0, deleted: 0 }) };
        if (url.includes("/api/gh/auth")) return { ok: true, status: 200, json: async () => ({ ok: true }) };
        return { ok: true, status: 200, json: async () => ({}) };
      }),
    );

    render(<ChangesScreen node={renamed} onBack={() => {}} onOpenDiff={() => {}} onOpenPr={() => {}} />);

    expect(await screen.findByTestId("changes-file-src/app.ts")).toBeTruthy();
    const subtitle = document.querySelector(".appbar-sub")?.textContent ?? "";
    expect(subtitle).toContain("branch: upgraded-nipping-buzzard");
    expect(subtitle).not.toContain("(detached HEAD)");
    expect(subtitle).toContain("+1");
  });

  it("labels a root-node review header Repository root instead of the checked-out branch", async () => {
    const root = {
      ...node,
      id: 46,
      name: "root-agent",
      path: "/repos/demo",
      branch: "origin/main",
      use_worktree: false,
      worktree_name: null,
      worktree_path: null,
    } as AgentNode;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/git/status")) {
          return { ok: true, status: 200, json: async () => [{ path: "src/app.ts", status: "modified", additions: 1, deletions: 0 }] };
        }
        if (url.includes("/git/summary")) return { ok: true, status: 200, json: async () => ({ added: 1, modified: 0, deleted: 0 }) };
        if (url.includes("/git/branch")) return { ok: true, status: 200, json: async () => ({ branch: "feature-branch" }) };
        if (url.includes("/api/gh/auth")) return { ok: true, status: 200, json: async () => ({ ok: true }) };
        return { ok: true, status: 200, json: async () => ({}) };
      }),
    );

    render(<ChangesScreen node={root} onBack={() => {}} onOpenDiff={() => {}} onOpenPr={() => {}} />);

    expect(await screen.findByTestId("changes-file-src/app.ts")).toBeTruthy();
    const subtitle = document.querySelector(".appbar-sub")?.textContent ?? "";
    expect(subtitle).toContain("Repository root");
    expect(subtitle).not.toContain("feature-branch");
    expect(subtitle).toContain("+1");
  });
});
