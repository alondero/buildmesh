import { useCallback, useEffect, useRef, useState } from "react";
import { AgentNode, Provider, closeNode, isAuthError, listNodes, listProviders, renameNode, restartNode, sendNodeKeys } from "../api";
import { getNodeStatusConfig, hasLimitedLiveStatus, isSignalHealthProblem, lifecycleNodePatch, nodeInputContext, nodeInputRequest, signalCapabilitiesForNode, signalHealthNote } from "../../lib/status";
import { canRestartNode, canResumeNode } from "../nodeControls";
import { StatusGlyph } from "../components/StatusGlyph";
import { AppBar } from "../ui";
import { useVisibilityPolling } from "../useVisibilityPolling";
import { useWsEvents } from "../useWsEvents";
import { NodePullRequest } from './PullRequests';
import { NodeCircuitRunPanel } from './CircuitRun';
import { StartReview } from './StartReview';
import { NodeGlancePanel } from '../components/NodeGlancePanel';
import { textSize } from "../textSize";
import { nodeIdentity } from '../../lib/nodeIdentity';
import { writeTextToClipboard } from '../../lib/clipboard';

export default function NodeOverview({
  node: initial,
  visitId,
  prompt,
  draft: savedDraft,
  replySending: savedReplySending,
  replyNotice: savedReplyNotice,
  onPromptChange,
  onDraftChange,
  onReplySendingChange,
  onReplyNoticeChange,
  onBack,
  onTerminal,
  onTerminalNode,
  onActionBusyChange,
  onChanges,
  onAuthFailed,
}: {
  node: AgentNode;
  visitId: number;
  onBack: () => void;
  onTerminal: () => void;
  onTerminalNode?: (node: AgentNode) => void;
  onActionBusyChange?: (busy: boolean) => void;
  onChanges: () => void;
  onAuthFailed: () => void;
  prompt?: string;
  draft?: string;
  replySending?: boolean;
  replyNotice?: string;
  onPromptChange?: (
    prompt: string | undefined,
    nodeId: number,
    visitId: number,
  ) => void;
  onDraftChange?: (draft: string, nodeId: number, visitId: number) => void;
  onReplySendingChange?: (
    sending: boolean,
    nodeId: number,
    visitId: number,
  ) => void;
  onReplyNoticeChange?: (
    notice: string,
    nodeId: number,
    visitId: number,
  ) => void;
}) {
  const [node, setNode] = useState(initial);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [localDraft, setLocalDraft] = useState("");
  const draft = savedDraft ?? localDraft;
  const [localBusy, setLocalBusy] = useState(false);
  const busy = savedReplySending ?? localBusy;
  const [localNotice, setLocalNotice] = useState("");
  const notice = savedReplyNotice ?? localNotice;
  const [error, setError] = useState("");
  const [missing, setMissing] = useState(false);
  const [context, setContext] = useState(prompt ?? nodeInputContext(initial));
  const [controlBusy, setControlBusy] = useState(false);
  const [controlError, setControlError] = useState("");
  const [controlNotice, setControlNotice] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState(initial.name);
  const [confirmingClose, setConfirmingClose] = useState(false);
  const updateDraft = (next: string) => {
    if (onDraftChange) onDraftChange(next, initial.id, visitId);
    else if (active.current) setLocalDraft(next);
  };
  const updateReplySending = (next: boolean) => {
    if (onReplySendingChange) {
      onReplySendingChange(next, initial.id, visitId);
    } else if (active.current) setLocalBusy(next);
  };
  const updateNotice = (next: string) => {
    if (onReplyNoticeChange) {
      onReplyNoticeChange(next, initial.id, visitId);
    } else if (active.current) setLocalNotice(next);
  };
  const updateContext = useCallback(
    (next: string | undefined) => {
      setContext(next);
      onPromptChange?.(next, initial.id, visitId);
    },
    [initial.id, onPromptChange, visitId],
  );
  const active = useRef(true);
  const sending = useRef(false);
  const eventVersion = useRef(0);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const refresh = useCallback(
    async (isLatest: () => boolean, signal?: AbortSignal) => {
      const version = eventVersion.current;
      try {
        // `signal` is the polling hook's dispose signal (issue #1576):
        // an unmounted screen cancels its own in-flight status read.
        const nodes = await listNodes(signal);
        if (!active.current || !isLatest() || version !== eventVersion.current)
          return;
        const current = nodes.find((n) => n.id === initial.id);
        setMissing(!current);
        if (current) setNode(current);
        updateContext(current ? nodeInputContext(current) : undefined);
        setError("");
      } catch (e) {
        if (!active.current || !isLatest()) return;
        if (isAuthError(e)) onAuthFailed();
        else
          setError("Could not refresh status. The last known state is shown.");
      }
    },
    [initial.id, onAuthFailed, updateContext],
  );
  useEffect(() => {
    let cancelled = false;
    listProviders().then((rows) => { if (!cancelled && Array.isArray(rows)) setProviders(rows); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, []);
  useVisibilityPolling(refresh, 5000);
  useWsEvents((msg) => {
    if (msg.type === "agent-lifecycle" && msg.session_id === initial.id) {
      eventVersion.current += 1;
      setNode((current) => ({ ...current, ...lifecycleNodePatch(msg) }));
      if (msg.kind === 'signal_unavailable' || msg.kind === 'process_running') return;
      updateContext(
        msg.status === "awaiting_input"
          ? (msg.semantic_turn?.description ?? msg.message ?? undefined)
          : undefined,
      );
    }
    if (msg.type === "attention-cleared" && msg.session_id === initial.id) {
      eventVersion.current += 1;
      updateContext(undefined);
    }
  }, onAuthFailed);
  const signalCapabilities = signalCapabilitiesForNode(node, providers);
  const limitedLiveStatus = hasLimitedLiveStatus(signalCapabilities);
  const status = getNodeStatusConfig(node, signalCapabilities);
  const identity = nodeIdentity(node);
  const copyStyle = {
    marginLeft: 8,
    padding: "2px 8px",
    borderRadius: 6,
    border: "1px solid var(--border)",
    background: "transparent",
    color: "var(--text-dim)",
    fontSize: textSize(11),
    cursor: "pointer",
  } as const;
  async function copyNodeValue(value: string, label: string) {
    const copied = await writeTextToClipboard(value);
    setControlError("");
    setControlNotice(copied ? `${label} copied.` : `Couldn't copy ${label}.`);
  }
  // The HTTP input endpoint caps the entire encoded JSON body at 1 KiB.
  const seq = `${draft.trim()}\r`;
  const fits = new TextEncoder().encode(JSON.stringify({ seq })).length <= 1024;
  const canReply =
    !missing && (node.status === "idle" || node.status === "awaiting_input");
  const request = nodeInputRequest(node);
  const showRestart = canRestartNode(node, providers);
  const showResume = canResumeNode(node, providers);
  function startRename() {
    setRenameValue(node.name);
    setControlError("");
    setControlNotice("");
    setRenaming(true);
  }
  async function submitRename() {
    if (controlBusy) return;
    setControlBusy(true);
    setControlError("");
    setControlNotice("");
    try {
      const updated = await renameNode(node.id, renameValue);
      if (!active.current) return;
      setNode(updated);
      setRenaming(false);
      setControlNotice("Agent renamed.");
    } catch (e) {
      if (!active.current) return;
      if (isAuthError(e)) onAuthFailed();
      else setControlError((e as Error).message);
    } finally {
      if (active.current) setControlBusy(false);
    }
  }
  async function restartOrResume() {
    if (controlBusy) return;
    setControlBusy(true);
    setControlError("");
    setControlNotice("");
    try {
      const updated = await restartNode(node.id);
      if (!active.current) return;
      setNode(updated);
      setControlNotice(showResume ? "Resume requested." : "Restart requested.");
    } catch (e) {
      if (!active.current) return;
      if (isAuthError(e)) onAuthFailed();
      else setControlError((e as Error).message);
    } finally {
      if (active.current) setControlBusy(false);
    }
  }
  async function confirmClose() {
    if (controlBusy) return;
    setControlBusy(true);
    setControlError("");
    setControlNotice("");
    try {
      await closeNode(node.id);
      if (active.current) onBack();
    } catch (e) {
      if (!active.current) return;
      setControlBusy(false);
      if (isAuthError(e)) onAuthFailed();
      else setControlError((e as Error).message);
    }
  }
  async function send() {
    if (!canReply || !draft.trim() || !fits || sending.current || busy) return;
    sending.current = true;
    updateReplySending(true);
    updateNotice("");
    try {
      await sendNodeKeys(node.id, seq);
      updateDraft("");
      updateNotice("Reply delivered to the terminal.");
    } catch (e) {
      if (isAuthError(e)) onAuthFailed();
      else updateNotice(`Reply not confirmed: ${(e as Error).message}`);
    } finally {
      sending.current = false;
      updateReplySending(false);
    }
  }
  return (
    <div className="screen">
      <AppBar
        title={node.name}
        subtitle={
          <span className="status-label" style={{ color: status.hex }}>
            <StatusGlyph shape={status.glyph} hex={status.hex} size={14} /> {status.label}
          </span>
        }
        onBack={onBack}
      />
      <main className="mobile-page list-scroll node-detail">
        <h1 className="visually-hidden">{node.name}</h1>
        {limitedLiveStatus && <span className="limited-live-status">Limited live status</span>}
        <p className="page-intro">
          {node.status === "error"
            ? "This agent hit a problem. Open the terminal to inspect the failure and decide what to do next."
            : node.status === "awaiting_input"
              ? context
                ? "Review the request below, then reply to your agent."
                : "Your agent is waiting. Open the terminal to inspect its request, then reply here or use terminal controls."
              : node.status === "running"
                ? "The agent is working. You can review its changes or follow progress in the terminal."
                : "Review the work, send the next instruction, or pick up the terminal."}
        </p>
        {error && (
          <p role="alert" className="inline-error">
            {error}
          </p>
        )}
        {missing && (
          <p role="alert" className="inline-error">
            This agent is no longer available. Return to the overview.
          </p>
        )}
        {node.status === "awaiting_input" && (
          <section className="agent-request">
            <h2>Agent request</h2>
            <p>
              {context || nodeInputContext(node) ||
                "No request text received yet. Open the terminal to inspect what the agent needs."}
            </p>
            {request && request.choices.length > 0 && (
              <div
                className="request-choices"
                role="group"
                aria-label="Suggested answers"
                data-testid="request-choices"
              >
                {request.choices.map((choice, index) => (
                  <button
                    key={choice}
                    type="button"
                    className="request-choice"
                    data-testid={`request-choice-${index}`}
                    disabled={!canReply || busy}
                    onClick={() => updateDraft(choice)}
                  >
                    {choice}
                  </button>
                ))}
              </div>
            )}
            {request && request.choices.length > 0 && (
              <p className="field-hint">
                Tap an answer to fill the reply box, then press Send.
              </p>
            )}
          </section>
        )}
        {!missing && <NodeGlancePanel nodeId={node.id} onAuthFailed={onAuthFailed} />}
        {isSignalHealthProblem(node.signal_health, signalCapabilities) && (
          <p className="health-note">
            {signalHealthNote(node.signal_health, signalCapabilities)}
          </p>
        )}
        <dl className="work-context">
          {node.lifecycle?.status === node.status && <>
            <dt>Last observation</dt>
            <dd><time dateTime={node.lifecycle.timestamp}>{new Date(node.lifecycle.timestamp).toLocaleString()}</time>
              {node.lifecycle.provider_event ? ` (${node.lifecycle.provider_event})` : ''}</dd>
          </>}
          <dt>Agent</dt>
          <dd>{node.launch_configuration?.name ?? node.provider}</dd>
          {identity.isWorktree ? (
            <>
              <dt>Branch</dt>
              <dd data-testid="node-overview-branch">
                <span style={{ fontFamily: '"JetBrains Mono", "Fira Code", "Cascadia Code", "Consolas", monospace', wordBreak: "break-all" }}>
                  {identity.worktreeSlug}
                </span>
                <button
                  type="button"
                  data-testid="node-overview-copy-branch"
                  aria-label="Copy branch name"
                  style={copyStyle}
                  onClick={() => void copyNodeValue(identity.worktreeSlug ?? "", "Branch name")}
                >
                  Copy
                </button>
              </dd>
              <dt>Worktree</dt>
              <dd data-testid="node-overview-worktree">
                <span style={{ fontFamily: '"JetBrains Mono", "Fira Code", "Cascadia Code", "Consolas", monospace', wordBreak: "break-all" }}>
                  {identity.workingPath || "Path unavailable"}
                </span>
                {identity.workingPath && (
                  <button
                    type="button"
                    data-testid="node-overview-copy-worktree"
                    aria-label="Copy worktree path"
                    style={copyStyle}
                    onClick={() => void copyNodeValue(identity.workingPath, "Worktree path")}
                  >
                    Copy
                  </button>
                )}
              </dd>
            </>
          ) : (
            <>
              <dt>Repository root</dt>
              <dd data-testid="node-overview-root">
                <span style={{ fontFamily: '"JetBrains Mono", "Fira Code", "Cascadia Code", "Consolas", monospace', wordBreak: "break-all" }}>
                  {identity.workingPath || "Path unavailable"}
                </span>
                {identity.workingPath && (
                  <button
                    type="button"
                    data-testid="node-overview-copy-root"
                    aria-label="Copy repository path"
                    style={copyStyle}
                    onClick={() => void copyNodeValue(identity.workingPath, "Repository path")}
                  >
                    Copy
                  </button>
                )}
              </dd>
            </>
          )}
          <dt>Base reference</dt>
          <dd>{node.branch || "No reference reported"}</dd>
        </dl>
        {!missing && (
          <section className="node-controls" aria-label="Agent controls">
            {controlError && (
              <p role="alert" className="inline-error">
                {controlError}
              </p>
            )}
            {controlNotice && (
              <p role="status" className="field-hint">
                {controlNotice}
              </p>
            )}
            <div className="node-control-row">
              <button
                type="button"
                className="btn-ghost"
                disabled={controlBusy || renaming}
                onClick={startRename}
              >
                Rename
              </button>
              {(showRestart || showResume) && (
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={controlBusy}
                  onClick={() => void restartOrResume()}
                >
                  {showResume ? "Resume agent" : "Restart agent"}
                </button>
              )}
              <button
                type="button"
                className="btn-danger"
                disabled={controlBusy}
                onClick={() => {
                  setControlError("");
                  setControlNotice("");
                  setConfirmingClose(true);
                }}
              >
                Close
              </button>
            </div>
            {renaming && (
              <form
                className="rename-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitRename();
                }}
              >
                <label htmlFor="agent-rename" className="visually-hidden">
                  Agent name
                </label>
                <input
                  id="agent-rename"
                  className="field"
                  type="text"
                  value={renameValue}
                  disabled={controlBusy}
                  autoComplete="off"
                  onChange={(e) => setRenameValue(e.target.value)}
                />
                <div className="node-control-row">
                  <button type="submit" className="btn-primary" disabled={controlBusy}>
                    {controlBusy ? "Saving…" : "Save name"}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={controlBusy}
                    onClick={() => {
                      setRenaming(false);
                      setControlError("");
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
            {confirmingClose && (
              <div
                className="settings-confirm"
                role="alertdialog"
                aria-modal="true"
                aria-labelledby="close-agent-title"
                aria-describedby="close-agent-text"
              >
                <p id="close-agent-title">
                  <strong>Close {node.name}?</strong>
                </p>
                {identity.isWorktree && identity.displayDiffersFromSlug && (
                  <div data-testid="close-agent-identity" style={{ fontSize: textSize(12), color: "var(--text-dim)" }}>
                    <p style={{ margin: "4px 0" }}>
                      branch:{" "}
                      <span style={{ fontFamily: '"JetBrains Mono", "Fira Code", "Cascadia Code", "Consolas", monospace', wordBreak: "break-all" }}>
                        {identity.worktreeSlug}
                      </span>
                    </p>
                    {identity.workingPath && (
                      <p style={{ margin: "4px 0", fontFamily: '"JetBrains Mono", "Fira Code", "Cascadia Code", "Consolas", monospace', wordBreak: "break-all" }}>
                        {identity.workingPath}
                      </p>
                    )}
                  </div>
                )}
                <p id="close-agent-text">
                  Stop this agent and remove it from Work? Its worktree and files will be kept.
                </p>
                <div className="node-control-row">
                  <button
                    type="button"
                    className="btn-danger"
                    disabled={controlBusy}
                    onClick={() => void confirmClose()}
                  >
                    {controlBusy ? "Closing…" : "Close agent"}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={controlBusy}
                    onClick={() => {
                      setConfirmingClose(false);
                      setControlError("");
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </section>
        )}
        <div className="action-grid">
          <button
            className="btn-primary"
            onClick={onChanges}
            disabled={missing}
          >
            Review changes
          </button>
          <button className="btn-ghost" onClick={onTerminal} disabled={missing}>
            Open terminal
          </button>
          {!missing && node.provider !== 'terminal' && <StartReview key={node.id} nodeId={node.id} onAuthFailed={onAuthFailed} onBusyChange={onActionBusyChange} />}
        </div>
        {!missing && <NodeCircuitRunPanel nodeId={node.id} onAuthFailed={onAuthFailed} onBusyChange={onActionBusyChange} onOpenTerminal={(targetId) => {
          if (targetId === undefined || targetId === node.id) { onTerminal(); return; }
          void listNodes().then((nodes) => {
            if (!active.current) return;
            const target = nodes.find((candidate) => candidate.id === targetId);
            if (target && onTerminalNode) onTerminalNode(target);
            else setError('The agent waiting for your answer is no longer available. Refresh the run.');
          }).catch((e: unknown) => {
            if (!active.current) return;
            if (isAuthError(e)) onAuthFailed();
            else setError((e as Error).message);
          });
        }} />}
        {!missing && <NodePullRequest meshId={node.mesh_id} nodeId={node.id} onAuthFailed={onAuthFailed} />}
      </main>
      <form
        className="reply-panel"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <label htmlFor="agent-reply" className="visually-hidden">Reply or give direction</label>
        {!fits && (
          <p role="alert" className="inline-error">
            This reply is too long. Shorten it or use the terminal.
          </p>
        )}
        {notice && (
          <p role="status" className="field-hint">
            {notice}
          </p>
        )}
        <div className="reply-row">
          <textarea
            id="agent-reply"
            className="field"
            rows={1}
            value={draft}
            disabled={busy || !canReply}
            aria-describedby="agent-reply-hint"
            onChange={(e) => updateDraft(e.target.value)}
            placeholder={canReply ? "Tell the agent what to do next…" : "Available when idle or waiting"}
          />
          <button
            className="btn-primary"
            disabled={busy || !canReply || !fits || !draft.trim()}
          >
            {busy ? "Sending…" : "Send reply"}
          </button>
        </div>
        <p id="agent-reply-hint" className="visually-hidden">
          {canReply
            ? "Sends text followed by Enter to this agent's terminal."
            : "Replies become available when the agent is idle or waiting for input."}
        </p>
      </form>
    </div>
  );
}
