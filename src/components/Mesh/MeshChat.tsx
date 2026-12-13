import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import { handoverToAgent } from '../../lib/tauri/agent';
import { getNodeGlance } from '../../lib/tauri/agentNode';
import { formatError } from '../../lib/errorUtils';
import { focusAgentNode } from '../../lib/focusAgentNode';
import { getNodeStatusConfig } from '../../lib/status';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useAllAgentNodes, useAgentNodeStore } from '../../stores/agentNodeStore';
import type { AgentNode } from '../../types/generated/AgentNode';
import { useMeshStore } from '../../stores/meshStore';
import { companionRunning, useCompanionStore } from '../../stores/companionStore';
import { loadRoom, postMessage, readComposer, reportPullRequest, updateComposer, useComposer, useMeshRooms, useRoom, type RoomMessage } from '../../stores/meshRoomStore';
import { lookupOpenPrForNode } from '../../hooks/useOpenPr';
import { isDocumentHidden, onNextDocumentVisible } from '../../lib/documentVisibility';
import { useUIStore } from '../../stores/uiStore';
import {
  buildMentionTargets, filterMentionTargets, findMentionTrigger, insertMention, prependMention,
  resolveMessageTargets, type MentionTarget,
} from './meshChatMentions';
import type { Mesh } from '../../types/generated/Mesh';

const CompanionResponse = lazy(() => import('../CommandOmnibar/CompanionResponse'));

const TRANSCRIPT_POLL_INTERVAL_MS = 8000;

function useRoomTranscripts(meshId: number) {
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const lastSeen = new Map<number, string>();
    async function reportTranscript(node: AgentNode) {
      if (node.status === 'archived') return;
      try {
        const glance = await getNodeGlance(node.id);
        const transcript = glance.transcript;
        if (!active || !transcript?.message_after_prompt || !transcript.last_message) return;
        const current = useAgentNodeStore.getState().nodesById[node.id];
        if (!current || current.mesh_id !== meshId || current.status === 'archived') return;
        if (lastSeen.get(node.id) === transcript.last_message) return;
        const messages = useMeshRooms.getState().rooms[meshId]?.messages ?? [];
        let latestText: string | undefined;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const message = messages[i];
          if (message.nodeId === node.id && message.id.startsWith('transcript/')) {
            latestText = message.text;
            break;
          }
        }
        if (latestText === transcript.last_message) {
          lastSeen.set(node.id, transcript.last_message);
          return;
        }
        const at = transcript.updated_at_ms ?? glance.observed_at_ms;
        lastSeen.set(node.id, transcript.last_message);
        postMessage(meshId, { id: `transcript/${node.id}/${at}`, at: glance.observed_at_ms, author: node.name,
          nodeId: node.id, kind: 'node', text: transcript.last_message });
      } catch { return; }
    }
    async function reportOpenPr(node: AgentNode) {
      if (node.status === 'archived') return;
      const pr = await lookupOpenPrForNode(node.id);
      if (!active || isDocumentHidden() || !pr) return;
      const current = useAgentNodeStore.getState().nodesById[node.id];
      if (!current || current.mesh_id !== meshId || current.status === 'archived') return;
      reportPullRequest(current, pr);
    }
    let resumeVisible: (() => void) | null = null;
    async function refresh() {
      const nodes = useAgentNodeStore.getState().getAgentNodes();
      if (active && !isDocumentHidden()) {
        for (const node of nodes) {
          if (node.mesh_id === meshId) void reportOpenPr(node);
        }
        for (const node of nodes) {
          if (!active || isDocumentHidden()) break;
          if (node.mesh_id !== meshId) continue;
          await reportTranscript(node);
        }
      }
      if (!active) return;
      if (isDocumentHidden()) {
        resumeVisible ??= onNextDocumentVisible(() => {
          resumeVisible = null;
          if (active) void refresh();
        });
      } else {
        timer = setTimeout(() => void refresh(), TRANSCRIPT_POLL_INTERVAL_MS);
      }
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); resumeVisible?.(); };
  }, [meshId]);
}

