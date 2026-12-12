import { vi } from 'vitest';

export function rect(width: number, height = 40): DOMRect {
  return {
    width,
    height,
    top: 0,
    left: 0,
    right: width,
    bottom: height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

/**
 * jsdom measures every element as zero, and `useResizeWidth` treats a
 * measurement as real (issue #3061). A suite that wants a component's wide
 * layout gives the measured element a width through `measure` and leaves
 * every other element at jsdom's zero.
 */
export function stubMeasuredWidth(measure: (element: HTMLElement) => number): void {
  const zero = rect(0, 0);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const width = measure(this);
    return width > 0 ? rect(width) : zero;
  });
}
