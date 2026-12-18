import type { NodeRunRecord, RunChangeSet } from '../types/generated/NodeRunRecord';
import type {
  RunCommandKind,
  RunCommandStatus,
  RunRecordCommand,
} from '../types/generated/TranscriptRunRecord';



export type VerificationKind = 'test' | 'build' | 'lint';

export const VERIFICATION_KINDS: readonly VerificationKind[] = ['test', 'build', 'lint'];

export function commandKindLabel(kind: RunCommandKind): string {
  switch (kind) {
    case 'test':
      return 'Test';
    case 'build':
      return 'Build';
    case 'lint':
      return 'Lint';
    default:
      return 'Command';
  }
}

export function commandStatusLabel(command: RunRecordCommand): string {
  if (command.exit_code !== null) return `exit ${command.exit_code}`;
  switch (command.status) {
    case 'succeeded':
      return 'succeeded';
    case 'failed':
      return 'failed';
    default:
      return 'no result recorded';
  }
}


export function commandStatusClass(status: RunCommandStatus): string {
  switch (status) {
    case 'succeeded':
      return 'text-accent-green';
    case 'failed':
      return 'text-status-error';
    default:
      return 'text-text-muted';
  }
}

export function commandKindClass(kind: RunCommandKind): string {
  switch (kind) {
    case 'test':
      return 'text-accent-cyan';
    case 'build':
      return 'text-status-warning';
    case 'lint':
      return 'text-accent-violet-strong';
    default:
      return 'text-text-muted';
  }
}


export function lastVerificationCommands(
  commands: readonly RunRecordCommand[],
): Record<VerificationKind, RunRecordCommand | null> {
  const result: Record<VerificationKind, RunRecordCommand | null> = {
    test: null,
    build: null,
    lint: null,
  };
  for (let index = commands.length - 1; index >= 0; index -= 1) {
    const command = commands[index];
    if ((command.kind === 'test' || command.kind === 'build' || command.kind === 'lint')
      && result[command.kind] === null) {
      result[command.kind] = command;
    }
  }
  return result;
}

export function verificationKindLabel(kind: VerificationKind): string {
  switch (kind) {
    case 'test':
      return 'Test';
    case 'build':
      return 'Build';
    default:
      return 'Lint';
  }
}

export function noVerificationCommandCopy(kind: VerificationKind): string {
  return `No ${kind} command was run`;
}

export function changeSetSummary(changeSet: RunChangeSet | null): string {
  if (changeSet === null) return 'Node Change Set unavailable';
  if (changeSet.total === 0) return 'No files changed vs Base Ref';
  const parts = [`${changeSet.total} ${changeSet.total === 1 ? 'file' : 'files'} changed`];
  if (changeSet.added > 0) parts.push(`${changeSet.added} added`);
  if (changeSet.modified > 0) parts.push(`${changeSet.modified} modified`);
  if (changeSet.deleted > 0) parts.push(`${changeSet.deleted} deleted`);
  return parts.join(' · ');
}

export function commandsCountLabel(record: NodeRunRecord): string | null {
  const transcript = record.transcript;
  if (!transcript) return null;
  const count = transcript.commands.length;
  return `${count} ${count === 1 ? 'command' : 'commands'}`;
}

export function truncationCopy(
  what: 'prompts' | 'commands',
  kept: number,
): string {
  return `Showing the latest ${kept} ${what}; earlier ${what} were omitted.`;
}

export function commitsTruncationCopy(kept: number): string {
  return `Showing the latest ${kept} commits; earlier commits were omitted.`;
}
