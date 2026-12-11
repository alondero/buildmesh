import { getCurrentWindow } from '@tauri-apps/api/window';

export function watchWindowFocus(onChange: (focused: boolean) => void): () => void {
  let disposed = false;
  let unlisten: (() => void) | null = null;
  // A focus event carries a LATER state than the initial query, so once one
  // has been seen the query's answer is stale and must not overwrite it.
  let sawEvent = false;

  const setup = async () => {
    let win: ReturnType<typeof getCurrentWindow>;
    try {
      win = getCurrentWindow();
    } catch (e) {
      console.warn('Failed to reach the window for focus tracking:', e);
      return;
    }

    // The initial query and the subscription are independent of each other. A
    // window whose focus query fails can still report a focus change later,
    // and a consumer that needs the transition (the animation gate) must not
    // be switched off for the rest of the session because one query failed.
    // The consumer keeps its own default until it hears otherwise: the caption
    // strip stays lit, the animations keep running.
    //
    // The query runs inside its own async function so a SYNCHRONOUS throw
    // from it is caught here too, instead of escaping as an unhandled
    // rejection the way a bare `win.isFocused()` would.
    void (async () => {
      try {
        const initial = await win.isFocused();
        if (!disposed && !sawEvent) onChange(initial);
      } catch (e) {
        console.warn('Failed to query the window focus state:', e);
      }
    })();

    try {
      const stop = await win.onFocusChanged(({ payload }) => {
        sawEvent = true;
        // A late event after teardown must be a no-op; the handler outlives
        // this scope, so it re-checks `disposed`.
        if (!disposed) onChange(payload);
      });
      // Subscribing is awaited too, so teardown can land between the call and
      // its resolution — by which point the cleanup has already run with
      // nothing to tear down. Without this the listener would outlive the
      // consumer; React 19 StrictMode's mount → cleanup → mount makes that
      // interleaving routine rather than exotic.
      if (disposed) {
        stop();
        return;
      }
      unlisten = stop;
    } catch (e) {
      console.warn('Failed to subscribe to window focus changes:', e);
    }
  };

  void setup();

  return () => {
    disposed = true;
    if (unlisten) unlisten();
  };
}
