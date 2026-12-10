import { GridFilterPopover } from './GridFilterPopover';

export function GridControls({ hidden = false }: { hidden?: boolean }) {
  return (
    <div
      className={hidden ? 'hidden' : 'ml-1 flex min-w-0 items-center gap-1'}
      hidden={hidden}
      data-testid="grid-controls"
    >
      <GridFilterPopover />
    </div>
  );
}
