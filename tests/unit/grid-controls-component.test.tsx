/**
 * GridControls — the grid's filter control in the title bar's left cluster.
 *
 * The title bar has one search field (the command field). Narrowing the grid
 * by name is a filter, so its text box is the first field of the filter
 * popover, and the `focus-grid-search` shortcut opens the popover on it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

import { GridControls } from '../../src/components/TitleBar/GridControls';
import { useUIStore } from '../../src/stores/uiStore';
import { useMeshStore } from '../../src/stores/meshStore';
import type { AgentNode } from '../../src/stores/agentNodeStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';

function node(id: number, name: string): AgentNode {
  return {
    id, mesh_id: 1, name, status: 'running', path: '/api', branch: 'main', env: 'windows',
    provider: 'claude', use_worktree: false, created_at: '2026-10-02', cli_session_id: null,
  } as AgentNode;
}

const trigger = () => screen.getByTestId('grid-filter-trigger');
const searchInput = () => screen.getByTestId('grid-search-input') as HTMLInputElement;
const panel = () => screen.queryByRole('region', { name: 'Filters and sort' });

function openPanel() {
  fireEvent.click(trigger());
  return searchInput();
}

describe('GridControls', () => {
  beforeEach(() => {
    localStorage.clear();
    useUIStore.getState().resetGridControls();
    // The request counter starts at 0 so "closed at rest" is meaningful.
    useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all', focusGridSearchRequest: 0 });
    useMeshStore.setState({ selectedMeshId: null });
    seedAgentNodes([node(1, 'alpha runner'), node(2, 'beta runner')]);
  });

  afterEach(() => {
    cleanup();
  });

  it('renders only the filter trigger at rest: no search input in the bar, no count, no clear buttons', () => {
    render(<GridControls />);

    expect(screen.getByTestId('grid-controls').hidden).toBe(false);
    expect(trigger().getAttribute('data-active')).toBe('false');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('grid-filter-count')).toBeNull();
    expect(screen.queryByTestId('grid-search-input')).toBeNull();
    expect(screen.queryByTestId('grid-search-clear')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear all filters and sorting' })).toBeNull();
    // Icon-only does not mean unnamed.
    expect(trigger().getAttribute('aria-label')).toMatch(/^Filters and sort: 2 of 2 nodes/);
  });

  it('honours the hidden prop without unmounting the control', () => {
    render(<GridControls hidden />);
    const controls = screen.getByTestId('grid-controls');
    expect(controls.hidden).toBe(true);
    // The `hidden` class replaces the layout classes, so no margin is left behind.
    expect(controls.className).toBe('hidden');
    expect(controls.contains(trigger())).toBe(true);
  });

  it('puts the name search first in the filter panel, bound to uiStore.gridSearchQuery', () => {
    useUIStore.setState({ gridSearchQuery: 'alpha' });
    render(<GridControls />);
    const input = openPanel();

    expect(input.value).toBe('alpha');
    expect(input.type).toBe('search');
    expect(input.getAttribute('aria-label')).toBe('Search nodes');
    expect(input.getAttribute('placeholder')).toBe('Filter by name…');
    // First field of the panel: it precedes every other form control.
    expect(panel()!.querySelector('input, select')).toBe(input);

    fireEvent.change(input, { target: { value: 'beta' } });
    expect(useUIStore.getState().gridSearchQuery).toBe('beta');
    expect(searchInput().value).toBe('beta');
  });

  it('shows the visible/scoped count and the active state only while search text is set', () => {
    render(<GridControls />);
    fireEvent.change(openPanel(), { target: { value: 'alpha' } });

    expect(trigger().getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId('grid-filter-count').textContent).toBe('1/2');

    fireEvent.click(screen.getByRole('button', { name: 'Clear all filters and sorting' }));
    expect(useUIStore.getState().gridSearchQuery).toBe('');
    expect(trigger().getAttribute('data-active')).toBe('false');
    expect(screen.queryByTestId('grid-filter-count')).toBeNull();
  });

  it('counts a sort as active even with no filter set', () => {
    render(<GridControls />);
    act(() => useUIStore.getState().setGridSortBy('name'));

    expect(trigger().getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId('grid-filter-count').textContent).toBe('2/2');
  });

  it('opens the panel and focuses + selects the search on a focus-grid-search request', () => {
    useUIStore.setState({ gridSearchQuery: 'alpha' });
    render(<GridControls />);
    expect(panel()).toBeNull();

    // What the shortcut dispatch does: bump the counter.
    act(() => useUIStore.getState().requestFocusGridSearch());

    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    const input = searchInput();
    expect(document.activeElement).toBe(input);
    // Selected, so the next keystroke replaces the previous search.
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);
  });

  it('answers every request: a repeat press refocuses the open panel and reopens a closed one', () => {
    render(<GridControls />);
    act(() => useUIStore.getState().requestFocusGridSearch());

    trigger().focus();
    act(() => useUIStore.getState().requestFocusGridSearch());
    expect(document.activeElement).toBe(searchInput());

    fireEvent.click(trigger());
    expect(panel()).toBeNull();
    act(() => useUIStore.getState().requestFocusGridSearch());
    expect(document.activeElement).toBe(searchInput());
    expect(useUIStore.getState().focusGridSearchRequest).toBe(3);
  });

  it('opens on the search when it mounts with a request already pending (cold load)', () => {
    useUIStore.setState({ focusGridSearchRequest: 1 });
    render(<GridControls />);
    expect(document.activeElement).toBe(searchInput());
  });

  it('Escape with text clears it, keeps the panel open and does not reach outer Escape handlers', () => {
    useUIStore.setState({ gridSearchQuery: 'alpha' });
    render(<GridControls />);
    const input = openPanel();
    input.focus();

    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    const stopPropagation = vi.spyOn(event, 'stopPropagation');
    fireEvent(input, event);

    expect(useUIStore.getState().gridSearchQuery).toBe('');
    expect(event.defaultPrevented).toBe(true);
    expect(stopPropagation).toHaveBeenCalled();
    expect(panel()).not.toBeNull();
    expect(document.activeElement).toBe(searchInput());
  });

  it('Escape with empty text closes the panel and returns focus to the trigger', () => {
    render(<GridControls />);
    const input = openPanel();
    input.focus();

    fireEvent.keyDown(input, { key: 'Escape' });

    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });
});
