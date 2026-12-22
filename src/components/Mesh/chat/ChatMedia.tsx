import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { openLink } from '../../../lib/openLink';
import { Modal, ModalCloseButton } from '../../shared/Modal';
import { SafeLink } from '../../shared/SafeLink';
import { openChatFileInEditor, readChatFilePreview, readChatImage, type ChatFilePreview, type ChatFileStatus } from '../../../lib/tauri/files';
import { formatError } from '../../../lib/errorUtils';
import { fileName } from './chatText';

export interface ChatFileSource {
  meshId: number;
  nodeId: number | null;
}

type ImageState =
  | { kind: 'loading' }
  | { kind: 'ready'; url: string }
  | { kind: 'refused'; status: ChatFileStatus; size: number | null }
  | { kind: 'error'; message: string };

const THUMBNAIL = 'my-1 block min-h-8 min-w-[64px] max-w-full overflow-hidden rounded-md border border-border-default bg-bg-card text-meta text-text-secondary hover:border-border-strong';
const ACTION = 'min-h-7 rounded-md border border-border-default px-2 text-meta text-text-primary hover:border-border-strong hover:bg-bg-card-hover';
const NOTE = 'text-meta text-text-muted';

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

export function refusalText(name: string, status: ChatFileStatus, size: number | null, kind: 'image' | 'file'): string {
  switch (status) {
    case 'missing': return `${name} is not in this checkout. It may have moved or been deleted.`;
    case 'outside': return `${name} is outside this checkout, so chat does not open it.`;
    case 'not_file': return `${name} is a folder, not a file.`;
    case 'too_large': return `${name} is too large to show${size != null ? ` (${formatSize(size)})` : ''}.`;
    case 'unsupported': return kind === 'image' ? `${name} is not an image Buildmesh shows.` : `${name} is not a text file Buildmesh can preview.`;
    default: return name;
  }
}

function shortRefusal(status: ChatFileStatus, size: number | null): string {
  switch (status) {
    case 'missing': return 'not in this checkout';
    case 'outside': return 'outside this checkout';
    case 'not_file': return 'a folder';
    case 'too_large': return `too large to show${size != null ? `, ${formatSize(size)}` : ''}`;
    case 'unsupported': return 'not an image';
    default: return '';
  }
}

