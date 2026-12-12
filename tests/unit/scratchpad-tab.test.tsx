/**
 * Tests for the Scratch Pad probe tab (ðŸ“) — issue / scratch-pad-probe.
 *
 * Pins the tab's core invariants:
 *   - appears in the activity bar with the right icon/label
 *   - loads the mesh's scratch pad from the backend on mount
 *   - typing debounces to a single `set_mesh_scratchpad` IPC ~500ms
 *     after the last change
 *   - the corner indicator transitions Saving… â†’ Saved
 *   - a mesh switch flushes any in-flight debounced write to the
 *     *outgoing* mesh before loading the new one (otherwise the user
 *     would silently lose their last keystrokes)
 *   - backend errors on load or save surface inline (not silent)
 *
 * Test mechanics
 * --------------
 * Tests that use fake timers must NOT call `screen.findBy*` (the async
 * variant polls with internal `setTimeout` calls, which never fire
 * under fake timers and hang the test until its 5s timeout). The
 * pattern below is: pre-set `probeOpen: true, probeTab: 'scratchpad'`
 * so the tab is already mounted when we render, then use sync
 * `screen.getByLabelText('Scratch pad')` to grab the textarea, then
 * `act(async () => vi.advanceTimersByTimeAsync(...))` to flush the
 * debounce. React's `act()` advances internal timers and processes
 * microtasks together so the IPC `.then` resolves inside the same
 * `act` block.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoke } from '@tauri-apps/api/core';
import { ProbePanel } from '../../src/components/Probe/ProbePanel';
import { useUIStore } from '../../src/stores/uiStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { openProbeDestination } from './helpers/openProbeDestination';
import { preloadProbeTabs } from './helpers/preloadProbeTabs';
import type { Mesh } from '../../src/types/generated/Mesh';

function makeMesh(id: number, name: string): Mesh {
  return {
    id,
    name,
    path: `/repos/${name}`,
    layout: 'grid',
    position: id,
    created_at: '2026-01-01',
    build_command: null,
    run_command: null,
    model: null,
    effort: null,
    use_worktree: true,
    worktree_mode: null,
    default_provider: null,
    base_ref: 'origin/main',
    scratchpad: '',
    sandbox: false,
  };
}

const MESH_A = makeMesh(101, 'alpha');
const MESH_B = makeMesh(102, 'beta');

/**
 * Per-test scratch pad state. Tests can preload different content for
 * each mesh and assert against the IPC payloads that the tab emits.
 */
const scratchpadByMesh = new Map<number, string>([
  [MESH_A.id, 'pre-existing note for alpha'],
  [MESH_B.id, 'beta stuff\nline 2'],
]);

const saveCalls: Array<{ meshId: number; content: string }> = [];
let loadError = false;
let saveError = false;

function mockBackend() {
  vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
    switch (cmd) {
      case 'get_mesh_scratchpad': {
        const meshId = (args as { meshId: number })?.meshId;
        if (loadError) return Promise.reject(new Error('boom-load'));
        return Promise.resolve(scratchpadByMesh.get(meshId) ?? '');
      }
      case 'set_mesh_scratchpad': {
        const { meshId, content } = args as { meshId: number; content: string };
        if (saveError) return Promise.reject(new Error('boom-save'));
        saveCalls.push({ meshId, content });
        scratchpadByMesh.set(meshId, content);
        return Promise.resolve();
      }
      default:
        return Promise.resolve({});
    }
  });
}

// ProbePanel loads its tabs through React.lazy; see preloadProbeTabs for why the
// chunks are loaded up front (the fake-timer tests below query synchronously).
beforeAll(preloadProbeTabs, 60_000);

