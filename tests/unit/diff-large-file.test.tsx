import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
  Diff,
  FileDiffCard,
  DIFF_ROW_WINDOW,
  DIFF_HUNK_WINDOW,
} from '../../src/components/Diff/Diff';
import type { FileDiff } from '../../src/lib/tauri';

function file(partial: Partial<FileDiff> & { path: string }): FileDiff {
  return {
    hunks: [],
    status: 'modified',
    old_path: null,
    additions: 0,
    deletions: 0,
    binary: false,
    large: false,
    old_bytes: 0,
    new_bytes: 0,
    ...partial,
  };
}

function hunkWithLines(contents: string[]) {
  return {
    old_start: 1,
    old_lines: 0,
    new_start: 1,
    new_lines: contents.length,
    old_highlighted: '',
    new_highlighted: '',
    lines: contents.map((content, i) => ({
      line_type: 'add' as const,
      content,
      old_num: null,
      new_num: i + 1,
    })),
    lines_highlighted: [],
  };
}

const contents = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`);

describe('large diff windowing (issue 2020)', () => {
  it('mounts only the first window of a huge hunk, then reveals the rest on demand', () => {
    const total = DIFF_ROW_WINDOW + 50;
    render(
      <FileDiffCard
        file={file({ path: 'big.txt', hunks: [hunkWithLines(contents(total))] })}
        mode="unified"
        onModeChange={() => {}}
      />,
    );
    expect(screen.getByText(`line ${DIFF_ROW_WINDOW - 1}`)).toBeTruthy();
    expect(screen.queryByText(`line ${total - 1}`)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /show more lines/i }));
    expect(screen.getByText(`line ${total - 1}`)).toBeTruthy();
  });

  it('windows split-view rows the same way', () => {
    const total = DIFF_ROW_WINDOW + 10;
    render(
      <FileDiffCard
        file={file({ path: 'big.txt', hunks: [hunkWithLines(contents(total))] })}
        mode="split"
        onModeChange={() => {}}
      />,
    );
    expect(screen.queryByText(`line ${total - 1}`)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /show more lines/i }));
    expect(screen.getByText(`line ${total - 1}`)).toBeTruthy();
  });

  it('windows the hunk list of a many-hunk file', () => {
    const hunks = Array.from({ length: DIFF_HUNK_WINDOW + 5 }, (_, i) =>
      hunkWithLines([`hunk ${i} line`]),
    );
    render(
      <FileDiffCard
        file={file({ path: 'many.txt', hunks })}
        mode="unified"
        onModeChange={() => {}}
      />,
    );
    expect(screen.queryByText(`hunk ${DIFF_HUNK_WINDOW + 4} line`)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /show more hunks/i }));
    expect(screen.getByText(`hunk ${DIFF_HUNK_WINDOW + 4} line`)).toBeTruthy();
  });

  it('renders small diffs in full with no reveal button', () => {
    render(
      <FileDiffCard
        file={file({ path: 'small.txt', hunks: [hunkWithLines(contents(3))] })}
        mode="unified"
        onModeChange={() => {}}
      />,
    );
    expect(screen.getByText('line 2')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /show more/i })).toBeNull();
  });
});

describe('large-file placeholder and load action (issue 2020)', () => {
  const largeFile = file({
    path: 'huge.lock',
    large: true,
    old_bytes: 3 * 1024 * 1024,
    new_bytes: 3 * 1024 * 1024 + 512 * 1024,
  });

  it('shows sizes and no hunks, and loads the full diff on demand', async () => {
    const onLoadLargeFile = vi.fn(async () => {});
    render(
      <FileDiffCard
        file={largeFile}
        mode="unified"
        onModeChange={() => {}}
        onLoadLargeFile={onLoadLargeFile}
      />,
    );
    expect(screen.getByText(/large file/i)).toBeTruthy();
    expect(screen.getByText(/3\.0 MiB before/)).toBeTruthy();
    expect(screen.getByText(/3\.5 MiB after/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /load full diff/i }));
    await waitFor(() => expect(onLoadLargeFile).toHaveBeenCalledWith('huge.lock'));
  });

  it('surfaces a failed load inline and retries', async () => {
    const onLoadLargeFile = vi
      .fn()
      .mockRejectedValueOnce(new Error('git exploded'))
      .mockResolvedValueOnce(undefined);
    render(
      <FileDiffCard
        file={largeFile}
        mode="unified"
        onModeChange={() => {}}
        onLoadLargeFile={onLoadLargeFile}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /load full diff/i }));
    expect(await screen.findByText(/git exploded/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() => expect(onLoadLargeFile).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByText(/git exploded/)).toBeNull(),
    );
  });

  it('shows the placeholder without a button when no loader is wired', () => {
    render(<Diff files={[largeFile]} mode="unified" onModeChange={() => {}} />);
    expect(screen.getByText(/large file/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /load full diff/i })).toBeNull();
  });

  it('threads the loader through the stacked Diff surface', async () => {
    const onLoadLargeFile = vi.fn(async () => {});
    render(
      <Diff
        files={[largeFile]}
        mode="unified"
        onModeChange={() => {}}
        onLoadLargeFile={onLoadLargeFile}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /load full diff/i }));
    await waitFor(() => expect(onLoadLargeFile).toHaveBeenCalledWith('huge.lock'));
  });
});
