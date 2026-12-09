
import type { AgentNode, Mesh, NodeCircuitRun, Provider } from '../../api';

import { PulseDots } from '../../ui';

import { nodeInputContext } from '../../../lib/status';
import { NodeRow } from './NodeRow';
import { SpawnSplitButton } from '../SpawnSplitButton';
import { meshDefaultLabel, meshDefaultProvider } from '../../spawnMenu';
import { SectionHeading } from './SectionHeading';
import { MoreIcon } from '../../icons';
import { getMeshColor } from '../../../lib/meshColors';

export function MeshNodeSection({ mesh, meshNodes, creating, providers, circuitRuns, setMeshActions, onOpenNode, onStartAgent, onOpenSpawnMenu, spawnMenuOpen }: {
  mesh: Mesh; meshNodes: AgentNode[]; creating: number | null; providers: Provider[]; circuitRuns: Map<number, NodeCircuitRun>;
  setMeshActions: (mesh: Mesh) => void; onOpenNode: (node: AgentNode, prompt?: string) => void;
  /**
   * The mesh's split button (issue #2385). The main half opens Capture with
   * this mesh and the mesh default already chosen; the chevron opens the
   * Spawn Menu so the user can pick another launch first. `launchId` is the
   * Spawn Menu row's id, or `null` for the mesh default.
   */
  onStartAgent: (mesh: Mesh, launchId: string | null) => void;
  /** Opens the Spawn Menu for this mesh. */
  onOpenSpawnMenu: (mesh: Mesh) => void;
  /** Whether this mesh's Spawn Menu sheet is open. */
  spawnMenuOpen: boolean;
}) {
  return (
    <section data-testid={`mesh-section-${mesh.id}`} aria-label={mesh.name}>
      {/* One row of actions per mesh: start an agent, and everything else
          (a blank node, pull requests, issues, the archive) behind More. */}
      <SectionHeading
        swatch={getMeshColor(mesh.id, mesh.color).hex}
        actions={
          <>
            <SpawnSplitButton
              label="New agent"
              compact
              provider={meshDefaultProvider(mesh, providers)}
              testId={`mesh-spawn-${mesh.id}`}
              ariaLabel={`Start a new agent in ${mesh.name} with ${meshDefaultLabel(mesh, providers)}`}
              menuOpen={spawnMenuOpen}
              onStart={() => onStartAgent(mesh, null)}
              onToggleMenu={() => onOpenSpawnMenu(mesh)}
            />
            <button
              onClick={() => setMeshActions(mesh)}
              aria-label={`More actions for ${mesh.name}`}
              data-testid={`mesh-actions-${mesh.id}`}
              className="icon-btn"
            >
              <MoreIcon />
            </button>
          </>
        }
      >
        {mesh.name}
      </SectionHeading>
      {creating === mesh.id ? (
        <div className="mesh-note mesh-note-busy">
          <PulseDots /> Creating node…
        </div>
      ) : meshNodes.length === 0 ? (
        <div className="mesh-note">No other agents in this mesh</div>
      ) : (
        meshNodes.map((node) => (
          <NodeRow
            key={node.id}
            node={node}
            onClick={() => onOpenNode(node, nodeInputContext(node))}
            providers={providers}
            circuitRun={circuitRuns.get(node.id)}
          />
        ))
      )}
    </section>
  );
}
