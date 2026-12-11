import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
  useSortable,
  arrayMove,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ProviderIcon } from '../Providers/ProviderIcon';
import type { ProviderInfo } from '../../lib/tauri';
import { getOrderableHarnesses } from './harnessOrder';

/**
 * Drag-to-reorder list for the spawn-menu harness rows (issue #573 / ADR-0016).
 * Mirrors the mesh-reorder `@dnd-kit` pattern in `Sidebar.tsx` / `MeshItem.tsx`.
 *
 * The rows are the same `ProviderInfo` entries every spawn surface renders, so
 * reordering here reorders the menu everywhere (the backend `order_providers`
 * applies the persisted id order). `Terminal` is excluded — it's pinned last by
 * the backend and isn't user-orderable.
 *
 * Proxied Provider rows (`claude:minimax`, `claude:kimi`) are not orderable
 * harnesses because they are pairings, not executors. Saved launch
 * configurations also appear in the backend list, but carry configuration
 * metadata and are not harness rows. Both are excluded so this list shows
 * only native Agent Harnesses plus any user-defined custom harness profile.
 */

export const DRAG_HANDLE_CLASS =
  'text-text-muted hover:text-text-secondary cursor-grab active:cursor-grabbing text-micro select-none shrink-0 focus:outline-none focus-visible:ring-1 focus-visible:ring-accent-cyan rounded-sm disabled:opacity-50';

/** Pure: move `activeId` to where `overId` sits, returning the new id order.
 *  Exposed so the reorder math can be unit-tested without simulating a drag
 *  (jsdom can't fire real pointer drags through dnd-kit). */
export function reorderIds(ids: string[], activeId: string, overId: string): string[] {
  const from = ids.indexOf(activeId);
  const to = ids.indexOf(overId);
  if (from === -1 || to === -1 || from === to) return ids;
  return arrayMove(ids, from, to);
}

function HarnessRow({ provider, disabled }: { provider: ProviderInfo; disabled: boolean }) {
  // Issue #1523 — `disabled` on `useSortable` is what actually blocks the
  // drag; without it the handle still looks live and dnd-kit still fires a
  // reorder that the backend would refuse (preferences.json is corrupt).
  const { setNodeRef, transform, transition, isDragging, attributes, listeners } =
    useSortable({ id: provider.id, disabled });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };
  return (
    <div
      ref={setNodeRef}
      style={style}
      className="flex items-center gap-3 border border-border-subtle rounded-md px-3 py-2 bg-bg-card"
    >
      <span
        {...attributes}
        {...listeners}
        // Issue #727 — make the grab handle focusable so the
        // KeyboardSensor can pick it up. dnd-kit's `attributes`
        // spread already injects `role="button"` + `tabIndex={0}`
        // + `aria-pressed` (the drag-active toggle); we override
        // `aria-roledescription` to "sortable" (dnd-kit's default
        // is "draggable", which doesn't tell assistive tech this
        // row is a positional list item that can be reordered).
        // The `aria-label` gives it a screen-reader friendly name.
        tabIndex={0}
        role="button"
        aria-roledescription="sortable"
        aria-disabled={disabled || undefined}
        aria-label={`Reorder ${provider.label}`}
        className={DRAG_HANDLE_CLASS}
        title={disabled ? 'Settings must be recovered before the order can change' : 'Drag to reorder'}
      >
        ⋮⋮
      </span>
      <ProviderIcon providerId={provider.id} className="h-5 w-5" />
      <span className="text-base text-text-primary">{provider.label}</span>
    </div>
  );
}

export function HarnessOrderList({
  providers,
  onReorder,
  disabled = false,
}: {
  providers: ProviderInfo[];
  onReorder: (order: string[]) => void;
  /** Issue #1523 — reordering persists `harness_order` in
   *  `preferences.json`, which the backend refuses while the file is
   *  corrupt. */
  disabled?: boolean;
}) {
  // Issue #575: only native Agent Harnesses are orderable. Proxied
  // Providers (`is_proxied: true`, ids like `claude:minimax`) cluster
  // under their harness header in the rendered Spawn Menu but aren't
  // harnesses themselves — reordering them would re-order the *provider
  // half* of an arbitrary pairing, which is meaningless. Terminal is
  // pinned last by the backend and isn't user-orderable.
  // Issue #727 — register KeyboardSensor alongside the default
  // PointerSensor so the harness-reorder drag handle is operable from
  // the keyboard. `sortableKeyboardCoordinates` (from `@dnd-kit/sortable`)
  // walks the active row across siblings on ArrowUp/Down — the generic
  // defaultCoordinateGetter would translate freely, which doesn't fit a
  // vertical list. Space picks up the focused handle, Enter picks it
  // up too, Arrow keys move, Escape drops the item back where it
  // started. No options on PointerSensor — matches the dnd-kit default
  // sensor set so existing pointer behaviour is unchanged.
  //
  // Issue #1542 — `useSensors`/`useSensor` must run on every render of
  // this component, including when `rows.length < 2`. Moving the early
  // return AFTER the hooks keeps the hook order stable across the
  // rows-length boundary (the rule of hooks is per-component-instance;
  // an instance whose `rows.length` toggles past the threshold would
  // otherwise add the sensors on a later render and trigger the
  // "Rendered more hooks than during the previous render" crash).
  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const rows = getOrderableHarnesses(providers);
  // Nothing meaningful to drag with fewer than two rows.
  if (rows.length < 2) return null;

  const handleDragEnd = (event: DragEndEvent) => {
    if (disabled) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const next = reorderIds(rows.map(p => p.id), active.id as string, over.id as string);
    onReorder(next);
  };

  return (
    <DndContext sensors={sensors} onDragEnd={handleDragEnd}>
      <SortableContext items={rows.map(p => p.id)} strategy={verticalListSortingStrategy}>
        <div className="space-y-2">
          {rows.map(p => (
            <HarnessRow key={p.id} provider={p} disabled={disabled} />
          ))}
        </div>
      </SortableContext>
    </DndContext>
  );
}
