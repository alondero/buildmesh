import { onTestFinished, vi } from 'vitest';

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

export function stubMeasuredWidth(measure: (element: HTMLElement) => number): void {
  const zero = rect(0, 0);
  const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const width = measure(this);
    return width > 0 ? rect(width) : zero;
  });
  onTestFinished(() => {
    spy.mockRestore();
  });
}
