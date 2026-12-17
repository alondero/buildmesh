import { Children, isValidElement, memo, useMemo, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { BUILDMESH_LINK, followBuildmeshLink } from '../../CommandOmnibar/CompanionResponse';
import { SafeLink } from '../../shared/SafeLink';
import { fileName, fileReference, findIssueReferences, isImagePath, isWebUrl, resolveChatPath, type FileReference } from './chatText';
import { FileButton, LocalImage, WebImage, type ChatFileSource } from './ChatMedia';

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

function textOf(children: ReactNode): string {
  return Children.toArray(children).map(child => {
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    if (isValidElement<{ children?: ReactNode }>(child)) return textOf(child.props.children);
    return '';
  }).join('');
}

function confined(reference: FileReference | null, basePath: string | undefined): FileReference | null {
  return reference && resolveChatPath(reference.path, basePath) ? reference : null;
}

export interface ChatMarkdownProps {
  text: string;
  meshId: number;
  nodeId?: number | null;
  basePath?: string;
  githubUrl?: string | null;
}

function ChatMarkdown({ text, meshId, nodeId = null, basePath, githubUrl }: ChatMarkdownProps) {
  const plugins = useMemo(() => githubUrl ? [remarkGfm, remarkIssueReferences(githubUrl)] : [remarkGfm], [githubUrl]);
  const components = useMemo<Components>(() => {
    const source: ChatFileSource = { meshId, nodeId };
    return {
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
        const reference = confined(fileReference(href, { link: true }), basePath);
        if (!reference) return <span>{children}</span>;
        if (isImagePath(reference.path)) return <LocalImage source={source} path={reference.path} alt={textOf(children) || undefined} label={children} />;
        return <FileButton source={source} path={reference.path} line={reference.line}>{children}</FileButton>;
      },
      img: ({ src, alt }) => {
        const url = typeof src === 'string' ? src : '';
        if (/^https?:/i.test(url)) return <WebImage src={url} alt={alt} />;
        const reference = url ? confined(fileReference(url, { link: true }), basePath) : null;
        if (reference && isImagePath(reference.path)) return <LocalImage source={source} path={reference.path} alt={alt || undefined} />;
        return <span className="text-text-muted">[{alt || 'image'}]</span>;
      },
      code: ({ className, children }) => {
        const value = String(children ?? '');
        const block = /language-/.test(className ?? '') || value.includes('\n');
        if (block) return <code className={className}>{children}</code>;
        const reference = basePath ? fileReference(value) : null;
        const plain = <code title={reference ? `${reference.path} is outside this checkout` : undefined}
          className="rounded-sm bg-bg-card px-1 font-mono text-meta text-text-primary">{children}</code>;
        if (reference && confined(reference, basePath)) {
          if (isImagePath(reference.path)) {
            return <LocalImage source={source} path={reference.path} alt={fileName(reference.path)}
              label={<code className="rounded-sm bg-bg-card px-1 font-mono text-meta text-text-primary">{children}</code>} />;
          }
          return <FileButton source={source} path={reference.path} line={reference.line}>{children}</FileButton>;
        }
        return plain;
      },
      pre: ({ children }) => <pre className="my-1 max-h-[320px] overflow-auto rounded-md border border-border-subtle bg-bg-input p-2 font-mono text-meta text-text-primary">{children}</pre>,
      table: ({ children }) => <div className="my-1 max-w-full overflow-x-auto"><table>{children}</table></div>,
    };
  }, [meshId, nodeId, basePath]);
  return <div className="chat-markdown min-w-0 break-words">
    <ReactMarkdown remarkPlugins={plugins} urlTransform={url => BUILDMESH_LINK.test(url) ? url : defaultUrlTransform(url)}
      components={components}>{text}</ReactMarkdown>
  </div>;
}

export default memo(ChatMarkdown);
