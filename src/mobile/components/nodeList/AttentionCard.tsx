import { NodeRequestPreview } from './NodeRequestPreview';

import type { AgentNode, NodeCircuitRun, Provider } from '../../api';

import { circuitStatusLine, needsYou } from '../../circuitRun';
import { ProviderIcon } from '../../../components/Providers/ProviderIcon';

import { type NodeInputRequest } from '../../../lib/status';
import { nodeIdentity } from '../../../lib/nodeIdentity';
import type { SentAction } from './types';
import { textSize } from "../../textSize";

// Triage deck card (issue #1377, post-review rewrite; request semantics
// #1966): one awaiting-input node with its context (mesh/repo, branch, request
// text) and the reply controls its request actually supports.
//
//
// State machine (review feedback): `sent` is the SPECIFIC action the user
// took on THIS request — "approve" or "reject". When set, BOTH chips are
// disabled (the agent already saw the CR/LF — a retraction would either be
// ignored or worse, send an opposite prompt into a stream the agent has
// already moved past). The chip whose action was sent shows the success
// label; the other stays greyed out. `busy` (in-flight POST) still takes
// precedence over `sent` so the "Sending…" feedback isn't lost. Both are
// resolved by the parent against the request key, so a replacement request
// arrives with live controls instead of inheriting this one's disabled state.
//
// The previous design had a separate "Focus terminal" chip alongside the
// card-body tap target — two competing buttons doing the same thing on a
// 120px card, and they took width away from the action chips. Dropped while
// Approve/Reject owned the chip row (issue #1377); restored as the single
// labelled control now that question and unknown requests have no quick
// action to offer, because an unlabelled card body does not tell the user
// that answering means opening the terminal (issue #1966).
export function AttentionCard({
  node,
  circuitRun,
  meshName,
  request,
  providers,
  busy,
  sent,
  onApprove,
  onReject,
  onOpen,
  onChoose,
}: {
  node: AgentNode;
  circuitRun?: NodeCircuitRun;
  meshName?: string;
  request: NodeInputRequest;
  providers?: Provider[];
  busy?: SentAction;
  sent?: SentAction;
  onApprove: () => void;
  onReject: () => void;
  onOpen: () => void;
  onChoose: (choice: string) => void;
}) {
  // Same live-provider lookup contract as `NodeRow` (issue #328): the label
  // and chip colour come from the fetched `listProviders()` payload, with a
  // deterministic raw-id fallback before it resolves.
  const providerMeta = providers?.find(
    (p) => p.id === (node.launch_configuration?.id ?? node.provider),
  );
  const providerLabel =
    node.launch_configuration?.name ?? providerMeta?.label ?? node.provider;
  const identity = nodeIdentity(node);
  const branchLine = identity.isWorktree
    ? `branch: ${identity.worktreeSlug}`
    : node.branch || "No branch reported";
  // BOTH chips disable when an action was taken (or is in flight) on this
  // card — see the state machine comment above. `sent` (enum) gives us the
  // strict superset that the previous boolean `sent` couldn't: the
  // disabled check is a one-liner, no separate per-chip sent state to
  // reconcile.
  const chipsDisabled = busy !== undefined || sent !== undefined;
  const approveLabel =
    busy === "approve"
      ? "Sending…"
      : sent === "approve"
        ? "Approved ✓"
        : "Approve (Y)";
  const rejectLabel =
    busy === "reject"
      ? "Sending…"
      : sent === "reject"
        ? "Rejected ✗"
        : "Reject (N)";
  // A permission decision is the only request with a yes/no answer Buildmesh
  // can honestly put on a chip.
  const isPermission = request.mode === "permission";
  return (
    <div className="deck-card" data-testid={`attn-card-${node.id}`}>
      <button
        type="button"
        className="deck-body"
        data-testid={`node-${node.id}`}
        aria-label={`Open ${node.name} to respond`}
        onClick={onOpen}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <ProviderIcon
            providerId={node.provider}
            brandId={providerMeta?.brand_id}
            withBackground
            backgroundColor={providerMeta?.color}
            fallbackGlyph={providerMeta?.icon}
            chipTestId="node-avatar"
            title={providerLabel}
            className="provider-mark"
          />
          <span
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: textSize(14),
              fontWeight: 500,
              color: "var(--text)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              textAlign: "left",
            }}
          >
            {node.name}
          </span>
        </div>
        <div className="node-attention-meta">
          {meshName ?? "Unknown mesh"} · {branchLine} ·{" "}
          {providerLabel}
        </div>
        {circuitRun && <div className="node-circuit-line" data-testid={`node-circuit-${node.id}`} data-needs-you={needsYou(circuitRun)}>{circuitStatusLine(circuitRun)}</div>}
        <NodeRequestPreview nodeId={node.id} request={request} />
      </button>
      {request.choices.length > 0 && (
        <ul data-testid={`attn-choices-${node.id}`} className="attn-choices">
          {request.choices.map((choice) => (
            <li key={choice}>
              <button
                type="button"
                className="attn-choice"
                data-testid={`attn-choice-${node.id}`}
                onClick={() => onChoose(choice)}
              >
                {choice}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="deck-chips">
        {isPermission ? (
          <>
            <button
              type="button"
              className="deck-chip approve"
              data-testid={`attn-approve-${node.id}`}
              disabled={chipsDisabled}
              onClick={onApprove}
            >
              {approveLabel}
            </button>
            <button
              type="button"
              className="deck-chip reject"
              data-testid={`attn-reject-${node.id}`}
              disabled={chipsDisabled}
              onClick={onReject}
            >
              {rejectLabel}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="deck-chip"
            data-testid={`attn-open-${node.id}`}
            onClick={onOpen}
          >
            {request.mode === "question"
              ? "Open to answer"
              : "Open to respond"}
          </button>
        )}
      </div>
    </div>
  );
}
