import { describe, expect, it } from 'vitest';
import { hardcodedColourViolations } from '../../scripts/check-hardcoded-colours.mjs';

const all = (source: string) => new Set(source.split('\n').map((_, index) => index + 1));

describe('hardcoded colour guard', () => {
  it('flags hex and rgba literals added to a component', () => {
    const source = [
      "export const A = () => <div className=\"text-[#ff4d4d]\" />;",
      "export const B = () => <div style={{ background: 'rgba(0, 0, 0, 0.4)' }} />;",
    ].join('\n');

    const failures = hardcodedColourViolations('src/components/Example.tsx', source, all(source));

    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain('src/components/Example.tsx:1');
    expect(failures[0]).toContain('"#ff4d4d"');
    expect(failures[1]).toContain('rgba(');
  });

  it('only reports added lines, so untouched legacy literals stay exempt', () => {
    const source = 'const old = "#123456";\nconst fresh = "#abcdef";';

    const failures = hardcodedColourViolations('src/components/Legacy.tsx', source, new Set([2]));

    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(':2:');
  });

  it('honours the per-line opt-out with a reason', () => {
    const source = 'const chart = "#3ddc84"; // allow-hex-colour: mirrors the Cline brand chip';

    expect(hardcodedColourViolations('src/components/Chart.tsx', source, all(source))).toEqual([]);
  });

  it('leaves non-component files alone', () => {
    const source = 'export const hex = "#3ddc84";\nexport const tint = "rgba(0,0,0,0.2)";';

    expect(hardcodedColourViolations('src/lib/status.ts', source, all(source))).toEqual([]);
    expect(hardcodedColourViolations('scripts/build.mjs', source, all(source))).toEqual([]);
  });

  it('does not flag anchors or plain text', () => {
    const source = 'export const A = () => <a href="#usage-anchor">docs</a>;';

    expect(hardcodedColourViolations('src/components/Example.tsx', source, all(source))).toEqual([]);
  });
});
