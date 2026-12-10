import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GroupedProviderMenu } from '../../src/components/Providers/GroupedProviderMenu';
import { __resetHarnessLoginsForTests, publishHarnessLogins } from '../../src/hooks/useHarnessLogins';
import type { SpawnOption } from '../../src/lib/groups';
import type { HarnessLoginStatus } from '../../src/lib/tauri/provider';

function harness(id: string, label: string): SpawnOption {
  return { id, label, harness_id: id, provider_id: null, is_proxied: false, group_key: id, icon: id, color: '', runtime: 'windows' };
}

function recipe(parent: SpawnOption, id: string, name: string, loginId?: string): SpawnOption {
  return {
    ...parent, id, label: name,
    configuration: { id, name, spawn_option_id: parent.id, login_id: loginId, model: null, effort: null, extra_args: null },
  };
}

function login(id: string, label: string, signedIn = true): HarnessLoginStatus {
  return { id, label, harness_id: 'codex', home: '', is_default: id === 'default', signed_in: signedIn, email: null };
}

const claude = harness('claude', 'Claude Code');
const codex = harness('codex', 'Codex');
const terminal = harness('terminal', 'Terminal');
const claudeReview = recipe(claude, 'launch/claude-review', 'Review');
const codexReview = recipe(codex, 'launch/codex-review', 'Review', 'work');
const codexLegacy = { ...recipe(codex, 'launch/legacy', 'Review Legacy'), unavailable_reason: 'Model unavailable' };
const providers = [
  claude, ...Array.from({ length: 10 }, (_, i) => harness(`harness-${i}`, `Harness ${i + 1}`)), codex, terminal,
  claudeReview, codexReview, codexLegacy,
];

function searchBox() {
  return screen.getByRole('combobox', { name: 'Search launch choices' });
}

function activeChoice() {
  const id = searchBox().getAttribute('aria-activedescendant');
  return id ? document.getElementById(id) : null;
}

