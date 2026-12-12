import { useAgentNodeStore } from '../stores/agentNodeStore';
import { addToast } from '../stores/toastStore';
import { formatError } from './errorUtils';
import { addToast } from '../stores/toastStore';
import { formatError } from './errorUtils';
import { focusNode } from './navigation';
import { useMeshStore } from '../stores/meshStore';
import { useUIStore } from '../stores/uiStore';
import type { GridViewMode } from '../stores/uiStore';

export function toggleGridMaximize(): void {
  const ui = useUIStore.getState();
  if (ui.viewMode === 'single') {
    ui.exitSingleMode();
    return;
  }
  const activeNode = useAgentNodeStore.getState().getActiveNode();
  if (!activeNode) return;
  ui.setViewMode('single');
}

// The grid View Modes `cycleGridMode` rotates through, in ViewModeSwitcher
// order (ticket #987). 'single' is deliberately excluded — it's Alt+G's solo
// toggle (`toggleGridMaximize`), a separate gesture — so this stays a pure
// grid-mode rotation.
const GRID_MODE_CYCLE: readonly GridViewMode[] = ['mesh', 'pinned', 'all'];

/**
 * Enter Mesh Grid, asking for a Mesh when none is selected (#2071/#2076;
 * #2081 review).
 *
 * This is the ONE definition of "the user asked for Mesh Grid", so the rule
 * cannot drift between entrypoints. Before this helper existed the Mesh Grid
 * segment and the `view-mesh` command each spelled out the same two writes,
 * and `cycleGridMode` called `setViewMode` directly — so Ctrl/Cmd+Alt+G
 * landing on 'mesh' with nothing selected sat silently on the empty state
 * while every other route popped the picker (#2081 review).
 *
 * The order is load-bearing. The mode flips first and unconditionally: the
 * ask is a notice about the path, never a gate on it, so the canvas still
 * reaches its honest "no Mesh selected" state (#2071) behind the panel.
 *
 * Only the null-selection case asks. With a Mesh already selected this is
 * exactly `setViewMode('mesh')`, so the rapid Ctrl+Alt+G rotation is
 * undisturbed — the panel only opens in the degenerate case where the user
 * has no Mesh at all and Mesh Grid is a dead end.
 *
 * Lives beside `cycleGridMode` because this module already owns grid-mode
 * gestures as pure store mutators (App.tsx keeps the platform binding, the
 * cooldown and the focus guard). The switcher segment and the omnibar's
 * `view-mesh` command call it too — they need no shortcut binding to mean
 * the same thing.
 */
export function enterMeshGrid(): void {
  const ui = useUIStore.getState();
  ui.setViewMode('mesh');
  if (useMeshStore.getState().selectedMeshId === null) {
    ui.requestOpenScopePicker();
  }
}

/**
 * Rotate through Mesh, Pinned, and All. Bound to Ctrl+Alt+G / Cmd+Alt+G.
 *
 * From 'single' (Alt+G's territory), re-enter the cycle at the mode Single was
 * opened from (`lastNonSingleMode`) rather than skipping past it — so the first
 * press out of a solo view lands you back where you were, and the next
 * advances. Pure store-mutator (like `toggleGridMaximize`), so App.tsx owns the
 * platform binding, focus guard, and cooldown.
 *
 * The Mesh step routes through `enterMeshGrid` rather than `setViewMode`, so
 * the cycle asks for a Mesh when it lands on Mesh Grid with nothing selected —
 * the same thing the Mesh Grid segment and the `view-mesh` command do, rather
 * than a third silent reading of "enter Mesh Grid" (#2081 review).
 */
export function cycleGridMode(): void {
  const ui = useUIStore.getState();
  if (ui.viewMode === 'single') {
    ui.setViewMode(ui.lastNonSingleMode);
    return;
  }
  const idx = ui.viewMode === 'chat' ? -1 : GRID_MODE_CYCLE.indexOf(ui.viewMode);
  const next = GRID_MODE_CYCLE[(idx + 1) % GRID_MODE_CYCLE.length];
  if (next === 'mesh') {
    enterMeshGrid();
    return;
  }
  ui.setViewMode(next);
}

// ---- Issue #998 — focus grid search ----

export function buildFocusGridSearchBinding(isMac: boolean): {
  key: string;
  action: 'focus-grid-search';
} {
  return isMac
    ? { key: 'CommandOrControl+Alt+F', action: 'focus-grid-search' }
    : { key: 'CommandOrControl+F', action: 'focus-grid-search' };
}

// ---- Issue #1253 — Ctrl+T new-agent shortcut ----

export async function triggerNewAgentShortcut(): Promise<void> {
  const nodeStore = useAgentNodeStore.getState();
  const meshStore = useMeshStore.getState();
  const activeNode = useUIStore.getState().viewMode === 'chat' ? null : nodeStore.getActiveNode();
  const meshId = activeNode?.mesh_id ?? meshStore.selectedMeshId;
  if (!meshId) return;
  const mesh = meshStore.meshesById.get(meshId);
  if (!mesh) return;
  let provider: string;
  try {
    provider = activeNode?.provider ?? (await meshStore.getDefaultProvider(mesh.id));
  } catch (e) {
    console.error('Failed to resolve the Mesh default agent:', e);
    addToast('Spawn', formatError(e), 'error');
    return;
  }
  const node = await nodeStore.selectProviderForMesh(mesh.id, mesh.name, mesh.path, provider, undefined);
  if (node?.id !== undefined) focusNode(node.id);
}
