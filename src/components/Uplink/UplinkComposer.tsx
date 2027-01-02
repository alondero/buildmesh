import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { takeDropsFor } from '../../lib/fileDropPaste';
import { writeToAgent } from '../../lib/tauri/agent';
import { findUplinkFiles, getUplinkCommands, sendUplinkPrompt } from '../../lib/tauri/agentNode';
import { insertAt, pendingNote, withAnswer, type PendingPrompt } from '../../lib/uplink';
import { formatError } from '../../lib/errorUtils';
import { useCommandMenu } from '../../hooks/useCommandMenu';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useFileMentions } from '../../hooks/useFileMentions';
import { useUplinkSend } from '../../hooks/useUplinkSend';
import { readUplinkComposer, useUplinkComposer, useUplinkStore } from '../../stores/uplinkStore';
import type { HarnessCommand } from '../../types/generated/HarnessCommand';
import type { UplinkEntry } from '../../types/generated/UplinkEntry';
import { UplinkCommandList } from './UplinkCommandList';

const MAX_INPUT_PX = 200;

export interface UplinkComposerHandle {
  focus: () => void;
  answer: (answer: string, choices: readonly string[]) => void;
}

interface UplinkComposerProps {
  ref?: Ref<UplinkComposerHandle>;
  nodeId: number;
  nodeName: string;
  entries: readonly UplinkEntry[];
  waiting: readonly PendingPrompt[];
  onSent: () => void;
  actions: ReactNode;
}

