import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNodeUplink } from '../../hooks/useNodeUplink';
import { useUplinkPanel } from '../../hooks/useUplinkPanel';
import { formatError } from '../../lib/errorUtils';
import { focusNode } from '../../lib/navigation';
import { getNodeWorkingPath } from '../../lib/paths';
import { unavailableCopy } from '../../lib/nodeGlance';
import { nodeInputRequest } from '../../lib/status';
import { formatElapsed } from '../../lib/time';
import { clearAttentionNode, writeToAgent } from '../../lib/tauri/agent';
import { getNodeUplink } from '../../lib/tauri/agentNode';
import { PENDING_LABEL, rowKeys, syncNotice, unsettledPrompts } from '../../lib/uplink';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useNodeActivityStore } from '../../stores/nodeActivityStore';
import { useUIStore } from '../../stores/uiStore';
import { useUplinkComposer, useUplinkStore } from '../../stores/uplinkStore';
import type { AgentNode } from '../../types/generated/AgentNode';
import type { UplinkEntry } from '../../types/generated/UplinkEntry';
import { UplinkComposer, type UplinkComposerHandle } from './UplinkComposer';
import { UplinkHandover } from './UplinkHandover';
import { UplinkRequest } from './UplinkRequest';
import { UPLINK_ACTION } from './uplinkStyles';
import { UplinkWork } from './UplinkWork';

const ChatMarkdown = lazy(() => import('../Mesh/chat/ChatMarkdown'));
const INTERRUPT = '\x1b';
const PROMPT_BUBBLE = 'ml-auto w-max max-w-full whitespace-pre-wrap break-words rounded-lg bg-bg-card-hover px-3 py-1.5 text-label text-text-primary [overflow-wrap:anywhere]';

const Reply = memo(function Reply({ text, node }: { text: string; node: { id: number; meshId: number; path: string } }) {
  return <div className="min-w-0 break-words">
    <Suspense fallback={<div className="whitespace-pre-wrap text-label text-text-primary">{text}</div>}>
      <ChatMarkdown text={text} meshId={node.meshId} nodeId={node.id} basePath={node.path} />
    </Suspense>
  </div>;
});

const Entry = memo(function Entry({ entry, live, node }: {
  entry: UplinkEntry; live: boolean; node: { id: number; meshId: number; path: string };
}) {
  if (entry.type === 'prompt') return <div className={PROMPT_BUBBLE}><span className="sr-only">You: </span>{entry.text}</div>;
  if (entry.type === 'reply') return <Reply text={entry.text} node={node} />;
  return <UplinkWork steps={entry.steps} live={live} />;
});

