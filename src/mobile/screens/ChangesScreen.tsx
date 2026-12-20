import { useEffect, useMemo, useState } from "react";
import {
  AgentNode,
  GitStatusWindow,
  GitSummary,
  ghAuthOk,
  gitBranch,
  gitStatus,
  gitSummary,
  isAuthError,
  sendNodeKeys,
} from "../api";
import { AppBar, CenterNote, PulseDots } from "../ui";
import { fileDiffStatusMeta } from "../../lib/status";
import { nodeIdentity } from "../../lib/nodeIdentity";
import { groupChangedFiles, reviewForFiles, type ReviewGroup } from "../../lib/changeSetReview";
import { useAsyncEffect } from "../../hooks/useAsyncEffect";
import { textSize } from "../textSize";

type Props = {
  node: AgentNode;
  onBack: () => void;
  onOpenDiff: (filePath: string) => void;
  onOpenPr: (currentBranch: string) => void;
  onAuthFailed?: () => void;
};

export default function ChangesScreen({
  node,
  onBack,
  onOpenDiff,
  onOpenPr,
  onAuthFailed,
}: Props) {
  const [status, setStatus] = useState<GitStatusWindow | null>(null);
  const [summary, setSummary] = useState<GitSummary | null>(null);
  const [branch, setBranch] = useState<string | null>(null);
  const [ghOk, setGhOk] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<ReviewGroup[]>(["source", "tests"]);
  const [splitState, setSplitState] = useState<"idle" | "sending" | "sent">("idle");
  const [splitError, setSplitError] = useState<string | null>(null);
  const identity = nodeIdentity(node);
  // Bump to force the load effect to re-run. The previous run's signal
  // is aborted by useAsyncEffect's cleanup, so any in-flight Promise
  // drops its setState instead of clobbering the new run's result.
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    setExpandedGroups(["source", "tests"]);
    setSplitState("idle");
    setSplitError(null);
  }, [node.id]);

  useAsyncEffect((signal) => {
    setError(null);
    Promise.all([
      gitStatus(node.id),
      gitSummary(node.id),
      gitBranch(node.id)
        .then((b) => b.branch)
        .catch((e) => {
          if (isAuthError(e)) throw e;
          return "";
        }),
      ghAuthOk().catch((e) => {
        if (isAuthError(e)) throw e;
        return false;
      }),
    ])
      .then(([s, sum, br, gh]) => {
        if (signal.aborted) return;
        setStatus(s);
        setSummary(sum);
        setBranch(br);
        setGhOk(gh);
      })
      .catch((e) => {
        if (signal.aborted) return;
        if (isAuthError(e)) {
          onAuthFailed?.();
          return;
        }
        setError((e as Error).message);
      });
  }, [node.id, onAuthFailed, reloadKey]);

  const sections = useMemo(
    () => (status ? groupChangedFiles(status.files) : []),
    [status],
  );
  const review = useMemo(
    () => (status ? reviewForFiles(status.files, status.review) : null),
    [status],
  );

  const toggleGroup = (group: ReviewGroup) => {
    setExpandedGroups((previous) =>
      previous.includes(group)
        ? previous.filter((entry) => entry !== group)
        : [...previous, group],
    );
  };

  const askAgentToSplit = async () => {
    if (!review?.split_prompt || splitState !== "idle") return;
    setSplitState("sending");
    setSplitError(null);
    try {
      await sendNodeKeys(node.id, `${review.split_prompt}\r`);
      setSplitState("sent");
    } catch (e) {
      setSplitState("idle");
      if (isAuthError(e)) {
        onAuthFailed?.();
        return;
      }
      setSplitError((e as Error).message);
    }
  };

  return (
    <div data-testid="changes-screen" className="screen">
      <AppBar
        onBack={onBack}
        backTestId="changes-back"
        title={node.name}
        subtitle={
          <>
            <span data-testid="changes-identity">
              {identity.isWorktree ? `branch: ${identity.worktreeSlug}` : "Repository root"}
            </span>
            {summary && (
              <>
                {" · "}
                <span style={{ color: "var(--green)" }}>+{summary.added}</span>{" "}
                <span style={{ color: "var(--amber)" }}>~{summary.modified}</span>{" "}
                <span style={{ color: "var(--red)" }}>-{summary.deleted}</span>
              </>
            )}
          </>
        }
      >
        <button
          onClick={() => setReloadKey((k) => k + 1)}
          aria-label="Refresh changes"
          data-testid="changes-refresh"
          className="chip-btn"
        >
          ↻
        </button>
        <button
          onClick={() => branch && onOpenPr(branch)}
          disabled={ghOk !== true || !branch}
          data-testid="open-create-pr"
          className="btn-primary"
          style={{ padding: "9px 14px", fontSize: textSize(13) }}
        >
          PR
        </button>
      </AppBar>

      <div style={{ flex: 1, overflowY: "auto", padding: "8px 12px" }}>
        {ghOk === false && (
          <div
            className="banner warn"
            data-testid="gh-hint"
            style={{ borderRadius: 8, marginBottom: 8, border: "1px solid var(--amber-border)" }}
          >
            PR creation disabled — the GitHub CLI isn't authenticated on the
            desktop.
          </div>
        )}
        {error && (
          <div
            data-testid="changes-error"
            style={{
              color: "var(--red)",
              fontSize: textSize(13),
              padding: 16,
              textAlign: "center",
            }}
          >
            {error}
          </div>
        )}
        {!error && status === null && (
          <div style={{ padding: 24, textAlign: "center" }}>
            <PulseDots />
          </div>
        )}
        {status !== null && status.files.length === 0 && (
          <CenterNote testId="changes-empty" title="No changes">
            The working tree is clean.
          </CenterNote>
        )}
        {status && status.truncated && (
          <div
            data-testid="changes-truncated"
            style={{
              color: "var(--amber)",
              fontSize: textSize(12),
              padding: "0 0 6px",
            }}
          >
            Showing the first {status.files.length} of {status.total} changed
            files.
          </div>
        )}
        {status && status.files.length > 0 && review && (
          <div
            data-testid="changes-review-summary"
            className="card"
            style={{
              padding: "10px 12px",
              marginBottom: 8,
              display: "flex",
              flexDirection: "column",
              gap: 4,
              fontSize: textSize(12),
              color: "var(--text)",
            }}
          >
            <div data-testid="changes-review-reading">
              Needs reading: <strong>{review.reading_files}</strong>{" "}
              {review.reading_files === 1 ? "file" : "files"}
              {!status.truncated && review.reading_additions > 0 && (
                <>
                  {" "}
                  <span style={{ color: "var(--green)" }}>+{review.reading_additions}</span>
                </>
              )}
              {!status.truncated && review.reading_deletions > 0 && (
                <>
                  {" "}
                  <span style={{ color: "var(--red)" }}>-{review.reading_deletions}</span>
                </>
              )}
            </div>
            <div data-testid="changes-review-mechanical">
              Mechanical: <strong>{review.mechanical_files}</strong>{" "}
              {review.mechanical_files === 1 ? "file" : "files"}
              {!status.truncated && review.mechanical_additions > 0 && (
                <>
                  {" "}
                  <span style={{ color: "var(--green)" }}>+{review.mechanical_additions}</span>
                </>
              )}
              {!status.truncated && review.mechanical_deletions > 0 && (
                <>
                  {" "}
                  <span style={{ color: "var(--red)" }}>-{review.mechanical_deletions}</span>
                </>
              )}
            </div>
          </div>
        )}
        {status && status.files.length > 0 && review?.suggest_split && (
          <div
            className="banner warn"
            data-testid="changes-split-warning"
            style={{
              borderRadius: 8,
              marginBottom: 8,
              border: "1px solid var(--amber-border)",
              padding: "10px 12px",
              display: "flex",
              flexDirection: "column",
              gap: 8,
              fontSize: textSize(12),
              color: "var(--text)",
            }}
          >
            <span>
              Large change set — {review.reading_files}{" "}
              {review.reading_files === 1 ? "file" : "files"} and{" "}
              {review.reading_additions + review.reading_deletions}{" "}
              {review.reading_additions + review.reading_deletions === 1 ? "line" : "lines"} need
              reading. Ask the agent to split it?
            </span>
            <button
              type="button"
              data-testid="changes-ask-split"
              disabled={splitState !== "idle"}
              onClick={() => void askAgentToSplit()}
              className="btn-primary"
              style={{ padding: "9px 14px", fontSize: textSize(13), alignSelf: "flex-start" }}
            >
              {splitState === "sending"
                ? "Asking…"
                : splitState === "sent"
                  ? "Asked agent to split"
                  : "Ask agent to split"}
            </button>
            {splitError && (
              <span
                role="alert"
                data-testid="changes-split-error"
                style={{ color: "var(--red)", fontSize: textSize(12) }}
              >
                {splitError}
              </span>
            )}
          </div>
        )}
        {status && status.files.length > 0 && (
          <div>
            {sections.map((section) => {
              const expanded = expandedGroups.includes(section.group);
              const count = section.files.length;
              return (
                <section key={section.group} data-testid={`changes-group-${section.group}`}>
                  <button
                    type="button"
                    data-testid={`changes-group-toggle-${section.group}`}
                    aria-expanded={expanded}
                    aria-label={`${expanded ? "Collapse" : "Expand"} ${section.label} (${count} ${count === 1 ? "file" : "files"}): ${section.reason}`}
                    onClick={() => toggleGroup(section.group)}
                    className="card"
                    style={{
                      width: "100%",
                      padding: "8px 12px",
                      gap: 8,
                      marginBottom: 4,
                      color: "var(--text)",
                      fontSize: textSize(12),
                    }}
                  >
                    <span aria-hidden="true" style={{ color: "var(--text-faint)" }}>
                      {expanded ? "▾" : "▸"}
                    </span>
                    <span style={{ fontWeight: 600 }}>{section.label}</span>
                    <span style={{ color: "var(--text-faint)", fontSize: textSize(11) }}>
                      {count} {count === 1 ? "file" : "files"}
                    </span>
                    <span
                      style={{
                        color: "var(--text-faint)",
                        fontSize: textSize(11),
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {section.reason}
                    </span>
                  </button>
                  {expanded && (
                    <ul style={{ listStyle: "none", margin: 0, padding: 0, marginBottom: 8 }}>
                      {section.files.map((entry) => (
                        <li key={entry.path}>
                          <button
                            onClick={() => onOpenDiff(entry.path)}
                            data-testid={`changes-file-${entry.path}`}
                            className="card"
                            style={{ padding: "10px 12px", gap: 10 }}
                          >
                            <StatusBadge code={entry.status} />
                            <span
                              style={{
                                fontFamily:
                                  '"JetBrains Mono", "Fira Code", "Cascadia Code", "Consolas", monospace',
                                fontSize: textSize(13),
                                color: "var(--text)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                flex: 1,
                                // Keep the filename readable when the path is long —
                                // the tail (basename) is the part that matters.
                                direction: "rtl",
                                textAlign: "left",
                              }}
                            >
                              {entry.path}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function StatusBadge({ code }: { code: string }) {
  // Letters and colours come from the canonical diff vocabulary
  // (fileDiffStatusMeta, src/lib/status.ts) — never re-derived locally.
  // Mobile renders the badge as a translucent chip: token hex + accent wash.
  const meta = fileDiffStatusMeta(code);
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 22,
        height: 22,
        borderRadius: 4,
        background: meta.hexBg,
        color: meta.hex,
        fontSize: textSize(11),
        fontWeight: 700,
        flexShrink: 0,
      }}
    >
      {meta.letter}
    </span>
  );
}
