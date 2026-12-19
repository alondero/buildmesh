
import { useEffect, useRef, useState } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { Modal, ModalCloseButton } from '../shared/Modal';
import { SafeLink } from '../shared/SafeLink';
import { writeTextToClipboard } from '../../lib/clipboard';
import { getAppIdentifier, getDiagnosticPaths } from '../../lib/tauri/app';
import { useUIStore } from '../../stores/uiStore';
import {
  SECURITY_ADVISORY_URL,
  TROUBLESHOOTING_URL,
  USER_GUIDE_URL,
  buildBugReportUrl,
  buildDiagnosticSummary,
  describeOsRuntime,
  type DiagnosticMissingField,
  type HelpSupportFocus,
} from '../../lib/helpSupport';

interface HelpSupportModalProps {
  open: boolean;
  onClose: () => void;
  focus?: HelpSupportFocus;
}

type SummaryState =
  | { status: 'loading' }
  | { status: 'ready'; summary: string; missing: DiagnosticMissingField[] };

type CopyStatus = 'idle' | 'copied' | 'failed';

function safeRead<T>(read: () => Promise<T>): Promise<T> {
  return Promise.resolve().then(read);
}

function currentRuntime(): string {
  if (typeof navigator === 'undefined') return 'Unknown OS · WebView';
  return describeOsRuntime(navigator.userAgent, navigator.platform ?? '');
}

