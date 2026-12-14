import { memo, useMemo, useState, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { openUrl } from '@tauri-apps/plugin-opener';
import { BUILDMESH_LINK, followBuildmeshLink } from '../../CommandOmnibar/CompanionResponse';
import { SafeLink } from '../../shared/SafeLink';
import { openInEditor } from '../../../lib/tauri/files';
import { formatError } from '../../../lib/errorUtils';
import { addToast } from '../../../stores/toastStore';
import { filePathFromCode, filePathFromLink, findIssueReferences, isWebUrl, resolveChatPath } from './chatText';

interface MarkdownNode {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownNode[];
}

function remarkIssueReferences(githubUrl: string) {
  const visit = (node: MarkdownNode) => {
    if (!node.children || node.type === 'link' || node.type === 'linkReference') return;
    const next: MarkdownNode[] = [];
    for (const child of node.children) {
      if (child.type !== 'text' || !child.value) {
        visit(child);
        next.push(child);
        continue;
      }
      const spans = findIssueReferences(child.value);
      if (!spans.length) { next.push(child); continue; }
      let cursor = 0;
      for (const span of spans) {
        if (span.start > cursor) next.push({ type: 'text', value: child.value.slice(cursor, span.start) });
        next.push({ type: 'link', url: `${githubUrl}/issues/${span.number}`,
          children: [{ type: 'text', value: child.value.slice(span.start, span.end) }] });
        cursor = span.end;
      }
      if (cursor < child.value.length) next.push({ type: 'text', value: child.value.slice(cursor) });
    }
    node.children = next;
  };
  return () => (tree: MarkdownNode) => { visit(tree); };
}

function openFile(path: string, basePath: string | undefined) {
  const resolved = resolveChatPath(path, basePath);
  if (!resolved) {
    addToast('Mesh Chat', `${path} is outside this node's checkout, so it is not opened from chat.`, 'info');
    return;
  }
  openInEditor(resolved).catch(error => addToast('Mesh Chat', formatError(error), 'error'));
}

function FileButton({ path, basePath, children }: { path: string; basePath?: string; children: ReactNode }) {
  return <button type="button" title={`Open ${path}`} onClick={() => openFile(path, basePath)}
    className="min-h-6 rounded-sm bg-bg-card px-1 font-mono text-meta text-text-primary underline decoration-border-strong underline-offset-2 hover:bg-bg-card-hover hover:decoration-text-secondary">
    {children}
  </button>;
}

function ChatImage({ src, alt }: { src?: string; alt?: string }) {
  const [failed, setFailed] = useState(false);
  if (!src || !/^https?:/i.test(src)) return <span className="text-text-muted">[{alt || 'image'}]</span>;
  if (failed) return <SafeLink url={src} external className="text-text-primary underline decoration-border-strong underline-offset-2">{alt || src}</SafeLink>;
  return <button type="button" title="Open image in browser" aria-label={alt ? `Open image: ${alt}` : 'Open image'}
    onClick={() => { openUrl(src).catch(console.error); }}
    className="my-1 block min-h-8 min-w-[64px] max-w-full overflow-hidden rounded-md border border-border-default bg-bg-card text-meta text-text-secondary hover:border-border-strong">
    <img src={src} alt={alt ?? ''} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)}
      className="block max-h-[320px] max-w-full object-contain" />
  </button>;
}

export interface ChatMarkdownProps {
  text: string;
  meshId: number;
  basePath?: string;
  githubUrl?: string | null;
}

function ChatMarkdown({ text, meshId, basePath, githubUrl }: ChatMarkdownProps) {
  const plugins = useMemo(() => githubUrl ? [remarkGfm, remarkIssueReferences(githubUrl)] : [remarkGfm], [githubUrl]);
  const components = useMemo<Components>(() => ({
    a: ({ href, children }) => {
      if (!href) return <span>{children}</span>;
      if (BUILDMESH_LINK.test(href)) {
        return <button type="button" className="min-h-6 text-accent-violet-strong underline underline-offset-2"
          onClick={() => { followBuildmeshLink(href, meshId); }}>{children}</button>;
      }
      if (isWebUrl(href)) {
        return <SafeLink url={href} title={href} className="text-text-primary underline decoration-border-strong underline-offset-2 hover:decoration-text-secondary">{children}</SafeLink>;
      }
      if (href.startsWith('#')) return <span>{children}</span>;
      const path = filePathFromLink(href);
      return path && basePath ? <FileButton path={path} basePath={basePath}>{children}</FileButton> : <span>{children}</span>;
    },
    img: ({ src, alt }) => <ChatImage src={typeof src === 'string' ? src : undefined} alt={alt} />,
    code: ({ className, children }) => {
      const value = String(children ?? '');
      const block = /language-/.test(className ?? '') || value.includes('\n');
      if (block) return <code className={className}>{children}</code>;
      const path = filePathFromCode(value);
      if (path && basePath) return <FileButton path={path} basePath={basePath}>{children}</FileButton>;
      return <code className="rounded-sm bg-bg-card px-1 font-mono text-meta text-text-primary">{children}</code>;
    },
    pre: ({ children }) => <pre className="my-1 max-h-[320px] overflow-auto rounded-md border border-border-subtle bg-bg-input p-2 font-mono text-meta text-text-primary">{children}</pre>,
    table: ({ children }) => <div className="my-1 max-w-full overflow-x-auto"><table>{children}</table></div>,
  }), [meshId, basePath]);
  return <div className="chat-markdown min-w-0 break-words">
    <ReactMarkdown remarkPlugins={plugins} urlTransform={url => BUILDMESH_LINK.test(url) ? url : defaultUrlTransform(url)}
      components={components}>{text}</ReactMarkdown>
  </div>;
}

export default memo(ChatMarkdown);
