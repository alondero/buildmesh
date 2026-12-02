import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { DiffFileNavDrawer } from '../../src/components/AgentNodeView/DiffFileNavDrawer';
import type { GitStatus } from '../../src/lib/tauri/git';
import { changedFileList } from './helpers/changedFileList';

function makeFiles(count: number): GitStatus[] {
  return Array.from({ length: count }, (_unused, index) => ({
    path: `src/file-${index}.ts`,
    status: 'modified',
    additions: index,
    deletions: 1,
  }));
}

describe('DiffFileNavDrawer (#2929)', () => {
  it('lists the changed files with their badge and line counts', async () => {
    const files: GitStatus[] = [
      { path: 'src/app.ts', status: 'modified', additions: 3, deletions: 1 },
      { path: 'README.md', status: 'added', additions: 7, deletions: 0 },
    ];
    render(
      <DiffFileNavDrawer
        fetchFiles={vi.fn().mockResolvedValue(changedFileList(files))}
        currentFilePath="src/app.ts"
        onSelectFile={() => {}}
        refreshKey={0}
      />,
    );

    const rows = await screen.findAllByTestId('diff-file-nav-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute('data-path')).toBe('src/app.ts');
    expect(rows[0].getAttribute('aria-current')).toBe('true');
    expect(rows[1].getAttribute('aria-current')).toBeNull();
    expect(rows[1].textContent).toContain('+7');
  });

  it('calls back with the clicked path', async () => {
    const onSelectFile = vi.fn();
    const files: GitStatus[] = [
      { path: 'src/app.ts', status: 'modified', additions: 1, deletions: 0 },
    ];
    render(
      <DiffFileNavDrawer
        fetchFiles={vi.fn().mockResolvedValue(changedFileList(files))}
        currentFilePath=""
        onSelectFile={onSelectFile}
        refreshKey={0}
      />,
    );

    fireEvent.click(await screen.findByTestId('diff-file-nav-row'));
    expect(onSelectFile).toHaveBeenCalledWith('src/app.ts');
  });

  it('renders a bounded DOM for a 20k-file changeset', async () => {
    render(
      <DiffFileNavDrawer
        fetchFiles={vi.fn().mockResolvedValue(changedFileList(makeFiles(20_000)))}
        currentFilePath=""
        onSelectFile={() => {}}
        refreshKey={0}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByTestId('diff-file-nav-row').length).toBeGreaterThan(0);
    });

    const rows = screen.getAllByTestId('diff-file-nav-row');
    expect(rows.length).toBeLessThan(100);
    expect(screen.getByTestId('changed-file-list-window-status').textContent).toMatch(
      /^Showing 1–\d+ of 20000 files$/,
    );
    expect(
      screen.getByTestId('changed-file-list-spacer').style.height,
    ).toBe(`${20_000 * 26}px`);
  });

  it('discloses the data window and keeps the DOM bounded for a truncated changeset', async () => {
    render(
      <DiffFileNavDrawer
        fetchFiles={vi.fn().mockResolvedValue(changedFileList(makeFiles(1_000), 20_000))}
        currentFilePath=""
        onSelectFile={() => {}}
        refreshKey={0}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByTestId('diff-file-nav-row').length).toBeGreaterThan(0);
    });

    expect(screen.getAllByTestId('diff-file-nav-row').length).toBeLessThan(100);
    expect(screen.getByText('Showing 1000 of 20000')).toBeTruthy();
    expect(screen.getByTestId('changed-file-list-window-status').textContent).toMatch(
      /^Showing 1–\d+ of 1000 files$/,
    );
  });
});
