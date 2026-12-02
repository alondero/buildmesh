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
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { AccountCard } from './AccountCard';
import { DRAG_HANDLE_CLASS, reorderIds } from './HarnessOrderList';
import type { ProviderAccount } from '../../lib/tauri/provider';

function SortableAccountCard({
  account,
  keysInPreferences,
  onSave,
  onRemove,
  onDirtyChange,
  disabled,
  sortable,
}: {
  account: ProviderAccount;
  keysInPreferences: Set<string>;
  onSave: (account: ProviderAccount) => Promise<boolean>;
  onRemove: (id: string) => Promise<void>;
  onDirtyChange: (accountId: string, dirty: boolean) => void;
  disabled: boolean;
  sortable: boolean;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: account.id,
    disabled: disabled || !sortable,
  });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };
  return (
    <div ref={setNodeRef} style={style} data-testid={`account-order-row-${account.id}`}>
      <AccountCard
        account={account}
        keyInPreferences={keysInPreferences.has(account.id)}
        onSave={onSave}
        onRemove={onRemove}
        onDirtyChange={dirty => onDirtyChange(account.id, dirty)}
        disabled={disabled}
        dragHandle={
          sortable ? (
            <span
              {...attributes}
              {...listeners}
              tabIndex={0}
              role="button"
              aria-roledescription="sortable"
              aria-disabled={disabled || undefined}
              aria-label={`Reorder ${account.name}`}
              className={DRAG_HANDLE_CLASS}
              title={
                disabled
                  ? 'Settings must be recovered before the order can change'
                  : 'Drag to reorder'
              }
            >
              ⋮⋮
            </span>
          ) : undefined
        }
      />
    </div>
  );
}

export function AccountOrderList({
  accounts,
  keysInPreferences,
  onReorder,
  onSave,
  onRemove,
  onDirtyChange,
  disabled = false,
}: {
  accounts: ProviderAccount[];
  keysInPreferences: Set<string>;
  onReorder: (order: string[]) => void;
  onSave: (account: ProviderAccount) => Promise<boolean>;
  onRemove: (id: string) => Promise<void>;
  onDirtyChange: (accountId: string, dirty: boolean) => void;
  disabled?: boolean;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const sortable = accounts.length >= 2;

  const handleDragEnd = (event: DragEndEvent) => {
    if (disabled) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const next = reorderIds(
      accounts.map(account => account.id),
      active.id as string,
      over.id as string,
    );
    onReorder(next);
  };

  return (
    <DndContext sensors={sensors} onDragEnd={handleDragEnd}>
      <SortableContext
        items={accounts.map(account => account.id)}
        strategy={verticalListSortingStrategy}
      >
        <div className="space-y-2">
          {accounts.map(account => (
            <SortableAccountCard
              key={account.id}
              account={account}
              keysInPreferences={keysInPreferences}
              onSave={onSave}
              onRemove={onRemove}
              onDirtyChange={onDirtyChange}
              disabled={disabled}
              sortable={sortable}
            />
          ))}
        </div>
      </SortableContext>
    </DndContext>
  );
}
