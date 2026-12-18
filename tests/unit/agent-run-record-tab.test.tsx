import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { AgentRunRecordTab } from '../../src/components/Probe/AgentRunRecordTab';
import {
  changeSetSummary,
  commandStatusLabel,
  lastVerificationCommands,
} from '../../src/lib/nodeRunRecord';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { NodeRunRecord } from '../../src/types/generated/NodeRunRecord';

const MESH: Mesh = {
  id: 1,
  name: 'demo',
  path: '/repo',
  layout: 'grid',
  position: 0,
  created_at: '2026-01-01',
  scratchpad: '',
  sandbox: false,
};

const NODE: AgentNode = {
  id: 7,
  mesh_id: 1,
  name: 'agent-1',
  path: '/repo/worktrees/agent-1',
  branch: 'main',
  env: 'windows',
  provider: 'anthropic',
  status: 'running',
  use_worktree: true,
  position: 0,
  created_at: '2026-01-01',
};

const LONG_COMMAND = `npm test -- --run --reporter=verbose --filter=${'/very/long/path/without/spaces/'.repeat(12)}`;
const LONG_PROMPT = 'Fix the failing test '.repeat(30);
const LONG_MESSAGE = 'All tests pass. '.repeat(30);

function record(overrides: Partial<NodeRunRecord> = {}): NodeRunRecord {
  return {
    node_id: 7,
    status: 'running',
    observed_at_ms: 70_000,
    status_since_ms: 65_000,
    session_started_at_ms: 60_000,
    created_at_ms: 1_000,
    change_set: { total: 3, added: 1, modified: 2, deleted: 0 },
    commits: [
      { short_sha: 'abc1234', summary: 'Preserve the redirect query string' },
    ],
    commits_truncated: false,
    repository_error: null,
    transcript: {
      prompts: [LONG_PROMPT, 'Open the pull request'],
      commands: [
        { command: 'npm run lint', kind: 'lint', status: 'unknown', exit_code: null },
        { command: 'npm run build', kind: 'build', status: 'succeeded', exit_code: 0 },
        { command: LONG_COMMAND, kind: 'test', status: 'failed', exit_code: 1 },
        { command: 'git status', kind: 'other', status: 'unknown', exit_code: null },
      ],
      final_message: LONG_MESSAGE,
      truncated_prompts: false,
      truncated_commands: false,
    },
    transcript_unavailable: null,
    ...overrides,
  };
}

function mockRecord(value: NodeRunRecord | Error | Promise<NodeRunRecord>) {
  vi.mocked(invoke).mockImplementation((cmd: string) => {
    if (cmd === 'get_node_run_record') {
      return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
    }
    return Promise.resolve({});
  });
}

