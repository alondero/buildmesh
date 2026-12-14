
const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'md', 'mdx', 'rs', 'toml', 'yaml', 'yml', 'css', 'scss', 'html',
  'py', 'go', 'java', 'kt', 'kts', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php', 'sh', 'ps1', 'sql', 'txt',
  'lock', 'xml', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'log', 'env', 'ini', 'cfg', 'gradle', 'vue', 'svelte',
]);

const PATH_SHAPE = /^(?:~\/|\.{1,2}\/|\/|[A-Za-z]:[\\/])?[\w@.+-]+(?:[\\/][\w@.+[\]()-]+)*$/;
const LINE_SUFFIX = /:(\d+)(?::\d+)?$/;

export function filePathFromCode(code: string): string | null {
  const text = code.trim();
  if (!text || text.length > 260 || /\s/.test(text)) return null;
  const path = text.replace(LINE_SUFFIX, '');
  if (!PATH_SHAPE.test(path)) return null;
  const name = path.split(/[\\/]/).pop() ?? '';
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (!CODE_EXTENSIONS.has(extension)) return null;
  return path;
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
  let decoded: string;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    return null;
  }
  return filePathFromCode(decoded);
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
