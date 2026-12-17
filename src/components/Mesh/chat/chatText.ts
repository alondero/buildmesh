
const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'md', 'mdx', 'rs', 'toml', 'yaml', 'yml', 'css', 'scss', 'html',
  'py', 'go', 'java', 'kt', 'kts', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php', 'sh', 'ps1', 'sql', 'txt',
  'lock', 'xml', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'log', 'env', 'ini', 'cfg', 'gradle', 'vue', 'svelte',
]);

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);

const PATH_SHAPE = /^(?:~\/|\.{1,2}\/|\/|[A-Za-z]:[\\/])?[\w@.+-]+(?:[\\/][\w@.+[\]()-]+)*$/;
const LINE_SUFFIX = /:(\d+)(?::\d+)?$/;

export interface FileReference {
  path: string;
  line: number | null;
}

export function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function extensionOf(path: string): string {
  const name = fileName(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function isImagePath(path: string): boolean {
  return IMAGE_EXTENSIONS.has(extensionOf(path));
}

export function fileReference(text: string, options: { link?: boolean } = {}): FileReference | null {
  let value = text;
  if (options.link) {
    try {
      value = decodeURIComponent(text);
    } catch {
      return null;
    }
  }
  value = value.trim();
  if (!value || value.length > 260 || /\s/.test(value)) return null;
  const suffix = LINE_SUFFIX.exec(value);
  const path = suffix ? value.slice(0, suffix.index) : value;
  if (!PATH_SHAPE.test(path) || !CODE_EXTENSIONS.has(extensionOf(path))) return null;
  return { path, line: suffix ? Number(suffix[1]) : null };
}

export function filePathFromCode(code: string): string | null {
  return fileReference(code)?.path ?? null;
}

export function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\');
}

function comparable(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function resolveChatPath(path: string, basePath: string | undefined): string | null {
  if (!basePath || /^(?:\/\/|\\\\|~)/.test(path)) return null;
  if (path.split(/[\\/]/).includes('..')) return null;
  if (isAbsolutePath(path)) {
    return comparable(path).startsWith(`${comparable(basePath)}/`) ? path : null;
  }
  const separator = basePath.includes('\\') && !basePath.includes('/') ? '\\' : '/';
  const relative = path.replace(/^\.[\\/]/, '');
  return `${basePath.replace(/[\\/]+$/, '')}${separator}${relative}`;
}

export function filePathFromLink(href: string): string | null {
  return fileReference(href, { link: true })?.path ?? null;
}

export function isWebUrl(href: string): boolean {
  return /^(https?:|mailto:)/i.test(href);
}

export function findIssueReferences(text: string): { start: number; end: number; number: number }[] {
  const spans: { start: number; end: number; number: number }[] = [];
  const pattern = /(^|[\s([{,;:])#(\d{1,7})(?![\w-])/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const start = match.index + match[1].length;
    spans.push({ start, end: start + 1 + match[2].length, number: Number(match[2]) });
  }
  return spans;
}