function useClock(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

function Working({ node, sinceMs, aheadMs }: { node: AgentNode; sinceMs: number | null; aheadMs: number }) {
  const now = useClock(true);
  const writeToAgent = useAgentNodeStore(s => s.writeToAgent);
  return <div className="flex min-h-6 items-center gap-2 text-meta text-text-secondary">
    <span aria-hidden className="h-2 w-2 rounded-full bg-status-running motion-safe:animate-pulse" />
    <span role="status">Working</span>
    {sinceMs !== null && <span className="tabular-nums">{formatElapsed(Math.max(0, now + aheadMs - sinceMs))}</span>}
    <button type="button" title="Sends Esc to the agent" onClick={() => void writeToAgent(node.id, INTERRUPT)} className={UPLINK_ACTION}>Stop</button>
  </div>;
}

interface UplinkPaneProps {
  node: AgentNode;
  visible: boolean;
  takeFocus: boolean;
  focusRequest: number;
  onTerminal: () => void;
}

export default function UplinkPane({ node, visible, takeFocus, focusRequest, onTerminal }: UplinkPaneProps) {
  const moment = `${node.status}:${node.lifecycle?.kind ?? ''}:${node.lifecycle?.timestamp ?? ''}:${node.cli_session_id ?? ''}`;
  const { uplink, error, loadEarlier, loadingEarlier, refresh } = useNodeUplink(node.id, visible, moment, getNodeUplink);
  const semanticTurn = useAgentNodeStore(s => s.semanticTurns[node.id]);
  const dropping = useUIStore(s => s.dragTargetNodeId === node.id);
  const { pending } = useUplinkComposer(node.id);
  const updateComposer = useUplinkStore(s => s.updateComposer);
  const composer = useRef<UplinkComposerHandle>(null);
  const log = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [behind, setBehind] = useState(false);

  const working = node.status === 'running';
  const entries = useMemo(() => uplink?.entries ?? [], [uplink]);
  const keys = useMemo(() => rowKeys(entries), [entries]);
  const meta = uplink?.meta;
  const waiting = unsettledPrompts(pending, entries, working, Date.now());
  useEffect(() => {
    if (waiting.length === 0 && pending.length > 0) updateComposer(node.id, { pending: [] });
  });

  const panelOpen = useUplinkPanel(node.id, entries, uplink !== null) !== undefined;
  const panelWasOpen = useRef(false);
  useEffect(() => {
    const focused = document.activeElement;
    const free = !focused || focused === document.body || focused.closest('.xterm') !== null;
    if (panelWasOpen.current && !panelOpen && takeFocus && free) composer.current?.focus();
    panelWasOpen.current = panelOpen;
  }, [panelOpen, takeFocus]);

  const request = nodeInputRequest(node);
  const path = getNodeWorkingPath(node);
  const source = useMemo(() => ({ id: node.id, meshId: node.mesh_id, path }), [node.id, node.mesh_id, path]);

  useEffect(() => { if (takeFocus) composer.current?.focus(); }, [takeFocus]);
  useEffect(() => {
    if (focusRequest === 0) return;
    useNodeActivityStore.getState().consumeTerminalFocusRequest(node.id);
    composer.current?.focus();
  }, [focusRequest, node.id]);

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
  }, [entries, firstKey, waiting.length]);
  useEffect(() => {
    const scroller = log.current;
    const content = scroller?.firstElementChild;
    if (!scroller || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (atBottom.current) scroller.scrollTop = scroller.scrollHeight;
      held.current.height = scroller.scrollHeight;
    });
    observer.observe(content);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);

  const [readAt, setReadAt] = useState(() => Date.now());
  useEffect(() => { setReadAt(Date.now()); }, [meta?.observed_at_ms]);
  const notice = meta ? syncNotice(meta.sync) : null;
  const empty = entries.length === 0 && waiting.length === 0;

  return <section aria-label={`Uplink to ${node.name}`} data-node-id={node.id} data-testid="uplink-pane"
    className={`${panelOpen ? 'relative order-first flex-1' : 'absolute inset-0'} z-0 flex min-h-0 flex-col bg-bg-base`}>
    {notice && <div role="status" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-status-warning/30 bg-status-warning/15 px-3 py-1 text-meta text-text-primary">
      <span className="min-w-0 flex-1">{notice}</span>
      <button type="button" onClick={onTerminal} className="min-h-6 rounded-md border border-status-warning/40 bg-bg-card px-2 font-medium hover:bg-bg-card-hover">Switch to Terminal</button>
    </div>}
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={log} role="log" aria-label={`Conversation with ${node.name}`} aria-live="polite" tabIndex={0}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden px-4 py-3 focus-visible:outline-1 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-accent-cyan"
        onScroll={event => {
          const el = event.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          setBehind(!atBottom.current);
        }}>
        <div className="mx-auto mt-auto flex w-full max-w-[110ch] shrink-0 flex-col gap-3">
          {loadEarlier && <button type="button" onClick={loadEarlier} disabled={loadingEarlier} className={`${UPLINK_ACTION} mx-auto`}>
            {loadingEarlier ? 'Loading…' : 'Load earlier'}</button>}
          {empty && meta && <p className="py-4 text-meta text-text-secondary">{meta.unavailable
            ? unavailableCopy(meta.unavailable) : 'Nothing has been said yet.'} {working && meta.unavailable ? 'The terminal shows what the agent is doing.' : ''}</p>}
          {empty && !meta && !error && <p className="py-4 text-meta text-text-muted">Opening…</p>}
          {entries.map((entry, index) => <Entry key={keys[index]} entry={entry} live={working && index === entries.length - 1} node={source} />)}
          {waiting.map(prompt => <div key={prompt.key} className="flex flex-col items-end gap-0.5">
            <div className={`${PROMPT_BUBBLE} opacity-70`}><span className="sr-only">You: </span>{prompt.text}</div>
            <span className="text-micro text-text-muted">{PENDING_LABEL[prompt.state]}</span>
          </div>)}
          {working && <Working node={node} sinceMs={meta?.status_since_ms ?? null} aheadMs={meta ? meta.observed_at_ms - readAt : 0} />}
        </div>
      </div>
      {behind && <button type="button" onClick={toLatest}
        className="absolute bottom-2 left-1/2 min-h-6 -translate-x-1/2 rounded-pill border border-border-default bg-bg-overlay px-3 text-micro text-text-primary shadow-md hover:bg-bg-card-hover">Latest</button>}
    </div>
    <div className="shrink-0 px-4 pb-3">
      <div className="mx-auto flex w-full max-w-[110ch] flex-col gap-2">
        {error !== null && <p role="alert" className="text-micro text-status-error">Could not read this conversation: {formatError(error)}</p>}
        {request && <UplinkRequest key={request.key} request={request} finished={semanticTurn?.kind === 'turn_finished'}
          onPermission={async allow => {
            const { disposition } = await writeToAgent(node.id, allow ? 'y\r' : 'n\r');
            if (disposition !== 'accepted') throw new Error('Nothing was sent: the agent is not taking input.');
            refresh();
          }}
          onDraft={answer => composer.current?.answer(answer, request.choices)}
          onFinish={async () => { await clearAttentionNode(node.id); }} onTerminal={onTerminal} />}
        {meta?.read_only
          ? <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border-default px-3 py-2 text-meta text-text-secondary">
              <span className="min-w-0 flex-1">{meta.read_only}</span>
              <button type="button" onClick={onTerminal} className={UPLINK_ACTION}>Open Terminal</button>
            </div>
          : <UplinkComposer ref={composer} nodeId={node.id} nodeName={node.name} entries={entries} waiting={waiting}
              onSent={() => { toLatest(); refresh(); }}
              actions={<>
                <button type="button" onClick={() => focusNode(node.id, { probeTab: 'review' })} className={UPLINK_ACTION}>Changes</button>
                <UplinkHandover node={node} entries={entries} />
              </>} />}
      </div>
    </div>
    {dropping && <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center rounded-lg border-2 border-dashed border-accent-cyan bg-accent-cyan/10">
      <span className="rounded-md bg-bg-card px-3 py-1 text-meta text-text-primary">{meta?.read_only ? 'Drop to paste the file path into the terminal' : 'Drop to add the file path'}</span></div>}
  </section>;
}
