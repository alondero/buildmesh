export function createKeyRepeatThrottle(intervalMs: number): () => boolean {
  // -Infinity sentinel: a plain `0` would compute `now - 0 < intervalMs`
  // and silently drop the user's first press if `performance.now()` is
  // still below `intervalMs` at the moment they hit the key (the webview
  // is fresh and the clock hasn't accumulated enough yet). `-Infinity`
  // guarantees the leading call passes regardless of clock state. The
  // vitest fake-timer case (where Date/performance both start at 0)
  // happens to exercise the same edge in tests, which is why the suite
  // catches a regression to `0`.
  let lastFireMs = -Infinity;
  return () => {
    const now = performance.now();
    if (now - lastFireMs < intervalMs) return false;
    lastFireMs = now;
    return true;
  };
}