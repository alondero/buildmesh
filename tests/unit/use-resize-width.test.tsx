import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useResizeWidth } from '../../src/hooks/useResizeWidth';

type ResizeCallback = (entries: Array<Pick<ResizeObserverEntry, 'contentRect'>>) => void;
const resizeCallbacks = new Map<Element, ResizeCallback>();

class FakeResizeObserver {
  private callback: ResizeCallback;
  private observed = new Set<Element>();

  constructor(callback: ResizeCallback) {
    this.callback = callback;
  }

  observe(element: Element) {
    resizeCallbacks.set(element, this.callback);
    this.observed.add(element);
  }

  unobserve(element: Element) {
    resizeCallbacks.delete(element);
    this.observed.delete(element);
  }

  disconnect() {
    for (const element of this.observed) resizeCallbacks.delete(element);
    this.observed.clear();
  }
}

function fireResize(element: Element, width: number) {
  const callback = resizeCallbacks.get(element);
  expect(callback).toBeTruthy();
  act(() => {
    callback?.([{ contentRect: { width } } as ResizeObserverEntry]);
  });
}

function Probe({ swapped }: { swapped: boolean }) {
  const [width, hostRef] = useResizeWidth<HTMLDivElement>();
  return swapped
    ? <div key="second" data-testid="second-host" ref={hostRef}>{width}</div>
    : <div key="first" data-testid="first-host" ref={hostRef}>{width}</div>;
}

describe('useResizeWidth', () => {
  beforeEach(() => {
    resizeCallbacks.clear();
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('observes a swapped host element and reports the new width', () => {
    const view = render(<Probe swapped={false} />);
    const firstHost = screen.getByTestId('first-host');
    fireResize(firstHost, 320);
    expect(firstHost.textContent).toBe('320');

    view.rerender(<Probe swapped />);
    const secondHost = screen.getByTestId('second-host');
    expect(resizeCallbacks.has(firstHost)).toBe(false);
    fireResize(secondHost, 480);
    expect(secondHost.textContent).toBe('480');
  });

  it('takes a zero measurement as the width instead of keeping the last one', () => {
    // jsdom measures every element as zero. Production must treat a zero
    // measurement as real (issue #3061), so a freshly attached host that
    // measures zero reports 0 rather than the previous host's width.
    const view = render(<Probe swapped={false} />);
    const firstHost = screen.getByTestId('first-host');
    fireResize(firstHost, 320);
    expect(firstHost.textContent).toBe('320');

    view.rerender(<Probe swapped />);
    const secondHost = screen.getByTestId('second-host');
    expect(secondHost.textContent).toBe('0');
  });
});
