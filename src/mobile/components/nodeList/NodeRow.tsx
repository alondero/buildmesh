
import type { AgentNode, NodeCircuitRun, Provider } from '../../api';

import { circuitStatusLine, needsYou } from '../../circuitRun';
import { ProviderIcon } from '../../../components/Providers/ProviderIcon';

import { getNodeStatusConfig } from '../../../lib/status';
import { StatusGlyph } from '../StatusGlyph';

export function NodeRow({
  node,
  onClick,
  providers,
  meshName,
  circuitRun,
}: {
  node: AgentNode;
  onClick: () => void;
  providers?: Provider[];
  /**
   * The mesh this node belongs to, for rows listed outside their mesh's own
   * section (the attention sections). Under a mesh heading the heading
   * already says it, so the row leaves it out.
   */
  meshName?: string;
  circuitRun?: NodeCircuitRun;
}) {
  // getNodeStatusConfig (src/lib/status.ts) is total over the SessionStatus union
  // — `archived` included (#788) — and safely falls back to idle on unknown
  // or missing statuses.
  const meta = getNodeStatusConfig(node);
  const needsInput = node.status === "awaiting_input";
  // Single source of truth for the badge + label: the live `listProviders()`
  // payload (issue #328). The fallback (`'?' / '#555'` + raw id) fires when:
  //   * the fetch hasn't resolved yet (`providers === []` initially), or
  //   * the node's provider id isn't in the live list (e.g. a since-removed
  //     harness profile). Both cases get a deterministic grey badge so the
  //     row's left edge still has consistent rhythm.
  // `providerMeta` carries color + icon for the chip and the same `.label`
  // drives the row subtitle — keeps the badge and the label in lockstep.
  const providerMeta = providers?.find(
    (p) => p.id === (node.launch_configuration?.id ?? node.provider),
  );
  const providerLabel =
    node.launch_configuration?.name ?? providerMeta?.label ?? node.provider;
  return (
    <button
      onClick={onClick}
      data-testid={`node-${node.id}`}
      className="card node-row"
      style={needsInput ? { borderColor: "var(--attention-ring)" } : undefined}
    >
      {/* The row leads with the status mark the desktop draws for this
          status; the second line says the status in words, so neither
          colour nor shape is the only signal. */}
      <StatusGlyph shape={meta.glyph} hex={meta.hex} />
      <div className="node-row-text">
        <div className="node-row-name">{node.name}</div>
        <div className="node-row-meta">
          <span style={{ color: meta.hex }} data-testid={`node-status-${node.id}`}>{meta.label}</span>
          {meshName && <span className="node-mesh-name"> · {meshName}</span>}
          {node.branch && <span> · {node.branch}</span>}
        </div>
        {circuitRun && (
          <div
            className="node-circuit-line"
            data-testid={`node-circuit-${node.id}`}
            data-needs-you={needsYou(circuitRun)}
          >
            {circuitStatusLine(circuitRun)}
          </div>
        )}
      </div>
      {/* The provider mark is a picture; say its name for a screen reader. */}
      <span className="visually-hidden" data-testid={`node-provider-${node.id}`}>{providerLabel}</span>
      <ProviderIcon
        // `backgroundColor` drives the chip from the live `meta.color`
        // (issue 328). When the fetch hasn't resolved, `ProviderIcon`
        // falls back to its unknown-provider gray. `fallbackGlyph` feeds
        // the live `meta.icon` letter back in for a custom
        // Claude-compatible Proxied account (issue 948): its slug has no
        // brand mark, so without this the row shows a bare dot.
        providerId={node.provider}
        withBackground
        backgroundColor={providerMeta?.color}
        fallbackGlyph={providerMeta?.icon}
        chipTestId="node-avatar"
        title={providerLabel}
        className="h-4 w-4"
      />
    </button>
  );
}
