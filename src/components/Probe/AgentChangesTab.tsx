/**
 * AgentChangesTab — issue #376. The Probe Panel's Agent Changes tab body.
 *
 * Shows the focused (or pinned) Agent Node's lightweight base-relative
 * changed-file list. By the time this component mounts, `ProbeTabBody` has
 * already guaranteed an available Agent subject, so the assertion below is a
 * type-narrowing guard rather than the user-facing missing-context state.
 *
 * The list uses `node_changed_files`, which returns paths and line counts
 * without constructing or highlighting every hunk. A click hands one path
 * to the Center Workspace Diff Overlay, which then loads only that file.
 *
 * The overlay's diff baseline is `'base'` here — Agent Changes reviews
 * everything the node changed since branching (merge-base, ADR 0005), so the
 * overlay shows the same "vs base" view via `diff_node_file_against_base`.
 */

import { AgentChangedFilesList } from './AgentChangedFilesList';
import { PathHeader } from '../shared/PathHeader';
import { NodeIdentityBranch } from '../shared/NodeIdentityMeta';
import { useProbeContext } from '../../hooks/useProbeContext';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useUIStore } from '../../stores/uiStore';
import { nodeIdentity } from '../../lib/nodeIdentity';

export function AgentChangesTab() {
  const { activeNodeId, activePath, activeMeshId } = useProbeContext();
  const openDiff = useUIStore((s) => s.openDiff);
  const activeDiffFile = useUIStore((s) => s.activeDiffFile);
  const activeNode = useAgentNodeStore((s) =>
    activeNodeId === null ? null : s.nodesById[activeNodeId] ?? null);

  // ProbeTabBody gates on an available Agent subject before mounting this
  // component, so the guard is a type-narrowing convenience rather than the
  // user-facing missing-context state.
  if (activeNodeId === null || activePath === null || activeMeshId === null) return null;

  // Clicking a file opens its single-file diff in the spacious overlay. We
  // capture the focused node/mesh as the lens so the overlay auto-closes if
  // the user later focuses a different node or project.
  const handleOpenFile = (filePath: string) =>
    openDiff({
      view: 'file',
      filePath,
      rootPath: activePath,
      nodeId: activeNodeId,
      meshId: activeMeshId,
      source: 'base',
    });

  const identity = activeNode ? nodeIdentity(activeNode) : null;

  // PathHeader must sit outside the scroll context so it stays pinned
  // at the top while diffs scroll underneath.
  return (
    <div className="flex flex-col h-full overflow-hidden">
      <PathHeader path={activePath} />
      {activeNode && identity && (
        <div
          data-testid="agent-changes-identity"
          className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border-subtle bg-bg-surface/60 px-2 py-1 text-micro"
        >
          <span className="min-w-0 max-w-full truncate font-medium text-text-primary" title={activeNode.name}>
            {activeNode.name}
          </span>
          <span aria-hidden="true" className="text-text-muted">·</span>
          <NodeIdentityBranch
            identity={identity}
            copyable
            wrap
            testId="agent-changes-branch"
            copyButtonTestId="agent-changes-copy-branch"
          />
          {identity.baseRef && (
            <span className="min-w-0 text-text-muted">
              base ref: <span className="break-all font-mono text-text-secondary">{identity.baseRef}</span>
            </span>
          )}
        </div>
      )}
      <AgentChangedFilesList
        nodeId={activeNodeId}
        rootPath={activePath}
        selectedFile={
          activeDiffFile !== null &&
          activeDiffFile.source === 'base' &&
          activeDiffFile.nodeId === activeNodeId &&
          activeDiffFile.meshId === activeMeshId &&
          activeDiffFile.rootPath === activePath
            ? activeDiffFile.filePath
            : null
        }
        onOpenFile={handleOpenFile}
      />
    </div>
  );
}