function toBlobUrl(data: string, mime: string): string {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

function useChatImage(source: ChatFileSource, path: string): ImageState {
  const [state, setState] = useState<ImageState>({ kind: 'loading' });
  useEffect(() => {
    let live = true;
    let url: string | null = null;
    setState({ kind: 'loading' });
    readChatImage(source.meshId, source.nodeId, path).then(image => {
      if (!live) return;
      if (image.status === 'ok' && image.data && image.mime) {
        url = toBlobUrl(image.data, image.mime);
        setState({ kind: 'ready', url });
      } else {
        setState({ kind: 'refused', status: image.status, size: image.size });
      }
    }).catch(error => {
      if (live) setState({ kind: 'error', message: formatError(error) });
    });
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [source.meshId, source.nodeId, path]);
  return state;
}

function useEditorOpener(source: ChatFileSource, path: string) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const open = () => {
    setBusy(true);
    setError('');
    openChatFileInEditor(source.meshId, source.nodeId, path)
      .catch(failure => setError(formatError(failure)))
      .finally(() => setBusy(false));
  };
  const button = <button type="button" className={ACTION} disabled={busy} onClick={open}>Open in editor</button>;
  const alert = error ? <p role="alert" className="pb-2 text-meta text-text-secondary">{error}</p> : null;
  return { button, alert };
}

function MediaHeader({ title, mono, children, onClose }: { title: string; mono?: boolean; children: ReactNode; onClose: () => void }) {
  return <div className="flex min-w-0 items-center gap-2 pb-2">
    <span className={`min-w-0 flex-1 truncate text-label text-text-primary ${mono ? 'font-mono' : ''}`} title={title}>{title}</span>
    {children}
    <ModalCloseButton onClose={onClose} />
  </div>;
}

function ImageLightbox({ src, alt, onClose, action, alert }: { src: string; alt: string; onClose: () => void; action: ReactNode; alert?: ReactNode }) {
  return <Modal onClose={onClose} ariaLabel={alt} maxWidth="max-w-[min(1200px,94vw)]" className="p-3">
    <MediaHeader title={alt} onClose={onClose}>{action}</MediaHeader>
    {alert}
    <img src={src} alt={alt} className="mx-auto block max-h-[80vh] max-w-full object-contain" />
  </Modal>;
}

function LocalLightbox({ source, path, src, alt, onClose }: { source: ChatFileSource; path: string; src: string; alt: string; onClose: () => void }) {
  const editor = useEditorOpener(source, path);
  return <ImageLightbox src={src} alt={alt} onClose={onClose} action={editor.button} alert={editor.alert} />;
}

function Thumbnail({ src, alt, title, onOpen, onError }: { src: string; alt: string; title: string; onOpen: () => void; onError?: () => void }) {
  return <button type="button" title={title} aria-label={`Open image: ${alt}`} onClick={onOpen} className={THUMBNAIL}>
    <img src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" onError={onError}
      className="block max-h-[320px] max-w-full object-contain" />
  </button>;
}

export function WebImage({ src, alt }: { src: string; alt?: string }) {
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const label = alt || 'image';
  if (failed) return <SafeLink url={src} external className="text-text-primary underline decoration-border-strong underline-offset-2">{alt || src}</SafeLink>;
  return <>
    <Thumbnail src={src} alt={alt ?? ''} title={src} onOpen={() => setOpen(true)} onError={() => setFailed(true)} />
    {open && <ImageLightbox src={src} alt={label} onClose={() => setOpen(false)}
      action={<button type="button" className={ACTION} onClick={event => openLink(src, { element: event.currentTarget })}>Open in browser</button>} />}
  </>;
}

export function LocalImage({ source, path, alt, label }: { source: ChatFileSource; path: string; alt?: string; label?: ReactNode }) {
  const state = useChatImage(source, path);
  const [open, setOpen] = useState(false);
  const name = alt || fileName(path);
  const shown = label ?? name;
  if (state.kind === 'loading') {
    return <span role="status" className={`${THUMBNAIL} inline-flex items-center px-2`} title={path}>{shown}</span>;
  }
  if (state.kind !== 'ready') {
    const explanation = state.kind === 'error'
      ? `${fileName(path)} could not be loaded: ${state.message}`
      : refusalText(fileName(path), state.status, state.size, 'image');
    const note = state.kind === 'error' ? 'could not be loaded' : shortRefusal(state.status, state.size);
    return <span title={explanation}>{shown} <span className={NOTE}>({note})</span></span>;
  }
  return <>
    <Thumbnail src={state.url} alt={name} title={path} onOpen={() => setOpen(true)} />
    {open && <LocalLightbox source={source} path={path} src={state.url} alt={name} onClose={() => setOpen(false)} />}
  </>;
}

function PreviewBody({ path, line, preview }: { path: string; line: number | null; preview: ChatFilePreview | null }) {
  const targetRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { targetRef.current?.scrollIntoView({ block: 'center' }); }, [preview]);
  if (!preview) return <p role="status" className={NOTE}>Loading {path}…</p>;
  if (preview.status !== 'ok' || preview.content == null) return <p className="text-label text-text-secondary">{refusalText(path, preview.status, preview.size, 'file')}</p>;
  const lines = preview.content.replace(/\r?\n$/, '').split(/\r?\n/);
  return <div className="max-h-[70vh] overflow-auto rounded-md border border-border-subtle bg-bg-input py-1 font-mono text-meta text-text-primary">
    {lines.map((text, index) => {
      const number = index + 1;
      const current = number === line;
      return <div key={number} data-line={number} ref={current ? targetRef : undefined} aria-current={current ? 'true' : undefined}
        className={`flex min-w-max ${current ? 'bg-bg-selection' : ''}`}>
        <span aria-hidden className="w-12 shrink-0 select-none pr-3 text-right text-text-muted">{number}</span>
        <span className="whitespace-pre pr-3">{text}</span>
      </div>;
    })}
  </div>;
}

function FilePreview({ source, path, line, onClose }: { source: ChatFileSource; path: string; line: number | null; onClose: () => void }) {
  const [preview, setPreview] = useState<ChatFilePreview | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    readChatFilePreview(source.meshId, source.nodeId, path)
      .then(result => { if (live) setPreview(result); })
      .catch(failure => { if (live) setError(formatError(failure)); });
    return () => { live = false; };
  }, [source.meshId, source.nodeId, path]);
  const editor = useEditorOpener(source, path);
  return <Modal onClose={onClose} ariaLabel={path} maxWidth="max-w-[min(1000px,94vw)]" className="p-3">
    <MediaHeader title={path} mono onClose={onClose}>
      {line != null && <span className="shrink-0 text-meta text-text-muted">Line {line}</span>}
      {editor.button}
    </MediaHeader>
    {editor.alert}
    {error ?<p role="alert" className="text-label text-text-secondary">{error}</p> : <PreviewBody path={path} line={line} preview={preview} />}
  </Modal>;
}

export function FileButton({ source, path, line, children }: { source: ChatFileSource; path: string; line: number | null; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" title={`Preview ${path}`} onClick={() => setOpen(true)}
      className="min-h-6 max-w-full break-all rounded-sm bg-bg-card px-1 text-left font-mono text-meta text-text-primary underline decoration-border-strong underline-offset-2 hover:bg-bg-card-hover hover:decoration-text-secondary">
      {children}
    </button>
    {open && <FilePreview source={source} path={path} line={line} onClose={() => setOpen(false)} />}
  </>;
}
