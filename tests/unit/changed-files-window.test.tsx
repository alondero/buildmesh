import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, renderHook, screen, act, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { changedFilesRefetchInterval } from '../../src/lib/changedFilesRefetch';
import { useChangedFiles } from '../../src/hooks/useChangedFiles';
import { ChangedFilesSection } from '../../src/components/FileTree/ChangedFilesSection';
import { DiffFileNavDrawer } from '../../src/components/AgentNodeView/DiffFileNavDrawer';
import { AgentChangedFilesList } from '../../src/components/Probe/AgentChangedFilesList';
import { changedFileList } from './helpers/changedFileList';
import type { GitStatus } from '../../src/lib/tauri';

const FILES: GitStatus[] = [
  { path: 'src/app.ts', status: 'modified', additions: 13, deletions: 4 },
  { path: 'README.md', status: 'added', additions: 7, deletions: 0 },
];

describe('changedFilesRefetchInterval', () => {
  it('keeps the fixed window for a fast read', () => {
    expect(changedFilesRefetchInterval(0)).toBe(2_000);
    expect(changedFilesRefetchInterval(999)).toBe(2_000);
  });

  it('widens the window as the read gets slower', () => {
    expect(changedFilesRefetchInterval(1_000)).toBe(15_000);
    expect(changedFilesRefetchInterval(2_276)).toBe(15_000);
    expect(changedFilesRefetchInterval(9_999)).toBe(15_000);
    expect(changedFilesRefetchInterval(10_000)).toBe(60_000);
    expect(changedFilesRefetchInterval(120_000)).toBe(60_000);
  });
});

describe('the changed-file refetch window', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
  });

  it('suppresses a bus refetch inside the scaled window and honours it after', async () => {
    const realNow = Date.now();
    let offset = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow + offset);
    const reads: number[] = [];
    try {
      vi.mocked(invoke).mockImplementation(async () => {
        reads.push(offset);
        offset = 5_000;
        return changedFileList(FILES);
      });

      const { result } = renderHook(() => useChangedFiles('/repo'));
      await waitFor(() => expect(result.current.files).toEqual(FILES));
      expect(reads).toHaveLength(1);

      offset = 8_000;
      await act(async () => {
        await emit('git-changed', { path: '/repo' });
      });
      expect(reads).toHaveLength(1);

      offset = 21_000;
      await act(async () => {
        await emit('git-changed', { path: '/repo' });
      });
      await waitFor(() => expect(reads.length).toBeGreaterThan(1));
    } finally {
      clock.mockRestore();
    }
  });

  it('refreshes on demand even inside the scaled window', async () => {
    const realNow = Date.now();
    let offset = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow + offset);
    const reads: number[] = [];
    try {
      vi.mocked(invoke).mockImplementation(async () => {
        reads.push(offset);
        offset = 5_000;
        return changedFileList(FILES);
      });

      const { result } = renderHook(() => useChangedFiles('/repo'));
      await waitFor(() => expect(result.current.files).toEqual(FILES));
      expect(reads).toHaveLength(1);

      await act(async () => {
        result.current.refresh();
      });
      await waitFor(() => expect(reads.length).toBe(2));
    } finally {
      clock.mockRestore();
    }
  });
});

describe('surfaces that show a window', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
  });

  it('says which window the Changed Files section shows', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'get_git_status'
        ? Promise.resolve(changedFileList(FILES, 5))
        : Promise.resolve({}),
    );
    render(
      <ChangedFilesSection rootPath="/repo" selectedFile={null} onChangedFileSelect={() => {}} />
    );

    expect(await screen.findByText('src/app.ts')).toBeTruthy();
    expect(screen.getByTestId('changed-files-count').textContent).toBe('2/5');
    expect(screen.getByText(/Showing the first 2 of 5 changed files/)).toBeTruthy();
  });

  it('says which window the Agent Changes list shows', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'node_changed_files'
        ? Promise.resolve(changedFileList(FILES, 5))
        : Promise.resolve({}),
    );
    render(
      <AgentChangedFilesList nodeId={7} rootPath="/repo" selectedFile={null} onOpenFile={() => {}} />
    );

    expect(await screen.findByText(/Showing 2 of 5 files changed/)).toBeTruthy();
  });

  it('says which window the diff navigation drawer shows', async () => {
    render(
      <DiffFileNavDrawer
        fetchFiles={() => Promise.resolve(changedFileList(FILES, 5))}
        currentFilePath={null}
        onSelectFile={() => {}}
        refreshKey={0}
      />
    );

    expect(await screen.findByText(/Showing 2 of 5/)).toBeTruthy();
  });
});
