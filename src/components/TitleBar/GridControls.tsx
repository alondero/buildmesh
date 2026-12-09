import { GridFilterPopover } from './GridFilterPopover';

export function GridControls({ hidden = false }: { hidden?: boolean }) {
  return (
    <div
      // `ml-1` lives here (not on a wrapper in TitleBar) so the gap to the
      // switcher's last segment sits with the control it belongs to. A View
      className={hidden ? 'hidden' : 'ml-1 flex min-w-0 items-center gap-1'}
      hidden={hidden}
      data-testid="grid-controls"
    >
      <GridFilterPopover />
    </div>
  );
}
