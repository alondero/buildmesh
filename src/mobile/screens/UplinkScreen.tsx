import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { findUplinkFiles, getNodeUplink, getUplinkCommands, isAuthError, sendNodeKeys, sendUplinkPrompt, type AgentNode } from '../api';
import { useCommandMenu } from '../../hooks/useCommandMenu';
import { useFileMentions } from '../../hooks/useFileMentions';
import { useNodeUplink } from '../../hooks/useNodeUplink';
import { useUplinkPanel } from '../../hooks/useUplinkPanel';
import { useUplinkSend } from '../../hooks/useUplinkSend';
import { formatError } from '../../lib/errorUtils';
import { unavailableCopy } from '../../lib/nodeGlance';
import { getNodeStatusConfig, nodeInputRequest } from '../../lib/status';
import { formatElapsed } from '../../lib/time';
import { ORIGIN_LABEL, PENDING_LABEL, commandMentionAt, diffLineKind, pendingNote, rowKeys, stepLine, syncNotice, unsettledPrompts, withAnswer, workSummary } from '../../lib/uplink';
import { readUplinkComposer, useUplinkComposer, useUplinkStore } from '../../stores/uplinkStore';
import type { UplinkEntry } from '../../types/generated/UplinkEntry';
import type { UplinkStep } from '../../types/generated/UplinkStep';
import { StatusGlyph } from '../components/StatusGlyph';
import { processHasEnded } from '../nodeControls';
import { statusColor } from '../statusColors';
import { AppBar } from '../ui';
import { useLiveNode } from '../useLiveNode';

const TerminalScreen = lazy(() => import('./TerminalScreen'));
const MARKDOWN = [remarkGfm];

function Step({ step, doing }: { step: UplinkStep; doing: boolean }) {
  const line = stepLine(step, doing);
  if (step.diff === null && step.detail === null) return <li className="uplink-step">{line}</li>;
  return <li><details>
    <summary className="uplink-step">{line}</summary>
    {step.diff !== null && <pre className="uplink-diff">{step.diff.split('\n').map((text, index) =>
      <span key={index} className={diffLineKind(text)}>{text || ' '}</span>)}</pre>}
    {step.detail !== null && <pre className="uplink-detail">{step.detail}</pre>}
  </details></li>;
}

const Entry = memo(function Entry({ entry, live }: { entry: UplinkEntry; live: boolean }) {
  if (entry.type === 'prompt') return <div className="uplink-prompt"><span className="visually-hidden">You: </span>{entry.text}</div>;
  if (entry.type === 'reply') return <div className="uplink-reply">
    <ReactMarkdown remarkPlugins={MARKDOWN} components={{
      a: ({ href, children }) => /^https?:/i.test(href ?? '') ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : <span>{children}</span>,
      img: ({ alt }) => <span>{alt}</span>,
    }}>{entry.text}</ReactMarkdown>
  </div>;
  const latest = entry.steps[entry.steps.length - 1];
  return <details className="uplink-work">
    <summary>{live && latest ? stepLine(latest, true) : workSummary(entry.steps)}</summary>
    <ol>{entry.steps.map((step, index) => <Step key={index} step={step} doing={live && index === entry.steps.length - 1} />)}</ol>
  </details>;
});

function Working({ sinceMs, aheadMs, onStop }: { sinceMs: number | null; aheadMs: number; onStop: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const clock = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(clock);
  }, []);
  return <div className="uplink-working">
    <span role="status">Working</span>
    {sinceMs !== null && <span>{formatElapsed(Math.max(0, now + aheadMs - sinceMs))}</span>}
    <button type="button" className="btn-ghost" onClick={onStop} aria-label="Stop: sends Esc to the agent">Stop</button>
  </div>;
}

interface UplinkScreenProps {
  node: AgentNode;
  draft?: string;
  onDraftTaken: () => void;
  onBack: () => void;
  onTerminal: (node: AgentNode) => void;
  onDetails: (node: AgentNode) => void;
  onAuthFailed: () => void;
}

