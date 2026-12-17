import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isAuthError,
  listIssues,
  listMeshes,
  listNodes,
  listPulls,
  type AgentNode,
  type Mesh,
} from "../api";
import type { GitHubIssue } from "../../types/generated/GitHubIssue";
import type { GitHubPullRequest } from "../../types/generated/GitHubPullRequest";
import {
  IssueIcon,
  MeshIcon,
  PullRequestIcon,
  AgentsIcon,
} from "../icons";
import { buildJumpIndex, parseJumpId, searchJump } from "../jumpSearch";
import { AppBar, CenterNote, PulseDots } from "../ui";

type JumpData = {
  meshes: Mesh[];
  nodes: AgentNode[];
  issues: { meshId: number; items: GitHubIssue[] }[];
  pullRequests: { meshId: number; items: GitHubPullRequest[] }[];
};

function categoryLabel(category: string): string {
  if (category === "mesh") return "Mesh";
  if (category === "issue") return "Issue";
  if (category === "pull") return "Pull request";
  if (category === "node") return "Agent";
  return category;
}

function CategoryIcon({ category }: { category: string }) {
  if (category === "mesh") return <MeshIcon size={18} />;
  if (category === "issue") return <IssueIcon size={18} />;
  if (category === "pull") return <PullRequestIcon size={18} />;
  return <AgentsIcon size={18} />;
}

export default function JumpScreen({
  onBack,
  onAuthFailed,
  onOpenNode,
  onOpenMesh,
  onOpenIssue,
  onOpenPull,
}: {
  onBack: () => void;
  onAuthFailed: () => void;
  onOpenNode: (node: AgentNode) => void;
  onOpenMesh: (mesh: Mesh) => void;
  onOpenIssue: (mesh: Mesh, issueNumber: number) => void;
  onOpenPull: (mesh: Mesh, prNumber: number) => void;
}) {
  const [query, setQuery] = useState("");
  const [data, setData] = useState<JumpData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [partialErrors, setPartialErrors] = useState<string[]>([]);
  const [reload, setReload] = useState(0);
  const active = useRef(true);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const load = useCallback(
    async (signal: AbortSignal) => {
      setLoading(true);
      setError(null);
      setPartialErrors([]);
      try {
        const [meshes, nodes] = await Promise.all([
          listMeshes(signal),
          listNodes(signal),
        ]);
        if (!active.current) return;
        const issueRows: JumpData["issues"] = [];
        const pullRows: JumpData["pullRequests"] = [];
        const failures: string[] = [];
        let authFailure = false;
        await Promise.all(
          meshes.map(async (mesh) => {
            try {
              const feed = await listIssues(mesh.id, signal);
              if (!active.current) return;
              issueRows.push({ meshId: mesh.id, items: feed.items });
            } catch (cause) {
              if (isAuthError(cause)) authFailure = true;
              else failures.push(`Could not load issues for ${mesh.name}: ${(cause as Error).message}`);
            }
            try {
              const feed = await listPulls(mesh.id, "open", signal);
              if (!active.current) return;
              pullRows.push({ meshId: mesh.id, items: feed.items });
            } catch (cause) {
              if (isAuthError(cause)) authFailure = true;
              else failures.push(`Could not load pull requests for ${mesh.name}: ${(cause as Error).message}`);
            }
          }),
        );
        if (!active.current) return;
        if (authFailure) {
          onAuthFailed();
          return;
        }
        setData({ meshes, nodes, issues: issueRows, pullRequests: pullRows });
        setPartialErrors(failures);
      } catch (cause) {
        if (!active.current) return;
        if (isAuthError(cause)) {
          onAuthFailed();
          return;
        }
        setError((cause as Error).message);
      } finally {
        if (active.current) setLoading(false);
      }
    },
    [onAuthFailed],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      controller.abort();
    };
  }, [load, reload]);

  const index = useMemo(
    () => (data ? buildJumpIndex(data) : []),
    [data],
  );
  const results = useMemo(() => searchJump(index, query), [index, query]);
  const meshById = useMemo(
    () => new Map((data?.meshes ?? []).map((mesh) => [mesh.id, mesh])),
    [data],
  );

  function openResult(id: string) {
    const parsed = parseJumpId(id);
    if (!parsed || !data) return;
    if (parsed.kind === "mesh") {
      const mesh = meshById.get(parsed.meshId);
      if (mesh) onOpenMesh(mesh);
      return;
    }
    if (parsed.kind === "node") {
      const node = data.nodes.find((candidate) => candidate.id === parsed.nodeId);
      if (node) onOpenNode(node);
      return;
    }
    const mesh = meshById.get(parsed.meshId);
    if (!mesh) return;
    if (parsed.kind === "issue") onOpenIssue(mesh, parsed.number);
    else onOpenPull(mesh, parsed.number);
  }

  return (
    <div className="screen" data-testid="jump-screen">
      <AppBar title="Jump" subtitle="Meshes, issues, pull requests and agents" onBack={onBack} />
      <main className="mobile-page list-scroll jump-page">
        <label htmlFor="jump-search" className="visually-hidden">Jump to</label>
        <input
          id="jump-search"
          className="field jump-search"
          type="search"
          autoFocus
          autoComplete="off"
          placeholder="Search meshes, issues, PRs, agents…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {loading && !data && (
          <div className="jump-loading"><PulseDots /></div>
        )}
        {error && (
          <div role="alert" className="inline-error">
            {error}{" "}
            <button className="chip-btn" onClick={() => setReload((n) => n + 1)}>Retry</button>
          </div>
        )}
        {partialErrors.length > 0 && (
          <div role="status" className="health-note">
            {partialErrors.map((message) => <p key={message}>{message}</p>)}
          </div>
        )}
        {data && (
          <>
            {query.trim() === "" && (
              <CenterNote>
                Type to jump to a mesh, an issue, a pull request or an agent.
              </CenterNote>
            )}
            {query.trim() !== "" && results.length === 0 && (
              <CenterNote>No matches for “{query.trim()}”.</CenterNote>
            )}
            <div className="jump-results" role="list" aria-label="Jump results">
              {results.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="listitem"
                  className="jump-result"
                  data-testid={`jump-result-${item.id}`}
                  onClick={() => openResult(item.id)}
                >
                  <span className="jump-result-icon"><CategoryIcon category={item.category} /></span>
                  <span className="jump-result-text">
                    <strong>{item.label}</strong>
                    {(item.subtitle || categoryLabel(item.category)) && (
                      <small>
                        {categoryLabel(item.category)}
                        {item.subtitle ? ` · ${item.subtitle}` : ""}
                      </small>
                    )}
                  </span>
                </button>
              ))}
            </div>
            <div className="settings-actions jump-refresh">
              <button
                type="button"
                className="btn-ghost"
                disabled={loading}
                onClick={() => setReload((n) => n + 1)}
              >
                {loading ? "Refreshing…" : "Refresh"}
              </button>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
