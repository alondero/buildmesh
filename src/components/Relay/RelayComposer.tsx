import { useEffect, useMemo, useRef, useState } from 'react';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { companionRunning, useCompanionStore } from '../../stores/companionStore';
import { useMeshStore } from '../../stores/meshStore';
import { setRelayMeshFilter, showAllRelayKinds, updateRelayComposer, useRelayStore } from '../../stores/relayStore';
import { findMentionTrigger } from '../Mesh/meshChatMentions';
import { routingWorld, sendRelayDraft } from './relayActions';
import { mentionOptions, routeComposer, type ComposerRoute, type MentionOption } from './relayRouting';

function destination(route: ComposerRoute): string {
  switch (route.kind) {
    case 'empty': return 'Plain text asks Companion across every Mesh. @mesh asks Companion in one Mesh. @mesh/node messages a node directly. / runs a command.';
    case 'companion': return route.meshName ? `Asks Companion in ${route.meshName}` : 'Asks Companion across every Mesh';
    case 'nodes': return `Sends directly to ${route.labels.join(', ')}`;
    case 'command': return 'Runs a command without Companion';
    case 'error': return route.message;
  }
}

export function RelayComposer() {
  const draft = useRelayStore(state => state.draft);
  const focusRequested = useRelayStore(state => state.composerFocus);
  const sending = useRelayStore(state => state.sending);
  const error = useRelayStore(state => state.composerError);
  const notice = useRelayStore(state => state.composerNotice);
  const task = useCompanionStore(state => state.task);
  const starting = useCompanionStore(state => state.starting);
  const meshes = useMeshStore(state => state.meshes);
  const nodesById = useAgentNodeStore(state => state.nodesById);
  const input = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  const [picked, setPicked] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [busyPrompt, setBusyPrompt] = useState(false);

  const world = useMemo(routingWorld, [meshes, nodesById]);
  const route = useMemo(() => routeComposer(draft, world), [draft, world]);
  const trigger = dismissed ? null : findMentionTrigger(draft, caret);
  const options: MentionOption[] = trigger && !/\s/.test(trigger.query) ? mentionOptions(trigger.query, world) : [];
  const companionBusy = starting || companionRunning(task);
  const liveStep = companionBusy && task ? task.steps[task.steps.length - 1] ?? 'Starting' : '';

  useEffect(() => { if (picked >= options.length) setPicked(0); }, [options.length, picked]);
  useEffect(() => {
    if (draft !== '' && document.activeElement !== input.current) {
      input.current?.focus();
      input.current?.setSelectionRange(draft.length, draft.length);
      setCaret(draft.length);
    }
  }, [draft]);
  useEffect(() => {
    if (!focusRequested) return;
    input.current?.focus();
    input.current?.setSelectionRange(draft.length, draft.length);
    setCaret(draft.length);
    updateRelayComposer({ composerFocus: false });
  }, [focusRequested, draft]);
  useEffect(() => { if (!companionBusy) setBusyPrompt(false); }, [companionBusy]);

  const choose = (option: MentionOption) => {
    if (!trigger) return;
    const next = `${draft.slice(0, trigger.start)}${option.insert} ${draft.slice(trigger.end)}`;
    const position = trigger.start + option.insert.length + 1;
    updateRelayComposer({ draft: next, composerError: '' });
    setCaret(position);
    requestAnimationFrame(() => input.current?.setSelectionRange(position, position));
  };

  const send = async (cancelRunning = false) => {
    const result = await sendRelayDraft({ cancelRunning });
    if (result === 'busy') {
      setBusyPrompt(true);
      return;
    }
    setBusyPrompt(false);
    if (result !== 'sent') return;
    const { kinds } = useRelayStore.getState();
    if (kinds.length > 0 && !kinds.includes('messages')) showAllRelayKinds();
    setRelayMeshFilter(null);
  };

  return <div className="shrink-0 border-t border-border-subtle bg-bg-surface px-3 py-2" data-testid="relay-composer">
    {companionBusy && <div role="status" data-testid="relay-companion-busy"
      className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-border-subtle bg-bg-card px-2 py-1 text-meta text-text-secondary">
      <span aria-hidden className="text-accent-violet-strong">✦</span>
      <span className="min-w-0 flex-1 break-words text-accent-violet-strong">
        Companion is {task?.confirmation ? 'waiting for you to confirm an action' : 'working'}{liveStep ? `: ${liveStep}` : ''}
      </span>
      <button type="button" className="min-h-6 rounded-md border border-border-default px-2 text-meta text-text-primary hover:bg-bg-card-hover"
        onClick={() => void useCompanionStore.getState().cancel()}>Cancel task</button>
    </div>}
    {busyPrompt && <div role="alert" data-testid="relay-busy-prompt"
      className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-accent-amber/30 bg-accent-amber/10 px-2 py-1 text-meta text-text-primary">
      <span className="min-w-0 flex-1">Companion is busy with another task, so this was not sent.</span>
      <button type="button" className="min-h-6 rounded-md border border-transparent bg-accent-cyan/80 px-3 text-meta font-medium text-on-accent-cyan hover:bg-accent-cyan active:bg-accent-blue disabled:bg-bg-card-hover disabled:text-text-muted"
        onClick={() => void send(true)}>Cancel &amp; send</button>
      <button type="button" className="min-h-6 rounded-md border border-border-default px-2 text-meta text-text-primary hover:bg-bg-card-hover"
        onClick={() => setBusyPrompt(false)}>Keep waiting</button>
    </div>}
    {options.length > 0 && <ul role="listbox" id="relay-mention-options" aria-label="Meshes and nodes"
      className="mb-1 max-h-48 overflow-y-auto rounded-md border border-border-default bg-bg-card py-1">
      {options.map((option, index) => <li key={option.key} role="option" id={`relay-mention-${option.key}`} aria-selected={index === picked}
        onMouseDown={event => { event.preventDefault(); choose(option); }}
        className={`flex min-h-6 cursor-pointer items-center gap-2 px-2 text-meta ${index === picked ? 'bg-bg-card-hover text-text-primary' : 'text-text-secondary'}`}>
        <span className="truncate">{option.label}</span>
        <span className="ml-auto shrink-0 text-micro text-text-muted">{option.nodeId === undefined ? 'Mesh' : 'Node'}</span>
      </li>)}
    </ul>}
    <div className="flex items-end gap-2">
      <textarea ref={input} rows={2} aria-label="Message Relay" value={draft} disabled={sending}
        aria-describedby={route.kind !== 'empty' ? 'relay-composer-hint' : undefined} aria-controls={options.length > 0 ? 'relay-mention-options' : undefined}
        aria-activedescendant={options[picked] ? `relay-mention-${options[picked].key}` : undefined}
        placeholder="Ask Companion, @mesh, @mesh/node, or / for commands"
        className="min-h-[3rem] min-w-0 flex-1 resize-none rounded-md border border-border-default bg-bg-input px-2 py-1 text-label text-text-primary placeholder:text-text-muted"
        onChange={event => {
          updateRelayComposer({ draft: event.target.value, composerError: '', composerNotice: '' });
          setCaret(event.target.selectionStart ?? event.target.value.length);
          setDismissed(false);
        }}
        onSelect={event => setCaret(event.currentTarget.selectionStart ?? 0)}
        onKeyDown={event => {
          if (options.length > 0) {
            if (event.key === 'ArrowDown') { event.preventDefault(); setPicked((picked + 1) % options.length); return; }
            if (event.key === 'ArrowUp') { event.preventDefault(); setPicked((picked + options.length - 1) % options.length); return; }
            if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); choose(options[picked]); return; }
            if (event.key === 'Escape') { event.preventDefault(); setDismissed(true); return; }
          }
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void send();
          }
        }} />
      <button type="button" disabled={sending || route.kind === 'empty'} onClick={() => void send()}
        className="min-h-8 rounded-md border border-transparent bg-accent-cyan/80 px-3 text-label font-medium text-on-accent-cyan hover:bg-accent-cyan active:bg-accent-blue disabled:bg-bg-card-hover disabled:text-text-muted">
        {sending ? 'Sending…' : 'Send'}
      </button>
    </div>
    {route.kind !== 'empty' && <p id="relay-composer-hint" data-testid="relay-composer-hint" data-route={route.kind}
      className={`mt-1 whitespace-pre-wrap text-micro ${route.kind === 'error' ? 'text-status-warning-strong' : 'text-text-secondary'}`}>
      {destination(route)}
    </p>}
    {error && <p role="alert" className="mt-1 whitespace-pre-wrap break-words text-meta text-status-error-strong">{error}</p>}
    {notice && <p role="status" className="mt-1 whitespace-pre-wrap break-words text-meta text-text-secondary">{notice}</p>}
  </div>;
}