export default function UplinkScreen({ node: initial, draft: started, onDraftTaken, onBack, onTerminal, onDetails, onAuthFailed }: UplinkScreenProps) {
  const { node } = useLiveNode(initial, onAuthFailed);
  const moment = `${node.status}:${node.lifecycle?.kind ?? ''}:${node.lifecycle?.timestamp ?? ''}:${node.cli_session_id ?? ''}`;
  const { uplink, error, loadEarlier, loadingEarlier, refresh } = useNodeUplink(node.id, true, moment, getNodeUplink);
  const { draft, sending, error: sendError, pending } = useUplinkComposer(node.id);
  const update = useUplinkStore(s => s.updateComposer);
  const [caret, setCaret] = useState(0);
  const [focused, setFocused] = useState(false);
  const [answerError, setAnswerError] = useState('');
  const [answered, setAnswered] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLElement>(null);
  const atBottom = useRef(true);
  const [behind, setBehind] = useState(false);

  const addToDraft = useCallback((text: string) => {
    const next = withAnswer(readUplinkComposer(initial.id).draft, text, nodeInputRequest(node)?.choices ?? []);
    update(initial.id, { draft: next, key: null, error: '' });
    return next;
  }, [initial.id, node, update]);
  useEffect(() => {
    if (!started) return;
    addToDraft(started);
    onDraftTaken();
  }, [started, addToDraft, onDraftTaken]);
  const reportError = useCallback((cause: unknown) => { if (isAuthError(cause)) onAuthFailed(); }, [onAuthFailed]);
  useEffect(() => { if (error !== null) reportError(error); }, [error, reportError]);

  const entries = uplink?.entries ?? [];
  const meta = uplink?.meta;
  const working = node.status === 'running';
  const waiting = unsettledPrompts(pending, entries, working, Date.now());
  useEffect(() => { if (waiting.length === 0 && pending.length > 0) update(node.id, { pending: [] }); });

  const toLatest = useCallback(() => {
    atBottom.current = true;
    setBehind(false);
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, []);
  const firstKey = entries[0]?.key;
  const held = useRef<{ firstKey: string | undefined; height: number }>({ firstKey: undefined, height: 0 });
  useLayoutEffect(() => {
    const scroller = log.current;
    if (!scroller) return;
    if (atBottom.current) scroller.scrollTop = scroller.scrollHeight;
    else if (held.current.firstKey !== firstKey) scroller.scrollTop += scroller.scrollHeight - held.current.height;
    held.current = { firstKey, height: scroller.scrollHeight };
  }, [uplink, firstKey, waiting.length]);

  const onSent = useCallback(() => { toLatest(); refresh(); }, [toLatest, refresh]);
  const send = useUplinkSend(node.id, entries, sendUplinkPrompt, onSent, reportError);
  const { files, pick } = useFileMentions(node.id, draft, caret, focused && !sending, findUplinkFiles);
  const commands = useCommandMenu(node.id, draft, caret, focused && !sending, entries, getUplinkCommands);
  const panel = useUplinkPanel(node.id, entries, uplink !== null);
  const hidePanel = useUplinkStore(s => s.hidePanel);
  const panelOpen = panel !== undefined;
  useEffect(() => { if (panelOpen) input.current?.blur(); }, [panelOpen]);
  const edit = (text: string, at: number) => {
    update(node.id, { draft: text, key: null, error: '' });
    setCaret(at);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(at, at); });
  };
  const choose = (file: string) => {
    const next = pick(file);
    if (next) edit(next.text, next.caret);
  };
  const press = async (keys: string, requestKey: string | null = null) => {
    if (requestKey) setAnswered(requestKey);
    setAnswerError('');
    try {
      await sendNodeKeys(node.id, keys);
      refresh();
    } catch (cause) {
      reportError(cause);
      setAnswered(null);
      setAnswerError(formatError(cause));
    }
  };

  const openInTerminal = () => {
    const next = commands.openInTerminal();
    if (!next) return;
    update(node.id, { draft: next.text, key: null, error: '' });
    setCaret(next.caret);
    void press(next.keys);
  };
  const startCommand = () => {
    if (commandMentionAt(draft, caret)) { input.current?.focus(); return; }
    const at = Math.min(draft.trim() ? input.current?.selectionStart ?? draft.length : 0, draft.length);
    const lead = at > 0 && !/\s$/.test(draft.slice(0, at)) ? ' ' : '';
    const text = draft.trim() ? draft : '';
    edit(`${text.slice(0, at)}${lead}/${text.slice(at)}`, at + lead.length + 1);
  };

  const [readAt, setReadAt] = useState(() => Date.now());
  useEffect(() => { setReadAt(Date.now()); }, [meta?.observed_at_ms]);
  const status = getNodeStatusConfig(node);
  const request = nodeInputRequest(node);
  const notice = meta ? syncNotice(meta.sync) : null;
  const ended = processHasEnded(node);
  const keys = rowKeys(entries);
  const note = pendingNote(waiting);
  const requestKey = request?.key ?? null;
  useEffect(() => { if (!requestKey) setAnswered(null); }, [requestKey]);
  const openTerminal = () => onTerminal(node);

  return <div className="screen uplink">
    <AppBar title={node.name} onBack={onBack} subtitle={
      <span className="status-label" style={{ color: statusColor(node.status).text }}>
        <StatusGlyph shape={status.glyph} color={statusColor(node.status).graphic} size={14} /> {status.label}
      </span>}>
      <button type="button" className="uplink-nav" onClick={() => onDetails(node)}>Details</button>
      <button type="button" className="uplink-nav" onClick={openTerminal}>Terminal</button>
    </AppBar>
    {notice && <div role="status" className="uplink-notice"><span>{notice}</span>
      <button type="button" className="btn-ghost" onClick={openTerminal}>Switch to Terminal</button></div>}
    <main ref={log} className="uplink-log" aria-label={`Conversation with ${node.name}`} tabIndex={0}
      onScroll={event => {
        const el = event.currentTarget;
        atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
        setBehind(!atBottom.current);
      }}>
      <h1 className="visually-hidden">{node.name}</h1>
      {loadEarlier && <button type="button" className="btn-ghost" disabled={loadingEarlier} onClick={loadEarlier}>{loadingEarlier ? 'Loading…' : 'Load earlier'}</button>}
      {!meta && error === null && <p className="field-hint">Opening…</p>}
      {meta && entries.length === 0 && waiting.length === 0 && <p className="field-hint">
        {meta.unavailable ? unavailableCopy(meta.unavailable) : 'Nothing has been said yet.'}</p>}
      {entries.map((entry, index) => <Entry key={keys[index]} entry={entry} live={working && index === entries.length - 1} />)}
      {waiting.map(prompt => <div key={prompt.key} className="uplink-pending">
        <div className="uplink-prompt"><span className="visually-hidden">You: </span>{prompt.text}</div>
        <small>{PENDING_LABEL[prompt.state]}</small>
      </div>)}
      {working && <Working sinceMs={meta?.status_since_ms ?? null} aheadMs={meta ? meta.observed_at_ms - readAt : 0} onStop={() => void press('\x1b')} />}
    </main>
    {behind && <button type="button" className="uplink-latest" onClick={toLatest}>Latest</button>}
    {panel && <section className="uplink-terminal" aria-label="Terminal">
      <div className="uplink-terminal-bar"><h2>Terminal</h2><span>{panel.command}</span>
        <button type="button" className="btn-ghost" aria-label="Close the terminal panel" onClick={() => hidePanel(node.id)}>Close</button></div>
      <Suspense fallback={<p className="field-hint">Opening…</p>}>
        <TerminalScreen embedded node={node} onBack={() => hidePanel(node.id)} onAuthFailed={onAuthFailed} />
      </Suspense>
    </section>}
    <footer className="uplink-foot">
      {error !== null && <p role="alert" className="inline-error">Could not read this conversation: {formatError(error)}</p>}
      {request && <section className="agent-request" aria-label="Agent request">
        <h2>{request.mode === 'permission' ? 'Needs permission' : request.mode === 'question' ? 'Has a question' : 'Waiting for you'}</h2>
        {request.message && <p>{request.message}</p>}
        {request.choices.length > 0 && <div className="request-choices" role="group" aria-label="Suggested answers">
          {request.choices.map(choice => <button key={choice} type="button" className="request-choice" onClick={() => { const next = addToDraft(choice); edit(next, next.length); }}>{choice}</button>)}
        </div>}
        {answerError && <p role="alert" className="inline-error">{answerError}</p>}
        <div className="uplink-answers">
          {request.mode === 'permission' && <>
            <button type="button" className="uplink-allow" disabled={answered === request.key} onClick={() => void press('y\r', request.key)}>Allow</button>
            <button type="button" className="uplink-deny" disabled={answered === request.key} onClick={() => void press('n\r', request.key)}>Deny</button>
          </>}
          <button type="button" className="btn-ghost" onClick={openTerminal}>Answer in Terminal</button>
        </div>
      </section>}
      {meta?.read_only
        ? <div className="uplink-readonly"><p>{meta.read_only}</p><button type="button" className="btn-ghost" onClick={openTerminal}>Terminal</button></div>
        : ended
          ? <div className="uplink-readonly"><p>This agent has stopped.</p><button type="button" className="btn-ghost" onClick={() => onDetails(node)}>Details</button></div>
          : <form onSubmit={event => { event.preventDefault(); void send(); }}>
              {files.length > 0 && <ul className="uplink-files" aria-label="Files">
                {files.slice(0, 6).map(file => <li key={file}><button type="button" onPointerDown={event => event.preventDefault()} onClick={() => choose(file)}>{file}</button></li>)}
              </ul>}
              {files.length === 0 && commands.open && <ul className="uplink-files" aria-label="Commands and skills">
                {commands.reading && <li className="uplink-origin" role="status">Asking the agent for its commands…</li>}
                {commands.matches.map((command, index) => <li key={command.insert}>
                  {commands.grouped && command.origin !== commands.matches[index - 1]?.origin && <div className="uplink-origin">{ORIGIN_LABEL[command.origin]}</div>}
                  <button type="button" onPointerDown={event => event.preventDefault()} onClick={() => {
                    const next = commands.pick(command);
                    if (next) edit(next.text, next.caret);
                  }}><strong>{command.insert}</strong>{command.arguments && <span> {command.arguments}</span>}
                    {command.description && <small>{command.description}</small>}</button>
                </li>)}
                {commands.offersTerminal && <li><button type="button" onPointerDown={event => event.preventDefault()} onClick={openInTerminal}>
                  <strong>All commands</strong><small>Opens the agent’s own menu in its terminal</small></button></li>}
              </ul>}
              {answerError && !request && <p role="alert" className="inline-error">{answerError}</p>}
              {sendError && <p role="alert" className="inline-error">{sendError}</p>}
              {!sendError && commands.hint && <p className="field-hint">{commands.hint}</p>}
              {!sendError && !commands.hint && note && <p role="status" className="field-hint">{note}</p>}
              <div className="reply-row">
                <button type="button" className="btn-ghost uplink-slash" aria-label="Commands and skills" disabled={sending}
                  onPointerDown={event => event.preventDefault()} onClick={startCommand}>/</button>
                <textarea ref={input} className="field" rows={Math.min(5, Math.max(1, draft.split('\n').length))} value={draft} readOnly={sending}
                  aria-label={`Message ${node.name}`} placeholder="Message. @ for files."
                  onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
                  onChange={event => { update(node.id, { draft: event.target.value, key: null }); setCaret(event.target.selectionStart); }}
                  onSelect={event => setCaret(event.currentTarget.selectionStart)} />
                <button className="btn-primary" disabled={sending || !draft.trim()}>{sending ? 'Sending…' : 'Send'}</button>
              </div>
            </form>}
    </footer>
  </div>;
}
