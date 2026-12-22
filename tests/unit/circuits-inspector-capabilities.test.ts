/**
 * Inspector helpers over the generated harness catalog (ADR-0037).
 *
 * Capability *values* are owned by Rust adapters and emitted into
 * `src/types/generated/HarnessCapabilitiesTable.ts`. This file must not
 * re-state those values as hand-typed literals — that was the placebo
 * drift gate this slice retires. Tests here cover lookup/effort logic
 * and the "no hand-copied capability table in src/" invariant.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  effortAllowedFor,
  getCapabilitiesFor,
  HARNESS_CAPABILITIES,
  HARNESS_IDS,
  HARNESS_LABEL,
  HARNESS_PROFILE_ALIASES,
} from '../../src/components/Circuits/harnessCapabilities';
// The eligibility predicate reads the narrow generated artifact so the
// surfaces rendered on first paint do not carry the full catalogue
// (issue #2757, bundle size).
import { blocksReviewCircuit } from '../../src/components/Circuits/harnessReviewEligibility';
import type { HarnessCapabilities } from '../../src/types/generated/HarnessCapabilities';
import {
  HARNESS_CATALOG,
  type InspectorHarnessId,
} from '../../src/types/generated/HarnessCapabilitiesTable';
import { HARNESS_REVIEW_ELIGIBILITY } from '../../src/types/generated/HarnessReviewEligibility';

const srcRoot = join(dirname(fileURLToPath(import.meta.url)), '../../src');

function walkTsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) return walkTsFiles(path);
    return name.endsWith('.ts') || name.endsWith('.tsx') ? [path] : [];
  });
}

function fixtureCaps(overrides: Partial<HarnessCapabilities> & Pick<HarnessCapabilities, 'effort_control'>): HarnessCapabilities {
  return {
    harness_id: 'fixture',
    supports_resume: false,
    background_inference: null,
    auto_resume_on_startup: false,
    requires_attention_hook: false,
    attention_capability: { kind: 'none' },
    supports_passive_turn_watcher: false,
    supports_native_turn_pull: false,
    supports_result_file_handoff: false,
    produces_readable_transcript: false,
    supports_model_override: false, supports_model_effort_discovery: false,
    supports_agent: false,
    supports_effort_override: overrides.effort_control.kind !== 'none',
    supports_extra_args: false,
    supports_prefill: false,
    is_plain_terminal: false,
    available_on: [],
    ...overrides,
  };
}

describe('generated harness catalog (ADR-0037)', () => {
  it('exports every catalog id with a label and a capability row', () => {
    expect(HARNESS_IDS.length).toBeGreaterThan(0);
    expect(HARNESS_IDS).toEqual(HARNESS_CATALOG.ids);
    for (const id of HARNESS_IDS) {
      expect(HARNESS_LABEL[id], `missing label for ${id}`).toMatch(/^[A-Z]/);
      expect(HARNESS_CAPABILITIES[id], `missing capability entry for ${id}`).toBeDefined();
      expect(HARNESS_CAPABILITIES[id].harness_id).toBe(id);
    }
  });

  it('maps the claude profile id to the anthropic adapter', () => {
    expect(HARNESS_PROFILE_ALIASES.claude).toBe('anthropic');
    expect(getCapabilitiesFor('claude')).toBe(HARNESS_CAPABILITIES.anthropic);
  });
});

describe('getCapabilitiesFor', () => {
  it('returns null for empty, missing, and unknown ids', () => {
    expect(getCapabilitiesFor(null)).toBeNull();
    expect(getCapabilitiesFor(undefined)).toBeNull();
    expect(getCapabilitiesFor('')).toBeNull();
    expect(getCapabilitiesFor('not-a-harness')).toBeNull();
  });

  it('returns the generated row for a catalog id', () => {
    const id = HARNESS_IDS[0] as InspectorHarnessId;
    expect(getCapabilitiesFor(id)).toBe(HARNESS_CAPABILITIES[id]);
  });
});

describe('effortAllowedFor', () => {
  it('returns [] when effort control is none', () => {
    expect(effortAllowedFor(fixtureCaps({ effort_control: { kind: 'none' } }))).toEqual([]);
  });

  it('returns the closed vocabulary', () => {
    expect(
      effortAllowedFor(fixtureCaps({ effort_control: { kind: 'closed', allowed: ['low', 'high'] } })),
    ).toEqual(['low', 'high']);
  });

  it('returns the inline-config vocabulary', () => {
    expect(
      effortAllowedFor(
        fixtureCaps({
          effort_control: { kind: 'inline_config', key: 'model_reasoning_effort', allowed: ['none', 'xhigh'] },
        }),
      ),
    ).toEqual(['none', 'xhigh']);
  });
});

describe('blocksReviewCircuit', () => {
  it('blocks the plain shell and Freebuff among shipped harnesses', () => {
    expect(blocksReviewCircuit('terminal')).toBe(true);
    expect(blocksReviewCircuit('freebuff')).toBe(true);
  });

  it('allows a harness with a native hook, a passive turn watcher or a result-file handoff', () => {
    for (const id of ['anthropic', 'codex', 'commandcode', 'muse', 'cline', 'dsh', 'perch', 'devin']) {
      expect(blocksReviewCircuit(id), id).toBe(false);
    }
  });

  it('resolves legacy and empty ids the provider column still carries', () => {
    // `AgentNode.provider` is opaque and predates the harness/provider split.
    // Empty is documented as "anthropic" for this column, and the rest of the
    // frontend already accepts this same alias set (`harnessIdFromProvider` in
    // the Inspector).
    expect(blocksReviewCircuit('')).toBe(false);
    expect(blocksReviewCircuit('claude_code')).toBe(false);
    expect(blocksReviewCircuit('antigravity')).toBe(false);
    expect(blocksReviewCircuit('minimax-code')).toBe(false);
    expect(blocksReviewCircuit('command-code')).toBe(false);
    expect(blocksReviewCircuit('cmdc')).toBe(false);
    expect(blocksReviewCircuit('deepseek')).toBe(false);
    expect(blocksReviewCircuit('deepseek-harness')).toBe(false);
  });

  it('resolves a Proxied Spawn Option id under its harness half', () => {
    expect(blocksReviewCircuit('claude:minimax')).toBe(false);
    // Issue #1775: Cline now provisions a native hook, so it is eligible.
    expect(blocksReviewCircuit('cline:some-account')).toBe(false);
    expect(blocksReviewCircuit('freebuff:some-account')).toBe(true);
    expect(blocksReviewCircuit('terminal:some-account')).toBe(true);
  });

  it('normalises case and whitespace', () => {
    expect(blocksReviewCircuit('  Terminal  ')).toBe(true);
    expect(blocksReviewCircuit('  DeepSeek  ')).toBe(false);
    expect(blocksReviewCircuit('CLINE')).toBe(false);
    expect(blocksReviewCircuit('  Codex ')).toBe(false);
  });

  it('does not block an id it cannot resolve', () => {
    // User-defined harness profile ids live in this column and resolve to a
    // real executor at the spawn seam. Blocking them would take a working
    // review away from the user, so only positively-judged harnesses block.
    expect(blocksReviewCircuit('my-custom-profile')).toBe(false);
    expect(blocksReviewCircuit(null)).toBe(false);
    expect(blocksReviewCircuit(undefined)).toBe(false);
  });
});

/**
 * Partition pin. The UI gate (the node title-bar review control and the
 * reviewer provider pickers) is only as correct as this predicate, and the
 * predicate is only as correct as the generated flags behind it. Naming the
 * blocked set means a Rust-side flag flip that would silently open or close a
 * reviewer slot trips here instead of shipping.
 */
