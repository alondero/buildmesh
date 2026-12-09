import { useLayoutEffect, useRef } from 'react';

interface StackEntry {
  id: number;
  call: (event: KeyboardEvent) => void;
}

const stack: StackEntry[] = [];
let nextId = 1;
let dispatcherInstalled = false;

function ensureDispatcher(): void {
  if (dispatcherInstalled) return;
  if (typeof document === 'undefined') return;
  dispatcherInstalled = true;
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (event.isComposing) return;
    const entry = stack[stack.length - 1];
    if (entry === undefined) return;
    event.preventDefault();
    entry.call(event);
  });
}

export function useEscapeKey(
  handler: (event: KeyboardEvent) => void,
  enabled: boolean = true,
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useLayoutEffect(() => {
    if (!enabled) return;
    ensureDispatcher();
    const id = nextId++;
    stack.push({ id, call: (event) => handlerRef.current(event) });
    return () => {
      const idx = stack.findIndex((entry) => entry.id === id);
      if (idx >= 0) stack.splice(idx, 1);
    };
  }, [enabled]);
}

export function _resetEscapeKeyStackForTests(): void {
  stack.length = 0;
}