beforeEach(() => {
  // The production IPC cache is per mesh and survives tab mounts. Each test
  // needs its own mesh identity to exercise its configured backend outcome.
  MESH_A.id += 1000;
  MESH_B.id += 1000;
  scratchpadByMesh.clear();
  useMeshStore.setState({
    meshes: [MESH_A, MESH_B],
    meshesById: new Map([
      [MESH_A.id, MESH_A],
      [MESH_B.id, MESH_B],
    ]),
    selectedMeshId: MESH_A.id,
  });
  seedAgentNodes([]);
  useUIStore.setState({ probeOpen: false, probeTab: 'files', activeDiffFile: null });
  // Reset per-test scratch pad state. MESH_A starts with a non-empty
  // preloaded value so the "loaded content visible" assertion is
  // meaningful; tests that want a clean start can mutate the map.
  scratchpadByMesh.set(MESH_A.id, 'pre-existing note for alpha');
  scratchpadByMesh.set(MESH_B.id, 'beta stuff\nline 2');
  saveCalls.length = 0;
  loadError = false;
  saveError = false;
  mockBackend();
});

afterEach(() => {
  cleanup();
});

/** Render the dock with the Scratch Pad tab already open. Bypasses
 *  the activity-bar click so the textarea is mounted synchronously,
 *  letting the test use `getByLabelText` instead of the async
 *  `findByLabelText` (which would hang under fake timers). */
function renderWithScratchpadOpen() {
  useUIStore.setState({ probeOpen: true, probeTab: 'scratchpad' });
  return render(<ProbePanel />);
}

