/**
 * useAriaMenu — WAI-ARIA menu keyboard contract (issue #837).
 *
 * The hook subsumes the per-component keyboard handlers in
 * `GroupedProviderMenu`, `BuildRunDropdown`, and `MeshItem`. These
 * tests pin the contract at the hook level so the three call sites
 * can drop their keyboard assertions (or keep just the smoke ones).
 *
 * Coverage: Escape closes (and returns focus via caller's onClose),
 * Tab closes (non-modal popover), ArrowDown/Up cycle with wrap, Home/End
 * jump to ends, focus-gate rejects keystrokes from outside the menu,
 * `enabled: false` skips listener attachment AND auto-focus.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { useRef, useState } from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { useAriaMenu } from '../../src/hooks/useAriaMenu';

afterEach(() => cleanup());

/**
 * Render a `<div role="menu">` with three `<button role="menuitem">`
 * children, plus an "outside" button. The host wires the hook so the
 * tests exercise the keyboard contract through real DOM events.
 */
function Harness({
  onClose,
  enabled = true,
  itemCount,
  initialActiveIndex,
  disabledIndices = [],
  skipDisabled = false,
  mountWithoutScroll,
}: {
  onClose: () => void;
  enabled?: boolean;
  itemCount?: number;
  initialActiveIndex?: number;
  disabledIndices?: number[];
  skipDisabled?: boolean;
  mountWithoutScroll?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const count = itemCount ?? 3;
  useAriaMenu({
    rootRef,
    ...(itemCount === undefined ? {} : { itemCount }),
    activeIndex,
    setActiveIndex,
    onClose,
    enabled,
    skipDisabled,
    mountWithoutScroll,
    ...(initialActiveIndex === undefined ? {} : { initialActiveIndex }),
  });
  return (
    <>
      <button data-testid="outside">outside</button>
      <div ref={rootRef} role="menu" aria-label="test menu">
        {Array.from({ length: count }).map((_, i) => (
          <button
            key={i}
            role="menuitem"
            tabIndex={activeIndex === i ? 0 : -1}
            data-testid={`item-${i}`}
            disabled={disabledIndices.includes(i)}
          >
            item {i}
          </button>
        ))}
      </div>
    </>
  );
}

describe('useAriaMenu — WAI-ARIA keyboard contract', () => {
  it('auto-focuses the first menuitem on mount', () => {
    render(<Harness onClose={() => {}} />);
    expect(document.activeElement).toBe(screen.getByTestId('item-0'));
  });

  it('seeds the open caret at initialActiveIndex instead of the first item', () => {
    // Issue #1720 follow-up — NodeActivityTabs' "All sessions" list
    // opens on the currently-selected session, not row 0. The seed
    // drives BOTH the roving tabindex and the focus landing.
    render(<Harness onClose={() => {}} initialActiveIndex={2} />);
    expect(document.activeElement).toBe(screen.getByTestId('item-2'));
    // Roving tabindex followed the seed too.
    expect(screen.getByTestId('item-2').tabIndex).toBe(0);
    expect(screen.getByTestId('item-0').tabIndex).toBe(-1);
    // The index state really is seeded (not just focus): ArrowDown
    // from the seeded caret wraps to item-0, not item-1.
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByTestId('item-0'));
  });

  it('falls back to the first item when initialActiveIndex is out of range', () => {
    render(<Harness onClose={() => {}} itemCount={3} initialActiveIndex={7} />);
    expect(document.activeElement).toBe(screen.getByTestId('item-0'));
  });

  it('a menu that is not placed yet takes the focus without scrolling the menu it opens from', () => {
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    render(<Harness onClose={vi.fn()} mountWithoutScroll />);
    expect(document.activeElement).toBe(screen.getByTestId('item-0'));
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: false });
    focus.mockRestore();
  });

  it('skips native-disabled items for initial focus and keyboard navigation', () => {
    render(<Harness onClose={() => {}} disabledIndices={[0]} skipDisabled />);
    const items = screen.getAllByRole('menuitem');
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1], { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(items[2], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1], { key: 'Home' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1], { key: 'End' });
    expect(document.activeElement).toBe(items[2]);
  });

  it('moves past a native-disabled item when the menu keeps disabled items in the order', () => {
    render(<Harness onClose={() => {}} />);
    const items = screen.getAllByRole('menuitem') as HTMLButtonElement[];
    items[1].disabled = true;
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[2]);
  });

  it('moves from the focused item, past disabled ones, when focus and the active index differ', () => {
    render(<Harness onClose={() => {}} itemCount={5} disabledIndices={[3]} skipDisabled />);
    screen.getByTestId('item-2').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByTestId('item-4'));
    screen.getByTestId('item-2').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByTestId('item-1'));
  });

  it('does not try to focus a disabled item when every item is disabled', () => {
    render(<Harness onClose={() => {}} disabledIndices={[0, 1, 2]} skipDisabled />);
    expect(document.activeElement).toBe(document.body);
    for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) {
      fireEvent.keyDown(document.body, { key });
      expect(document.activeElement).toBe(document.body);
    }
  });

  it('falls back to the rendered menuitems when itemCount is omitted', () => {
    render(<Harness onClose={() => {}} />);
    const items = screen.getAllByRole('menuitem');
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement).toBe(items[items.length - 1]);
  });

  it('ArrowDown moves focus to the next menuitem with wrap-around', () => {
    render(<Harness onClose={() => {}} />);
    const items = screen.getAllByRole('menuitem');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[2]);
    // Wrap from last → first.
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[0]);
  });

  it('ArrowUp moves focus to the previous menuitem with wrap-around', () => {
    render(<Harness onClose={() => {}} />);
    const items = screen.getAllByRole('menuitem');
    // From the first (auto-focused) item, ArrowUp wraps to the last.
    fireEvent.keyDown(items[0], { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[0]);
  });

  it('Home and End jump to the first and last menuitem', () => {
    render(<Harness onClose={() => {}} />);
    const items = screen.getAllByRole('menuitem');
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(document.activeElement).toBe(items[0]);
  });

  it('with focus outside, a popup menu still closes on Escape but ignores other keys', () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    const outside = screen.getByTestId('outside');
    outside.focus();
    fireEvent.keyDown(outside, { key: 'ArrowDown' });
    fireEvent.keyDown(outside, { key: 'Tab' });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(outside);
    fireEvent.keyDown(outside, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('Escape invokes onClose when focus is inside the menu', () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Tab invokes onClose (WAI-ARIA non-modal popover — no focus trap)', () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closeOnTab: false opts out of the Tab-close behaviour', () => {
    const onClose = vi.fn();
    function WithOptOut() {
      const rootRef = useRef<HTMLDivElement>(null);
      const [activeIndex, setActiveIndex] = useState(0);
      useAriaMenu({
        rootRef,
        itemCount: 1,
        activeIndex,
        setActiveIndex,
        onClose,
        closeOnTab: false,
      });
      return (
        <div ref={rootRef} role="menu">
          <button role="menuitem" tabIndex={activeIndex === 0 ? 0 : -1}>x</button>
        </div>
      );
    }
    render(<WithOptOut />);
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeTruthy();
  });

  it('enabled: false skips auto-focus AND skips listener attachment', () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} enabled={false} />);
    // No auto-focus when disabled.
    expect(document.activeElement).not.toBe(screen.getByTestId('item-0'));
    // The first menuitem is still in the DOM, but Escape on it should
    // not fire onClose because the listener is not attached.
    fireEvent.keyDown(screen.getByTestId('item-0'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('calls the latest setActiveIndex after the caller swaps it (no stale closure)', () => {
    const first = vi.fn();
    const second = vi.fn();
    const setterRef = { current: first };
    function WithSwappedSetter() {
      const rootRef = useRef<HTMLDivElement>(null);
      const [activeIndex, setActiveIndex] = useState(0);
      useAriaMenu({
        rootRef,
        itemCount: 3,
        activeIndex,
        setActiveIndex: setterRef.current,
        onClose: () => {},
      });
      return (
        <div ref={rootRef} role="menu">
          {[0, 1, 2].map((i) => (
            <button key={i} role="menuitem" tabIndex={activeIndex === i ? 0 : -1}>
              item {i}
            </button>
          ))}
        </div>
      );
    }
    const { rerender } = render(<WithSwappedSetter />);
    screen.getAllByRole('menuitem')[0].focus();
    first.mockClear();
    setterRef.current = second;
    rerender(<WithSwappedSetter />);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(second).toHaveBeenLastCalledWith(1);
    expect(first).not.toHaveBeenCalled();
  });

  it('reads itemCount live from the latest render (no stale closure)', () => {
    // Re-render with `itemCount` dropping from 3 → 2 — the keydown
    // listener was attached on mount with itemCount=3 in the closure,
    // but the ref-mirrored value must reflect 2 so ArrowDown's modulo
    // doesn't index out of bounds.
    const onClose = vi.fn();
    function WithShrink({ count }: { count: number }) {
      return <Harness onClose={onClose} itemCount={count} />;
    }
    const { rerender } = render(<WithShrink count={3} />);
    rerender(<WithShrink count={2} />);
    const items = screen.getAllByRole('menuitem');
    // First item of the 2-item menu is at index 0; ArrowDown should
    // move to index 1 (the LAST item) — NOT to index 2, which would be
    // a stale-closure bug indexing past the rendered count.
    fireEvent.keyDown(items[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
  });
});