describe('AgentRunRecordTab (#3079)', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    mockRecord(record());
    useMeshStore.setState({
      meshes: [MESH],
      meshesById: new Map([[MESH.id, MESH]]),
      selectedMeshId: MESH.id,
    });
    seedAgentNodes([NODE], NODE.id);
    useUIStore.setState({ probeOpen: true, probeTab: 'runRecord', activeDiffFile: null });
  });

  it('shows prompts in order, commands with callouts and outcomes, final message beside the last test result, and own records', async () => {
    render(<AgentRunRecordTab />);

    expect(await screen.findByTestId('run-record-final-message')).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith('get_node_run_record', { nodeId: NODE.id });

    const prompts = screen.getAllByTestId('run-record-prompt');
    expect(prompts).toHaveLength(2);
    expect(prompts[0].textContent).toContain('Prompt 1');
    expect(prompts[0].textContent).toContain(LONG_PROMPT.trim());
    expect(prompts[1].textContent).toContain('Prompt 2');
    expect(prompts[1].textContent).toContain('Open the pull request');

    const commands = screen.getAllByTestId('run-record-command');
    expect(commands).toHaveLength(4);
    expect(commands[0].getAttribute('data-kind')).toBe('lint');
    expect(commands[0].textContent).toContain('Lint');
    expect(commands[0].textContent).toContain('no result recorded');
    expect(commands[1].getAttribute('data-kind')).toBe('build');
    expect(commands[1].textContent).toContain('exit 0');
    expect(commands[2].getAttribute('data-kind')).toBe('test');
    expect(commands[2].textContent).toContain(LONG_COMMAND);
    expect(commands[2].textContent).toContain('exit 1');
    expect(commands[3].getAttribute('data-kind')).toBe('other');
    expect(commands[3].textContent).not.toContain('Other');

    const combined = screen.getByRole('region', {
      name: 'Final message and verification results',
    });
    expect(within(combined).getByTestId('run-record-final-message').textContent).toContain(
      LONG_MESSAGE.trim(),
    );
    const testRow = within(combined).getByTestId('run-record-verification-test');
    expect(testRow.getAttribute('data-status')).toBe('failed');
    expect(testRow.textContent).toContain('Test');
    expect(testRow.textContent).toContain('exit 1');
    expect(testRow.textContent).toContain(LONG_COMMAND);
    const buildRow = within(combined).getByTestId('run-record-verification-build');
    expect(buildRow.getAttribute('data-status')).toBe('succeeded');
    expect(buildRow.textContent).toContain('npm run build');
    const lintRow = within(combined).getByTestId('run-record-verification-lint');
    expect(lintRow.getAttribute('data-status')).toBe('unknown');
    expect(lintRow.textContent).toContain('npm run lint');

    expect(screen.getByTestId('run-record-change-set').textContent).toBe(
      '3 files changed · 1 added · 2 modified',
    );
    expect(screen.getByTestId('run-record-commit').textContent).toContain('abc1234');
    expect(screen.getByTestId('run-record-commit').textContent).toContain(
      'Preserve the redirect query string',
    );
  });

  it('links the Node Change Set to Agent Changes', async () => {
    render(<AgentRunRecordTab />);
    const button = await screen.findByRole('button', { name: 'Open Agent Changes' });
    fireEvent.click(button);
    expect(useUIStore.getState().probeTab).toBe('review');
  });

  it('names the node and immutable branch identity in the run-record toolbar', async () => {
    const renamed: AgentNode = {
      ...NODE,
      id: 17,
      name: 'lanky-knotty-bank',
      path: '/repos/demo',
      branch: 'origin/main',
      use_worktree: true,
      worktree_name: 'upgraded-nipping-buzzard',
      worktree_path: '/repos/demo/.worktrees/upgraded-nipping-buzzard',
    };
    seedAgentNodes([renamed], renamed.id);
    render(<AgentRunRecordTab />);

    await screen.findByTestId('run-record-final-message');
    expect(screen.getByTestId('run-record-node-identity-bar').textContent).toContain('lanky-knotty-bank');
    expect(screen.getByTestId('run-record-node-identity').textContent).toBe('branch: upgraded-nipping-buzzard');
  });

  it('says no test command was run when only build/lint were recorded', async () => {
    mockRecord(record({
      transcript: {
        prompts: ['Ship without tests'],
        commands: [
          { command: 'npm run build', kind: 'build', status: 'succeeded', exit_code: 0 },
        ],
        final_message: 'Tests pass.',
        truncated_prompts: false,
        truncated_commands: false,
      },
    }));
    render(<AgentRunRecordTab />);
    expect(await screen.findByTestId('run-record-final-message')).toBeTruthy();
    const testRow = screen.getByTestId('run-record-verification-test');
    expect(testRow.getAttribute('data-status')).toBe('not-run');
    expect(testRow.textContent).toContain('No test command was run');
    expect(screen.queryByTestId('run-record-verification-lint').textContent).toContain(
      'No lint command was run',
    );
  });

  it('degrades to own records and names why the transcript is unavailable', async () => {
    mockRecord(record({
      transcript: null,
      transcript_unavailable: 'unsupported',
    }));
    render(<AgentRunRecordTab />);

    const unavailable = await screen.findByTestId('run-record-transcript-unavailable');
    expect(unavailable.textContent).toContain("This harness doesn't keep a transcript Buildmesh can read.");
    expect(unavailable.textContent).toContain('Showing Buildmesh');
    expect(screen.getByTestId('run-record-change-set').textContent).toContain('3 files changed');
    expect(screen.getByTestId('run-record-commit').textContent).toContain('abc1234');
    expect(screen.queryByTestId('run-record-final-message')).toBeNull();
    expect(screen.queryByTestId('run-record-command')).toBeNull();
    expect(screen.getByRole('button', { name: 'Open Agent Changes' })).toBeTruthy();
  });

  it('keeps the transcript visible while naming a repository read failure', async () => {
    mockRecord(record({
      change_set: null,
      commits: [],
      repository_error: 'repository not found',
    }));
    render(<AgentRunRecordTab />);

    expect(await screen.findByTestId('run-record-final-message')).toBeTruthy();
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Repository read failed: repository not found');
    expect(screen.queryByRole('button', { name: 'Open Agent Changes' })).toBeNull();
  });

  it('keeps one scroll owner and wraps unbounded content at the 240px minimum', async () => {
    render(<AgentRunRecordTab />);
    await screen.findByTestId('run-record-final-message');
    const root = screen.getByTestId('agent-run-record');
    expect(root.className).not.toMatch(/\boverflow-/);
    const scrollers = root.querySelectorAll('[class*="overflow-y-auto"], [class*="overflow-auto"]');
    expect(scrollers).toHaveLength(1);
    expect(scrollers[0].className).toContain('overflow-x-hidden');

    const finalMessage = screen.getByTestId('run-record-final-message');
    expect(finalMessage.className).toContain('break-words');
    expect(finalMessage.className).not.toContain('truncate');
    const prompt = screen.getAllByTestId('run-record-prompt')[0].querySelector('p')!;
    expect(prompt.className).toContain('break-words');
    expect(prompt.className).not.toContain('truncate');
    const command = screen.getAllByTestId('run-record-command')[2].querySelector('p')!;
    expect(command.className).toContain('break-all');
    expect(command.className).not.toContain('truncate');
    const commit = screen.getByTestId('run-record-commit');
    expect(commit.querySelectorAll('span')[1].className).toContain('break-words');
    expect(commit.className).not.toContain('truncate');
    expect(root.textContent).toContain(LONG_COMMAND);
  });

  it('shows a first-load error when the read fails', async () => {
    mockRecord(new Error('node lookup failed'));
    render(<AgentRunRecordTab />);
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('node lookup failed');
    });
  });
});

