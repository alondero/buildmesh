import { useState } from 'react';
import { formatError } from '../../lib/errorUtils';
import type { NodeInputRequest } from '../../lib/status';

const BUTTON = 'min-h-6 rounded-md border px-2 text-meta font-medium disabled:opacity-60';
const NEUTRAL = `${BUTTON} border-border-default bg-bg-card text-text-primary hover:bg-bg-card-hover`;

interface UplinkRequestProps {
  request: NodeInputRequest;
  finished: boolean;
  onPermission: (allow: boolean) => Promise<void>;
  onDraft: (answer: string) => void;
  onFinish: () => Promise<void>;
  onTerminal: () => void;
}

const TITLE = { permission: 'Needs permission', question: 'Has a question', unknown: 'Waiting for you' } as const;

export function UplinkRequest({ request, finished, onPermission, onDraft, onFinish, onTerminal }: UplinkRequestProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = (act: () => Promise<void>) => {
    setBusy(true);
    setError('');
    void act().catch(cause => {
      setError(formatError(cause));
      setBusy(false);
    });
  };
  return <section role="status" aria-label={TITLE[request.mode]}
    className="shrink-0 rounded-lg border border-accent-amber/30 bg-accent-amber/10 px-3 py-2">
    <h3 className="text-meta font-semibold text-status-warning-strong">{finished ? 'Finished its turn' : TITLE[request.mode]}</h3>
    {request.message && <p className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-label text-text-primary">{request.message}</p>}
    {error && <p role="alert" className="mt-1 text-micro text-status-error">{error}</p>}
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      {request.mode === 'permission' && <>
        <button type="button" disabled={busy} onClick={() => run(() => onPermission(true))}
          className={`${BUTTON} border-accent-green/50 bg-bg-card text-accent-green hover:bg-accent-green/10`}>Allow</button>
        <button type="button" disabled={busy} onClick={() => run(() => onPermission(false))}
          className={`${BUTTON} border-status-error/50 bg-bg-card text-status-error hover:bg-status-error-bg`}>Deny</button>
      </>}
      {request.choices.map(choice => <button key={choice} type="button" title="Puts this answer in the message box"
        onClick={() => onDraft(choice)} className={NEUTRAL}>{choice}</button>)}
      {finished && <button type="button" disabled={busy} onClick={() => run(onFinish)} className={NEUTRAL}>Mark as seen</button>}
      {!finished && <button type="button" onClick={onTerminal}
        className="min-h-6 rounded-md px-2 text-meta text-text-secondary hover:bg-bg-card-hover hover:text-text-primary">Answer in Terminal</button>}
    </div>
  </section>;
}
