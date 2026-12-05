import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const prCommands = readFileSync('src-tauri/src/commands/pr.rs', 'utf8');
const ptyOutputCommands = readFileSync('src-tauri/src/commands/pty_output.rs', 'utf8');
const diagnosticsCommands = readFileSync('src-tauri/src/commands/diagnostics.rs', 'utf8');
const agentProcessCommands = readFileSync('src-tauri/src/agent/process/commands.rs', 'utf8');

describe('IPC control-plane ownership', () => {
  it('keeps the GitHub URL lookup off synchronous IPC dispatch', () => {
    expect(prCommands).toMatch(/pub async fn get_github_url_for_mesh/);
    expect(prCommands).toContain('run_blocking("get_github_url_for_mesh"');
    expect(prCommands).not.toMatch(/pub fn get_github_url_for_mesh/);
  });

  it('keeps heartbeat and terminal acknowledgement bodies synchronous and in-memory', () => {
    const ack = ptyOutputCommands.slice(
      ptyOutputCommands.indexOf('pub fn acknowledge_pty_output'),
      ptyOutputCommands.indexOf('/// Deterministic raw frames'),
    );
    expect(ack).toContain('sinks.acknowledge');
    expect(ack).not.toContain('run_blocking');
    expect(ack).not.toContain('spawn_blocking');

    const heartbeat = diagnosticsCommands.slice(
      diagnosticsCommands.indexOf('pub fn renderer_heartbeat'),
      diagnosticsCommands.indexOf('impl DiagnosticPaths'),
    );
    expect(heartbeat).toContain('diagnostics::heartbeat::receive');
    expect(heartbeat).not.toContain('run_blocking');
    expect(heartbeat).not.toContain('spawn_blocking');
  });

  it('keeps the terminal keystroke PTY write ahead of the control-lane offload', () => {
    const write = agentProcessCommands.slice(
      agentProcessCommands.indexOf('pub async fn write_to_agent'),
      agentProcessCommands.indexOf('/// Publish a resume envelope'),
    );
    const ptyWrite = write.indexOf('PROCESS_REGISTRY.write_input');
    const offload = write.indexOf('run_blocking("write_to_agent_signal"');
    expect(ptyWrite).toBeGreaterThanOrEqual(0);
    expect(offload).toBeGreaterThan(ptyWrite);
  });
});
