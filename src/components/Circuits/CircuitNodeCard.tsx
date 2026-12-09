/**
 * CircuitNodeCard — the canvas editor's custom React Flow node card
 * (issue #1209).
 *
 * Presentation per the spec: category accent stripe, glyph, label,
 * stable id, one-line config summary. Gate nodes expose named outcome
 * source handles (`OnOutcome` ports); every other kind gets a single
 * anonymous source handle. Live-run overlays ride on top: running
 * pulses, completed shows a check + duration, blocked parks an amber
 * Approve badge, failures surface their error via tooltip.
 */

import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import type { CircuitNode } from '../../types/generated/CircuitNode';
import {
  categoryAccent,
  categoryOf,
  configSummary,
  sourceOutcomes,
  specFor,
  stepDurationMs,
  type StepLike,
} from './circuitGraphModel';

/** The editor's custom React Flow node shape. */
export interface CircuitNodeCardData extends Record<string, unknown> {
  circuitNode: CircuitNode;
  /** This node's step in the selected run, if any. */
  step?: StepLike;
  /** Run id to approve when this node is parked in `blocked`. */
  blockedRunId?: number;
  onApprove?: (runId: number, nodeId: string) => void;
}

export type CircuitFlowNode = Node<CircuitNodeCardData, 'circuit'>;

function CategoryGlyph({ category, className }: { category: string; className: string }) {
  const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 2 } as const;
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden>
      {category === 'trigger' && <path d="M13 2 4 14h6l-1 8 9-12h-6l1-8z" {...stroke} strokeLinejoin="round" />}
      {category === 'action' && <path d="M6 4l14 8-14 8V4z" {...stroke} strokeLinejoin="round" />}
      {category === 'gate' && (
        <path d="M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7l8-4z" {...stroke} strokeLinejoin="round" />
      )}
      {category === 'join' && (
        <>
          <path d="M6 4v5a6 6 0 0 0 6 6h6M18 15l-3-3m3 3l-3 3" {...stroke} strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
    </svg>
  );
}

/** Status overlay vocabulary → Tailwind token classes. */
function statusOverlay(step: StepLike): { ring: string; badge: string | null } {
  switch (step.status) {
    case 'running':
      return { ring: 'ring-2 ring-accent-cyan animate-pulse', badge: 'running' };
    case 'completed':
      return { ring: 'ring-2 ring-status-success', badge: 'completed' };
    case 'blocked':
      return { ring: 'ring-2 ring-status-warning', badge: 'blocked' };
    case 'failed':
    case 'cancelled':
      return { ring: 'ring-2 ring-status-error', badge: step.status };
    default:
      return { ring: '', badge: null };
  }
}

export function CircuitNodeCard({ data }: NodeProps<CircuitFlowNode>) {
  const { circuitNode, step, blockedRunId, onApprove } = data;
  const category = categoryOf(circuitNode.type);
  const accent = categoryAccent(category);
  const outcomes = sourceOutcomes(circuitNode.type);
  const overlay = step ? statusOverlay(step) : null;
  const duration = step ? stepDurationMs(step) : null;

  return (
    <div
      data-testid={`circuit-node-${circuitNode.id}`}
      className={`
        w-[220px] rounded-md border border-border-subtle bg-bg-card shadow-md
        ${overlay?.ring ?? ''} ${data.selected ? 'border-border-active' : ''}
      `}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!bg-border-strong"
        aria-label={`${circuitNode.id} input`}
      />

      {/* Category accent stripe */}
      <div className={`flex items-center gap-2 px-2 py-1.5 rounded-t-md ${accent.bg}/15`}>
        <span className={`${accent.graphic}`}>
          <CategoryGlyph category={category} className="w-4 h-4" />
        </span>
        {/* Issue #2739 — the card's title strip names the node, so it is a
            functional label; the id and the config summary under it are
            metadata. */}
        <span className={`text-label font-semibold truncate ${accent.text}`}>
          {specFor(circuitNode.type.type).label}
        </span>
      </div>

      <div className="px-2 py-1.5">
        <div className="text-meta font-mono text-text-muted truncate">{circuitNode.id}</div>
        <div className="text-meta text-text-secondary truncate" title={configSummary(circuitNode.type)}>
          {configSummary(circuitNode.type)}
        </div>

        {/* Live run overlay */}
        {overlay?.badge === 'running' && (
          <span
            className="mt-1 inline-flex items-center gap-1 text-micro text-accent-cyan"
            data-testid={`node-running-${circuitNode.id}`}
          >
            ● running…
          </span>
        )}
        {overlay?.badge === 'completed' && (
          <span
            className="mt-1 inline-flex items-center gap-1 text-micro text-status-success"
            data-testid={`node-completed-${circuitNode.id}`}
            title={duration !== null ? `${(duration / 1000).toFixed(1)}s` : undefined}
          >
            ✓{duration !== null ? ` ${(duration / 1000).toFixed(1)}s` : ''}
          </span>
        )}
        {(overlay?.badge === 'failed' || overlay?.badge === 'cancelled') && (
          <span
            className="mt-1 inline-block text-micro text-status-error truncate max-w-full"
            data-testid={`node-error-${circuitNode.id}`}
            title={step?.error_message ?? ''}
          >
            ⚠ failed — hover for error
          </span>
        )}
        {overlay?.badge === 'blocked' && (
          <span
            className="mt-1 inline-flex items-center gap-1 px-1 rounded-sm bg-status-warning/15 text-status-warning text-micro"
            data-testid={`node-blocked-${circuitNode.id}`}
          >
            waiting for approval
            {blockedRunId !== undefined && onApprove && (
              <button
                type="button"
                onClick={() => onApprove(blockedRunId, circuitNode.id)}
                data-testid={`node-approve-${circuitNode.id}`}
                className="px-1 rounded-sm bg-status-warning/25 hover:bg-status-warning/40 font-semibold"
              >
                Approve
              </button>
            )}
          </span>
        )}
      </div>

      {/* Source handles: gates that route by outcome get named ports.
          Each port lives in its own relative row so the label always
          sits beside ITS handle regardless of card height. */}
      {outcomes ? (
        <div className="px-2 pb-1.5 flex flex-col items-end gap-0.5">
          {outcomes.map((o) => (
            <div key={o} className="relative flex items-center h-4 text-micro text-text-muted">
              <Handle
                id={o}
                type="source"
                position={Position.Right}
                className="!bg-border-strong"
                aria-label={`${circuitNode.id} on ${o}`}
                data-testid={`handle-${circuitNode.id}-${o}`}
              />
              {o}
            </div>
          ))}
        </div>
      ) : (
        <Handle
          type="source"
          position={Position.Right}
          className="!bg-border-strong"
          aria-label={`${circuitNode.id} output`}
        />
      )}
    </div>
  );
}
