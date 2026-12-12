/**
 * ProjectFilesTab — issue #376. The Probe Panel's Project Files tab body.
 *
 * Mirrors the non-agent branch of the legacy `FileExplorerPanel`: a
 * `ChangedFilesSection` on top, a collapsible `FileTree` underneath. The
 * tab is Mesh-scoped — the active path comes from `useProbeContext()`, which
 * uses the focused/pinned Agent Node's working tree only when it belongs to
 * the destination Mesh and falls back to the Mesh root otherwise.
 *
 * Click semantics
 * ---------------
 * A click on a changed file opens its diff in the Center Workspace Diff
 * Overlay (issue #379) via `openDiff(ctx)` — the spacious center surface is
 * where the diff is consumed, not inside the narrow 360px body of the files
 * tab. The Probe stays on this tab so the list keeps responding to clicks. A
 * click on an unchanged file opens it in the OS editor (the same default the
 * legacy `FileExplorerPanel` used).
 *
 * The overlay's diff baseline is `'head'` here — Project Files lists
 * uncommitted working-tree changes (`get_git_status` / `diff_file_against_head`),
 * so the overlay shows the same "vs HEAD" view the user clicked.
 *
 * Why a separate component (not just importing `FileExplorerPanel`)
 * ---------------------------------------------------------------
 * `FileExplorerPanel` is a single component that branches on a
 * `context: { type: 'agent' | 'mesh' | 'userConfig' }` discriminator, with
 * its own resize handle, header, and close button — all of which are
 * unnecessary inside the Probe, where the dock already supplies the
 * header and the body width is driven by `useProbeResize` (issue #724,
 * 240-720px clamp, localStorage-persisted). Lifting the two child
 * sections into a small dedicated component keeps the Probe decoupled
 * from the legacy panel's state machine.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { openInEditor } from '../../lib/tauri';
import { FileTree } from '../FileTree/FileTree';
import { ChangedFilesSection } from '../FileTree/ChangedFilesSection';
import { PathHeader } from '../shared/PathHeader';
import { useProbeContext } from '../../hooks/useProbeContext';
import { useUIStore } from '../../stores/uiStore';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { getNodeWorkingPath } from '../../lib/paths';

/** Lucide chevron-right, rotated 90° when a row is expanded (used by the
 *  "File Tree" section header above and by the tree's own directory rows). */
function ChevronRightIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}

export function ProjectFilesTab() {
  const { activePath, activeMeshId, activeNodeId } = useProbeContext();
  const node = useAgentNodeStore(s => activeNodeId === null ? undefined : s.nodesById[activeNodeId]);
  const browsePath = node ? getNodeWorkingPath(node) : activePath;
  const openDiff = useUIStore((s) => s.openDiff);

  const [fileTreeExpanded, setFileTreeExpanded] = useState(true);
  const [treeFailure, setTreeFailure] = useState<{ error: string; retry: () => void } | null>(null);
  const handleTreeError = useCallback((error: string | null, retry: () => void) => {
    setTreeFailure(error ? { error, retry } : null);
  }, []);
  const selectionOwner = useRef<AbortController | null>(null);
  const beginFileSelection = useCallback(() => {
    selectionOwner.current?.abort();
    selectionOwner.current = new AbortController();
    return selectionOwner.current.signal;
  }, []);
  useEffect(() => {
    const owner = selectionOwner;
    return () => { owner.current?.abort(); };
  }, [activePath, activeMeshId, activeNodeId]);

  // ProbeTabBody guarantees `activePath` and `activeMeshId` are non-null by the
  // time this component renders (it shows the explicit missing-Mesh empty state
  // otherwise). The guard keeps the context's types narrow without a runtime
  // check that would normally fire.
  if (!activePath || activeMeshId === null) return null;

  // A changed-file click opens the Center Workspace Diff Overlay (#379). The
  // diff is `'head'`-source (uncommitted vs HEAD) because that's what the
  // Changed Files list shows; `rootPath` is the probe's active path (the
  // focused/pinned node's worktree, or the mesh root with no matching node), so the
  // path joins correctly for `diff_file_against_head`. We capture the focused
  // node/mesh as the lens so the overlay auto-closes if it later changes. The
  // `string | null` signature is dictated by `FileTree.onFileSelect`'s "clear
  // the selection" hook — we treat null as a no-op.
  const handleChangedFileSelect = (path: string | null) => {
    if (!path) return;
    openDiff({
      view: 'file',
      filePath: path,
      rootPath: activePath,
      nodeId: activeNodeId,
      meshId: activeMeshId,
      source: 'head',
    });
  };
  const handleUnchangedFileSelect = async (path: string) => {
    try {
      await openInEditor(path);
    } catch (e) {
      console.error('Failed to open file in editor:', e);
    }
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <PathHeader path={browsePath ?? activePath} />
      {treeFailure && <div role="alert" className="shrink-0 min-w-0 break-all border-b border-border-subtle px-3 py-2 text-micro text-status-error">
        <p className="line-clamp-3" title={treeFailure.error}>Files unavailable: {treeFailure.error}</p>
        <button type="button" onClick={treeFailure.retry} className="mt-2 min-h-[24px] rounded-md border border-border-default px-2 text-text-primary hover:bg-bg-card-hover">Retry files</button>
      </div>}
      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden" data-testid="project-files-body">
      <ChangedFilesSection
        rootPath={activePath}
        selectedFile={null}
        onChangedFileSelect={handleChangedFileSelect}
        onFileSelectionStart={beginFileSelection}
      />
      <div className="border-b border-border-subtle">
        <button
          aria-expanded={fileTreeExpanded}
          aria-controls="project-file-tree"
          onClick={() => setFileTreeExpanded(!fileTreeExpanded)}
          className="w-full min-h-[24px] flex items-center gap-1 px-2 py-1.5 text-micro font-medium text-text-secondary hover:bg-bg-card transition-colors"
        >
          <span
            className={`w-3 h-3 flex items-center justify-center text-text-muted transition-transform ${
              fileTreeExpanded ? 'rotate-90' : ''
            }`}
          >
            <ChevronRightIcon className="w-3 h-3" />
          </span>
          <span className="flex-1 text-left">File Tree</span>
        </button>
        {fileTreeExpanded && (
          <div id="project-file-tree"><FileTree
            key={`${activeMeshId}:${activeNodeId}`}
            rootPath={browsePath ?? activePath}
            gitRootPath={activePath}
            onReadError={handleTreeError}
            showGitStatus
            selectedFile={null}
            // Open the overlay only after FileTree has loaded the diff.
            // Its selection callback runs optimistically and on failure.
            onFileSelect={() => {}}
            onFileSelectionStart={beginFileSelection}
            onChangedFileSelect={(_path, _diff, relativePath) => handleChangedFileSelect(relativePath)}
            onUnchangedFileSelect={handleUnchangedFileSelect}
          /></div>
        )}
      </div>
      </div>
    </div>
  );
}