export function UplinkComposer({ ref, nodeId, nodeName, entries, waiting, onSent, actions }: UplinkComposerProps) {
  const { draft, sending, error } = useUplinkComposer(nodeId);
  const update = useUplinkStore(s => s.updateComposer);
  const input = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(draft.length);
  const [focused, setFocused] = useState(false);
  const [highlight, setHighlight] = useState<number | null>(null);
  const menuId = useId();

  const edit = (text: string, at: number) => {
    update(nodeId, { draft: text, key: null, error: '' });
    setCaret(at);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(at, at);
    });
  };
  const insert = (text: string) => {
    const current = readUplinkComposer(nodeId).draft;
    const at = Math.min(input.current?.selectionStart ?? current.length, current.length);
    const lead = at > 0 && !/\s$/.test(current.slice(0, at)) ? ' ' : '';
    const next = insertAt(current, at, at, lead + text);
    edit(next.text, next.caret);
  };
  useImperativeHandle(ref, () => ({
    focus: () => input.current?.focus(),
    answer: (answer, choices) => {
      const next = withAnswer(readUplinkComposer(nodeId).draft, answer, choices);
      edit(next, next.length);
    },
  }));
  const insertRef = useRef(insert);
  insertRef.current = insert;
  useEffect(() => takeDropsFor(nodeId, { paste: text => insertRef.current(text), focus: () => input.current?.focus() }), [nodeId]);

  useLayoutEffect(() => {
    const area = input.current;
    if (!area) return;
    area.style.height = 'auto';
    area.style.height = `${Math.min(area.scrollHeight, MAX_INPUT_PX)}px`;
  }, [draft]);

  const { files, pick, dismiss } = useFileMentions(nodeId, draft, caret, focused && !sending, findUplinkFiles);
  const commands = useCommandMenu(nodeId, draft, caret, focused && !sending, entries, getUplinkCommands);
  const filesOpen = files.length > 0;
  const menuOpen = filesOpen || commands.open;
  const choices = filesOpen ? files.length : commands.matches.length + (commands.offersTerminal ? 1 : 0);
  const start = filesOpen || commands.preselects ? 0 : -1;
  const active = Math.min(highlight ?? start, choices - 1);
  useEffect(() => { setHighlight(null); }, [files, draft]);
  useEscapeKey(filesOpen ? dismiss : commands.dismiss, menuOpen);
  const choose = (file: string) => {
    const next = pick(file);
    if (next) edit(next.text, next.caret);
  };
  const chooseCommand = (command: HarnessCommand) => {
    const next = commands.pick(command);
    if (next) edit(next.text, next.caret);
  };
  const openInTerminal = () => {
    const next = commands.openInTerminal();
    if (!next) return;
    update(nodeId, { draft: next.text, key: null, error: '' });
    setCaret(next.caret);
    void writeToAgent(nodeId, next.keys).catch(cause => update(nodeId, { error: formatError(cause) }));
  };
  const send = useUplinkSend(nodeId, entries, sendUplinkPrompt, onSent);
  const take = (index: number, sends: boolean) => {
    if (filesOpen) choose(files[index]);
    else if (index === commands.matches.length) openInTerminal();
    else if (sends && commands.isTyped(commands.matches[index])) void send();
    else chooseCommand(commands.matches[index]);
  };

  const note = pendingNote(waiting);
  return <div className="relative">
    {!filesOpen && commands.open && <UplinkCommandList id={menuId} menu={commands} active={active}
      onHighlight={setHighlight} onPick={chooseCommand} onTerminal={openInTerminal} />}
    {filesOpen && <ul id={menuId} role="listbox" aria-label="Files"
      className="absolute bottom-full left-0 right-0 z-30 mb-1 max-h-56 overflow-y-auto rounded-lg border border-border-default bg-bg-overlay py-1 shadow-lg">
      {files.map((file, index) => {
        const name = file.slice(file.lastIndexOf('/') + 1);
        return <li key={file} role="presentation">
          <button type="button" id={`${menuId}-${index}`} role="option" aria-selected={index === active} title={file}
            ref={el => { if (index === active) el?.scrollIntoView?.({ block: 'nearest' }); }}
            onMouseDown={event => event.preventDefault()} onMouseMove={() => setHighlight(index)} onClick={() => choose(file)}
            className={`flex min-h-6 w-full items-baseline gap-2 px-3 py-1 text-left text-meta ${index === active ? 'bg-bg-selection text-text-primary' : 'text-text-secondary'}`}>
            <span className="shrink-0 font-medium text-text-primary">{name}</span>
            <span className="min-w-0 truncate text-micro">{file.slice(0, -name.length)}</span>
          </button>
        </li>;
      })}
    </ul>}
    <form onSubmit={event => { event.preventDefault(); void send(); }}
      className="rounded-lg border border-border-default bg-bg-input focus-within:border-border-active">
      <textarea ref={input} value={draft} readOnly={sending} rows={2} aria-label={`Message ${nodeName}`}
        placeholder={`Message ${nodeName}. Type / for commands, @ for files.`}
        aria-autocomplete="list" aria-expanded={menuOpen} aria-controls={menuOpen ? menuId : undefined}
        aria-activedescendant={menuOpen && active >= 0 ? `${menuId}-${active}` : undefined}
        className="block w-full resize-none bg-transparent px-3 pt-2 text-label text-text-primary outline-none placeholder:text-text-muted"
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        onChange={event => { update(nodeId, { draft: event.target.value, key: null }); setCaret(event.target.selectionStart); }}
        onSelect={event => setCaret(event.currentTarget.selectionStart)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          const enter = event.key === 'Enter' && !event.shiftKey;
          if (choices > 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            setHighlight(event.key === 'ArrowDown' ? (active + 1) % choices : active <= 0 ? choices - 1 : active - 1);
          } else if (choices > 0 && !event.shiftKey && (event.key === 'Tab' || (enter && active >= 0))) {
            event.preventDefault();
            take(Math.max(active, 0), enter);
          } else if (enter && commands.reading && commands.bare) {
            event.preventDefault();
          } else if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            void send();
          }
        }} />
      {error && <p role="alert" className="px-3 text-micro text-status-error">{error}</p>}
      {commands.hint && !error && <p className="px-3 text-micro text-text-secondary">{commands.hint}</p>}
      {note && !error && !commands.hint && <p role="status" className="px-3 text-micro text-text-secondary">{note}</p>}
      <div className="flex items-center gap-1 p-1.5">
        {actions}
        <button type="submit" disabled={sending || !draft.trim()}
          className="ml-auto min-h-6 rounded-md border border-transparent bg-accent-cyan/80 px-3 text-meta font-medium text-on-accent-cyan hover:bg-accent-cyan active:bg-accent-blue disabled:bg-bg-card-hover disabled:text-text-muted">
          {sending ? 'Sending…' : 'Send'}
        </button>
      </div>
    </form>
  </div>;
}
