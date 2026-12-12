import {
  useCallback, useEffect, useRef, useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';

export type ResizeSide = 'left' | 'right';
export type ResizeAxis = 'col' | 'row';
export type ResizeThrottle = 'sync' | 'raf';

export const SPLITTER_HANDLE_WIDTH = 5;

export type UseResizableNumberOptions = {
  value: number;
  min: number;
  max: number;
  side?: ResizeSide;
  onChange: (value: number) => void;
};

export type UseResizableSplitterOptions<T> = {
  value: T;
  compute: (baseline: T, deltaPx: number) => T;
  axis?: ResizeAxis;
  throttle?: ResizeThrottle;
  lockBody?: boolean;
  onChange: (next: T) => void;
  onEnd?: () => void;
};

export type UseResizableOptions<T = number> =
  | UseResizableNumberOptions
  | UseResizableSplitterOptions<T>;

export type UseResizableResult = {
  isResizing: boolean;
  handleMouseDown: (e: ReactMouseEvent, baselineOverride?: unknown) => void;
};

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

const isSplitterShape = <T>(
  opts: UseResizableOptions<T>,
): opts is UseResizableSplitterOptions<T> =>
  typeof opts === 'object' && opts !== null && 'compute' in opts && typeof (opts as UseResizableSplitterOptions<T>).compute === 'function';

const releaseBodyLock = () => {
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
};

const acquireBodyLock = (axis: ResizeAxis) => {
  document.body.style.cursor = axis === 'row' ? 'row-resize' : 'col-resize';
  document.body.style.userSelect = 'none';
};

const shallowClone = <T>(value: T): T => {
  if (Array.isArray(value)) {
    return [...value] as unknown as T;
  }
  return value;
};

export function useResizable<T extends number | unknown[]>(
  opts: UseResizableOptions<T>,
): UseResizableResult {
  const isSplitter = isSplitterShape<T>(opts);

  const valueRef = useRef<T | number>(opts.value);
  valueRef.current = opts.value;

  const onChangeRef = useRef<unknown>(
    isSplitter ? (opts as UseResizableSplitterOptions<T>).onChange : (opts as UseResizableNumberOptions).onChange,
  );
  onChangeRef.current = isSplitter
    ? (opts as UseResizableSplitterOptions<T>).onChange
    : (opts as UseResizableNumberOptions).onChange;

  const onEndRef = useRef<undefined | (() => void)>(
    isSplitter ? (opts as UseResizableSplitterOptions<T>).onEnd : undefined,
  );
  if (isSplitter) onEndRef.current = (opts as UseResizableSplitterOptions<T>).onEnd;

  const [isResizing, setIsResizing] = useState(false);
  const isResizingRef = useRef(false);

  const minRef = useRef<number>(isSplitter ? 0 : (opts as UseResizableNumberOptions).min);
  const maxRef = useRef<number>(isSplitter ? 0 : (opts as UseResizableNumberOptions).max);
  const startValueRef = useRef<unknown>(opts.value);
  const startXRef = useRef(0);
  const startYRef = useRef(0);
  const signRef = useRef<1 | -1>(1);

  if (!isSplitter) {
    const n = opts as UseResizableNumberOptions;
    minRef.current = n.min;
    maxRef.current = n.max;
  }

  const computeRef = useRef<((b: T, d: number) => T) | null>(null);
  const axisRef = useRef<ResizeAxis>('col');
  const throttleRef = useRef<ResizeThrottle>('sync');
  const lockBodyRef = useRef<boolean>(false);
  // Whether *this* drag took the body lock. Releasing on the current option
  // instead would leak the lock if the caller flips `lockBody` mid-drag.
  const bodyLockHeldRef = useRef<boolean>(false);

  if (isSplitter) {
    const s = opts as UseResizableSplitterOptions<T>;
    computeRef.current = s.compute;
    axisRef.current = s.axis ?? 'col';
    throttleRef.current = s.throttle ?? 'sync';
    lockBodyRef.current = s.lockBody ?? true;
  }

  const handleMouseDown = useCallback((e: ReactMouseEvent, baselineOverride?: unknown) => {
    e.preventDefault();
    isResizingRef.current = true;
    startXRef.current = e.clientX;
    startYRef.current = e.clientY;

    startValueRef.current = shallowClone(baselineOverride ?? valueRef.current);

    if (!isSplitter) {
      signRef.current = (opts as UseResizableNumberOptions).side === 'left' ? -1 : 1;
    } else if (lockBodyRef.current) {
      acquireBodyLock(axisRef.current);
      bodyLockHeldRef.current = true;
    }

    setIsResizing(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let rafId: number | null = null;
    let lastDelta = 0;

    const handleMouseMove = (e: MouseEvent) => {
      if (!isResizingRef.current) return;

      if (!isSplitter) {
        const delta = (e.clientX - startXRef.current) * signRef.current;
        const next = clamp((startValueRef.current as number) + delta, minRef.current, maxRef.current);
        (onChangeRef.current as (v: number) => void)(next);
        return;
      }

      const axis = axisRef.current;
      const deltaRaw = axis === 'row'
        ? e.clientY - startYRef.current
        : e.clientX - startXRef.current;
      lastDelta = deltaRaw;

      const tick = () => {
        rafId = null;
        if (!isResizingRef.current) return;
        const compute = computeRef.current;
        if (!compute) return;
        const baseline = startValueRef.current as T;
        const next = compute(baseline, lastDelta);
        (onChangeRef.current as (v: T) => void)(next);
      };

      if (throttleRef.current === 'raf') {
        if (rafId !== null) return;
        rafId = requestAnimationFrame(tick);
      } else {
        tick();
      }
    };

    const handleMouseUp = () => {
      if (!isResizingRef.current) return;
      isResizingRef.current = false;
      setIsResizing(false);

      if (bodyLockHeldRef.current) {
        releaseBodyLock();
        bodyLockHeldRef.current = false;
      }

      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }

      if (isSplitter && onEndRef.current) {
        onEndRef.current();
      }
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (isResizingRef.current && bodyLockHeldRef.current) {
        releaseBodyLock();
        bodyLockHeldRef.current = false;
        isResizingRef.current = false;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { isResizing, handleMouseDown };
}
