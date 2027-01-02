import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { takeDropsFor } from '../../lib/fileDropPaste';
import { findUplinkFiles, sendUplinkPrompt } from '../../lib/tauri/agentNode';
import { insertAt, pendingNote, withAnswer, type PendingPrompt } from '../../lib/uplink';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useFileMentions } from '../../hooks/useFileMentions';
import { useUplinkSend } from '../../hooks/useUplinkSend';
import { readUplinkComposer, useUplinkComposer, useUplinkStore } from '../../stores/uplinkStore';
import type { UplinkEntry } from '../../types/generated/UplinkEntry';

const MAX_INPUT_PX = 200;

function fitToContent(area: HTMLTextAreaElement) {
  if (area.scrollHeight === 0) return;
  area.style.height = 'auto';
  area.style.height = `${Math.min(area.scrollHeight, MAX_INPUT_PX)}px`;
}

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
  const [highlight, setHighlight] = useState(0);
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
    if (input.current) fitToContent(input.current);
  }, [draft]);
  useLayoutEffect(() => {
    const area = input.current;
    if (!area || typeof ResizeObserver === 'undefined') return;
    let width = area.clientWidth;
    const observer = new ResizeObserver(() => {
      if (area.clientWidth === width) return;
      width = area.clientWidth;
      fitToContent(area);
    });
    observer.observe(area);
    return () => observer.disconnect();
  }, []);

  const { files, pick, dismiss } = useFileMentions(nodeId, draft, caret, focused && !sending, findUplinkFiles);
  const menuOpen = files.length > 0;
  const active = Math.min(highlight, files.length - 1);
  useEffect(() => { setHighlight(0); }, [files]);
  useEscapeKey(dismiss, menuOpen);
  const choose = (file: string) => {
    const next = pick(file);
    if (next) edit(next.text, next.caret);
  };
  const send = useUplinkSend(nodeId, entries, sendUplinkPrompt, onSent);

  const note = pendingNote(waiting);
  return <div className="relative">
    {menuOpen && <ul id={menuId} role="listbox" aria-label="Files"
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
        placeholder={`Message ${nodeName}. Type @ to name a file.`}
        aria-autocomplete="list" aria-expanded={menuOpen} aria-controls={menuOpen ? menuId : undefined}
        aria-activedescendant={menuOpen ? `${menuId}-${active}` : undefined}
        className="block w-full resize-none bg-transparent px-3 pt-2 text-label text-text-primary outline-none placeholder:text-text-muted"
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        onChange={event => { update(nodeId, { draft: event.target.value, key: null }); setCaret(event.target.selectionStart); }}
        onSelect={event => setCaret(event.currentTarget.selectionStart)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (menuOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            setHighlight((active + (event.key === 'ArrowDown' ? 1 : files.length - 1)) % files.length);
          } else if (menuOpen && (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey))) {
            event.preventDefault();
            choose(files[active]);
          } else if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            void send();
          }
        }} />
      {error && <p role="alert" className="px-3 text-micro text-status-error">{error}</p>}
      {note && !error && <p role="status" className="px-3 text-micro text-text-secondary">{note}</p>}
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
