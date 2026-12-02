import { describe, it, expect } from 'vitest';
import {
  computeChangedFileWindow,
  scrollTopForIndex,
  DEFAULT_OVERSCAN,
} from '../../src/lib/changedFileWindow';

describe('computeChangedFileWindow (#2929)', () => {
  it('renders a bounded window of a 20k-row list', () => {
    const window = computeChangedFileWindow({
      total: 20_000,
      rowHeight: 33,
      viewportHeight: 600,
      scrollTop: 0,
    });

    expect(window.totalHeight).toBe(20_000 * 33);
    expect(window.count).toBeLessThan(50);
    expect(window.start).toBe(0);
    expect(window.end).toBe(window.count);
  });

  it('moves the window with the scroll offset', () => {
    const window = computeChangedFileWindow({
      total: 20_000,
      rowHeight: 33,
      viewportHeight: 600,
      scrollTop: 33 * 10_000,
    });

    expect(window.start).toBe(10_000 - DEFAULT_OVERSCAN);
    expect(window.start).toBeGreaterThan(9_000);
    expect(window.end).toBeLessThan(20_000);
    expect(window.offsetTop).toBe(window.start * 33);
  });

  it('renders at least one row for a non-empty list', () => {
    const window = computeChangedFileWindow({
      total: 3,
      rowHeight: 20,
      viewportHeight: 0,
      scrollTop: 0,
    });

    expect(window.count).toBeGreaterThanOrEqual(1);
    expect(window.end).toBeLessThanOrEqual(3);
  });

  it('clamps a scroll offset that past the end of a shrunken list', () => {
    const window = computeChangedFileWindow({
      total: 5,
      rowHeight: 20,
      viewportHeight: 600,
      scrollTop: 100_000,
    });

    expect(window.start).toBeLessThan(5);
    expect(window.end).toBeLessThanOrEqual(5);
    expect(window.count).toBeGreaterThanOrEqual(1);
  });

  it('reports an empty window for an empty list', () => {
    const window = computeChangedFileWindow({
      total: 0,
      rowHeight: 20,
      viewportHeight: 600,
      scrollTop: 0,
    });

    expect(window).toEqual({ start: 0, end: 0, count: 0, offsetTop: 0, totalHeight: 0 });
  });
});

describe('scrollTopForIndex (#2929)', () => {
  it('leaves the offset alone when the row is already visible', () => {
    expect(scrollTopForIndex(5, 20, 600, 0, 20_000)).toBe(0);
  });

  it('scrolls up to the row when it is above the viewport', () => {
    expect(scrollTopForIndex(2, 20, 600, 5_000, 20_000)).toBe(40);
  });

  it('scrolls down by the shortest distance that shows the row', () => {
    expect(scrollTopForIndex(40, 20, 600, 0, 20_000)).toBe(220);
  });

  it('keeps the scroll offset inside the list', () => {
    expect(scrollTopForIndex(19_999, 20, 600, 0, 400_000)).toBe(399_400);
  });

  it('places the row below a sticky header', () => {
    expect(scrollTopForIndex(100, 40, 600, 0, 20_000, 30)).toBe(3_470);
  });

  it('keeps the scroll range clear of the header', () => {
    expect(scrollTopForIndex(499, 40, 600, 0, 20_000, 30)).toBe(19_430);
  });

  it('scrolls up to a row above the viewport below the sticky header', () => {
    expect(scrollTopForIndex(100, 40, 600, 5_000, 20_000, 30)).toBe(4_000);
  });

  it('scrolls up when the row sits behind the sticky header', () => {
    expect(scrollTopForIndex(100, 40, 600, 4_030, 20_000, 30)).toBe(4_000);
  });

  it('scrolls up to the first row below the sticky header', () => {
    expect(scrollTopForIndex(0, 40, 600, 5_000, 20_000, 30)).toBe(0);
  });

  it('leaves a row that already sits below the sticky header alone', () => {
    expect(scrollTopForIndex(100, 40, 600, 4_000, 20_000, 30)).toBe(4_000);
  });
});
