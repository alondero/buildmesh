/**
 * Issue #788 — `STATUS_CONFIG` must have a dedicated `archived` row so an
 * archived node does not fall through to the `idle` config (which rendered
 * an Idle dot and tooltip in the desktop sidebar).
 */
import { describe, it, expect } from 'vitest';
import type { LifecycleChangedPayload } from '../../src/types/generated/LifecycleChangedPayload';
import { STATUS_CONFIG, getNodeStatusConfig, getStatusConfig, lifecycleNodePatch } from '../../src/lib/status';

describe('STATUS_CONFIG', () => {
  it('returns the archived config for archived status', () => {
    const config = getStatusConfig('archived');
    expect(config).toBe(STATUS_CONFIG.archived);
    expect(config.label).toBe('Archived');
    expect(config.dot).toBe('◌');
    expect(config.color).toBe('text-text-muted');
    expect(config.bgColor).toBe('bg-text-muted');
  });

  it('does not fall back to idle for archived status', () => {
    const archived = getStatusConfig('archived');
    expect(archived).not.toBe(STATUS_CONFIG.idle);
    expect(archived.label).not.toBe(STATUS_CONFIG.idle.label);
  });

  it('still falls unknown statuses through to idle', () => {
    const config = getStatusConfig('definitely_not_a_status');
    expect(config).toBe(STATUS_CONFIG.idle);
  });

  it('falls undefined/null through to idle', () => {
    expect(getStatusConfig(undefined)).toBe(STATUS_CONFIG.idle);
    expect(getStatusConfig(null)).toBe(STATUS_CONFIG.idle);
    expect(getStatusConfig('')).toBe(STATUS_CONFIG.idle);
  });

  it('renders ready as a distinct done state, not PR opened', () => {
    // Issue #1364 — an ordinary finished turn is `ready`: green ✓ but the
    // copy says "Ready", never Autopilot's "PR opened". The green itself is
    // NOT the distinguisher: hex mirrors the entry's `text-accent-green`
    // class (#22c55e in src/App.css) so desktop and mobile paint the same
    // hue — an emerald #10b981 here made mobile-only drift.
    const config = getStatusConfig('ready');
    expect(config).toBe(STATUS_CONFIG.ready);
    expect(config.label).toBe('Ready');
    expect(config.dot).toBe('✓');
    expect(config.hex).toBe('#22c55e');
    expect(config.hex).toBe(STATUS_CONFIG.completed.hex);
    expect(config.label).not.toBe(STATUS_CONFIG.completed.label);
  });

  it('renders lost as a distinct terminal state, not idle', () => {
    // Issue #1793 — a reaped node is terminal and must not fall through to the
    // idle dot the way an unrecognised status would.
    const config = getStatusConfig('lost');
    expect(config).toBe(STATUS_CONFIG.lost);
    expect(config.label).toBe('Lost');
    expect(config).not.toBe(STATUS_CONFIG.idle);
    expect(config.dot).not.toBe(STATUS_CONFIG.idle.dot);
  });

  it('keeps completed as PR opened (Autopilot terminal state)', () => {
    // Issue #485 — `completed` is Autopilot's PR-opened terminal state and
    // must not be confused with the new `ready` (issue #1364).
    const config = getStatusConfig('completed');
    expect(config.label).toBe('PR opened');
    expect(config).not.toBe(STATUS_CONFIG.ready);
  });
});

describe('lifecycleNodePatch', () => {
  const promotion: LifecycleChangedPayload = {
    session_id: 4884,
    provider: null,
    kind: 'process_running',
    status: 'running',
    message: 'agent process is running',
    provider_event: null,
    provider_session_id: null,
    completion_reason: null,
    transcript_path: null,
    timestamp: '2026-10-03T14:32:26+00:00',
    signal_health: 'ok',
    semantic_turn: null,
  };

  it('lets a survived spawn leave Starting without claiming the hooks were observed', () => {
    const stuck = { status: 'spawning' as const, signal_health: 'unverified' as const, lifecycle: null };
    const patch = lifecycleNodePatch(promotion);
    const shown = getNodeStatusConfig({ ...stuck, ...patch });
    expect(shown.label).toBe('Running');
    expect(patch).toEqual({ status: 'running', lifecycle: promotion, status_changed_at: promotion.timestamp });
    expect(patch).not.toHaveProperty('signal_health');
    expect(getNodeStatusConfig({ ...stuck, ...patch }).title).toContain('Live status is not confirmed yet');
    expect(getNodeStatusConfig({ ...stuck, ...patch }).title).toContain('Last observed');
  });

  // Issue #2137 — the backend erases `cli_session_id` when a `--resume` finds
  // no persisted transcript, and it announces that on the lifecycle event.
  // The client's own copy of the column drives `resolveSpawnAgentIntent`, so a
  // stale copy keeps requesting the id the backend just discarded.
  it('drops the identity from the client copy when the backend cleared it', () => {
    const cleared = {
      ...promotion,
      kind: 'session_exited' as const,
      status: 'idle' as const,
      message: 'agent process exited cleanly',
      cleared_session_id: 'fb718014-0440-4b74-99e2-6ee5e2fafb57',
    };
    const patch = lifecycleNodePatch(cleared);
    expect(patch.cli_session_id).toBeNull();
    expect(patch.status).toBe('idle');
    expect(patch.status_changed_at).toBe(cleared.timestamp);
  });

  it('leaves the identity untouched when no identity was cleared', () => {
    const exited = { ...promotion, kind: 'session_exited' as const, status: 'idle' as const };
    const patch = lifecycleNodePatch(exited);
    expect(patch).not.toHaveProperty('cli_session_id');
  });

  it('carries the cleared identity through the signal_health-only branch too', () => {
    const degraded = {
      ...promotion,
      kind: 'signal_unavailable' as const,
      signal_health: 'unverified' as const,
      cleared_session_id: 'stale-id',
    };
    expect(lifecycleNodePatch(degraded).cli_session_id).toBeNull();
  });
});
