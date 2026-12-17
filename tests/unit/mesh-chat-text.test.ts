import { describe, expect, it } from 'vitest';
import { fileReference, filePathFromCode, filePathFromLink, findIssueReferences, isImagePath, isWebUrl, resolveChatPath } from '../../src/components/Mesh/chat/chatText';

describe('fileReference', () => {
  it('keeps the referenced line beside the path', () => {
    expect(fileReference('crates/core/src/pty/mod.rs:120')).toEqual({ path: 'crates/core/src/pty/mod.rs', line: 120 });
    expect(fileReference('./docs/guide.md:4:2')).toEqual({ path: './docs/guide.md', line: 4 });
    expect(fileReference('docs/guide.md')).toEqual({ path: 'docs/guide.md', line: null });
    expect(fileReference('docs/my%20guide.md', { link: true })).toBeNull();
    expect(fileReference('docs/guide.md:12', { link: true })).toEqual({ path: 'docs/guide.md', line: 12 });
    expect(fileReference('npm run verify')).toBeNull();
  });

  it('tells image files from other files by extension', () => {
    expect(isImagePath('docs/pr-screenshots/x/after.png')).toBe(true);
    expect(isImagePath('C:\\repo\\shot.JPEG')).toBe(true);
    expect(isImagePath('diagram.svg')).toBe(true);
    expect(isImagePath('docs/guide.md')).toBe(false);
    expect(isImagePath('png')).toBe(false);
  });
});

describe('filePathFromCode', () => {
  it('recognises paths with a directory and strips a line suffix', () => {
    expect(filePathFromCode('src/components/Terminal/TerminalManager.ts')).toBe('src/components/Terminal/TerminalManager.ts');
    expect(filePathFromCode('crates/core/src/pty/mod.rs:120')).toBe('crates/core/src/pty/mod.rs');
    expect(filePathFromCode('./docs/guide.md:4:2')).toBe('./docs/guide.md');
    expect(filePathFromCode('C:\\repo\\src\\main.rs')).toBe('C:\\repo\\src\\main.rs');
    expect(filePathFromCode('/home/user/repo/notes.md')).toBe('/home/user/repo/notes.md');
    expect(filePathFromCode('build/run.bat')).toBeNull();
    expect(filePathFromCode('./setup.exe')).toBeNull();
  });

  it('accepts a bare file name only with a known extension', () => {
    expect(filePathFromCode('package.json')).toBe('package.json');
    expect(filePathFromCode('DESIGN.md')).toBe('DESIGN.md');
    expect(filePathFromCode('array.map')).toBeNull();
    expect(filePathFromCode('useState')).toBeNull();
  });

  it('leaves commands, identifiers and prose alone', () => {
    expect(filePathFromCode('npm run verify')).toBeNull();
    expect(filePathFromCode('WEBGL_lose_context')).toBeNull();
    expect(filePathFromCode('origin/main')).toBeNull();
    expect(filePathFromCode('')).toBeNull();
    expect(filePathFromCode('https://example.com/a.ts')).toBeNull();
  });
});

describe('resolveChatPath', () => {
  it('resolves a relative path against the author\'s checkout', () => {
    expect(resolveChatPath('src/a.ts', '/home/user/repo')).toBe('/home/user/repo/src/a.ts');
    expect(resolveChatPath('./src/a.ts', '/home/user/repo/')).toBe('/home/user/repo/src/a.ts');
    expect(resolveChatPath('src\\a.ts', 'C:\\repo')).toBe('C:\\repo\\src\\a.ts');
  });

  it('keeps an absolute path only inside the checkout', () => {
    expect(resolveChatPath('/home/user/repo/src/a.ts', '/home/user/repo')).toBe('/home/user/repo/src/a.ts');
    expect(resolveChatPath('C:/Repo/src/a.ts', 'C:\\repo')).toBe('C:/Repo/src/a.ts');
    expect(resolveChatPath('/etc/hosts', '/home/user/repo')).toBeNull();
    expect(resolveChatPath('/home/user/repo-other/a.ts', '/home/user/repo')).toBeNull();
  });

  it('refuses home, traversal, network and unresolvable paths', () => {
    expect(resolveChatPath('~/notes.md', '/home/user/repo')).toBeNull();
    expect(resolveChatPath('../other/a.ts', '/home/user/repo')).toBeNull();
    expect(resolveChatPath('/home/user/repo/../x.ts', '/home/user/repo')).toBeNull();
    expect(resolveChatPath('//evil.example/x.md', '/home/user/repo')).toBeNull();
    expect(resolveChatPath('\\\\server\\share\\a.md', 'C:\\repo')).toBeNull();
    expect(resolveChatPath('src/a.ts', undefined)).toBeNull();
  });

  it('reads a file path from a link target and survives a malformed escape', () => {
    expect(filePathFromLink('docs/my%20guide.md')).toBeNull();
    expect(filePathFromLink('docs/guide.md:12')).toBe('docs/guide.md');
    expect(filePathFromLink('docs/%FF.md')).toBeNull();
    expect(filePathFromLink('//evil.example/x.md')).toBeNull();
  });
});

describe('message references', () => {
  it('finds issue numbers in prose but not inside words or anchors', () => {
    const text = 'Fixes #12, see (#345) and issue#9 at example.com/page#77; colour #fff';
    expect(findIssueReferences(text).map(span => [text.slice(span.start, span.end), span.number])).toEqual([['#12', 12], ['#345', 345]]);
    expect(findIssueReferences('#7 first')).toEqual([{ start: 0, end: 2, number: 7 }]);
    expect(findIssueReferences('step #1-of-3')).toEqual([]);
  });

  it('tells web addresses from files', () => {
    expect(isWebUrl('https://github.com/acme/demo/pull/1')).toBe(true);
    expect(isWebUrl('mailto:dev@example.com')).toBe(true);
    expect(isWebUrl('docs/guide.md')).toBe(false);
  });
});
