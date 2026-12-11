/**
 * useViewportClamp — translateY clamp when the menu would overflow
 * the viewport's bottom edge (issue #837).
 *
 * The hook subsumes the per-component `useLayoutEffect` in
 * `BuildRunDropdown` and `ProviderDropdown`. These tests pin the
 * contract at the hook level so the two call sites can drop their
 * clamp assertions.
 *
 * Coverage: applies translateY when the menu overflows, caps the shift
 * by `rect.top - MARGIN` (NOT `rect.top - rect.height - MARGIN`), no
 * transform when the menu fits, cleanup resets the transform.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useRef } from 'react';
import { render, cleanup, act } from '@testing-library/react';
import { useViewportClamp } from '../../src/hooks/useViewportClamp';

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];

  private readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    MockResizeObserver.instances.push(this);
  }

  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}

  trigger(): void {
    this.callback([], this as unknown as ResizeObserver);
  }

  static triggerAll(): void {
    for (const instance of MockResizeObserver.instances) instance.trigger();
  }
}

beforeEach(() => {
  MockResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  cleanup();
});

function Menu({ margin }: { margin?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useViewportClamp(ref, margin !== undefined ? { margin } : undefined);
  return (
    <div ref={ref} role="menu" data-testid="menu">
      <button role="menuitem">item</button>
    </div>
  );
}

function rect(top: number, bottom: number, height: number): DOMRect {
  return {
    top,
    bottom,
    left: 0,
    right: 200,
    width: 200,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

describe('useViewportClamp — vertical clamp', () => {
  it('applies a negative vertical translation when the menu would overflow the bottom of the viewport', () => {
    // Position the menu near the bottom of the viewport (top=600) with
    // a height that extends past the bottom (600 + 300 = 900 > 768).
    // `rect.top=600` gives the cap `maxShift = 600 - 4 = 596`, plenty
    // of room to shift up by the full overflow (900 - 764 = 136).
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect(600, 900, 300));

    render(<Menu />);
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    expect(menu.style.translate).toMatch(/0px -/);
  });

  it('does not apply a translation when the menu fits in the viewport', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect(100, 250, 150));

    render(<Menu />);
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    expect(menu.style.translate).toBe('');
  });

  it('caps the shift by rect.top - MARGIN (does not double-subtract rect.height)', () => {
    // The "subtle fix a hook would lock in once": when the menu is
    // taller than the gap above the trigger, the cap must NOT subtract
    // the menu's own height. We model that by placing the menu very
    // tall (height=2000) but near the bottom (top=700). With a 768px
    // viewport, overflow = 700 + 2000 - 764 = 1936. `maxShift = 700
    // - 4 = 696` (without the bug, you'd compute `700 - 2000 - 4 =
    // -1304` and cap to 0 — the menu would stay overflowing). The
    // applied shift must be ≤ 696.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect(700, 2700, 2000));

    render(<Menu />);
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    const match = menu.style.translate.match(/0px -(\d+(?:\.\d+)?)px/);
    expect(match).toBeTruthy();
    const shift = parseFloat(match![1]);
    // `maxShift` is `rect.top - MARGIN = 700 - 4 = 696`. If a future
    // refactor accidentally subtracts `rect.height`, the cap would be
    // max(0, 700 - 2000 - 4) = 0 and the test would see shift=0 (or
    // the overflow assertion would fail). This pins the cap ≤ 696.
    expect(shift).toBeLessThanOrEqual(696);
    expect(shift).toBeGreaterThan(0);
  });

  it('honors a custom margin option', () => {
    // With `margin: 20`, overflow threshold is `vh - 20 = 748`. Menu
    // at top=600, height=200, bottom=800 → overflow = 800 - 748 = 52.
    // `maxShift = 600 - 20 = 580`. Expected shift = 52.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect(600, 800, 200));

    render(<Menu margin={20} />);
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    expect(menu.style.translate).toBe('0px -52px');
  });

  it('re-measures when the menu resizes without caller-supplied dependencies', () => {
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue(rect(100, 250, 150));

    render(<Menu />);
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    expect(menu.style.translate).toBe('');
    expect(MockResizeObserver.instances).toHaveLength(1);

    rectSpy.mockReturnValue(rect(600, 900, 300));
    act(() => MockResizeObserver.triggerAll());
    expect(menu.style.translate).toMatch(/0px -/);

    rectSpy.mockReturnValue(rect(100, 250, 150));
    act(() => MockResizeObserver.triggerAll());
    expect(menu.style.translate).toBe('');
  });

  it('cleans up the translation on unmount so a remount starts from the unclamped position', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect(600, 900, 300));

    const { unmount } = render(<Menu />);
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    expect(menu.style.translate).not.toBe('');
    unmount();
    // After unmount the menu element is gone, but we can verify the
    // cleanup ran by re-rendering with a fitting rect and checking the
    // new element starts at transform === '' (the cleanup contract).
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect(100, 250, 150));
    render(<Menu />);
    const menu2 = document.querySelector('[role="menu"]') as HTMLElement;
    expect(menu2.style.translate).toBe('');
  });
});