describe('review-circuit eligibility across the shipped catalog', () => {
  it('admits every harness that can yield a turn', () => {
    expect(HARNESS_IDS.filter(id => !blocksReviewCircuit(id)))
      .toEqual(HARNESS_IDS.filter(id => !['freebuff', 'claude-cloud', 'terminal'].includes(id)));
  });

  it('admits the harnesses with no lifecycle only through their result file', () => {
    const fileOnly = HARNESS_IDS.filter(id => {
      const caps = HARNESS_CAPABILITIES[id];
      return !caps.requires_attention_hook
        && !caps.supports_passive_turn_watcher
        && !caps.supports_native_turn_pull
        && !caps.is_plain_terminal;
    });
    expect(fileOnly).toEqual(['dsh', 'freebuff', 'claude-cloud']);
    expect(HARNESS_CAPABILITIES.dsh.supports_result_file_handoff).toBe(true);
    expect(HARNESS_CAPABILITIES.freebuff.supports_result_file_handoff).toBe(false);
    expect(blocksReviewCircuit('dsh')).toBe(false);
    expect(blocksReviewCircuit('freebuff')).toBe(true);
  });

  it('excludes only the plain shell, Freebuff and Claude Cloud', () => {
    expect(HARNESS_IDS.filter(id => blocksReviewCircuit(id))).toEqual(['freebuff', 'claude-cloud', 'terminal']);
  });
});

/**
 * The narrow eligibility artifact and the full catalogue are two views of one
 * Rust source. If a flag disagreed between them, the surfaces rendered on
 * first paint (the node review button, the Spawn Menu) would answer
 * differently from the Inspector, and the backend's own compatibility gate
 * (`circuit::compatibility::harness_has_turn_signal`) would disagree with
 * both.
 */
describe('the narrow eligibility artifact agrees with the full catalogue', () => {
  it('mirrors every eligibility flag for every catalog id', () => {
    for (const id of HARNESS_IDS) {
      const caps = HARNESS_CAPABILITIES[id];
      const flags = HARNESS_REVIEW_ELIGIBILITY[id];
      expect(flags, `missing eligibility row for ${id}`).toBeDefined();
      expect(flags.is_plain_terminal, id).toBe(caps.is_plain_terminal);
      expect(flags.requires_attention_hook, id).toBe(caps.requires_attention_hook);
      expect(flags.supports_passive_turn_watcher, id).toBe(caps.supports_passive_turn_watcher);
      expect(flags.supports_native_turn_pull, id).toBe(caps.supports_native_turn_pull);
      expect(flags.supports_result_file_handoff, id).toBe(caps.supports_result_file_handoff);
    }
  });

  it('covers exactly the catalog ids', () => {
    expect(Object.keys(HARNESS_REVIEW_ELIGIBILITY).sort()).toEqual([...HARNESS_IDS].sort());
  });
});

describe('no hand-typed capability table in src/', () => {
  it('does not assign supports_model_override literals outside generated artifacts', () => {
    const generated = `${relative(srcRoot, join(srcRoot, 'types/generated')).replaceAll('\\', '/')}/`;
    const violations: string[] = [];
    const assign = /supports_model_override\s*:/;
    for (const file of walkTsFiles(srcRoot)) {
      const rel = relative(srcRoot, file).replaceAll('\\', '/');
      if (rel.startsWith(generated) || rel.startsWith('types/generated/')) continue;
      const text = readFileSync(file, 'utf8');
      text.split('\n').forEach((line, i) => {
        if (assign.test(line)) {
          violations.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations, `hand-typed capability literals remain:\n${violations.join('\n')}`).toEqual([]);
  });
});
