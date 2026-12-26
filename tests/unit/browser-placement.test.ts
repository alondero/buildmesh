import { afterEach, describe, expect, it, vi } from 'vitest';
import { setClippedAway } from '../../src/lib/topLayer';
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
    expect(measurePlacement(page)).toEqual({ bounds: { x: 0.25, y: 0.25, width: 0.25, height: 0.75 }, cutouts: [] });
    vi.unstubAllGlobals();
  });
  it('hides a pane that has no size', () => {
    expect(measurePlacement(mount('<div id="page"></div>', { page: box(0, 0, 0, 0) }))).toBeNull();
  });
  it('keeps the page while the menu over it is clipped away with its trigger', () => {
    const page = mount('<div id="page"></div><div id="menu" role="menu"></div>', {
      page: PAGE, menu: box(700, 90, 890, 250),
    });
    const menu = document.getElementById('menu')!;
    expect(measurePlacement(page)).toBeNull();
    setClippedAway(menu, true);
    expect(measurePlacement(page)).not.toBeNull();
    setClippedAway(menu, false);
    expect(measurePlacement(page)).toBeNull();
  });
  it('keeps the page and cuts out the part of a tooltip that is over it', () => {
    vi.stubGlobal('innerWidth', 1000);
    vi.stubGlobal('innerHeight', 1000);
    const page = mount('<div id="page"></div><div id="tip" role="tooltip"></div>', {
      page: PAGE, tip: box(700, 200, 950, 400),
    });
    document.elementFromPoint = () => document.getElementById('tip');
    expect(measurePlacement(page)).toEqual({
      bounds: { x: 0.1, y: 0.1, width: 0.8, height: 0.6 },
      cutouts: [{ x: 0.7, y: 0.2, width: 0.2, height: 0.2 }],
    });
    vi.unstubAllGlobals();
  });
  it('cuts out the settled size of a tooltip that is still scaling in', () => {
    vi.stubGlobal('innerWidth', 1000);
    vi.stubGlobal('innerHeight', 1000);
    const page = mount('<div id="page"></div><div id="tip" role="tooltip"></div>', {
      page: PAGE, tip: box(500, 200, 692, 296),
    });
    const tip = document.getElementById('tip')!;
    Object.defineProperties(tip, {
      offsetWidth: { value: 200 }, offsetHeight: { value: 100 }, getAnimations: { value: () => [{}] },
    });
    vi.stubGlobal('DOMRect', class {
      right: number; bottom: number;
      constructor(public left: number, public top: number, public width: number, public height: number) {
        this.right = left + width; this.bottom = top + height;
      }
    });
    expect(measurePlacement(page)?.cutouts).toEqual([{ x: 0.5, y: 0.2, width: 0.2, height: 0.1 }]);
    vi.unstubAllGlobals();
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