export function HelpSupportModal({ open, onClose, focus = 'general' }: HelpSupportModalProps) {
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const reportSectionRef = useRef<HTMLElement>(null);
  const [summaryState, setSummaryState] = useState<SummaryState>({ status: 'loading' });
  const [copyStatus, setCopyStatus] = useState<CopyStatus>('idle');

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setSummaryState({ status: 'loading' });
    setCopyStatus('idle');
    const runtime = currentRuntime();
    void Promise.allSettled([
      safeRead(getVersion),
      safeRead(getAppIdentifier),
      safeRead(getDiagnosticPaths),
    ])
      .then(([version, profile, paths]) => {
        if (cancelled) return;
        const built = buildDiagnosticSummary({
          version: version.status === 'fulfilled' ? version.value : null,
          profile: profile.status === 'fulfilled' ? profile.value : null,
          paths: paths.status === 'fulfilled' ? paths.value : null,
          runtime,
        });
        setSummaryState({ status: 'ready', summary: built.summary, missing: built.missing });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        console.warn('[HelpSupport] could not build diagnostic summary:', error);
        const fallback = buildDiagnosticSummary({
          version: null,
          profile: null,
          paths: null,
          runtime,
        });
        setSummaryState({ status: 'ready', summary: fallback.summary, missing: fallback.missing });
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  if (!open) return null;

  const summary = summaryState.status === 'ready' ? summaryState.summary : null;
  const reportUrl = summary === null ? '' : buildBugReportUrl(summary);

  const handleCopy = async () => {
    if (summary === null) return;
    setCopyStatus('idle');
    const copied = await writeTextToClipboard(summary);
    setCopyStatus(copied ? 'copied' : 'failed');
  };

  const openShortcuts = () => {
    onClose();
    useUIStore.getState().openCheatsheet();
  };

  return (
    <Modal
      onClose={onClose}
      labelledBy="help-support-title"
      maxWidth="max-w-2xl"
      className="p-0 max-h-[85vh] flex flex-col overflow-hidden"
      defaultFocusRef={focus === 'report' ? reportSectionRef : closeBtnRef}
    >
      <div className="flex shrink-0 items-start justify-between gap-4 border-b border-border-subtle px-5 pb-3 pt-5">
        <div className="min-w-0">
          <h2 id="help-support-title" className="text-xl font-semibold text-text-primary">
            Help &amp; Support
          </h2>
          <p className="mt-1 text-meta text-text-muted">
            Find the right guide, check common problems, or prepare a bug report for GitHub.
          </p>
        </div>
        <ModalCloseButton onClose={onClose} label="Close" ref={closeBtnRef} className="min-h-6 min-w-6" />
      </div>

      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
        <section aria-labelledby="help-support-guides-heading" data-testid="help-support-guides" className="space-y-2">
          <h3 id="help-support-guides-heading" className="text-lg font-medium text-text-secondary">
            Guides
          </h3>
          <div className="flex flex-col gap-1">
            <SafeLink
              url={USER_GUIDE_URL}
              external
              title="Open the Buildmesh user guide"
              className="flex items-start gap-2 rounded-md px-3 py-2 text-text-primary transition-colors hover:bg-bg-card-hover focus-visible:outline-2 focus-visible:outline-accent-cyan"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-meta font-medium">User guide</span>
                <span className="block text-micro text-text-muted">
                  Set up meshes, agents, worktrees and settings.
                </span>
              </span>
            </SafeLink>
            <SafeLink
              url={TROUBLESHOOTING_URL}
              external
              title="Open the Buildmesh troubleshooting guide"
              className="flex items-start gap-2 rounded-md px-3 py-2 text-text-primary transition-colors hover:bg-bg-card-hover focus-visible:outline-2 focus-visible:outline-accent-cyan"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-meta font-medium">Troubleshooting</span>
                <span className="block text-micro text-text-muted">
                  Fix common setup, runtime and connection problems.
                </span>
              </span>
            </SafeLink>
            <button
              type="button"
              onClick={openShortcuts}
              data-testid="help-support-shortcuts"
              aria-haspopup="dialog"
              className="flex items-start gap-2 rounded-md px-3 py-2 text-left text-text-primary transition-colors hover:bg-bg-card-hover focus-visible:outline-2 focus-visible:outline-accent-cyan"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-meta font-medium">Keyboard shortcuts</span>
                <span className="block text-micro text-text-muted">
                  Open the keyboard shortcut cheatsheet.
                </span>
              </span>
            </button>
          </div>
        </section>

        <section aria-labelledby="help-support-diagnostics-heading" data-testid="help-support-diagnostics" className="space-y-2">
          <h3 id="help-support-diagnostics-heading" className="text-lg font-medium text-text-secondary">
            Diagnostic summary
          </h3>
          <p className="text-meta text-text-muted">
            Shown exactly as copied and as attached to a bug report. It contains app version,
            profile, OS/runtime and diagnostic file locations — never keys, tokens, prompts,
            repository contents or terminal output.
          </p>
          {summaryState.status === 'loading' && (
            <p
              data-testid="help-support-summary-loading"
              role="status"
              className="text-meta text-text-muted"
            >
              Reading diagnostic locations…
            </p>
          )}
          {summaryState.status === 'ready' && (
            <>
              <pre
                data-testid="help-support-summary"
                tabIndex={0}
                aria-label="Diagnostic summary preview"
                className="select-text whitespace-pre-wrap break-words rounded-md border border-border-subtle bg-bg-base p-3 font-mono text-micro text-text-primary"
              >
                {summaryState.summary}
              </pre>
              {summaryState.missing.length > 0 && (
                <p
                  data-testid="help-support-summary-note"
                  role="status"
                  className="text-micro text-status-warning"
                >
                  Some diagnostic details could not be read. The summary still works, and every
                  guide link above remains available.
                </p>
              )}
            </>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={summaryState.status !== 'ready'}
              onClick={() => void handleCopy()}
              className="rounded-md border border-border-default bg-bg-card px-3 py-2 text-meta font-medium text-text-primary transition-colors hover:bg-bg-card-hover disabled:cursor-default disabled:bg-bg-card-hover disabled:text-text-muted"
            >
              Copy diagnostic summary
            </button>
            {copyStatus === 'copied' && (
              <span
                data-testid="help-support-copy-status"
                role="status"
                className="text-micro text-status-success"
              >
                Copied diagnostic summary.
              </span>
            )}
            {copyStatus === 'failed' && (
              <span
                data-testid="help-support-copy-status"
                role="status"
                className="text-micro text-status-warning"
              >
                Couldn&apos;t copy automatically. Select the text above and copy it manually.
              </span>
            )}
          </div>
        </section>

        <section
          ref={reportSectionRef}
          tabIndex={focus === 'report' ? 0 : undefined}
          aria-labelledby="help-support-report-heading"
          data-testid="help-support-report"
          className="space-y-2 outline-none"
        >
          <h3 id="help-support-report-heading" className="text-lg font-medium text-text-secondary">
            Report a problem
          </h3>
          <p className="text-meta text-text-muted">
            Opens GitHub&apos;s bug report template in your browser with the diagnostic summary
            above. Review it on GitHub and submit the form yourself — Buildmesh never uploads
            diagnostics or submits a report for you.
          </p>
          {summaryState.status === 'loading' ? (
            <p className="text-meta text-text-muted">Preparing the bug report link…</p>
          ) : (
            <SafeLink
              url={reportUrl}
              external
              title="Open the GitHub bug report template with this summary"
              className="inline-flex items-center gap-1 rounded-md bg-accent-cyan/80 px-3 py-2 text-meta font-medium text-on-accent-cyan transition-colors hover:bg-accent-cyan active:bg-accent-blue"
            >
              Open bug report in browser
            </SafeLink>
          )}
          <div className="space-y-1 rounded-md border border-border-subtle bg-bg-base/50 p-3">
            <p className="text-meta font-medium text-text-primary">Security issue?</p>
            <p className="text-micro text-text-muted">
              Do not open a public issue. Report vulnerabilities privately through GitHub Security
              Advisories.
            </p>
            <SafeLink
              url={SECURITY_ADVISORY_URL}
              external
              title="Report a security vulnerability privately"
              className="inline-flex min-h-6 items-center gap-1 py-1 text-meta text-accent-cyan hover:underline"
            >
              Report a security vulnerability privately
            </SafeLink>
          </div>
        </section>
      </div>
    </Modal>
  );
}