function Conversation({ mesh }: { mesh: Mesh }) {
  const nodes = useAllAgentNodes();
  const members = useMemo(() => nodes.filter(n => n.mesh_id === mesh.id), [mesh.id, nodes]);
  const nodeById = useMemo(() => new Map(nodes.map(n => [n.id, n])), [nodes]);
  const nodeNames = useMeshRooms(s => s.nodeNames);
  const displayAuthor = (m: RoomMessage): string => {
    if (m.nodeId === undefined) return m.author;
    return nodeById.get(m.nodeId)?.name ?? nodeNames[m.nodeId] ?? m.author;
  };
  const displayRecipient = (m: RoomMessage): string | undefined => {
    if (m.recipient === undefined) return undefined;
    if (m.recipientNodeId === undefined) return m.recipient;
    return nodeById.get(m.recipientNodeId)?.name ?? nodeNames[m.recipientNodeId] ?? m.recipient;
  };
  const mentionTargets = useMemo(() => buildMentionTargets(members), [members]);
  const room = useRoom(mesh.id);
  const task = useCompanionStore(s => s.task);
  const taskError = useCompanionStore(s => s.error);
  const starting = useCompanionStore(s => s.starting);
  const ownTask = task?.mesh_id === mesh.id ? task : null;
  useRoomTranscripts(mesh.id);
  const composer = useComposer(mesh.id);
  const { sending, error } = composer;
  const [draft, setDraftState] = useState(composer.draft);
  const draftRef = useRef(composer.draft);
  const update = (patch: Parameters<typeof updateComposer>[1]) => updateComposer(mesh.id, patch);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const wasSending = useRef(composer.sending);
  useEffect(() => {
    const completed = wasSending.current && !sending;
    wasSending.current = sending;
    if (!completed) return;
    const currentDraft = readComposer(mesh.id).draft;
    if (currentDraft === draftRef.current) return;
    draftRef.current = currentDraft;
    setDraftState(currentDraft);
    if (input.current) input.current.value = currentDraft;
  }, [sending, mesh.id]);
  const atBottom = useRef(true);
  const busy = starting || companionRunning(task);
  const [caret, setCaret] = useState(0);
  const [focused, setFocused] = useState(false);
  const [dismissedStart, setDismissedStart] = useState<number | null>(null);
  const [highlight, setHighlight] = useState(0);
  const mentionMenuId = useId();
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const optionId = (id: string) => `${mentionMenuId}-${id}`;
  const trigger = focused && !sending ? findMentionTrigger(draft, caret) : null;
  const triggerKey = trigger ? `${trigger.start}:${trigger.query}` : '';
  useEffect(() => { setHighlight(0); }, [triggerKey]);
  useEffect(() => {
    if (trigger === null && dismissedStart !== null) setDismissedStart(null);
    else if (trigger !== null && dismissedStart !== null && trigger.start !== dismissedStart) setDismissedStart(null);
  }, [trigger, dismissedStart]);
  const triggerQuery = trigger?.query ?? null;
  const matches = useMemo(() => (triggerQuery !== null ? filterMentionTargets(mentionTargets, triggerQuery) : []), [mentionTargets, triggerQuery]);
  const menuOpen = trigger !== null && trigger.start !== dismissedStart && matches.length > 0;
  const activeIndex = menuOpen ? Math.min(highlight, matches.length - 1) : -1;
  useEffect(() => {
    if (activeIndex >= 0) optionRefs.current[activeIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex]);
  const resolved = useMemo(() => resolveMessageTargets(draft, mentionTargets), [draft, mentionTargets]);
  const needsCompanion = resolved.recipients.some(r => r.kind === 'assistant');
  const canSend = !!resolved.body && !sending && (!needsCompanion || !busy);
  useEscapeKey(() => { if (trigger) setDismissedStart(trigger.start); }, menuOpen);
  useEffect(() => { loadRoom(mesh.id); }, [mesh.id]);
  useEffect(() => {
    if (atBottom.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [room.messages, ownTask?.revision]);

  function setDraft(next: string) {
    draftRef.current = next;
    setDraftState(next);
    update({ draft: next });
  }

  function replaceDraft(next: string) {
    if (input.current) input.current.value = next;
    setDraft(next);
  }

  function pickMention(item: MentionTarget) {
    if (!trigger) return;
    const next = insertMention(draft, trigger, item);
    replaceDraft(next.text);
    setCaret(next.caret);
    setDismissedStart(trigger.start);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(next.caret, next.caret);
    });
  }

  async function send() {
    const submitted = resolveMessageTargets(input.current?.value ?? draft, mentionTargets);
    const submittedNeedsCompanion = submitted.recipients.some(r => r.kind === 'assistant');
    if (!submitted.body || sending || (submittedNeedsCompanion && busy)) return;
    const body = submitted.body;
    const sentAt = Date.now();
    update({ sending: true, error: '' });
    atBottom.current = true;
    const failed: { target: MentionTarget; message: string }[] = [];
    try {
      for (const target of submitted.recipients) {
        try {
          if (target.kind === 'assistant') {
            const messages = useMeshRooms.getState().rooms[mesh.id]?.messages ?? room.messages;
            const context = messages.slice(-12).map(m => ({ author: displayAuthor(m), to: displayRecipient(m), text: m.text.slice(-400) }));
            const ok = await useCompanionStore.getState().execute(body, mesh.id, JSON.stringify(context));
            if (!ok) throw new Error(useCompanionStore.getState().error || 'Companion is working on another request.');
          } else {
            if (useAgentNodeStore.getState().nodesById[target.nodeId]?.mesh_id !== mesh.id) {
              throw new Error('The selected node is no longer in this mesh.');
            }
            const receipt = await handoverToAgent(target.nodeId, body, mesh.id);
            postMessage(mesh.id, { id: crypto.randomUUID(), at: sentAt, author: 'You', kind: 'user',
              recipient: target.name, recipientNodeId: target.kind === 'node' ? target.nodeId : undefined,
              receipt: receipt ?? undefined, text: body });
          }
        } catch (cause) {
          failed.push({ target, message: formatError(cause) });
        }
      }
      if (failed.length === 0) {
        replaceDraft('');
      } else if (failed.length === submitted.recipients.length) {
        update({ error: failed.length === 1 ? failed[0].message : failed.map(f => `${f.target.name}: ${f.message}`).join('; ') });
      } else {
        replaceDraft(`${failed.map(f => `@${f.target.name}`).join(' ')} ${body}`);
        update({ error: failed.map(f => `${f.target.name}: ${f.message}`).join('; ') });
      }
    } finally { update({ sending: false }); }
  }

  return <section aria-label="Mesh Chat" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
    <header className="shrink-0 border-b border-border-subtle px-5 py-3">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h2 className="min-w-0 truncate text-base font-semibold text-text-primary" title={mesh.name}>{mesh.name}</h2>
        <p className="text-micro text-text-secondary">{members.length} {members.length === 1 ? 'node' : 'nodes'}</p>
      </div>
    </header>
    <div ref={log} role="log" aria-label={`${mesh.name} messages`} aria-live="polite" className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden px-5 py-4"
      onScroll={e => { const el = e.currentTarget; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48; }}>
      <div className="mt-auto w-full shrink-0">
        {!room.messages.length && <p className="my-6 text-meta text-text-secondary">Start the conversation with Companion. New nodes will report here as they work.</p>}
        {room.messages.map((m, index) => {
          const date = new Date(m.at);
          const day = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
          const newDay = !index || date.toDateString() !== new Date(room.messages[index - 1].at).toDateString();
          const authorNode = m.nodeId !== undefined ? nodeById.get(m.nodeId) : undefined;
          const authorActive = authorNode !== undefined && authorNode.status !== 'archived';
          const authorGone = m.nodeId !== undefined && !authorActive;
          const authorName = displayAuthor(m);
          const recipientName = displayRecipient(m);
          return <div key={m.id}>
            {newDay && <div className="my-3 flex items-center gap-3 text-micro text-text-muted"><hr className="flex-1 border-border-subtle" />{day}<hr className="flex-1 border-border-subtle" /></div>}
            <article className="flex gap-3 py-2">
              <span aria-hidden className={`grid h-8 w-8 shrink-0 place-items-center rounded-lg text-micro font-semibold ${m.kind === 'assistant' ? 'bg-accent-violet/15 text-accent-violet-strong' : m.kind === 'user' ? 'bg-bg-card-hover text-text-primary' : authorGone ? 'bg-bg-card-hover text-text-muted' : 'bg-accent-cyan/10 text-accent-cyan'}`}>{m.kind === 'assistant' ? '✦' : authorName.slice(0, 2).toUpperCase()}</span>
              <div className="min-w-0 flex-1"><div className="flex flex-wrap items-baseline gap-x-2">
                {authorNode && authorActive
                  ? <button type="button" title={`Open ${authorName}`} className="min-w-[24px] break-all text-left text-meta font-semibold leading-6 text-text-primary hover:text-accent-cyan hover:underline focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent-cyan"
                    onClick={() => { focusAgentNode(authorNode.id); }}>{authorName}</button>
                  : <strong className={`break-all text-meta ${authorGone ? 'text-text-muted' : 'text-text-primary'}`}
                      title={authorGone ? 'This node is no longer active' : undefined}>{authorName}</strong>}
                {recipientName && <span className="break-all text-micro text-text-muted">to {recipientName}</span>}
                <time dateTime={date.toISOString()} className="text-micro text-text-muted">{date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
                {members.some(n => n.id === m.nodeId && n.provider !== 'terminal') && <button type="button" className="text-micro text-text-secondary hover:text-accent-cyan" aria-label={`Reply to ${authorName}`}
                  onClick={() => {
                    const replyNode = members.find(n => n.id === m.nodeId && n.provider !== 'terminal');
                    if (!replyNode) return;
                    const next = prependMention(input.current?.value ?? draft, { id: String(replyNode.id), name: replyNode.name }, mentionTargets);
                    replaceDraft(next);
                    setCaret(next.length);
                    setDismissedStart(null);
                    requestAnimationFrame(() => {
                      input.current?.focus();
                      input.current?.setSelectionRange(next.length, next.length);
                    });
                  }}>Reply</button>}
              </div><div className="whitespace-pre-wrap break-words text-meta text-text-secondary">{m.kind === 'assistant'
                ? <Suspense fallback={m.text}><CompanionResponse response={m.text} meshId={mesh.id} /></Suspense> : m.text}</div>{m.receipt && <p className="text-micro text-status-warning">{m.receipt}</p>}</div>
            </article>
          </div>;
        })}
      </div>
    </div>
    <div className="shrink-0 px-5 pb-4">
      <div className="w-full">
        {ownTask && taskError && <p role="alert" className="px-4 text-micro text-status-error">{taskError}</p>}
        {room.storageError && <p role="alert" className="px-4 text-micro text-status-warning">{room.storageError}</p>}
        {companionRunning(ownTask) && <div className="flex flex-wrap items-center gap-3 px-5 py-2 text-micro text-accent-violet-strong">
          <span role="status">{ownTask?.steps.slice(-1)[0] || 'Companion is working…'}</span>
          {ownTask?.confirmation && <button type="button" onClick={() => void useCompanionStore.getState().respond(true)}>Confirm action</button>}
          <button type="button" onClick={() => void useCompanionStore.getState().cancel()}>Cancel task</button>
        </div>}
        <div className="relative mt-1">
          {menuOpen && <ul id={mentionMenuId} role="listbox" aria-label="Tag a node or Companion" data-testid="mesh-chat-mention-menu"
            className="absolute bottom-full left-0 right-0 z-30 mb-1.5 max-h-56 overflow-y-auto rounded-lg border border-border-default bg-bg-overlay py-1 shadow-lg">
            {matches.map((item, idx) => {
              const status = item.kind === 'node' ? getNodeStatusConfig({ status: item.status, signal_health: null }) : null;
              return <li key={item.id} role="presentation">
              <button ref={el => { optionRefs.current[idx] = el; }} id={optionId(item.id)} type="button" role="option" aria-selected={idx === activeIndex}
                className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-meta ${idx === activeIndex ? 'bg-bg-selection text-text-primary' : 'text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'}`}
                onMouseDown={e => e.preventDefault()} onMouseEnter={() => setHighlight(idx)} onClick={() => pickMention(item)}>
                {item.kind === 'assistant'
                  ? <><span aria-hidden className="text-accent-violet-strong">✦</span>
                      <span className="min-w-0 truncate font-medium text-text-primary">Companion</span>
                      <span className="ml-auto shrink-0 text-micro text-text-muted">AI assistant</span></>
                  : <><span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${status!.bgColor}`} />
                      <span className="min-w-0 truncate font-medium text-text-primary">{item.name}</span>
                      <span className="ml-auto shrink-0 text-micro text-text-muted">{status!.label}</span></>}
              </button>
            </li>;})}
          </ul>}
          <form className="rounded-lg border border-border-default bg-bg-card focus-within:border-accent-cyan" onSubmit={e => { e.preventDefault(); void send(); }}>
            <textarea ref={input} defaultValue={composer.draft} disabled={sending} rows={2} aria-label="Message" placeholder="Message Companion, or type @ to tag a node…"
              aria-autocomplete="list" aria-expanded={menuOpen} aria-controls={menuOpen ? mentionMenuId : undefined}
              aria-activedescendant={menuOpen && activeIndex >= 0 ? optionId(matches[activeIndex].id) : undefined}
              className="block w-full resize-none bg-transparent px-3 pt-3 text-meta text-text-primary outline-none"
              onFocus={() => { setFocused(true); setCaret(input.current?.selectionStart ?? 0); }}
              onBlur={() => setFocused(false)}
              onChange={e => { setDraft(e.target.value); setCaret(e.target.selectionStart ?? 0); }}
              onSelect={e => setCaret(e.currentTarget.selectionStart ?? 0)}
              onClick={e => setCaret(e.currentTarget.selectionStart ?? 0)}
              onKeyUp={e => setCaret(e.currentTarget.selectionStart ?? 0)}
              onKeyDown={e => {
                if (e.nativeEvent.isComposing) return;
                if (menuOpen) {
                  if (e.key === 'ArrowDown') { e.preventDefault(); setHighlight((activeIndex + 1) % matches.length); return; }
                  if (e.key === 'ArrowUp') { e.preventDefault(); setHighlight((activeIndex - 1 + matches.length) % matches.length); return; }
                  if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
                    e.preventDefault();
                    const item = matches[activeIndex];
                    if (item) pickMention(item);
                    return;
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); }
              }} />
            {error && <p role="alert" className="px-3 text-micro text-status-error">{error}</p>}
            {busy && !ownTask && needsCompanion && <p role="status" className="px-3 text-micro text-text-muted">Companion is busy with another request.</p>}
            <div className="flex items-center justify-between gap-2 p-2">
              {resolved.tagged.length === 0
                ? <p className="min-w-0 truncate text-micro text-text-secondary">To <span className="font-medium text-accent-violet-strong">✦ Companion</span> · type <span className="font-mono text-text-primary">@</span> to tag</p>
                : <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-micro text-text-secondary" aria-label="Message recipients"><span>To</span>
                    {resolved.recipients.map(r => <span key={r.id} className={r.kind === 'assistant'
                      ? 'rounded-md bg-accent-violet/15 px-1.5 py-0.5 font-medium text-accent-violet-strong'
                      : 'rounded-md bg-accent-cyan/10 px-1.5 py-0.5 font-medium text-text-primary'}>{r.kind === 'assistant' ? '✦ Companion' : `@${r.name}`}</span>)}
                  </div>}
              <button type="submit" disabled={!canSend} className="rounded-md bg-accent-cyan px-4 py-1 text-meta font-semibold text-bg-base disabled:opacity-40">{sending ? 'Sending…' : 'Send'}</button>
            </div>
          </form>
        </div>
      </div>
    </div>
  </section>;
}

export function MeshChat() {
  const mesh = useMeshStore(s => s.selectedMeshId === null ? undefined : s.meshesById.get(s.selectedMeshId));
  const hasMeshes = useMeshStore(s => s.meshes.length > 0);
  const openScopePicker = useUIStore(s => s.requestOpenScopePicker);
  const openCreateMesh = useUIStore(s => s.openCreateMesh);
  if (mesh) return <Conversation key={mesh.id} mesh={mesh} />;

  return <section aria-label="Mesh Chat" className="flex flex-1 flex-col items-center justify-center gap-3 p-5">
    <p className="text-meta text-text-secondary">{hasMeshes ? 'Choose a mesh to open its conversation.' : 'Create a mesh to start chatting.'}</p>
    <button type="button" onClick={hasMeshes ? openScopePicker : openCreateMesh}
      className="min-h-6 rounded-md border border-border-default px-3 py-1 text-meta text-text-primary hover:bg-bg-card-hover">
      {hasMeshes ? 'Choose mesh' : 'New mesh'}
    </button>
  </section>;
}
