

import { useProbeContext } from '../../hooks/useProbeContext';
import { useDocumentVisible } from '../../hooks/useDocumentVisible';
import { PROBE_TAB_DEFINITIONS } from '../../lib/probeContext';
import { useProbeResource } from '../../lib/probeResource';
import { formatElapsed, unavailableCopy } from '../../lib/nodeGlance';
import {
  changeSetSummary,
  commandKindClass,
  commandKindLabel,
  commandStatusClass,
  commandStatusLabel,
  commandsCountLabel,
  commitsTruncationCopy,
  lastVerificationCommands,
  noVerificationCommandCopy,
  truncationCopy,
  VERIFICATION_KINDS,
  verificationKindLabel,
} from '../../lib/nodeRunRecord';
import { getStatusConfig } from '../../lib/status';
import type { NodeRunRecord } from '../../types/generated/NodeRunRecord';
import type {
  RunCommandKind,
  RunRecordCommand,
} from '../../types/generated/TranscriptRunRecord';
import { useUIStore } from '../../stores/uiStore';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { nodeIdentity } from '../../lib/nodeIdentity';
import { ErrorState, LoadingState, RefreshControl } from '../shared/Spinner';
import { NodeIdentityBranch } from '../shared/NodeIdentityMeta';
import { ProbeTabBody } from './ProbeTabBody';
import { ProbeToolbar } from './ProbeToolbar';

const POLL_MS = 30_000;

function recordTimingLabel(record: NodeRunRecord): string {
  const status = getStatusConfig(record.status).label;
  if (record.status_since_ms === null) return status;
  return `${status} for ${formatElapsed(Math.max(0, record.observed_at_ms - record.status_since_ms))}`;
}

export function AgentRunRecordTab() {
  const { activeNodeId } = useProbeContext();
  const activeNode = useAgentNodeStore((state) =>
    activeNodeId === null ? null : state.nodesById[activeNodeId] ?? null);
  const visible = useDocumentVisible();
  const openProbeTab = useUIStore((state) => state.openProbeTab);
  const resource = useProbeResource(
    PROBE_TAB_DEFINITIONS.runRecord.load,
    { meshId: null, nodeId: activeNodeId },
    `agent-run-record:${activeNodeId}`,
    { pollIntervalMs: visible ? POLL_MS : undefined },
  );
  const record = resource.state.data;
  const { error, attempted, refreshing } = resource.state;
  const identity = activeNode ? nodeIdentity(activeNode) : null;

  return (
    <div
      className="@container flex h-full min-h-0 min-w-0 flex-col"
      data-testid="agent-run-record"
    >
      <ProbeToolbar
        className="shrink-0"
        trailing={(
          <RefreshControl
            onRefresh={() => void resource.reload({ force: true, manual: true })}
            isRefreshing={refreshing}
            ariaLabel="Refresh run record"
          />
        )}
      >
        {activeNode && identity && (
          <span
            data-testid="run-record-node-identity-bar"
            className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 text-micro text-text-secondary"
          >
            <span className="min-w-0 break-all font-medium text-text-primary">{activeNode.name}</span>
            <span aria-hidden="true" className="text-text-muted">·</span>
            <NodeIdentityBranch
              identity={identity}
              copyable
              wrap
              testId="run-record-node-identity"
              copyButtonTestId="run-record-copy-branch"
            />
          </span>
        )}
        {record !== null && (
          <span className="min-w-0 break-words text-micro text-text-secondary">
            {recordTimingLabel(record)}
          </span>
        )}
      </ProbeToolbar>
      {error !== null && record !== null && (
        <div role="alert" className="shrink-0 border-b border-border-subtle px-3 py-1 text-micro text-status-error break-words">
          <span className="font-semibold">Update failed:</span> {error} — showing the last reading
        </div>
      )}
      <ProbeTabBody className="space-y-4">
        {record === null ? (
          error !== null && attempted ? (
            <ErrorState title="Failed to read run record" detail={error} />
          ) : (
            <LoadingState label="Reading run record…" />
          )
        ) : (
          <RunRecordBody record={record} onOpenChanges={() => openProbeTab('review')} />
        )}
      </ProbeTabBody>
    </div>
  );
}

