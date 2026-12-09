import { GridFilterPopover } from './GridFilterPopover';

/**
 * The grid's filter control in the title bar's left cluster.
 *
 * The title bar has one search field — the command field, which finds and
 * opens things. Narrowing the grid by name is a filter, so its text box lives
 * in the filter popover beside the provider and status filters, and the
 * `focus-grid-search` shortcut opens the popover on that box.
 */
export function GridControls({ hidden = false }: { hidden?: boolean }) {
  return (
    <div
      // `ml-1` lives here (not on a wrapper in TitleBar) so the gap to the
      // switcher's last segment sits with the control it belongs to. A View
      // Mode that has no grid HIDES this cluster (the `hidden` prop, issue 2683)
      // rather than unmounting it, so the `hidden` class is what takes the
      // margin off the bar with it — an empty gap must never be left behind
      // (issue 1609 review).
      className={hidden ? 'hidden' : 'ml-1 flex min-w-0 items-center gap-1'}
      hidden={hidden}
      data-testid="grid-controls"
    >
      <GridFilterPopover />
    </div>
  );
}
