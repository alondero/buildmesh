/**
 * GroupedProviderMenu — harness-grouped Spawn Menu (issue #575 / ADR-0016).
 *
 * These legacy grouping assertions run with configurations disabled, as in
 * the archived-resume picker: each `group_key` bucket keeps its native row
 * and direct Proxied Provider Routes. Spawn-mode submenu behavior is covered
 * in launch-configuration-spawn-menu.test.tsx.
 *
 * These tests pin the render shape, the click handler wiring, and the
 * issue #814 WAI-ARIA menu contract (`role="menu"` / `role="menuitem"`,
 * roving tabindex, Escape + arrow-key nav, focus-move-in on mount).
 * The backend `compose_provider_menu` test (in `commands/agent.rs`)
 * pins the data derivation; this file is the pure-render counterpart.
 * The menu deliberately shows no permission-mode line; that choice lives in
 * Settings → Launch Configurations → Agent Harness defaults.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GroupedProviderMenu as Menu } from '../../src/components/Providers/GroupedProviderMenu';
import type { ComponentProps } from 'react';
import type { ProviderInfo } from '../../src/types/generated/ProviderInfo';

const native = (harnessId: string, id?: string): ProviderInfo => ({
  id: id ?? harnessId,
  label: harnessId,
  color: '#000',
  icon: 'X',
  resumable: true,
  harness_id: harnessId,
  provider_id: null,
  is_proxied: false,
  group_key: harnessId,
});

const proxied = (harnessId: string, providerId: string): ProviderInfo => ({
  id: `${harnessId}:${providerId}`,
  label: providerId,
  color: '#000',
  icon: 'X',
  resumable: true,
  harness_id: harnessId,
  provider_id: providerId,
  is_proxied: true,
  group_key: harnessId,
});

// These legacy row/keyboard assertions exercise the resume picker, which
// deliberately still exposes direct Provider Routes. Spawn-mode hiding is
// covered by launch-configuration-spawn-menu.test.tsx.
const GroupedProviderMenu = (props: ComponentProps<typeof Menu>) =>
  <Menu mode="resume" {...props} />;

afterEach(() => cleanup());

describe('GroupedProviderMenu', () => {

  it('uses backend brand identity for a custom native profile icon', () => {
    const custom = { ...native('kimi-preview-3'), label: 'Kimi Preview', brand_id: 'kimi' };
    render(<GroupedProviderMenu providers={[custom]} onSelect={() => {}} />);
    const row = screen.getByRole('menuitem', { name: /kimi preview/i });
    expect(row.querySelector('svg')).toBeTruthy();
    expect(row.querySelector('span.bg-text-muted')).toBeNull();
  });

  it('discloses a static live-status limit on the native harness row', () => {
    const limited = {
      ...native('perch'),
      capabilities: {
        requires_attention_hook: false,
        supports_passive_turn_watcher: false,
        is_plain_terminal: false,
      },
    } as ProviderInfo;
    render(<GroupedProviderMenu providers={[limited]} onSelect={() => {}} />);
    const row = screen.getByRole('menuitem', { name: 'perch' });
    expect(row.textContent).toContain('Limited status');
    expect(row.getAttribute('title')).toBe('Live status is limited for this harness');
    expect(row.getAttribute('aria-description')).toBe('Limited live status');
  });
  it('renders one harness group per distinct group_key (issue #575)', () => {
    const providers = [
      native('claude'),
      proxied('claude', 'minimax'),
      native('codex'),
      native('terminal'),
    ];
    const { container } = render(
      <GroupedProviderMenu providers={providers} onSelect={() => {}} />,
    );
    // One [data-spawn-group] div per group_key.
    const groups = container.querySelectorAll('[data-spawn-group]');
    const groupKeys = Array.from(groups).map((g) => g.getAttribute('data-spawn-group'));
    expect(groupKeys).toEqual(['claude', 'codex', 'terminal']);
  });

  it('clusters Proxied children under their native harness header', () => {
    const providers = [
      native('claude'),
      proxied('claude', 'minimax'),
      proxied('claude', 'kimi'),
      native('codex'),
    ];
    const { container } = render(
      <GroupedProviderMenu providers={providers} onSelect={() => {}} />,
    );
    const claudeGroup = container.querySelector('[data-spawn-group="claude"]');
    expect(claudeGroup).toBeTruthy();
    // All three Claude-related rows live inside the same group div.
    expect(claudeGroup!.querySelectorAll('button[data-spawn-id]')).toHaveLength(3);
    // And no Proxied child leaks out into the Codex group.
    const codexGroup = container.querySelector('[data-spawn-group="codex"]');
    expect(codexGroup!.querySelectorAll('button[data-spawn-id]')).toHaveLength(1);
  });

  it('marks the harness header button with data-spawn-harness for test targeting', () => {
    const providers = [native('claude'), proxied('claude', 'minimax')];
    render(<GroupedProviderMenu providers={providers} onSelect={() => {}} />);
    // Issue #814 — buttons are now `role="menuitem"` (not default
    // `role="button"`). The accessible name comes from the row's
    // `aria-label`; the regex matcher keeps the test robust to label
    // drift.
    const header = screen.getByRole('menuitem', { name: /claude/i });
    expect(header.getAttribute('data-spawn-harness')).toBe('claude');
    expect(header.getAttribute('data-spawn-id')).toBe('claude');
    const child = screen.getByRole('menuitem', { name: /minimax/i });
    expect(child.getAttribute('data-spawn-harness')).toBe('claude');
    expect(child.getAttribute('data-spawn-id')).toBe('claude:minimax');
  });

  it('invokes onSelect with the row id (native or composite) on click', async () => {
    const onSelect = vi.fn();
    const providers = [native('claude'), proxied('claude', 'minimax')];
    render(<GroupedProviderMenu providers={providers} onSelect={onSelect} />);

    await userEvent.click(screen.getByRole('menuitem', { name: /minimax/i }));
    expect(onSelect).toHaveBeenCalledWith('claude:minimax', false);

    await userEvent.click(screen.getByRole('menuitem', { name: /claude/i }));
    expect(onSelect).toHaveBeenCalledWith('claude', false);
  });

  it('passes the altKey flag through to onSelect when alt-clicked', async () => {
    // `fireEvent.click` is the only way to set the `altKey` modifier
    // on the React synthetic event in jsdom — `userEvent.click`'s
    // `altKey: true` option doesn't propagate to `event.altKey`. The
    // other tests use `userEvent.click` because they don't care about
    // the modifier; the alt-click path is exercised here with
    // `fireEvent` for parity with `sidebar-node-creation-form.test.tsx`.
    const onSelect = vi.fn();
    const providers = [native('claude')];
    render(<GroupedProviderMenu providers={providers} onSelect={onSelect} />);

    fireEvent.click(screen.getByRole('menuitem', { name: /claude/i }), { altKey: true });
    expect(onSelect).toHaveBeenCalledWith('claude', true);
  });

  it('renders nothing when the provider list is empty', () => {
    render(<GroupedProviderMenu providers={[]} onSelect={() => {}} />);
    // Issue #814 — buttons now have `role="menuitem"`, so `getAllByRole`
    // for the default "button" role returns nothing even for an empty
    // list. Pin both the new role and the absence of any item.
    expect(screen.queryAllByRole('menuitem')).toHaveLength(0);
  });

  it('applies a filter before bucketing so non-matching rows are hidden', () => {
    const providers = [native('claude'), proxied('claude', 'minimax'), native('codex')];
    const { container } = render(
      <GroupedProviderMenu
        providers={providers}
        onSelect={() => {}}
        filter={(p) => p.is_proxied}
      />,
    );
    // The filter keeps only `claude:minimax`; the Claude group is the
    // only one left and contains exactly that one row — the native
    // harness header for `claude` is filtered out, so the bucket holds
    // only the Proxied child.
    expect(container.querySelector('[data-spawn-group="claude"]')).toBeTruthy();
    expect(container.querySelector('[data-spawn-group="codex"]')).toBeNull();
    expect(screen.getAllByRole('menuitem')).toHaveLength(1);
    // The one surviving row IS that Proxied child: the composite id
    // proves no native `claude` row rendered in its place.
    const buttons = container.querySelectorAll('button[data-spawn-harness]');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].getAttribute('data-spawn-id')).toBe('claude:minimax');
  });

  it('does not mislabel a Proxied child as the harness header when the native row is filtered out', () => {
    // The defensive case from code-review finding B2: ArchivedNodesTab's
    // `resumable` filter could in theory remove the native claude row
    // while keeping Proxied claude:minimax / claude:kimi children. The
    // bucket must render both as peers — neither child may take the
    // native row's slot.
    const providers = [
      native('claude', 'claude-native'),     // will be filtered out
      proxied('claude', 'minimax'),
      proxied('claude', 'kimi'),
    ];
    const { container } = render(
      <GroupedProviderMenu
        providers={providers}
        onSelect={() => {}}
        filter={(p) => p.is_proxied}
      />,
    );
    const group = container.querySelector('[data-spawn-group="claude"]');
    expect(group).toBeTruthy();
    // Neither child is promoted: the bucket holds exactly the two
    // composite-id Proxied rows and no bare `claude` parent — both
    // children render as peers.
    const ids = Array.from(group!.querySelectorAll('button[data-spawn-id]'))
      .map((button) => button.getAttribute('data-spawn-id'));
    expect(ids).toEqual(['claude:minimax', 'claude:kimi']);
    expect(screen.getAllByRole('menuitem')).toHaveLength(2);
  });

  it('shows a pairing-verification warning without disabling the row', async () => {
    // ADR-0051 — the pairing verification warns, it does not gate. A route
    // whose check is missing, stale or failed is still offered and still
    // selectable; the row carries the caveat so the user can see it before
    // the launch, not only after it.
    const onSelect = vi.fn();
    const providers = [
      {
        ...proxied('codex', 'minimax'),
        verification_warning:
          'Verification is out of date — the Codex CLI changed (0.166.0, previously 0.165.0)',
      },
    ];
    render(<GroupedProviderMenu providers={providers} onSelect={onSelect} />);

    expect(screen.getByText(/the Codex CLI changed/i)).toBeTruthy();

    // The caveat does not disable the row: the user still launches.
    const row = screen.getByRole('menuitem', { name: /minimax/i });
    expect(row.hasAttribute('disabled')).toBe(false);
    await userEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith('codex:minimax', false);
  });

  it('announces the caveat in the row\'s accessible name', () => {
    // A screen reader announces the aria-label and suppresses the child text
    // nodes, so a caveat that is only rendered as text is invisible to it.
    const providers = [
      {
        ...proxied('codex', 'minimax'),
        verification_warning: 'Not verified for this runtime yet',
      },
    ];
    render(<GroupedProviderMenu providers={providers} onSelect={() => {}} />);
    const row = screen.getByRole('menuitem', { name: /not verified for this runtime yet/i });
    expect(row.getAttribute('aria-label')).toContain('Not verified for this runtime yet');
  });

  it('lets a fatal reason outrank the advisory caveat in the tooltip', () => {
    // The row is disabled (`aria-disabled`) and the click handler returns
    // early, so the tooltip must carry the reason it will not start — not an
    // advisory that promises the session starts anyway.
    const providers = [
      {
        ...proxied('codex', 'minimax'),
        unavailable_reason: 'Provider Route is unavailable for this harness/runtime',
        verification_warning: 'Not verified for this runtime yet',
      },
    ];
    render(<GroupedProviderMenu providers={providers} onSelect={() => {}} />);
    const row = screen.getByRole('menuitem', { name: /minimax/i });
    expect(row.getAttribute('title')).toBe(
      'Provider Route is unavailable for this harness/runtime',
    );
    expect(row.getAttribute('aria-disabled')).toBe('true');
  });
});

describe('GroupedProviderMenu — WAI-ARIA menu semantics (issue #814)', () => {
  const PROVIDERS = [native('claude'), proxied('claude', 'minimax'), native('codex')];

  it('declares role="menu" on the root container with an accessible name', () => {
    render(<GroupedProviderMenu providers={PROVIDERS} onSelect={() => {}} />);
    const menu = screen.getByRole('menu', { name: /select a provider/i });
    expect(menu).toBeTruthy();
  });

  it('declares role="menuitem" on every interactive row', () => {
    render(<GroupedProviderMenu providers={PROVIDERS} onSelect={() => {}} />);
    // 3 rows: claude (native), claude:minimax (proxied), codex (native).
    expect(screen.getAllByRole('menuitem')).toHaveLength(3);
  });

  it('uses a roving tabindex so only the first menuitem is in the natural Tab order on mount', () => {
    render(<GroupedProviderMenu providers={PROVIDERS} onSelect={() => {}} />);
    const items = screen.getAllByRole('menuitem');
    // First row is `tabIndex=0` (the auto-focused item); the rest are
    // `tabIndex=-1` so Tab leaves the menu and Arrow keys cycle within it.
    expect(items[0].tabIndex).toBe(0);
    expect(items[1].tabIndex).toBe(-1);
    expect(items[2].tabIndex).toBe(-1);
  });

  it('auto-focuses the first menuitem on mount so keyboard nav has a starting point', () => {
    // Issue #837 — the keyboard nav cycle (ArrowDown/Up wrap, Home/End
    // jump), the focus-gate (ignore keystrokes when focus is outside),
    // and the Tab-close behaviour are all covered by the hook tests in
    // `tests/unit/use-aria-menu.test.tsx`. This smoke stays because
    // it's the per-component wiring assertion: a regression that
    // swapped the hook for a no-op would flip this.
    render(<GroupedProviderMenu providers={PROVIDERS} onSelect={() => {}} />);
    // The first menuitem receives document focus synchronously after
    // the menu commits (via useLayoutEffect inside the hook).
    const firstItem = screen.getAllByRole('menuitem')[0];
    expect(document.activeElement).toBe(firstItem);
  });

  it('invokes onClose on Escape (the parent flips its isOpen to false)', () => {
    // Issue #837 — same wiring-smoke rationale as the auto-focus test
    // above. The hook's `onClose` dispatch is covered in `use-aria-menu.test.tsx`;
    // this proves the component wires its `onClose` prop into the hook.
    const onClose = vi.fn();
    render(
      <GroupedProviderMenu providers={PROVIDERS} onSelect={() => {}} onClose={onClose} />,
    );
    // Escape only fires while focus is inside the menu — the auto-focus
    // on mount guarantees that condition.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('updates the roving tabindex as focus moves so only the active item is in the Tab order', () => {
    // Single ArrowDown smoke — proves the hook's `setActiveIndex` is
    // wired into GroupedProviderMenu's render. The wrap-cycle is
    // covered by the hook tests.
    render(<GroupedProviderMenu providers={PROVIDERS} onSelect={() => {}} />);
    const items = screen.getAllByRole('menuitem');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowDown' });
    expect(items[0].tabIndex).toBe(-1);
    expect(items[1].tabIndex).toBe(0);
    expect(items[2].tabIndex).toBe(-1);
  });
});

describe('GroupedProviderMenu — single-caret highlight (issue #1720 follow-up)', () => {
  // The menu paints on `bg-bg-overlay`; the old row highlight used
  // `bg-bg-card`, which is ~1/255 brighter than that surface and so was
  // invisible — the user could not tell which row was active. The #1720
  // fix painted `bg-bg-selection` for the keyboard caret but KEPT CSS
  // hover paint, so a pointer and the keyboard could light two rows at
  // once. The single-caret contract: exactly one row carries
  // `bg-bg-selection` (the roving `activeIndex`), hover MOVES that row
  // instead of painting a second one, and no row carries CSS
  // hover/focus background paint at all.
  const ROWS = [native('claude'), proxied('claude', 'minimax'), native('codex')];

  it('paints exactly one caret row with bg-bg-selection and no row with CSS hover/focus paint', () => {
    render(<GroupedProviderMenu providers={ROWS} onSelect={() => {}} />);
    const items = screen.getAllByRole('menuitem');
    for (const item of items) {
      const classes = item.className.split(/\s+/);
      expect(classes).not.toContain('bg-bg-card');
      expect(classes).not.toContain('hover:bg-bg-card');
      expect(classes).not.toContain('hover:bg-bg-card-hover');
      expect(classes).not.toContain('focus:bg-bg-card');
      expect(classes).not.toContain('focus:bg-bg-selection');
    }
    // The auto-focused first row is the one caret.
    const lit = items.filter((item) => item.className.split(/\s+/).includes('bg-bg-selection'));
    expect(lit).toEqual([items[0]]);
  });

  it('moves the caret (focus + highlight) to the hovered row', () => {
    render(<GroupedProviderMenu providers={ROWS} onSelect={() => {}} />);
    const items = screen.getAllByRole('menuitem');
    fireEvent.mouseEnter(items[2]);
    // Hover moved REAL focus — the same channel the keyboard uses.
    expect(document.activeElement).toBe(items[2]);
    // And the highlight followed: exactly one lit row, the hovered one.
    const lit = items.filter((item) => item.className.split(/\s+/).includes('bg-bg-selection'));
    expect(lit).toEqual([items[2]]);
    // Roving tabindex followed too, so Tab still exits from the caret.
    expect(items[2].tabIndex).toBe(0);
    expect(items[0].tabIndex).toBe(-1);
  });

  it('keyboard and hover drive the SAME caret — no second highlight ever', () => {
    render(<GroupedProviderMenu providers={ROWS} onSelect={() => {}} />);
    const items = screen.getAllByRole('menuitem');
    // Keyboard: ArrowDown moves the caret to row 1.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowDown' });
    expect(items[1].className.split(/\s+/)).toContain('bg-bg-selection');
    expect(items[0].className.split(/\s+/)).not.toContain('bg-bg-selection');
    // Pointer: hovering row 0 moves the same caret back — the previous
    // hover-lit state (a second lit row) is exactly the bug this pins.
    fireEvent.mouseEnter(items[0]);
    expect(document.activeElement).toBe(items[0]);
    expect(items[0].className.split(/\s+/)).toContain('bg-bg-selection');
    expect(items[1].className.split(/\s+/)).not.toContain('bg-bg-selection');
    // Keyboard again: ArrowDown from the hover-moved caret goes to the
    // next row (not back to where the keyboard left off).
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowDown' });
    expect(items[1].className.split(/\s+/)).toContain('bg-bg-selection');
  });

  it('moves the selection surface to the next row on ArrowDown', () => {
    render(<GroupedProviderMenu providers={ROWS} onSelect={() => {}} />);
    const items = screen.getAllByRole('menuitem');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowDown' });
    expect(items[0].className.split(/\s+/)).not.toContain('bg-bg-selection');
    expect(items[1].className.split(/\s+/)).toContain('bg-bg-selection');
  });

  it('renders the footer hint when provided, omits it otherwise', () => {
    const { rerender } = render(
      <GroupedProviderMenu providers={ROWS} onSelect={() => {}} footer="Alt-click spawns in mesh root" />,
    );
    expect(screen.getByText('Alt-click spawns in mesh root')).toBeTruthy();

    rerender(<GroupedProviderMenu providers={ROWS} onSelect={() => {}} />);
    expect(screen.queryByText('Alt-click spawns in mesh root')).toBeNull();
  });

  it('keeps permission-mode flags out of the spawn menu; they are chosen in Settings', () => {
    // Even when the backend stamps an effective permission on the row, the
    // menu stays a plain list of harness names. The mode is edited under
    // Settings → Launch Configurations → Agent Harness defaults.
    const claudePerm = {
      mode_id: 'unattended',
      label: '--dangerously-skip-permissions',
      description: 'Prompts off.',
      is_default: true,
    };
    const providers = [
      { ...native('claude'), effective_permission: claudePerm },
      { ...native('codex'), effective_permission: { ...claudePerm, label: 'Prompts on (no flag)', is_default: false } },
    ];
    render(<GroupedProviderMenu providers={providers} onSelect={() => {}} />);

    expect(screen.getByRole('menuitem', { name: 'claude' })).toBeTruthy();
    expect(screen.queryByTestId('spawn-permission-claude')).toBeNull();
    expect(screen.queryByTestId('spawn-permission-codex')).toBeNull();
    expect(screen.queryByText(/dangerously-skip-permissions/i)).toBeNull();
    expect(screen.queryByText(/\(custom\)/i)).toBeNull();
  });
});
