import { lazy, Suspense, useEffect, useMemo, useRef } from 'react';
import { handoverToAgent } from '../../lib/tauri/agent';
import { getNodeGlance } from '../../lib/tauri/agentNode';
import { formatError } from '../../lib/errorUtils';
import { useAllAgentNodes, useAgentNodeStore } from '../../stores/agentNodeStore';
import { useMeshStore, type Mesh } from '../../stores/meshStore';
import { companionRunning, useCompanionStore } from '../../stores/companionStore';
import { loadRoom, postMessage, updateComposer, useComposer, useMeshRooms, useRoom } from '../../stores/meshRoomStore';
import { Modal, ModalCloseButton } from '../shared/Modal';

const CompanionResponse = lazy(() => import('../CommandOmnibar/CompanionResponse'));
const selectRoom = (id: number | null) => useMeshRooms.setState({ openId: id });

function useRoomTranscripts(meshId: number) {
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      for (const node of useAgentNodeStore.getState().getAgentNodes()) {
        if (!active || document.hidden) break;
        if (node.mesh_id !== meshId) continue;
        try {
          const glance = await getNodeGlance(node.id);
          const transcript = glance.transcript;
          if (!active || !transcript?.message_after_prompt || !transcript.last_message) continue;
          const latest = [...(useMeshRooms.getState().rooms[meshId]?.messages ?? [])].reverse()
            .find(m => m.nodeId === node.id && m.id.startsWith('transcript/'));
          if (latest?.text === transcript.last_message) continue;
          const at = transcript.updated_at_ms ?? glance.observed_at_ms;
          postMessage(meshId, { id: `transcript/${node.id}/${at}`, at: glance.observed_at_ms, author: node.name,
            nodeId: node.id, kind: 'node', text: transcript.last_message });
        } catch { continue; }
      }
      if (active) timer = setTimeout(() => void refresh(), 8000);
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [meshId]);
}

