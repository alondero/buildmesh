import { memo } from 'react';
import type { SpawnOption } from '../../lib/groups';
import type { NodeActivityCluster } from '../../lib/nodeActivities';
import { activityMemberRole, activityStatus } from '../../lib/nodeActivities';
import type { getMeshColor } from '../../lib/meshColors';
import { NodeItem } from './NodeItem';

type MeshColor = ReturnType<typeof getMeshColor>;

const EMPTY_OVERLAP_MARKERS: ReadonlyMap<number, string> = new Map();

interface NodeClusterProps {
  cluster: NodeActivityCluster;
  meshColor: MeshColor;
  providerList: SpawnOption[];
  onSelectNode: (nodeId: number, meshId: number, focusTerminal?: boolean) => void;
  onDeleteNode: (e: React.MouseEvent, nodeId: number) => void;
  overlapMarkers?: ReadonlyMap<number, string>;
}

/// Indent of the cluster's single continuous rail from the sidebar's left
/// edge. Header and members share it, so the cluster reads as one flat
/// pairing rather than nested hierarchy.
const RAIL_INDENT = 'ml-2';

/** One Node Activity drawn in the mesh sidebar.
 *
 *  A cluster of one renders exactly the row the flat list used to render, with
 *  no rail, no indent, and no extra wrapper — the overwhelmingly common case
 *  (a mesh with no pairings) is unchanged. Only a genuinely paired cluster pays
 *  for the chrome.
 *
 *  Header and members share one indent under a single continuous rail, so the
 *  eye reads one flat pairing rather than nested hierarchy. Each member is
 *  still its own `NodeItem`: click, rename, status, context menu, and delete
 *  all keep working per node, because a paired
 *  member remains an independent Agent Node with its own worktree and lifecycle
 *  (CONTEXT.md). */
function NodeClusterView({ cluster, meshColor, providerList, onSelectNode, onDeleteNode, overlapMarkers = EMPTY_OVERLAP_MARKERS }: NodeClusterProps) {
  const { root, members, paired, handGrouped } = cluster;
  if (!paired) {
    return <NodeItem node={root} meshColor={meshColor} providerList={providerList}
      overlapMarker={overlapMarkers.get(root.id) ?? null}
      onSelectNode={onSelectNode} onDeleteNode={onDeleteNode} />;
  }
  const status = activityStatus(root, members, true);
  // `clusterActivityNodes` normalises `members` to representative-first, but
  // filter by identity rather than slicing `[1]` so a future caller that hands
  // us a differently-ordered array can neither drop a member nor duplicate the
  // header. Cheap enough to be unconditional.
  const rest = members.filter(member => member.id !== root.id);
  // Hovering the marker names every member with its role, so the pairing stays
  // legible when the sub-rows are scrolled out of a short sidebar.
  const roster = members
    .map((member, index) => `${activityMemberRole(member, root.id, members.length, index - 1, handGrouped)}: ${member.name}`)
    .join('\n');
  return (
    <div data-node-cluster-id={root.id} data-paired="true" className={`relative mb-0.5 ${RAIL_INDENT}`}>
      {/* One continuous rail for the whole cluster, header row to last member.
          A previous layout drew the marker on the header only and gave the
          member list its own separate rail, which read as nested hierarchy
          instead of one flat pairing: members sit at the same indent as
          the header — the rail alone does the grouping, so no
          row looks owned by another. `role="img"` with an explicit label
          carries the meaning to assistive tech, which a bare line would not.
          Its colour tracks the group's COMBINED tone — a crashed reviewer
          repaints it red even while the implementer's own row looks healthy.
          Tone→token mapping mirrors `GridNodeHeader`'s activity dot, per
          DESIGN.md rule 3 ("colour means status"). */}
      <span
        data-cluster-marker
        role="img"
        aria-label={`Paired group of ${members.length} agents — ${status.label}`}
        title={`Paired with ${members.length - 1} other agent${members.length === 2 ? '' : 's'} — ${status.label}\n\n${roster}`}
        className={`absolute left-0 top-2 bottom-2 w-0.5 rounded-full ${
          status.tone === 'error' ? 'bg-status-error'
            : status.tone === 'warning' ? 'bg-status-warning'
              : status.tone === 'active' ? 'bg-accent-cyan'
                : 'bg-accent-cyan/40'}`}
      />
      <NodeItem node={root} meshColor={meshColor} providerList={providerList}
        overlapMarker={overlapMarkers.get(root.id) ?? null}
        onSelectNode={onSelectNode} onDeleteNode={onDeleteNode} />
      <ul className="list-none pl-0" aria-label="Paired agents">
        {rest.map(member => (
          <li key={member.id}>
            <NodeItem node={member} meshColor={meshColor} providerList={providerList}
              overlapMarker={overlapMarkers.get(member.id) ?? null}
              onSelectNode={onSelectNode} onDeleteNode={onDeleteNode} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/// `Sidebar` rebuilds the cluster objects on every node update, so comparing the
/// cluster by identity would never bail — the same trap `sameMeshNodeRefs`
/// avoids on `MeshItem`'s `meshNodes`. Compare element-wise instead: the store's
/// shallow reconciliation (issue #1384) preserves per-node references for
/// untouched nodes, so identical member references mean "this cluster's data is
/// unchanged" and the memoized `NodeItem` rows below are left alone.
function sameClusterRefs(previous: NodeActivityCluster, next: NodeActivityCluster): boolean {
  return previous.root === next.root
    && previous.paired === next.paired
    && previous.handGrouped === next.handGrouped
    && previous.members.length === next.members.length
    && previous.members.every((node, index) => node === next.members[index]);
}

export const NodeCluster = memo(NodeClusterView, (previous, next) =>
  sameClusterRefs(previous.cluster, next.cluster)
  && previous.meshColor === next.meshColor
  && previous.providerList === next.providerList
  && previous.onSelectNode === next.onSelectNode
  && previous.onDeleteNode === next.onDeleteNode
  && previous.overlapMarkers === next.overlapMarkers);
