import { useRef, useState } from 'react';
import { Modal, ModalCloseButton } from '../shared/Modal';
import { GroupedProviderMenu } from '../Providers/GroupedProviderMenu';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useNodeActivityStore } from '../../stores/nodeActivityStore';
import { createPrNode } from '../../lib/tauri';
import { formatError } from '../../lib/errorUtils';
import type { SpawnOption } from '../../lib/groups';
import type { OpenPr } from '../../types/generated/OpenPr';

interface PrReviewerSpawnDialogProps {
  /** The agent node the pill belongs to — the reviewer is grouped onto its card. */
  nodeId: number;
  meshId: number;
  openPr: OpenPr;
  providers: SpawnOption[];
  onClose: () => void;
}

/**
 * "Spawn reviewer agent" dialog for the agent-node PR pill.
 *
 * Picking a harness does exactly what the Pull Requests probe's `+` does — a
 * `create_pr_node` for the PR's head ref — with one difference: the spawn is
 * asked for as a *reviewer* (`reviewer: true`), so the backend names it
 * distinctly and the reviewer does not derive the implementation node's
 * worktree name. (Sharing that name shares the worktree path, which
 * `provision_for_spawn` resolves destructively — see the Rust `reviewer`
 * parameter.) Once created, the node is grouped onto the clicked node's card
 * (`groupNodes`) so it opens as another Node Activity tab.
 *
 * Terminal stays in the picker, unlike `AgentReviewButton`'s reviewer picker:
 * this spawns a plain agent node on the PR rather than a review-circuit
 * reviewer, and a shell on the PR branch is a legitimate thing to open.
 *
 * The shared Spawn Menu (ADR-0016) leaves Tab to the surrounding dialog.
 */
export function PrReviewerSpawnDialog({ nodeId, meshId, openPr, providers, onClose }: PrReviewerSpawnDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const close = () => { if (!busy) onClose(); };

  const handlePick = async (providerId: string, _altKey: boolean, configurationId?: string, loginId?: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const draft = await createPrNode(
        meshId,
        openPr.number,
        openPr.title,
        openPr.head_ref,
        openPr.head_sha,
        providerId,
        openPr.head_repo_owner,
        openPr.head_repo_clone_url,
        configurationId,
        true,
        loginId,
      );
      // Bridge the fresh id into the store before grouping: `groupNodes` bails
      // unless both ids are present, and the `node-created` listener's fetch is
      // async. `adoptAgentNode` is insert-if-absent, so a row the listener
      // already delivered is kept.
      useAgentNodeStore.getState().adoptAgentNode(draft);
      // Merge the reviewer into the clicked node's card and focus it — this is
      // the "another tab in the same view" step.
      useNodeActivityStore.getState().groupNodes(draft.id, nodeId);
      onClose();
    } catch (reason) {
      // Keep the dialog open so the user can retry or pick a different harness.
      setError(formatError(reason));
      setBusy(false);
    }
  };

  return (
    <Modal
      onClose={close}
      defaultFocusRef={searchRef}
      labelledBy="pr-reviewer-spawn-title"
      maxWidth="max-w-xl"
      className="flex max-h-[calc(100dvh-32px)] flex-col"
    >
      <header className="flex shrink-0 items-start justify-between gap-3 border-b border-border-subtle px-4 py-3">
        <h2 id="pr-reviewer-spawn-title" className="text-lg font-semibold text-text-primary">
          Spawn reviewer agent for PR #{openPr.number}
        </h2>
        <ModalCloseButton onClose={close} />
      </header>
      <div tabIndex={providers.length === 0 ? 0 : undefined}
        className="min-h-0 space-y-3 overflow-y-auto overscroll-contain px-4 py-3">
        <p className="text-meta text-text-secondary">
          The reviewer starts on the PR’s latest commit and opens in a new tab on this node.
          If the Mesh uses worktrees, the reviewer gets its own.
        </p>
        <div className="rounded-md border border-border-default">
          {providers.length === 0 ? (
            <p data-testid="pr-reviewer-no-providers" className="px-3 py-3 text-meta text-text-secondary">
              No harnesses available yet — provider detection may still be loading, or none is
              installed. Close this and try again in a moment.
            </p>
          ) : (
            <GroupedProviderMenu providers={providers} onSelect={handlePick} searchRef={searchRef}
              onClose={close} closeOnTab={false} />
          )}
        </div>
      </div>
      <footer className="shrink-0 space-y-2 border-t border-border-subtle px-4 py-3">
        {error && <p role="alert" tabIndex={0} className="max-h-[25dvh] overflow-y-auto text-meta text-status-error wrap-anywhere">{error}</p>}
        <div className="flex justify-end">
          <button type="button" disabled={busy} onClick={close}
            className="min-h-8 rounded-md border border-border-strong px-3 py-1.5 text-label text-text-secondary hover:bg-bg-card-hover hover:text-text-primary disabled:opacity-40">
            Cancel
          </button>
        </div>
      </footer>
    </Modal>
  );
}
