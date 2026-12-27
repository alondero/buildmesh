import { useEffect, useId, useRef, useState } from 'react';
import type { AgentNode } from '../../types/generated/AgentNode';
import { formatError } from '../../lib/errorUtils';
import { isCloudNode } from '../../lib/nodeTask';
import { OVERLAY_PRIMARY_BTN, OVERLAY_SECONDARY_BTN, TerminalOverlayCard } from '../Terminal/TerminalOverlayCard';

const drafts = new Map<number, { text: string; sent: boolean }>();

interface NodeTaskCardProps {
  node: AgentNode;
  takeFocus: boolean;
  onStart: (task: string) => Promise<void>;
  onCancel?: () => void;
}

export function NodeTaskCard({ node, takeFocus, onStart, onCancel }: NodeTaskCardProps) {
  const [task, setTask] = useState(() => {
    const draft = drafts.get(node.id);
    return draft && !(draft.sent && node.cli_session_id) ? draft.text : '';
  });
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const isCloud = isCloudNode(node);

  useEffect(() => {
    if (takeFocus) input.current?.focus();
  }, [takeFocus]);

  const start = async () => {
    if (starting || task.trim() === '') return;
    setStarting(true);
    setError(null);
    try {
      await onStart(task.trim());
      drafts.set(node.id, { text: task, sent: true });
    } catch (e) {
      setError(formatError(e));
    } finally {
      setStarting(false);
    }
  };

  return (
    <TerminalOverlayCard testId="node-task-card" title="What should this agent work on?"
      description={isCloud
        ? 'The task starts a cloud session from what is on GitHub. Push local commits first.'
        : 'This agent starts from a task.'}
      toneClass="border-border-default">
      <form className="mt-3" onSubmit={(e) => { e.preventDefault(); void start(); }}>
        <textarea
          ref={input}
          value={task}
          rows={4}
          aria-label="Task"
          aria-describedby={hintId}
          placeholder="Describe the task"
          disabled={starting}
          onChange={(e) => {
            drafts.set(node.id, { text: e.target.value, sent: false });
            setTask(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void start();
            }
          }}
          className="w-full resize-y rounded-md border border-border-default bg-bg-base px-2 py-1.5 text-label text-text-primary placeholder:text-text-muted focus-visible:outline-2 focus-visible:outline-accent-cyan disabled:opacity-50"
        />
        {error && <p role="alert" className="mt-2 text-micro text-status-error [overflow-wrap:anywhere]">{error}</p>}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="submit" disabled={starting || task.trim() === ''} className={OVERLAY_PRIMARY_BTN}>
            {starting ? 'Starting…' : 'Start'}
          </button>
          {onCancel && (
            <button type="button" disabled={starting} onClick={onCancel} className={OVERLAY_SECONDARY_BTN}>
              Cancel
            </button>
          )}
          <span id={hintId} className="text-micro text-text-secondary">Ctrl+Enter or ⌘+Enter starts it</span>
        </div>
      </form>
    </TerminalOverlayCard>
  );
}