describe('ScratchpadTab (issue / scratch-pad-probe)', () => {
  it('opens with the "Notes" accessible name via openProbeTab', () => {
    // #1375: the rail is gone — the Notes destination opens through the
    // same store action the palette / title bar / contextual entries
    // use, then renders the inspector so the header (with the visible
    // label) lands in the DOM. The shared helper drives both halves.
    openProbeDestination('scratchpad');
    const header = screen.getByRole('region', { name: 'Probe panel' });
    expect(header.textContent).toContain('Notes');
  });

  it('loads the active mesh\'s scratch pad into the textarea on mount', async () => {
    renderWithScratchpadOpen();
    // Issue #1568 — ScratchpadTab is a React.lazy chunk loaded behind
    // <Suspense> in ProbePanel; the textarea may mount a frame or two
    // before the async load IPC resolves, so we wait for the loaded value
    // rather than reading textarea.value on the first findByLabelText hit.
    const textarea = (await screen.findByLabelText(
      'Scratch pad',
    )) as HTMLTextAreaElement;
    await waitFor(() => expect(textarea.value).toBe('pre-existing note for alpha'));
  });

  it('debounces typing into a single `set_mesh_scratchpad` IPC 500ms after the last keystroke', async () => {
    vi.useFakeTimers();
    try {
      renderWithScratchpadOpen();
      await act(async () => {});
      const textarea = screen.getByLabelText('Scratch pad') as HTMLTextAreaElement;
      // Replace the preloaded value in a single change event so the
      // fake-timer advance below deterministically controls the
      // debounce window (per-keystroke `userEvent.type` interacts
      // poorly with fake timers in this vitest version).
      fireEvent.change(textarea, { target: { value: 'abc' } });

      // No save should have fired yet — the debounce hasn't elapsed.
      expect(saveCalls).toHaveLength(0);

      // Advance past the 500ms debounce. The `act` wrapper flushes
      // the timer's setState + the awaited IPC's microtask together.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });

      // Exactly one IPC, carrying the final text.
      expect(saveCalls).toHaveLength(1);
      expect(saveCalls[0]).toEqual({ meshId: MESH_A.id, content: 'abc' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('flips the corner indicator Saving… â†’ Saved across the debounce', async () => {
    vi.useFakeTimers();
    try {
      renderWithScratchpadOpen();
      await act(async () => {});
      const textarea = screen.getByLabelText('Scratch pad') as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: 'x' } });

      // Saving… is shown synchronously with the keystroke.
      expect(screen.getByText('Saving…')).toBeTruthy();
      expect(screen.queryByText('Saved')).toBeNull();

      // After the debounce + the awaited IPC, the indicator flips.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });

      expect(screen.getByText('Saved')).toBeTruthy();
      expect(screen.queryByText('Saving…')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes a pending write to the outgoing mesh before loading the new mesh', async () => {
    vi.useFakeTimers();
    try {
      renderWithScratchpadOpen();
      await act(async () => {});
      const textarea = screen.getByLabelText('Scratch pad') as HTMLTextAreaElement;

      // Type into mesh A and switch meshes within the debounce window
      // — the outgoing save MUST land before the new mesh loads,
      // otherwise the user silently loses those keystrokes.
      fireEvent.change(textarea, { target: { value: 'mid-thought for alpha' } });
      // Debounce is still armed (no 500ms has elapsed).
      expect(saveCalls).toHaveLength(0);

      // Switch the active mesh. The dock stays open on the same tab
      // (Scratch Pad); the load effect re-runs with the new meshId.
      // The `act` wrapper flushes the React commit AND any microtasks
      // scheduled inside the cleanup, so the synchronous `flushPending`
      // call (which fires `setMeshScratchpad`) resolves within this
      // block too.
      await act(async () => {
        useMeshStore.getState().selectMesh(MESH_B.id);
        // Flush the IPC's promise chain (the load is a real
        // microtask, not a timer; `await Promise.resolve()` gives the
        // event loop one tick to drain it).
        await Promise.resolve();
        await Promise.resolve();
      });

      // The save was flushed synchronously on the effect cleanup
      // path, before the new mesh's load effect ran.
      expect(saveCalls).toHaveLength(1);
      expect(saveCalls[0]).toEqual({
        meshId: MESH_A.id,
        content: 'mid-thought for alpha',
      });

      // The textarea now shows MESH_B's preloaded content. Same
      // microtask-flush trick as above — the load is a real Promise
      // that resolves once `await Promise.resolve()` ticks.
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(textarea.value).toBe('beta stuff\nline 2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces a "Save failed" indicator when the backend rejects', async () => {
    vi.useFakeTimers();
    try {
      saveError = true;
      renderWithScratchpadOpen();
      await act(async () => {});
      const textarea = screen.getByLabelText('Scratch pad') as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: 'will fail' } });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });

      // Issue #813 — shared `<SaveIndicator>` includes the error's
      // `.message` ("Save failed: <message>"); regex pins the
      // error-state transition without coupling to the suffix.
      expect(screen.getByText(/Save failed/i)).toBeTruthy();
    } finally {
      saveError = false;
      vi.useRealTimers();
    }
  });

  it('surfaces a "Load failed" indicator when the initial get rejects', async () => {
    loadError = true;
    renderWithScratchpadOpen();
    expect(await screen.findByText('Load failed')).toBeTruthy();
  });

  /**
   * Issue #2776 — the note field removed the native outline with
   * `focus:outline-none` and supplied no replacement, so a keyboard user moving
   * focus into the Scratch pad had no visible focus at all (the global
   * button-like focus rule in App.css does not cover inputs).
   *
   * The repair is an explicit focused border. It is a border and not an
   * outline or a ring because the textarea fills the dock edge to edge: an
   * outline drawn outside the box would be clipped by the panel's scroll
   * container, and so would a ring.
   */
  it('shows an explicit focused border on the note field (issue #2776)', async () => {
    renderWithScratchpadOpen();
    const textarea = (await screen.findByLabelText('Scratch pad')) as HTMLTextAreaElement;
    await waitFor(() => expect(textarea.disabled).toBe(false));

    // Focus really lands on the field…
    textarea.focus();
    expect(document.activeElement).toBe(textarea);

    const classes = textarea.className.split(/\s+/);
    // The native outline is still suppressed — the focused border replaces
    // it rather than doubling up with it.
    expect(classes).toContain('focus:outline-none');
    expect(classes).toContain('focus:border-accent-cyan');
    // …and the field has a border box to colour: the border is transparent
    // at rest, so the resting look is kept.
    expect(classes).toContain('border');
    expect(classes).toContain('border-transparent');
  });
});
