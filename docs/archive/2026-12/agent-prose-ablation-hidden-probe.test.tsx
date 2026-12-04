import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { AiContextSection } from '../../src/components/Probe/AiContextSection';
import type { AiContextStatus } from '../../src/lib/tauri';

const STATUS: AiContextStatus = {
  claude_md_exists: true,
  agents_md_exists: false,
  skills_dir_exists: true,
  skill_count: 28,
  agents_skills_exists: false,
  gitignore_has_agent_patterns: false,
};

function rows(nodes: HTMLElement[]) {
  return nodes.map((node) => node.closest('div')!).filter(Boolean);
}
async function renderCard() {
  vi.mocked(invoke).mockImplementation((cmd: string) => {
    if (cmd === 'detect_ai_context') return Promise.resolve(STATUS);
    return Promise.resolve({});
  });
  render(<AiContextSection meshId={1} meshPath="/repo" isAuthenticated={true} />);
  const labels = [
    await screen.findByText('CLAUDE.md'),
    await screen.findByText('.claude/skills'),
    await screen.findByText('.gitignore'),
  ] as HTMLElement[];
  return rows(labels);
}

describe('AI context portability overflow probes', () => {
  beforeEach(() => vi.mocked(invoke).mockReset());
  it('status rows wrap', async () => {
    for (const row of await renderCard()) expect(row.className).toContain('flex-wrap');
  });
  it('status rows may shrink inside the card', async () => {
    for (const row of await renderCard()) expect(row.className).toContain('min-w-0');
  });
  it('status rows do not truncate hidden information', async () => {
    for (const row of await renderCard()) expect(row.className).not.toContain('truncate');
  });
  it('unspaced destination identifiers break anywhere', async () => {
    await renderCard();
    expect(screen.getByText('.agents/skills').className).toContain('break-all');
  });
  it('prose labels break on words', async () => {
    await renderCard();
    expect(screen.getByText('(agent harness runtime rules)').className).toContain('break-words');
  });
  it('long generated counts break on words', async () => {
    await renderCard();
    expect(screen.getByText('(will create, 28 skills)').className).toContain('break-words');
  });
});
