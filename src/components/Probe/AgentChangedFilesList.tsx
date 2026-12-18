import { useEffect, useMemo, useState } from 'react';
import { formatError } from '../../lib/errorUtils';
import { fileDiffStatusMeta } from '../../lib/status';
import type { GitStatus } from '../../lib/tauri';
import { sendToAgent } from '../../lib/tauri/agent';
import {
  groupChangedFiles,
  reviewForFiles,
  type ReviewGroup,
  type ReviewGroupSection,
} from '../../lib/changeSetReview';
import { addToast } from '../../stores/toastStore';
import { useAgentChangedFiles } from '../../hooks/useAgentChangedFiles';
import { LoadingState } from '../shared/Spinner';
import { VirtualRowList } from '../shared/VirtualRowList';

interface AgentChangedFilesListProps {
  nodeId: number;
  rootPath: string;
  selectedFile: string | null;
  onOpenFile: (path: string) => void;
}

type ReviewRow =
  | { kind: 'group'; section: ReviewGroupSection }
  | { kind: 'file'; section: ReviewGroupSection; file: GitStatus };

const ROW_HEIGHT = 33;

/**
 * Lightweight Agent Changes surface. The initial probe only asks Git for the
 * changed-file list and line counts; a full diff is fetched by the centre
 * overlay when the user clicks a row.
 */