function Conversation({ mesh }: { mesh: Mesh }) {
  const nodes = useAllAgentNodes();
  const members = useMemo(() => nodes.filter(n => n.mesh_id === mesh.id), [mesh.id, nodes]);
  const room = useRoom(mesh.id);
  const task = useCompanionStore(s => s.task);
  const taskError = useCompanionStore(s => s.error);
  const starting = useCompanionStore(s => s.starting);
  const ownTask = task?.mesh_id === mesh.id ? task : null;
  useRoomTranscripts(mesh.id);
  const { target, draft, sending, error } = useComposer(mesh.id);
  const update = (patch: Parameters<typeof updateComposer>[1]) => updateComposer(mesh.id, patch);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const busy = starting || companionRunning(task);
  const recipient = members.find(n => String(n.id) === target);
  const canSend = !!draft.trim() && !sending && (target === 'assistant' ? !busy : !!recipient);
  useEffect(() => { loadRoom(mesh.id); }, [mesh.id]);
  useEffect(() => {
    if (atBottom.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [room.messages, ownTask?.revision]);

  async function send() {
    if (!canSend) return;
    const text = draft.trim();
    const sentAt = Date.now();
    update({ sending: true, error: '' });
    atBottom.current = true;
    try {
      if (target === 'assistant') {
        const context = room.messages.slice(-12).map(m => ({ author: m.author, to: m.recipient, text: m.text.slice(-400) }));
        const ok = await useCompanionStore.getState().execute(text, mesh.id, JSON.stringify(context));
        if (!ok) throw new Error(useCompanionStore.getState().error || 'Companion is working on another request.');
      } else {
        if (!recipient || useAgentNodeStore.getState().nodesById[recipient.id]?.mesh_id !== mesh.id) {
          throw new Error('The selected node is no longer in this mesh.');
        }
        const receipt = await handoverToAgent(recipient.id, text, mesh.id);
        postMessage(mesh.id, { id: crypto.randomUUID(), at: sentAt, author: 'You', kind: 'user', receipt: receipt ?? undefined, recipient: recipient.name, text });
      }
      update({ draft: '' });
    } catch (cause) { update({ error: formatError(cause) }); }
    finally { update({ sending: false }); }
  }

  return <section className="flex min-w-0 flex-1 flex-col">
    <header className="flex items-center justify-between gap-3 border-b border-border-subtle px-5 py-3">
      <div className="min-w-0"><h2 className="truncate text-base font-semibold text-text-primary"><span className="mr-2 text-text-muted">#</span>{mesh.name}</h2>
        <p className="text-xs text-text-muted">Mesh chat · {members.length} {members.length === 1 ? 'node' : 'nodes'}</p></div>
      <ModalCloseButton onClose={() => selectRoom(null)} />
    </header>
    <div ref={log} role="log" aria-label={`${mesh.name} messages`} aria-live="polite" className="min-h-0 flex-1 overflow-y-auto px-5 py-4"
      onScroll={e => { const el = e.currentTarget; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48; }}>
      {!room.messages.length && <p className="my-6 text-sm text-text-secondary">Start the conversation with Companion. New nodes will report here as they work.</p>}
      {room.messages.map((m, index) => {
        const date = new Date(m.at);
        const day = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
        const newDay = !index || date.toDateString() !== new Date(room.messages[index - 1].at).toDateString();
        return <div key={m.id}>
          {newDay && <div className="my-3 flex items-center gap-3 text-xs text-text-muted"><hr className="flex-1 border-border-subtle" />{day}<hr className="flex-1 border-border-subtle" /></div>}
          <article className="flex gap-3 py-2">
            <span aria-hidden className={`grid h-8 w-8 shrink-0 place-items-center rounded-lg text-xs font-semibold ${m.kind === 'assistant' ? 'bg-accent-violet/15 text-accent-violet-strong' : m.kind === 'user' ? 'bg-bg-card-hover text-text-primary' : 'bg-accent-cyan/10 text-accent-cyan'}`}>{m.kind === 'assistant' ? '✦' : m.author.slice(0, 2).toUpperCase()}</span>
            <div className="min-w-0 flex-1"><div className="flex flex-wrap items-baseline gap-x-2">
              <strong className="break-all text-sm text-text-primary">{m.author}</strong>
              {m.recipient && <span className="break-all text-xs text-text-muted">to {m.recipient}</span>}
              <time dateTime={date.toISOString()} className="text-2xs text-text-muted">{date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
              {members.some(n => n.id === m.nodeId && n.provider !== 'terminal') && <button type="button" className="text-xs text-text-secondary hover:text-accent-cyan" aria-label={`Reply to ${m.author}`}
                onClick={() => { update({ target: String(m.nodeId) }); input.current?.focus(); }}>Reply</button>}
            </div><div className="whitespace-pre-wrap break-words text-sm text-text-secondary">{m.kind === 'assistant'
              ? <Suspense fallback={m.text}><CompanionResponse response={m.text} meshId={mesh.id} onNavigate={() => selectRoom(null)} /></Suspense> : m.text}</div>{m.receipt && <p className="text-xs text-status-warning">{m.receipt}</p>}</div>
          </article>
        </div>;
      })}
    </div>
    {ownTask && taskError && <p role="alert" className="px-4 text-xs text-status-error">{taskError}</p>}
    {room.storageError && <p role="alert" className="px-4 text-xs text-status-warning">{room.storageError}</p>}
    {companionRunning(ownTask) && <div className="flex flex-wrap items-center gap-3 px-5 py-2 text-xs text-accent-violet-strong">
      <span role="status">{ownTask?.steps.slice(-1)[0] || 'Companion is working…'}</span>
      {ownTask?.confirmation && <button type="button" onClick={() => void useCompanionStore.getState().respond(true)}>Confirm action</button>}
      <button type="button" onClick={() => void useCompanionStore.getState().cancel()}>Cancel task</button>
    </div>}
    <form className="m-4 mt-1 rounded-lg border border-border-default bg-bg-card focus-within:border-accent-cyan" onSubmit={e => { e.preventDefault(); void send(); }}>
      <textarea ref={input} value={draft} disabled={sending} rows={2} aria-label="Message" placeholder={`Message ${recipient?.name ?? 'Companion'}…`}
        className="block w-full resize-none bg-transparent px-3 pt-3 text-sm text-text-primary outline-none"
        onChange={e => update({ draft: e.target.value })} onKeyDown={e => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
        }} />
      {error && <p role="alert" className="px-3 text-xs text-status-error">{error}</p>}
      {busy && !ownTask && target === 'assistant' && <p role="status" className="px-3 text-xs text-text-muted">Companion is busy with another request.</p>}
      <div className="flex items-center justify-between gap-2 p-2">
        <label className="flex min-w-0 items-center gap-1 text-xs text-text-secondary">To
          <select aria-label="Message recipient" className="min-w-0 rounded-md bg-bg-card px-1 py-1" value={target} disabled={sending} onChange={e => update({ target: e.target.value })}>
            <option value="assistant">✦ Companion</option>
            {members.filter(n => n.provider !== 'terminal').map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
            {target !== 'assistant' && !recipient && <option value={target}>Node unavailable</option>}
          </select></label>
        <button type="submit" disabled={!canSend} className="rounded-md bg-accent-cyan px-4 py-1 text-sm font-semibold text-bg-base disabled:opacity-40">{sending ? 'Sending…' : 'Send'}</button>
      </div>
    </form>
  </section>;
}

export function MeshChat() {
  const openId = useMeshRooms(s => s.openId);
  const meshes = useMeshStore(s => s.meshes);
  const mesh = meshes.find(m => m.id === openId);
  if (!mesh) return null;
  return <Modal ariaLabel="Mesh chat" maxWidth="max-w-4xl" onClose={() => selectRoom(null)} className="flex h-[min(80vh,720px)] overflow-hidden">
    <nav aria-label="Mesh channels" className="hidden w-44 shrink-0 overflow-y-auto border-r border-border-subtle bg-bg-card p-3 sm:block">
      <h2 className="mb-3 px-2 text-sm font-semibold text-text-primary">Channels</h2>
      {meshes.map(m => <button type="button" key={m.id} aria-current={m.id === mesh.id ? 'page' : undefined}
        className={`mb-1 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm ${m.id === mesh.id ? 'bg-accent-cyan/10 text-accent-cyan' : 'text-text-secondary hover:bg-bg-card-hover'}`}
        onClick={() => selectRoom(m.id)}><span aria-hidden>#</span><span className="truncate">{m.name}</span></button>)}
    </nav>
    <Conversation key={mesh.id} mesh={mesh} />
  </Modal>;
}
