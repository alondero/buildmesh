import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoke } from '@tauri-apps/api/core';
import { buildDefaultFixtures } from '../../scripts/ui-mock/default-fixtures';
import {
  binAgeLabel,
  breakdownSegments,
  formatBytes,
  formatCores,
  headroomCopy,
} from '../../src/lib/machineLoad';
import { MachineLoadTab, runs } from '../../src/components/Probe/MachineLoadTab';
import type { MachineLoad } from '../../src/types/generated/MachineLoad';

const GB = 1e9;

function fixture(): MachineLoad {
  return structuredClone(buildDefaultFixtures().get_machine_load);
}

const identity = (meshId: number) => ({ name: `mesh-${meshId}`, color: `#00000${meshId}` });

describe('machine load presentation rules', () => {
  it('formats cores and decimal memory the way a task manager reads', () => {
    expect(formatCores(0.42)).toBe('0.4 cores');
    expect(formatCores(1)).toBe('1.0 core');
    expect(formatCores(12.6)).toBe('13 cores');
    expect(formatBytes(640e6)).toBe('640 MB');
    expect(formatBytes(3.24 * GB)).toBe('3.2 GB');
    expect(formatBytes(31.7 * GB)).toBe('32 GB');
  });

  it('answers with how many more agents fit and names what runs out first', () => {
    const load = fixture();
    load.headroom = { ...load.headroom, additional_agents: 3, limited_by: 'memory', verdict: 'busy' };
    const copy = headroomCopy(load);
    expect(copy.headline).toBe('Room for about 3 more agents');
    expect(copy.detail).toMatch(/^Memory runs out first · /);
    expect(copy.explain).toMatch(/after a 10% reserve/);
    expect(copy.status).toBe('Busy');
    expect(copy.tone).toBe('warning');
  });

  it('says when no further agent fits, and caps a huge estimate', () => {
    const load = fixture();
    load.headroom = { ...load.headroom, additional_agents: 0, verdict: 'saturated' };
    expect(headroomCopy(load)).toMatchObject({ headline: 'No room for another agent', tone: 'critical' });
    load.headroom = { ...load.headroom, additional_agents: 99, verdict: 'comfortable' };
    expect(headroomCopy(load).headline).toBe('Room for about 99+ more agents');
  });

  it('falls back to spare capacity when no agent ran in the window', () => {
    const load = fixture();
    load.headroom = {
      ...load.headroom,
      additional_agents: null,
      limited_by: null,
      typical_agent_cpu_cores: null,
      typical_agent_memory_bytes: null,
      spare_cpu_cores: 6,
      spare_memory_bytes: 12 * GB,
    };
    const copy = headroomCopy(load);
    expect(copy.headline).toBe('6.0 cores and 12 GB spare');
    expect(copy.detail).toMatch(/No agents ran in this window/);
  });

  it('labels an early estimate while the window is still filling', () => {
    const load = fixture();
    load.covered_secs = 20;
    load.headroom = { ...load.headroom, verdict: 'warming_up' };
    const copy = headroomCopy(load);
    expect(copy).toMatchObject({ status: 'Measuring', tone: 'neutral' });
    expect(copy.detail).toMatch(/^Early estimate, 20 s measured · /);
  });

  it('colours each Mesh as itself, then Buildmesh, the WSL VM and other apps', () => {
    const load = fixture();
    load.wsl_vm = structuredClone(load.app);
    load.meshes[1].usage.cpu_cores.now = 0;
    const segments = breakdownSegments(load, 'cpu', identity);
    expect(segments.map(s => s.key)).toEqual(['mesh-1', 'app', 'wsl', 'other']);
    expect(segments[0]).toMatchObject({ label: 'mesh-1', color: '#000001' });
    expect(segments.find(s => s.key === 'wsl')?.hatched).toBe(true);
  });

  it('keeps an unsampled stretch of history as a gap', () => {
    expect(runs([null, 1, 2, null, 3])).toEqual([[[1.5, 1], [2.5, 2]], [[4.5, 3]]]);
    expect(binAgeLabel(59, 60, 900)).toBe('now');
    expect(binAgeLabel(0, 60, 900)).toBe('15 min ago');
  });
});

describe('MachineLoadTab', () => {
  let visibility: DocumentVisibilityState = 'visible';

  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function mockBackend(load = fixture()) {
    const reads: Array<Record<string, unknown> | undefined> = [];
    vi.mocked(invoke).mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_machine_load') {
        reads.push(args);
        return Promise.resolve(load);
      }
      return Promise.resolve(null);
    });
    return reads;
  }

  it('announces history moments read with the keyboard but not pointer moves', async () => {
    mockBackend();
    render(<MachineLoadTab />);
    const chart = await screen.findByRole('img', { name: /Machine CPU over the window/ });
    const announcement = screen.getByTestId('machine-load-history-announcement');
    expect(announcement.textContent).toBe('');
    fireEvent.pointerMove(chart, { clientX: 10 });
    expect(screen.getByTestId('machine-load-history-readout').textContent).toMatch(/machine/);
    expect(announcement.textContent).toBe('');
    chart.focus();
    fireEvent.keyDown(chart, { key: 'ArrowLeft' });
    expect(announcement.textContent).toMatch(/: machine /);
  });

  it('renders the headroom answer and expands a Mesh to its agents', async () => {
    mockBackend();
    render(<MachineLoadTab />);
    expect(await screen.findByText(/Room for about \d+ more agent/)).toBeTruthy();
    expect(screen.getByTestId('machine-load-bar-cpu').textContent).toMatch(/\/ 16 cores/);
    const mesh = screen.getByTestId('machine-load-mesh-2').querySelector('button')!;
    expect(mesh.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(mesh);
    expect(mesh.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(mesh.getAttribute('aria-controls')!)?.contains(screen.getByTestId('machine-load-agent-3'))).toBe(true);
    expect(screen.getByTestId('machine-load-agent-3').textContent).toContain('in WSL VM');
  });

  it('reads the chosen window and polls only while the window is visible', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const reads = mockBackend();
    render(<MachineLoadTab />);
    await waitFor(() => expect(reads).toHaveLength(1));
    expect(reads[0]).toEqual({ windowSecs: 900 });

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(reads.length).toBe(2);

    visibility = 'hidden';
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    const settled = reads.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(reads.length).toBe(settled);
    expect(screen.getByTestId('machine-load-headroom')).toBeTruthy();

    visibility = 'visible';
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(reads.length).toBeGreaterThan(settled);

    await userEvent.click(screen.getByRole('radio', { name: '1 hour' }));
    await waitFor(() => expect(reads[reads.length - 1]).toEqual({ windowSecs: 3600 }));
  });

  it('stops reading once the destination closes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const reads = mockBackend();
    const view = render(<MachineLoadTab />);
    await waitFor(() => expect(reads).toHaveLength(1));
    view.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(reads).toHaveLength(1);
  });

  it('explains when sampling is off instead of showing empty figures', async () => {
    const load = fixture();
    load.supported = false;
    mockBackend(load);
    render(<MachineLoadTab />);
    expect(await screen.findByText('Machine load is off.')).toBeTruthy();
    expect(screen.queryByTestId('machine-load-headroom')).toBeNull();
  });
});