export function AgentChangedFilesList({
  nodeId,
  rootPath,
  selectedFile,
  onOpenFile,
}: AgentChangedFilesListProps) {
  const { files, total, truncated, review: serverReview, loading, error, refresh } =
    useAgentChangedFiles(nodeId, rootPath);
  const [expandedOverrides, setExpandedOverrides] = useState<Partial<Record<ReviewGroup, boolean>>>({});
  const [splitState, setSplitState] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [splitError, setSplitError] = useState<string | null>(null);

  const review = useMemo(() => reviewForFiles(files, serverReview), [files, serverReview]);
  const sections = useMemo(() => groupChangedFiles(files), [files]);

  useEffect(() => {
    setExpandedOverrides({});
    setSplitState('idle');
    setSplitError(null);
  }, [nodeId]);

  useEffect(() => {
    if (!selectedFile) return;
    const section = sections.find((candidate) =>
      candidate.files.some((file) => file.path === selectedFile),
    );
    if (!section) return;
    setExpandedOverrides((previous) => {
      const expanded = previous[section.group] ?? !section.mechanical;
      return expanded ? previous : { ...previous, [section.group]: true };
    });
  }, [selectedFile, sections]);

  const rows = useMemo<ReviewRow[]>(() => {
    const result: ReviewRow[] = [];
    for (const section of sections) {
      result.push({ kind: 'group', section });
      const expanded = expandedOverrides[section.group] ?? !section.mechanical;
      if (!expanded) continue;
      for (const file of section.files) {
        result.push({ kind: 'file', section, file });
      }
    }
    return result;
  }, [sections, expandedOverrides]);

  const selectedIndex = useMemo(() => {
    if (!selectedFile) return -1;
    return rows.findIndex((row) => row.kind === 'file' && row.file.path === selectedFile);
  }, [rows, selectedFile]);

  if (loading && files.length === 0) {
    return (
      <div className="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden">
        <LoadingState label="Loading changed files…" />
      </div>
    );
  }

  const toggleGroup = (section: ReviewGroupSection) => {
    setExpandedOverrides((previous) => ({
      ...previous,
      [section.group]: !(previous[section.group] ?? !section.mechanical),
    }));
  };

  const askAgentToSplit = async () => {
    if (!review.split_prompt || splitState !== 'idle') return;
    setSplitState('sending');
    setSplitError(null);
    try {
      const outcome = await sendToAgent(nodeId, review.split_prompt);
      if (outcome?.disposition === 'accepted') {
        setSplitState('sent');
        addToast('Ask agent to split', 'Sent the split request to the agent.', 'success');
      } else {
        setSplitState('idle');
        setSplitError('The agent did not accept the prompt. Check that it is running.');
      }
    } catch (caught) {
      setSplitState('idle');
      const message = formatError(caught);
      setSplitError(message);
      addToast('Ask agent to split', message, 'error');
    }
  };

  const readingLines = review.reading_additions + review.reading_deletions;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      {error && <div className="shrink-0 border-b border-border-subtle p-3">
        <div role="alert" className="max-h-24 overflow-y-auto overflow-x-hidden break-all text-micro text-status-error">
          {formatError(error)}{files.length > 0 && ' — Showing last known changes.'}
        </div>
        <button type="button" disabled={loading} onClick={refresh} className="mt-2 min-h-[24px] rounded-md border border-border-default px-2 text-micro text-text-primary hover:bg-bg-card-hover">Retry changes</button>
      </div>}
      {files.length === 0 ? (
        <div className="flex items-center justify-center h-40 text-text-muted text-micro">
          {error ? 'Changes unavailable' : 'No changes vs Base Ref'}
        </div>
      ) : (
        <VirtualRowList
          items={rows}
          rowKey={(row) => row.kind === 'group' ? `group-${row.section.group}` : `file-${row.file.path}`}
          estimatedRowHeight={ROW_HEIGHT}
          selectedIndex={selectedIndex}
          selectedKey={selectedFile}
          resetKey={nodeId}
          windowStatusTotal={files.length}
          className="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden"
          header={(
            <div
              data-testid="agent-changes-header"
              className="bg-bg-overlay border-b border-border-subtle text-micro"
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5">
                <span className="text-text-secondary font-medium">
                  {truncated
                    ? `Showing ${files.length} of ${total} files changed`
                    : `${files.length} ${files.length === 1 ? 'file' : 'files'} changed`}
                </span>
                <span data-testid="review-size-reading" className="text-text-secondary">
                  Needs reading: {review.reading_files} {review.reading_files === 1 ? 'file' : 'files'}
                  {!truncated && review.reading_additions > 0 && (
                    <span className="ml-1 text-accent-green font-mono">+{review.reading_additions}</span>
                  )}
                  {!truncated && review.reading_deletions > 0 && (
                    <span className="ml-1 text-accent-red font-mono">-{review.reading_deletions}</span>
                  )}
                </span>
                <span data-testid="review-size-mechanical" className="text-text-secondary">
                  Mechanical: {review.mechanical_files} {review.mechanical_files === 1 ? 'file' : 'files'}
                  {!truncated && review.mechanical_additions > 0 && (
                    <span className="ml-1 text-accent-green font-mono">+{review.mechanical_additions}</span>
                  )}
                  {!truncated && review.mechanical_deletions > 0 && (
                    <span className="ml-1 text-accent-red font-mono">-{review.mechanical_deletions}</span>
                  )}
                </span>
                <span
                  className="ml-auto text-text-muted"
                  title="Changes since this agent branched from its base"
                >
                  vs base
                </span>
              </div>
              {review.suggest_split && (
                <div
                  data-testid="review-split-warning"
                  role="status"
                  className="flex flex-wrap items-center gap-2 border-t border-border-subtle bg-accent-amber/10 px-3 py-2 text-text-primary"
                >
                  <span>
                    Large change set — {review.reading_files} {review.reading_files === 1 ? 'file' : 'files'} and {readingLines} {readingLines === 1 ? 'line' : 'lines'} need reading. Ask the agent to split it?
                  </span>
                  <button
                    type="button"
                    data-testid="ask-agent-split"
                    disabled={splitState !== 'idle'}
                    onClick={() => void askAgentToSplit()}
                    className="ml-auto min-h-[24px] rounded-md border border-accent-amber px-2 text-micro font-medium text-text-primary hover:bg-bg-card-hover disabled:opacity-60"
                  >
                    {splitState === 'sending' ? 'Asking…' : splitState === 'sent' ? 'Asked agent to split' : 'Ask agent to split'}
                  </button>
                  {splitError && (
                    <span role="alert" className="w-full text-status-error">{splitError}</span>
                  )}
                </div>
              )}
            </div>
          )}
          renderRow={(row) => {
            if (row.kind === 'group') {
              const { section } = row;
              const expanded = expandedOverrides[section.group] ?? !section.mechanical;
              const count = section.files.length;
              return (
                <button
                  type="button"
                  data-testid={`review-group-${section.group}`}
                  aria-expanded={expanded}
                  aria-label={`${expanded ? 'Collapse' : 'Expand'} ${section.label} (${count} ${count === 1 ? 'file' : 'files'}): ${section.reason}`}
                  onClick={() => toggleGroup(section)}
                  className="w-full h-[33px] flex items-center gap-2 px-3 text-micro text-left border-b border-border-subtle bg-bg-surface/60 hover:bg-bg-card-hover transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-accent-cyan"
                >
                  <span aria-hidden="true" className="w-3 shrink-0 text-text-muted">{expanded ? '▾' : '▸'}</span>
                  <span className="font-medium text-text-primary">{section.label}</span>
                  <span className="text-text-secondary">{count} {count === 1 ? 'file' : 'files'}</span>
                  <span className="min-w-0 truncate text-text-muted">{section.reason}</span>
                </button>
              );
            }
            return (
              <ChangedFileRow
                file={row.file}
                selectedFile={selectedFile}
                onOpenFile={onOpenFile}
              />
            );
          }}
        />
      )}
    </div>
  );
}

function ChangedFileRow({
  file,
  selectedFile,
  onOpenFile,
}: {
  file: GitStatus;
  selectedFile: string | null;
  onOpenFile: (path: string) => void;
}) {
  const meta = fileDiffStatusMeta(file.status);

  return (
    <button
      type="button"
      onClick={() => onOpenFile(file.path)}
      aria-label={`Open ${file.path} (${meta.label}, +${file.additions}, -${file.deletions}) in the center diff overlay`}
      title={file.path}
      className={`w-full h-[33px] flex items-center gap-2 px-3 text-micro font-mono text-left border-b border-border-subtle hover:bg-bg-card transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-accent-cyan ${
        selectedFile === file.path ? 'bg-bg-overlay' : ''
      }`}
    >
      <span className={`font-bold w-3 flex-shrink-0 ${meta.color}`} title={meta.label}>
        {meta.letter}
      </span>
      <span className="flex-1 min-w-0 truncate text-text-primary">{file.path}</span>
      <span className="flex items-center gap-1.5 shrink-0">
        {file.additions > 0 && (
          <span className="text-accent-green">+{file.additions}</span>
        )}
        {file.deletions > 0 && (
          <span className="text-accent-red">-{file.deletions}</span>
        )}
      </span>
    </button>
  );
}