describe('shared launch choice search', () => {

  it('carries a static live-status limit into search results', async () => {
    const perch = {
      ...harness('perch', 'Perch'),
      capabilities: { requires_attention_hook: false, supports_passive_turn_watcher: false, is_plain_terminal: false },
    } as SpawnOption;
    const user = userEvent.setup();
    render(<GroupedProviderMenu providers={[perch]} onSelect={vi.fn()} />);
    await user.type(searchBox(), 'perch');
    const option = screen.getByRole('option', { name: 'Perch' });
    expect(option.textContent).toContain('Limited live status');
    expect(option.getAttribute('aria-describedby')).toBeTruthy();
  });
  beforeEach(__resetHarnessLoginsForTests);

  it('opens with an initial configuration search and its exact recipe active', async () => {
    publishHarnessLogins([login('default', 'Default'), login('work', 'Work')]);
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(<GroupedProviderMenu providers={providers} initialProviderId="codex" initialConfigurationId="launch/codex-review" onSelect={onSelect} />);

    expect((searchBox() as HTMLInputElement).value).toBe('Codex Review');
    expect(activeChoice()).toBe(screen.getByRole('option', { name: 'Review Codex · Work' }));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(searchBox());
    fireEvent.keyDown(searchBox(), { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('codex', false, 'launch/codex-review', 'work');
  });

  it('keeps the exact recipe active when Harness Logins arrive after the catalogue', async () => {
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(<GroupedProviderMenu providers={providers} initialProviderId="codex" initialConfigurationId="launch/codex-review" onSelect={onSelect} />);
    expect(activeChoice()).toBe(screen.getByRole('option', { name: 'Review Codex' }));

    act(() => publishHarnessLogins([login('default', 'Default'), login('work', 'Work')]));

    expect(activeChoice()).toBe(screen.getByRole('option', { name: 'Review Codex · Work' }));
    fireEvent.keyDown(searchBox(), { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('codex', false, 'launch/codex-review', 'work');
  });

  it('applies an initial configuration when the provider catalogue arrives after mount', () => {
    publishHarnessLogins([login('default', 'Default'), login('work', 'Work')]);
    const { rerender } = render(<GroupedProviderMenu providers={[]} initialConfigurationId="launch/codex-review" onSelect={vi.fn()} />);
    expect((searchBox() as HTMLInputElement).value).toBe('');

    rerender(<GroupedProviderMenu providers={providers} initialConfigurationId="launch/codex-review" onSelect={vi.fn()} />);

    expect((searchBox() as HTMLInputElement).value).toBe('Codex Review');
    expect(activeChoice()).toBe(screen.getByRole('option', { name: 'Review Codex · Work' }));
  });

  it('does not steal focus back to the search when the catalogue arrives', () => {
    publishHarnessLogins([login('default', 'Default'), login('work', 'Work')]);
    const tree = (rows: SpawnOption[]) => <>
      <button type="button" data-testid="other-dialog-control">Other control</button>
      <GroupedProviderMenu providers={rows} initialConfigurationId="launch/codex-review" onSelect={vi.fn()} />
    </>;
    const { rerender } = render(tree([]));
    const other = screen.getByTestId('other-dialog-control');
    other.focus();
    expect(document.activeElement).toBe(other);

    rerender(tree(providers));

    expect((searchBox() as HTMLInputElement).value).toBe('Codex Review');
    expect(document.activeElement).toBe(other);
  });

  it('types from a browse row and selects the exact configuration, parent and login', async () => {
    publishHarnessLogins([login('default', 'Default'), login('work', 'Work')]);
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(<GroupedProviderMenu providers={providers} onSelect={onSelect} />);

    expect(screen.getAllByRole('menuitem')).toHaveLength(13);
    await user.keyboard('ReViEw');
    expect(document.activeElement).toBe(searchBox());
    expect(screen.getAllByRole('option').map(option => option.getAttribute('aria-label'))).toEqual([
      'Review Claude Code', 'Review Legacy Codex · Default', 'Review Codex · Work', 'Review Legacy Codex · Work',
    ]);
    await user.keyboard('{End}');
    expect(activeChoice()).toBe(screen.getByRole('option', { name: 'Review Legacy Codex · Work', description: 'Model unavailable' }));
    await user.keyboard('{Enter}');
    expect(onSelect).not.toHaveBeenCalled();
    await user.keyboard('{Home}{ArrowUp}{ArrowDown}');
    expect(activeChoice()).toBe(screen.getByRole('option', { name: 'Review Claude Code' }));
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(activeChoice()).toBe(screen.getByRole('option', { name: 'Review Codex · Work' }));

    await user.keyboard('{Control>}a{/Control} cOdEx   WORK  REVIEW');
    await user.keyboard('{Alt>}{Enter}{/Alt}');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('codex', true, 'launch/codex-review', 'work');
  });

  it('focuses the search input when the menu mounts inside an unfocused dialog', () => {
    const searchRef = { current: null } as React.RefObject<HTMLInputElement | null>;
    render(
      <div role="dialog" tabIndex={-1}>
        <GroupedProviderMenu providers={[codex]} searchRef={searchRef} onSelect={vi.fn()} />
      </div>,
    );
    expect(document.activeElement).toBe(searchBox());
  });

  it('does not steal focus on mount when a sibling already holds it', () => {
    const searchRef = { current: null } as React.RefObject<HTMLInputElement | null>;
    function Harness() {
      const [loaded, setLoaded] = React.useState(false);
      return (
        <div role="dialog" tabIndex={-1}>
          <button type="button" onClick={() => setLoaded(true)}>load</button>
          {loaded && <GroupedProviderMenu providers={[codex]} searchRef={searchRef} onSelect={vi.fn()} />}
        </div>
      );
    }
    render(<Harness />);
    const button = screen.getByRole('button', { name: 'load' });
    button.focus();
    fireEvent.click(button);
    expect(document.activeElement).toBe(button);
  });

  it('keeps a deliberate keyboard selection when Harness Logins arrive', async () => {
    const review = recipe(codex, 'launch/review', 'Review');
    const legacy = recipe(codex, 'launch/review-legacy', 'Review Legacy');
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(<GroupedProviderMenu providers={[codex, review, legacy]} initialConfigurationId="launch/review" onSelect={onSelect} />);
    expect(activeChoice()).toBe(screen.getByRole('option', { name: 'Review Codex' }));

    await user.keyboard('{ArrowDown}');
    expect(activeChoice()).toBe(screen.getByRole('option', { name: 'Review Legacy Codex' }));

    act(() => publishHarnessLogins([login('default', 'Default'), login('work', 'Work')]));

    expect(activeChoice()).toBe(screen.getByRole('option', { name: 'Review Legacy Codex · Default' }));
    fireEvent.keyDown(searchBox(), { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('codex', false, 'launch/review-legacy', 'default');
  });

  it('honours a direct click on a different login for a preferred configuration', async () => {
    publishHarnessLogins([login('default', 'Default'), login('work', 'Work')]);
    const unpinned = recipe(codex, 'launch/codex-free', 'Free');
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(<GroupedProviderMenu providers={[...providers, unpinned]} initialConfigurationId="launch/codex-free" onSelect={onSelect} />);

    await user.click(screen.getByRole('option', { name: 'Free Codex · Work' }));

    expect(onSelect).toHaveBeenCalledExactlyOnceWith('codex', false, 'launch/codex-free', 'work');
  });

  it('keeps login availability and the caller’s filter, and offers recovery when nothing matches', async () => {
    publishHarnessLogins([login('default', 'Default'), login('work', 'Work'), login('offline', 'Offline', false)]);
    const onManageConfigurations = vi.fn();
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(<GroupedProviderMenu providers={providers} filter={option => option.harness_id === 'codex'}
      onClose={onClose} onSelect={onSelect} onManageConfigurations={onManageConfigurations} />);

    await user.type(searchBox(), 'offline');
    const offline = screen.getByRole('option', { name: /Offline Codex/ });
    expect(offline.getAttribute('aria-disabled')).toBe('true');
    expect(offline.textContent).toContain('Not signed in.');
    await user.keyboard('{Enter}');
    await user.click(offline);
    expect(onSelect).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    await user.keyboard('claude review');
    expect(screen.getByRole('status').textContent).toContain('No matching launch choices');
    await user.tab();
    await user.keyboard('{Enter}');
    expect(onManageConfigurations).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('does not retarget Enter when an active configuration is deleted', async () => {
    const onSelect = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(<GroupedProviderMenu providers={[claude, codex, claudeReview, codexReview]} onSelect={onSelect} />);
    await user.keyboard('review');
    expect(activeChoice()).toBe(screen.getByRole('option', { name: 'Review Claude Code' }));
    rerender(<GroupedProviderMenu providers={[claude, codex, codexReview]} onSelect={onSelect} />);
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(activeChoice()).toBeNull();
    await user.keyboard('{Enter}');
    expect(onSelect).not.toHaveBeenCalled();
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('codex', false, 'launch/codex-review', 'work');
  });

  it('searches only resumable choices supplied by the adapter and keeps the frozen login', async () => {
    publishHarnessLogins([login('default', 'Default'), login('work', 'Work')]);
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(<GroupedProviderMenu mode="resume" providers={providers} onSelect={onSelect} />);
    await user.type(searchBox(), 'codex');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('codex', false, undefined, undefined);
    fireEvent.change(searchBox(), { target: { value: 'review' } });
    expect(screen.getByRole('status').textContent).toContain('No matching launch choices');
  });

  it('returns focus from a login flyout without closing its surrounding dialog', async () => {
    publishHarnessLogins([login('default', 'Default'), login('work', 'Work')]);
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<div role="dialog">
      <GroupedProviderMenu providers={[codex]} onSelect={vi.fn()} onClose={onClose} closeOnTab={false} />
    </div>);
    const parent = screen.getByRole('menuitem', { name: 'Codex' });
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Default' }));
    await user.tab();
    expect(screen.queryByRole('menu', { name: 'Codex logins' })).toBeNull();
    expect(document.activeElement).toBe(parent);
    expect(onClose).not.toHaveBeenCalled();
  });
});
