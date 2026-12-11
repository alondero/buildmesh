import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { groupedProbeTabs, rememberProbeSubview, restoredProbeSubview } from '../../src/lib/probeGroups';
import { RelatedTools } from '../../src/components/Probe/RelatedTools';
import { useUIStore } from '../../src/stores/uiStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import type { AgentNode } from '../../src/types/generated/AgentNode';

beforeEach(() => {
  localStorage.clear();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(() => Promise.resolve({}));
  const mesh = { id: 1, name: 'API', path: '/api', base_ref: 'origin/trunk' };
  useMeshStore.setState({ selectedMeshId: 1, meshes: [mesh] as never, meshesById: new Map([[1, mesh]]) as never });
  seedAgentNodes([{ id: 5, mesh_id: 1, name: 'Fix API', path: '/api-work', branch: 'feature', status: 'idle', env: 'windows' } as AgentNode]);
  useAgentNodeStore.setState({ activeNodeId: 5 });
  useUIStore.setState({ probeTab: 'files', probeWorkingSet: { tabs: ['files'], mru: ['files'] }, viewMode: 'mesh' });
});
afterEach(cleanup);

describe('Probe group navigation', () => {
  it('persists the Files subview through the store and restores it for a new session', () => {
    useUIStore.getState().openProbeTab('review');
    expect(localStorage.getItem('buildmesh.probe-subview.files')).toBe('review');
    useUIStore.setState({ probeTab: 'usage' });
    expect(restoredProbeSubview('files')).toBe('review');
    rememberProbeSubview('files');
    expect(restoredProbeSubview('files')).toBe('files');
    localStorage.setItem('buildmesh.probe-subview.files', 'pulls');
    expect(restoredProbeSubview('files')).toBe('files');
    expect(restoredProbeSubview('usage')).toBe('usage');
  });

  it('projects one slot per group in insertion order and picks active, then most recent subviews', () => {
    expect(groupedProbeTabs(['files', 'usage', 'review', 'issues', 'pulls', 'sessions'], 'review', ['pulls', 'files', 'issues']))
      .toEqual(['review', 'usage', 'pulls', 'sessions']);
    expect(groupedProbeTabs(['files', 'usage', 'review', 'issues', 'pulls'], 'usage', ['review', 'issues', 'files', 'pulls']))
      .toEqual(['review', 'usage', 'issues']);
  });

  it('Files tabs wire selection, baselines and keyboard navigation into the store', () => {
    render(<RelatedTools />);
    const group = screen.getByRole('tablist', { name: 'Files & changes views' });
    const explorer = within(group).getByRole('tab', { name: 'Explorer' });
    const changes = within(group).getByRole('tab', { name: 'Agent changes' });
    expect(explorer.getAttribute('aria-selected')).toBe('true');
    expect(explorer.getAttribute('aria-controls')).toBeNull();
    expect(screen.getByTestId('files-baseline').textContent).toBe('Working tree vs HEAD · Repository scope');
    explorer.focus(); fireEvent.keyDown(explorer, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(changes);
    expect(useUIStore.getState().probeTab).toBe('review');
    expect(changes.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('files-baseline').textContent).toBe('Agent changes vs merge base (origin/trunk) · Agent scope');
    fireEvent.keyDown(changes, { key: 'Home' }); expect(document.activeElement).toBe(explorer);
    fireEvent.keyDown(explorer, { key: 'End' }); expect(document.activeElement).toBe(changes);
    fireEvent.keyDown(changes, { key: 'ArrowRight' }); expect(document.activeElement).toBe(explorer);
    fireEvent.keyDown(explorer, { key: 'ArrowLeft' }); expect(document.activeElement).toBe(changes);
    act(() => useUIStore.getState().openProbeTab('files'));
    expect(explorer.getAttribute('aria-selected')).toBe('true');
  });

  it('GitHub subviews preserve exact destinations and omit Files comparison prose', () => {
    useUIStore.getState().openProbeTab('issues');
    render(<RelatedTools />);
    const group = screen.getByRole('tablist', { name: 'GitHub views' });
    fireEvent.click(within(group).getByRole('tab', { name: 'Pull requests' }));
    expect(useUIStore.getState().probeTab).toBe('pulls');
    expect(screen.queryByTestId('files-baseline')).toBeNull();
    act(() => useUIStore.getState().openProbeTab('issues'));
    expect(within(group).getByRole('tab', { name: 'Issues' }).getAttribute('aria-selected')).toBe('true');
  });

  it('GitHub subviews show the selected mesh\'s open issue and pull-request counts', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) => cmd === 'get_repo_open_counts'
      ? Promise.resolve({ open_issues: 7, open_pull_requests: 3 })
      : Promise.resolve({}));
    useUIStore.getState().openProbeTab('issues');
    render(<RelatedTools />);
    const group = screen.getByRole('tablist', { name: 'GitHub views' });

    expect(await within(group).findByRole('tab', { name: 'Issues (7)' })).toBeTruthy();
    expect(within(group).getByRole('tab', { name: 'Pull requests (3)' })).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith('get_repo_open_counts', { meshId: 1 });
  });

  it('omits counts when the repository count is unavailable', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) => cmd === 'get_repo_open_counts'
      ? Promise.resolve(null)
      : Promise.resolve({}));
    useUIStore.getState().openProbeTab('issues');
    render(<RelatedTools />);
    const group = screen.getByRole('tablist', { name: 'GitHub views' });

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('get_repo_open_counts', { meshId: 1 }));
    await act(async () => {});
    expect(within(group).getByRole('tab', { name: 'Issues' })).toBeTruthy();
    expect(within(group).getByRole('tab', { name: 'Pull requests' })).toBeTruthy();
  });

  it('omits counts when the count request fails', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) => cmd === 'get_repo_open_counts'
      ? Promise.reject(new Error('GitHub unavailable'))
      : Promise.resolve({}));
    useUIStore.getState().openProbeTab('issues');
    render(<RelatedTools />);
    const group = screen.getByRole('tablist', { name: 'GitHub views' });

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('get_repo_open_counts', { meshId: 1 }));
    await act(async () => {});
    expect(within(group).getByRole('tab', { name: 'Issues' })).toBeTruthy();
    expect(within(group).getByRole('tab', { name: 'Pull requests' })).toBeTruthy();
  });

  it('reloads counts when the selected mesh changes', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string, args?: { meshId?: number }) => {
      if (cmd !== 'get_repo_open_counts') return Promise.resolve({});
      return Promise.resolve(args?.meshId === 2
        ? { open_issues: 11, open_pull_requests: 2 }
        : { open_issues: 7, open_pull_requests: 3 });
    });
    useUIStore.getState().openProbeTab('issues');
    render(<RelatedTools />);
    const group = screen.getByRole('tablist', { name: 'GitHub views' });
    expect(await within(group).findByRole('tab', { name: 'Issues (7)' })).toBeTruthy();

    const second = { id: 2, name: 'Web', path: '/web', base_ref: 'origin/main' };
    act(() => {
      useMeshStore.setState({
        selectedMeshId: 2,
        meshes: [second] as never,
        meshesById: new Map([[2, second]]) as never,
      });
      useAgentNodeStore.setState({ activeNodeId: null });
    });

    expect(await within(group).findByRole('tab', { name: 'Issues (11)' })).toBeTruthy();
    expect(within(group).getByRole('tab', { name: 'Pull requests (2)' })).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith('get_repo_open_counts', { meshId: 2 });
  });

  it('polls open counts while the GitHub subviews are open', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(invoke).mockImplementation((cmd: string) => cmd === 'get_repo_open_counts'
        ? Promise.resolve({ open_issues: 7, open_pull_requests: 3 })
        : Promise.resolve({}));
      useUIStore.getState().openProbeTab('issues');
      render(<RelatedTools />);
      await act(async () => {});
      expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'get_repo_open_counts')).toHaveLength(1);

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'get_repo_open_counts')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('initializes a fresh UI store with the saved Files subview', async () => {
    useUIStore.getState().openProbeTab('review');
    vi.resetModules();
    const { useUIStore: restarted } = await import('../../src/stores/uiStore');
    expect(restarted.getState().probeTab).toBe('review');
    const state = restarted.getState();
    expect(groupedProbeTabs(state.probeWorkingSet.tabs, state.probeTab, state.probeWorkingSet.mru)).toEqual(['review']);
  });
});
