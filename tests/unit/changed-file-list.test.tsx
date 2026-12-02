import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ChangedFileList } from '../../src/components/shared/ChangedFileList';
import type { GitStatus } from '../../src/lib/tauri/git';

function makeFiles(count: number): GitStatus[] {
  return Array.from({ length: count }, (_unused, index) => ({
    path: `src/file-${index}.ts`,
    status: 'modified',
    additions: index,
    deletions: 0,
  }));
}

function renderList(
  files: GitStatus[],
  props: Partial<React.ComponentProps<typeof ChangedFileList>> = {},
) {
  return render(
    <ChangedFileList
      files={files}
      estimatedRowHeight={20}
      renderRow={(file, index) => (
        <button type="button" data-testid="changed-file-row" data-index={index}>
          {file.path}
        </button>
      )}
      {...props}
    />,
  );
}

describe('ChangedFileList (#2929)', () => {
  it('renders a bounded window of a 20k-file list', () => {
    const { container } = renderList(makeFiles(20_000));

    const rows = container.querySelectorAll('[data-changed-file-index]');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);

    expect(screen.getByText('src/file-0.ts')).toBeTruthy();
    expect(screen.queryByText('src/file-19999.ts')).toBeNull();
  });

  it('keeps the whole list scrollable through the spacer height', () => {
    renderList(makeFiles(20_000));

    const spacer = screen.getByTestId('changed-file-list-spacer');
    expect(spacer.style.height).toBe(`${20_000 * 20}px`);
  });

  it('reports how much of the list is on screen', () => {
    renderList(makeFiles(20_000));

    const status = screen.getByTestId('changed-file-list-window-status');
    expect(status.textContent).toMatch(/^Showing 1–\d+ of 20000 files$/);
  });

  it('reports no window affordance when the whole list fits', () => {
    renderList(makeFiles(3));

    expect(screen.queryByTestId('changed-file-list-window-status')).toBeNull();
  });

  it('brings the selected row into view', async () => {
    renderList(makeFiles(20_000), { selectedPath: 'src/file-19000.ts' });

    expect(await screen.findByText('src/file-19000.ts')).toBeTruthy();
  });

  it('moves focus between rows with the arrow keys', async () => {
    const { container } = renderList(makeFiles(20_000));
    const first = container.querySelector<HTMLElement>('[data-changed-file-index="0"] button');
    first?.focus();

    fireEvent.keyDown(first as HTMLElement, { key: 'ArrowDown' });

    await waitFor(() =>
      expect(document.activeElement?.getAttribute('data-index')).toBe('1'),
    );
  });

  it('keeps keyboard navigation working past the rendered window', async () => {
    const { container } = renderList(makeFiles(20_000));
    const renderedCount = container.querySelectorAll('[data-changed-file-index]').length;
    const first = container.querySelector<HTMLElement>('[data-changed-file-index="0"] button');
    first?.focus();

    for (let step = 1; step <= renderedCount + 2; step++) {
      const active = document.activeElement as HTMLElement;
      fireEvent.keyDown(active, { key: 'ArrowDown' });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute('data-index')).toBe(String(step)),
      );
    }
  });

  it('jumps to the last row with End', async () => {
    const { container } = renderList(makeFiles(20_000));
    const first = container.querySelector<HTMLElement>('[data-changed-file-index="0"] button');
    first?.focus();

    fireEvent.keyDown(first as HTMLElement, { key: 'End' });

    await waitFor(() =>
      expect(document.activeElement?.getAttribute('data-index')).toBe('19999'),
    );
    expect(screen.getByText('src/file-19999.ts')).toBeTruthy();
  });

  it('returns to the first row with Home', async () => {
    const { container } = renderList(makeFiles(20_000));
    const first = container.querySelector<HTMLElement>('[data-changed-file-index="0"] button');
    first?.focus();

    fireEvent.keyDown(first as HTMLElement, { key: 'End' });
    await waitFor(() =>
      expect(document.activeElement?.getAttribute('data-index')).toBe('19999'),
    );

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Home' });
    await waitFor(() =>
      expect(document.activeElement?.getAttribute('data-index')).toBe('0'),
    );
  });

  it('follows the measured row height rather than the estimate', async () => {
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function measured() {
      return {
        width: 200,
        height: 40,
        top: 0,
        left: 0,
        right: 200,
        bottom: 40,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    };
    try {
      renderList(makeFiles(100), { estimatedRowHeight: 20 });
      await waitFor(() =>
        expect(screen.getByTestId('changed-file-list-spacer').style.height).toBe(
          `${100 * 40}px`,
        ),
      );
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  });

  it('scrolls a selected row below a sticky header', async () => {
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function measured(this: Element) {
      const testId = this.getAttribute?.('data-testid');
      const height =
        testId === 'changed-file-list-header'
          ? 30
          : testId === 'changed-file-list-scroller'
            ? 600
            : 40;
      return {
        width: 200,
        height,
        top: 0,
        left: 0,
        right: 200,
        bottom: height,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    };
    try {
      renderList(makeFiles(500), {
        selectedPath: 'src/file-100.ts',
        header: <div data-testid="list-header">Changed</div>,
      });

      expect(await screen.findByText('src/file-100.ts')).toBeTruthy();
      expect(screen.getByTestId('changed-file-list-scroller').scrollTop).toBe(3_470);
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  });

  it('scrolls a row back below the sticky header when moving up', async () => {
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function measured(this: Element) {
      const testId = this.getAttribute?.('data-testid');
      const height =
        testId === 'changed-file-list-header'
          ? 30
          : testId === 'changed-file-list-scroller'
            ? 600
            : 40;
      return {
        width: 200,
        height,
        top: 0,
        left: 0,
        right: 200,
        bottom: height,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    };
    try {
      const { container } = renderList(makeFiles(500), {
        header: <div data-testid="list-header">Changed</div>,
      });

      await waitFor(() =>
        expect(screen.getByTestId('changed-file-list-spacer').style.height).toBe(
          `${500 * 40}px`,
        ),
      );

      const scroller = screen.getByTestId('changed-file-list-scroller');
      scroller.scrollTop = 4_030;
      fireEvent.scroll(scroller);

      const row = await waitFor(() => {
        const found = container.querySelector<HTMLElement>(
          '[data-changed-file-index="100"] button',
        );
        expect(found).toBeTruthy();
        return found as HTMLElement;
      });
      row.focus();
      fireEvent.keyDown(row, { key: 'ArrowUp' });

      await waitFor(() => expect(scroller.scrollTop).toBe(3_960));
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  });

  it('brings the selected row back into view after the reset key changes', async () => {
    const files = makeFiles(20_000);
    const { rerender } = renderList(files, {
      resetKey: 'a',
      selectedPath: 'src/file-100.ts',
    });

    const scroller = screen.getByTestId('changed-file-list-scroller');
    await waitFor(() => expect(scroller.scrollTop).toBe(1_420));

    rerender(
      <ChangedFileList
        files={files}
        estimatedRowHeight={20}
        resetKey="b"
        selectedPath="src/file-100.ts"
        renderRow={(file, index) => (
          <button type="button" data-index={index}>
            {file.path}
          </button>
        )}
      />,
    );

    await waitFor(() => expect(scroller.scrollTop).toBe(1_420));
  });

  it('renders the header inside the scroll container', () => {
    renderList(makeFiles(20_000), { header: <div data-testid="list-header">Changed</div> });

    const scroller = screen.getByTestId('changed-file-list-scroller');
    expect(scroller.contains(screen.getByTestId('list-header'))).toBe(true);
  });

  it('returns to the top when the reset key changes', async () => {
    const files = makeFiles(20_000);
    const { container, rerender } = renderList(files, { resetKey: 'a' });

    const scroller = screen.getByTestId('changed-file-list-scroller');
    scroller.scrollTop = 4_000;
    fireEvent.scroll(scroller);

    rerender(
      <ChangedFileList
        files={files}
        estimatedRowHeight={20}
        resetKey="b"
        renderRow={(file, index) => (
          <button type="button" data-index={index}>
            {file.path}
          </button>
        )}
      />,
    );

    await waitFor(() => {
      const rows = container.querySelectorAll('[data-changed-file-index]');
      expect(rows[0]?.getAttribute('data-changed-file-index')).toBe('0');
    });
  });
});
