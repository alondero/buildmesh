import {
  useEffect, useEffectEvent, useRef, useState,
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
  const splitter = isSplitter ? (opts as UseResizableSplitterOptions<T>) : null;
  const numberOpts = isSplitter ? null : (opts as UseResizableNumberOptions);

  // The value snapshot is a ref, not the render-time `value`: a mousedown
  // handler captured by an earlier render (#301) must still see the latest
  // value once the previous drag's onChange has committed.
  const valueRef = useRef<T | number>(opts.value);
  valueRef.current = opts.value;

  const [isResizing, setIsResizing] = useState(false);
  const isResizingRef = useRef(false);
  const startValueRef = useRef<unknown>(opts.value);
  const startXRef = useRef(0);
  const startYRef = useRef(0);
  const signRef = useRef<1 | -1>(1);
  const rafIdRef = useRef<number | null>(null);
  const lastDeltaRef = useRef(0);

  const handleMouseDown = (e: ReactMouseEvent, baselineOverride?: unknown) => {
    e.preventDefault();
    isResizingRef.current = true;
    startXRef.current = e.clientX;
    startYRef.current = e.clientY;

    startValueRef.current = shallowClone(baselineOverride ?? valueRef.current);

    if (numberOpts) {
      signRef.current = numberOpts.side === 'left' ? -1 : 1;
    } else if (splitter && (splitter.lockBody ?? true)) {
      acquireBodyLock(splitter.axis ?? 'col');
    }

    setIsResizing(true);
  };

  // Effect Events read the current options and callbacks without re-binding
  // the document listeners mid-drag, so the effect keeps empty deps and needs
  // no suppression.
  const applyDragMove = useEffectEvent((e: MouseEvent) => {
    if (!isResizingRef.current) return;

    if (numberOpts) {
      const delta = (e.clientX - startXRef.current) * signRef.current;
      const next = clamp((startValueRef.current as number) + delta, numberOpts.min, numberOpts.max);
      numberOpts.onChange(next);
      return;
    }

    if (!splitter) return;
    const axis = splitter.axis ?? 'col';
    lastDeltaRef.current = axis === 'row'
      ? e.clientY - startYRef.current
      : e.clientX - startXRef.current;

    const tick = () => {
      rafIdRef.current = null;
      if (!isResizingRef.current) return;
      const next = splitter.compute(startValueRef.current as T, lastDeltaRef.current);
      splitter.onChange(next);
    };

    if ((splitter.throttle ?? 'sync') === 'raf') {
      if (rafIdRef.current !== null) return;
      rafIdRef.current = requestAnimationFrame(tick);
    } else {
      tick();
    }
  });

  const finishDrag = useEffectEvent(() => {
    if (!isResizingRef.current) return;
    isResizingRef.current = false;
    setIsResizing(false);

    if (splitter && (splitter.lockBody ?? true)) {
      releaseBodyLock();
    }

    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }

    if (splitter?.onEnd) {
      splitter.onEnd();
    }
  });

  const abandonDrag = useEffectEvent(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (!isResizingRef.current) return;
    if (splitter && (splitter.lockBody ?? true)) {
      releaseBodyLock();
    }
    isResizingRef.current = false;
  });

  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => applyDragMove(e);
    const onMouseUp = () => finishDrag();

    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
    return () => {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      abandonDrag();
    };
  }, []);

  return { isResizing, handleMouseDown };
}
