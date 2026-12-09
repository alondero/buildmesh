import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';

import { GridScrollViewport } from '../../src/components/AgentNodeView/GridScrollViewport';

function setScroll(el: HTMLElement, { scrollWidth, clientWidth, scrollLeft }: { scrollWidth: number; clientWidth: number; scrollLeft: number }) {
  Object.defineProperty(el, 'scrollWidth', { configurable: true, value: scrollWidth });
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: clientWidth });
  el.scrollLeft = scrollLeft;
}

describe('GridScrollViewport', () => {
  afterEach(cleanup);

  it('marks only the sides that still hide cards', () => {
    const ref = createRef<HTMLDivElement>();
    render(<GridScrollViewport viewportRef={ref}><div /></GridScrollViewport>);
    const viewport = screen.getByTestId('grid-scroll-viewport');
    const frame = viewport.parentElement as HTMLElement;
    // Everything fits: no cue on either side.
    expect(frame.hasAttribute('data-clip-left')).toBe(false);
    expect(frame.hasAttribute('data-clip-right')).toBe(false);

    setScroll(viewport, { scrollWidth: 900, clientWidth: 600, scrollLeft: 0 });
    fireEvent.scroll(viewport);
    expect(frame.hasAttribute('data-clip-left')).toBe(false);
    expect(frame.hasAttribute('data-clip-right')).toBe(true);

    setScroll(viewport, { scrollWidth: 900, clientWidth: 600, scrollLeft: 300 });
    fireEvent.scroll(viewport);
    expect(frame.hasAttribute('data-clip-left')).toBe(true);
    expect(frame.hasAttribute('data-clip-right')).toBe(false);
  });

  it('draws the cue without a filter, mask or animation', () => {
    const ref = createRef<HTMLDivElement>();
    render(<GridScrollViewport viewportRef={ref}><div /></GridScrollViewport>);
    for (const id of ['grid-clip-left', 'grid-clip-right']) {
      const className = screen.getByTestId(id).className;
      expect(className).not.toMatch(/blur|mask|animate-/);
      expect(className).toContain('pointer-events-none');
    }
  });
});
