import type { CommandMenu } from '../../hooks/useCommandMenu';
import { ORIGIN_LABEL } from '../../lib/uplink';
import type { HarnessCommand } from '../../types/generated/HarnessCommand';

interface UplinkCommandListProps {
  id: string;
  menu: CommandMenu;
  active: number;
  onHighlight: (index: number) => void;
  onPick: (command: HarnessCommand) => void;
  onTerminal: () => void;
}

const HEADING = 'px-3 pb-0.5 pt-1.5 text-micro font-medium text-text-muted';

export function UplinkCommandList({ id, menu, active, onHighlight, onPick, onTerminal }: UplinkCommandListProps) {
  const option = (index: number) => ({
    type: 'button' as const, id: `${id}-${index}`, role: 'option', 'aria-selected': index === active,
    ref: (el: HTMLButtonElement | null) => { if (index === active) el?.scrollIntoView?.({ block: 'nearest' }); },
    onMouseDown: (event: React.MouseEvent) => event.preventDefault(),
    onMouseMove: () => onHighlight(index),
    className: `flex min-h-6 w-full items-baseline gap-2 px-3 py-1 text-left text-meta ${index === active ? 'bg-bg-selection text-text-primary' : 'text-text-secondary'}`,
  });
  return <div className="absolute bottom-full left-0 right-0 z-30 mb-1 flex max-h-72 flex-col overflow-hidden rounded-lg border border-border-default bg-bg-overlay shadow-lg">
    <ul id={id} role="listbox" aria-label="Commands and skills" className="min-h-0 overflow-y-auto py-1">
      {menu.reading && <li role="presentation" className="px-3 py-1 text-meta text-text-muted"><span role="status">Asking the agent for its commands…</span></li>}
      {menu.matches.map((command, index) => <li key={command.insert} role="presentation">
        {menu.grouped && command.origin !== menu.matches[index - 1]?.origin && <div aria-hidden className={HEADING}>{ORIGIN_LABEL[command.origin]}</div>}
        <button {...option(index)} title={command.description ?? undefined} onClick={() => onPick(command)}>
          <span className="max-w-[55%] shrink-0 truncate font-medium text-text-primary">{command.insert}</span>
          {command.arguments && <span className="max-w-48 shrink-0 truncate text-micro">{command.arguments}</span>}
          <span className="min-w-0 truncate text-micro">{command.description}</span>
        </button>
      </li>)}
      {menu.offersTerminal && <li role="presentation" className={menu.matches.length > 0 ? 'mt-1 border-t border-border-default pt-1' : ''}>
        <button {...option(menu.matches.length)} onClick={onTerminal}>
          <span className="shrink-0 font-medium text-text-primary">All commands</span>
          <span className="min-w-0 truncate text-micro">Opens the agent’s own menu in its terminal</span>
        </button>
      </li>}
    </ul>
  </div>;
}
