import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearOfOverlays, measurePlacement } from '../../src/components/Browser/browserPlacement';

const PAGE = { left: 100, top: 100, right: 900, bottom: 700 };
const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });

function mount(html: string, rects: Record<string, ReturnType<typeof box>>): Element {
  document.body.innerHTML = html;
  for (const [id, rect] of Object.entries(rects)) {
    vi.spyOn(document.getElementById(id)!, 'getBoundingClientRect').mockReturnValue(
      { ...rect, width: rect.right - rect.left, height: rect.bottom - rect.top } as DOMRect);
  }
  return document.getElementById('page')!;
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  delete (document as Partial<Document>).elementFromPoint;
});

describe('clearOfOverlays', () => {
  it('ignores overlays that do not touch the page', () => {
    expect(clearOfOverlays(PAGE, [box(0, 0, 90, 700)])).toEqual(PAGE);
  });
  it('ends the page above a toast in its lower half', () => {
    expect(clearOfOverlays(PAGE, [box(600, 560, 890, 620), box(600, 500, 890, 550)])).toEqual({ ...PAGE, bottom: 500 });
  });
  it('hides the page for a menu that opens over its top', () => {
    expect(clearOfOverlays(PAGE, [box(700, 90, 890, 250)])).toBeNull();
  });
});

describe('measurePlacement', () => {
  it('reports the visible part of a clipped pane as viewport fractions', () => {
    const page = mount('<div id="clip" style="overflow: hidden"><div id="page"></div></div>', {
      clip: box(0, 0, 512, 768), page: box(256, 192, 1024, 768),
    });
    vi.stubGlobal('innerWidth', 1024);
    vi.stubGlobal('innerHeight', 768);
    expect(measurePlacement(page)).toEqual({ x: 0.25, y: 0.25, width: 0.25, height: 0.75 });
    vi.unstubAllGlobals();
  });
  it('hides a pane that has no size', () => {
    expect(measurePlacement(mount('<div id="page"></div>', { page: box(0, 0, 0, 0) }))).toBeNull();
  });
  it('hides the page under an open menu and under an unlabelled cover', () => {
    const page = mount('<div id="page"></div><div id="menu" role="menu"></div><div id="cover"></div>', {
      page: PAGE, menu: box(700, 90, 890, 250),
    });
    expect(measurePlacement(page)).toBeNull();
    document.getElementById('menu')!.remove();
    expect(measurePlacement(page)).not.toBeNull();
    document.elementFromPoint = () => document.getElementById('cover');
    expect(measurePlacement(page)).toBeNull();
  });
});