describe('Agent Run Record presentation helpers', () => {
  it('selects the last command of each verification kind', () => {
    const last = lastVerificationCommands([
      { command: 'npm test', kind: 'test', status: 'failed', exit_code: 1 },
      { command: 'npm test -- --run', kind: 'test', status: 'succeeded', exit_code: 0 },
      { command: 'npm run build', kind: 'build', status: 'failed', exit_code: null },
    ]);
    expect(last.test?.command).toBe('npm test -- --run');
    expect(last.build?.command).toBe('npm run build');
    expect(last.lint).toBeNull();
  });

  it('labels recorded outcomes and null outcomes', () => {
    expect(commandStatusLabel({ command: 'a', kind: 'test', status: 'failed', exit_code: 2 })).toBe('exit 2');
    expect(commandStatusLabel({ command: 'a', kind: 'test', status: 'failed', exit_code: null })).toBe('failed');
    expect(commandStatusLabel({ command: 'a', kind: 'test', status: 'succeeded', exit_code: null })).toBe('succeeded');
    expect(commandStatusLabel({ command: 'a', kind: 'test', status: 'unknown', exit_code: null })).toBe('no result recorded');
  });

  it('counts the Node Change Set with correct pluralisation', () => {
    expect(changeSetSummary({ total: 0, added: 0, modified: 0, deleted: 0 })).toBe(
      'No files changed vs Base Ref',
    );
    expect(changeSetSummary({ total: 1, added: 1, modified: 0, deleted: 0 })).toBe(
      '1 file changed · 1 added',
    );
    expect(changeSetSummary(null)).toBe('Node Change Set unavailable');
  });
});
