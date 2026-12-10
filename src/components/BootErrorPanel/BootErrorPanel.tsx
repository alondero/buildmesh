/**
 * `<BootErrorPanel>` — full-panel error UI shown when the boot sequence
 * in `App.init()` does not produce an authoritative workspace (issue #1250).
 *
 * Why this exists
 * ---------------
 * Before this panel existed, an init failure left the pulsing splash on
 * screen forever with no user-facing signal — the error went to
 * `console.error` and was otherwise discarded. A single failed loader
 * among `initAttentionListeners` / `refreshMeshes` / `fetchAgentNodes`
 * (e.g. corrupted DB) made the app look hung. Now the user gets an
 * honest error message with a Retry button.
 *
 * Issue #1524 widened the trigger: a loader that *absorbed* its IPC
 * failure and resolved used to reach this panel never, so the app showed
 * an empty workspace instead. The panel now renders the multi-line
 * `runBoot` verdict, one `Source: message` line per failed loader.
 *
 * Visual vocabulary matches the existing `<ErrorBoundary>` (the canonical
 * full-panel error UI in this codebase): centered `bg-bg-base` wrapper,
 * `bg-bg-surface border-status-error/50` card, ⚠ icon + headline,
 * secondary description, raw error in a copyable `<pre>`. The two
 * surfaces stay visually consistent so users learn one error language
 * for the whole app.
 *
 * Accessibility
 * -------------
 * `role="alert"` on the outer wrapper means screen readers announce the
 * failure without the user having to discover the missing UI. The
 * default aria-live="assertive" is the right tone for "boot failed,
 * retry now."
 *
 * The absolute log path (issue #1525)
 * -----------------------------------
 * This panel used to promise that details were written to "buildmesh.log" —
 * a bare filename in a sentence with no path, so a user reporting a boot
 * failure still had no way to find the file without already knowing where
 * Buildmesh keeps its data. It now asks the backend where the log actually
 * is (`get_diagnostic_paths`, resolved during the startup bootstrap that runs
 * before the database) and prints the absolute path. The path is fetched
 * rather than passed in because this panel is rendered for failures that
 * happen *after* boot, where the backend is alive and can answer; the
 * failures that happen before the backend is usable get a native error
 * surface instead, which shows the same resolved path.
 */
import { useEffect, useState } from 'react';
import { getDiagnosticPaths } from '../../lib/tauri';

interface Props {
  /**
   * Pre-formatted error text (`runBoot`'s newline-joined
   * `Source: message` lines). The `<pre>` below preserves the newlines.
   */
  error: string;
  /** Re-runs `App.init()`. Bound to the Retry button. */
  onRetry: () => void;
  /**
   * True while a retry is in flight — disables the Retry button so a
   * panicking backend cannot get hammered with overlapping IPC bursts.
   * Mirrors the busy gate on `AccountCard`'s in-flight remove.
   */
  busy?: boolean;
}

export function BootErrorPanel({ error, onRetry, busy = false }: Props) {
  const [logPath, setLogPath] = useState<string | null>(null);

  useEffect(() => {
    // The backend may itself be the thing that failed, in which case this
    // rejects. That is not worth a second error surface: the raw error is
    // already on screen and copyable, so the path line is simply omitted.
    let cancelled = false;
    getDiagnosticPaths()
      .then((paths) => {
        if (!cancelled) setLogPath(paths.main_log);
      })
      .catch(() => {
        if (!cancelled) setLogPath(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div
      role="alert"
      className="flex h-screen w-screen items-center justify-center bg-bg-base text-text-primary p-8"
    >
      <div className="max-w-2xl w-full bg-bg-surface border border-status-error/50 rounded-md p-6 space-y-4">
        <div className="flex items-center gap-2">
          <div className="text-status-error text-2xl" aria-hidden>
            ⚠
          </div>
          {/* "Couldn't initialize Buildmesh" — distinct from
              ErrorBoundary's "render error" headline so users (and
              logs) can tell a boot failure from a mid-session crash. */}
          <h1 className="text-xl font-semibold">Couldn&apos;t initialize Buildmesh</h1>
        </div>
        <div className="text-meta text-text-secondary">
          Buildmesh failed to load its initial state. The raw error is
          below — you can copy it for a bug report.
        </div>
        {/* The resolved absolute log path (issue #1525). `select-all` +
            `break-all` so a long `%APPDATA%` path can be copied and wraps
            rather than overflowing the card. */}
        {logPath && (
          <div className="text-meta text-text-secondary">
            Details have also been written to{' '}
            <code
              data-testid="boot-log-path"
              className="text-text-primary font-medium select-all break-all"
            >
              {logPath}
            </code>
          </div>
        )}
        {/* Raw error in a copyable <pre> block, same pattern as
            ErrorBoundary: a fixed-height scrollable surface so a long
            stack trace can't blow up the layout, and the user can
            copy/paste without opening devtools. */}
        <pre className="text-micro text-text-primary bg-bg-base border border-border-subtle rounded-md p-3 overflow-auto max-h-64">
          {error}
        </pre>
        <button
          type="button"
          onClick={onRetry}
          disabled={busy}
          className="px-4 py-2 text-on-accent-cyan bg-accent-cyan/80 hover:bg-accent-cyan active:bg-accent-blue disabled:bg-bg-card-hover disabled:text-text-muted rounded-md font-medium disabled:cursor-not-allowed"
        >
          Retry
        </button>
      </div>
    </div>
  );
}