function RunRecordBody({
  record,
  onOpenChanges,
}: {
  record: NodeRunRecord;
  onOpenChanges: () => void;
}) {
  const transcript = record.transcript;
  const commands = transcript?.commands ?? [];
  const last = lastVerificationCommands(commands);
  const commandCount = commandsCountLabel(record);
  const prompts = transcript?.prompts ?? [];
  return (
    <>
      {record.transcript_unavailable !== null && (
        <section
          aria-label="Transcript unavailable"
          className="min-w-0 rounded-md border border-border-default bg-bg-card p-3 space-y-1"
          data-testid="run-record-transcript-unavailable"
        >
          <h3 className="text-micro font-medium uppercase tracking-wide text-text-muted">
            Transcript unavailable
          </h3>
          <p className="break-words text-micro text-text-secondary">
            {unavailableCopy(record.transcript_unavailable)}
          </p>
          <p className="break-words text-micro text-text-muted">
            Showing Buildmesh&apos;s own node, change-set and commit records only.
          </p>
        </section>
      )}

      {transcript !== null && (
        <>
          <section aria-label="Final message and verification results" className="min-w-0 space-y-2">
            <div className="grid grid-cols-1 gap-2 @[520px]:grid-cols-2">
              <div className="min-w-0 rounded-md border border-border-default bg-bg-card p-3 space-y-1.5">
                <h3 className="text-micro font-medium uppercase tracking-wide text-text-muted">
                  Final message
                </h3>
                {transcript.final_message ? (
                  <p className="whitespace-pre-wrap break-words text-micro text-text-secondary" data-testid="run-record-final-message">
                    {transcript.final_message}
                  </p>
                ) : (
                  <p className="text-micro text-text-muted">No final assistant message recorded.</p>
                )}
              </div>
              <div className="min-w-0 rounded-md border border-border-default bg-bg-card p-3 space-y-2">
                <h3 className="text-micro font-medium uppercase tracking-wide text-text-muted">
                  Last recorded results
                </h3>
                <div className="space-y-2">
                  {VERIFICATION_KINDS.map(kind => (
                    <VerificationResult
                      key={kind}
                      kind={kind}
                      command={last[kind]}
                    />
                  ))}
                </div>
              </div>
            </div>
          </section>

          <section aria-label="Prompts" className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-micro font-medium uppercase tracking-wide text-text-muted">
                Prompts
              </h3>
              <span className="text-micro text-text-muted">
                {prompts.length === 1 ? '1 prompt' : `${prompts.length} prompts`}
              </span>
            </div>
            {transcript.truncated_prompts && (
              <p className="break-words text-micro text-text-muted">
                {truncationCopy('prompts', prompts.length)}
              </p>
            )}
            {prompts.length === 0 ? (
              <p className="text-micro text-text-muted">No prompts recorded in this transcript.</p>
            ) : (
              <ol className="space-y-2">
                {prompts.map((prompt, index) => (
                  <li
                    key={index}
                    className="min-w-0 rounded-md border border-border-subtle bg-bg-card p-2 space-y-1"
                    data-testid="run-record-prompt"
                  >
                    <span className="text-micro text-text-muted">Prompt {index + 1}</span>
                    <p className="whitespace-pre-wrap break-words text-micro text-text-secondary">
                      {prompt}
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </section>

          <section aria-label="Commands" className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-micro font-medium uppercase tracking-wide text-text-muted">
                Commands
              </h3>
              {commandCount && <span className="text-micro text-text-muted">{commandCount}</span>}
            </div>
            {transcript.truncated_commands && (
              <p className="break-words text-micro text-text-muted">
                {truncationCopy('commands', commands.length)}
              </p>
            )}
            {!transcript.truncated_commands && commands.length === 0 && (
              <p className="text-micro text-text-muted">No commands recorded in this transcript.</p>
            )}
            {commands.length > 0 && (
              <ol className="space-y-1.5">
                {commands.map((command, index) => (
                  <CommandRow key={index} command={command} />
                ))}
              </ol>
            )}
          </section>
        </>
      )}

      <section aria-label="Files changed and commits" className="min-w-0 space-y-2">
        <div className="min-w-0 rounded-md border border-border-default bg-bg-card p-3 space-y-2">
          <h3 className="text-micro font-medium uppercase tracking-wide text-text-muted">
            Files changed
          </h3>
          {record.repository_error !== null && (
            <p role="alert" className="break-words text-micro text-status-error">
              Repository read failed: {record.repository_error}
            </p>
          )}
          {record.change_set !== null ? (
            <>
              <p className="break-words text-micro text-text-secondary" data-testid="run-record-change-set">
                {changeSetSummary(record.change_set)}
              </p>
              <button
                type="button"
                onClick={onOpenChanges}
                title="Open the Node Change Set in Agent Changes"
                className="min-h-[24px] rounded-md border border-border-default px-2 text-micro text-text-primary hover:bg-bg-card-hover"
              >
                Open Agent Changes
              </button>
            </>
          ) : record.repository_error === null && (
            <p className="text-micro text-text-muted">Node Change Set unavailable.</p>
          )}
        </div>

        <div className="min-w-0 rounded-md border border-border-default bg-bg-card p-3 space-y-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-micro font-medium uppercase tracking-wide text-text-muted">
              Commits since Base Ref
            </h3>
            {record.commits.length > 0 && (
              <span className="text-micro text-text-muted">
                {record.commits.length === 1 ? '1 commit' : `${record.commits.length} commits`}
              </span>
            )}
          </div>
          {record.commits_truncated && (
            <p className="break-words text-micro text-text-muted">
              {commitsTruncationCopy(record.commits.length)}
            </p>
          )}
          {record.commits.length === 0 ? (
            record.repository_error === null && (
              <p className="text-micro text-text-muted">No commits since Base Ref.</p>
            )
          ) : (
            <ol className="space-y-1.5">
              {record.commits.map((commit) => (
                <li
                  key={commit.short_sha}
                  className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5"
                  data-testid="run-record-commit"
                >
                  <span className="shrink-0 font-mono text-micro text-accent-cyan">{commit.short_sha}</span>
                  <span className="min-w-0 break-words text-micro text-text-secondary">{commit.summary}</span>
                </li>
              ))}
            </ol>
          )}
        </div>
      </section>
    </>
  );
}

function VerificationResult({
  kind,
  command,
}: {
  kind: 'test' | 'build' | 'lint';
  command: RunRecordCommand | null;
}) {
  return (
    <div
      className="min-w-0 space-y-0.5"
      data-testid={`run-record-verification-${kind}`}
      data-status={command ? command.status : 'not-run'}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-micro font-medium text-text-primary">
          {verificationKindLabel(kind)}
        </span>
        {command && <CommandStatusBadge command={command} />}
      </div>
      {command ? (
        <p className="whitespace-pre-wrap break-all font-mono text-micro text-text-secondary">
          {command.command}
        </p>
      ) : (
        <p className="break-words text-micro text-text-muted">
          {noVerificationCommandCopy(kind)}
        </p>
      )}
    </div>
  );
}

function CommandStatusBadge({ command }: { command: RunRecordCommand }) {
  return (
    <span
      className={`shrink-0 rounded-sm bg-bg-card-hover px-1.5 py-0.5 font-mono text-micro ${commandStatusClass(command.status)}`}
      data-command-status={command.status}
    >
      {commandStatusLabel(command)}
    </span>
  );
}

function CommandKindBadge({ kind }: { kind: RunCommandKind }) {
  return (
    <span
      className={`shrink-0 font-mono text-micro font-semibold uppercase ${commandKindClass(kind)}`}
      data-command-kind={kind}
    >
      {commandKindLabel(kind)}
    </span>
  );
}

function CommandRow({ command }: { command: RunRecordCommand }) {
  return (
    <li
      className="min-w-0 rounded-md border border-border-subtle bg-bg-card p-2 space-y-1"
      data-testid="run-record-command"
      data-kind={command.kind}
      data-status={command.status}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {command.kind !== 'other' && <CommandKindBadge kind={command.kind} />}
        <CommandStatusBadge command={command} />
      </div>
      <p className="whitespace-pre-wrap break-all font-mono text-micro text-text-primary">
        {command.command}
      </p>
    </li>
  );
}
