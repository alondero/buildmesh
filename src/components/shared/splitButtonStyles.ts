const HALF_HOVER =
  'hover:bg-bg-card-hover group-hover/row:hover:bg-bg-overlay group-hover/mesh:hover:bg-bg-overlay disabled:hover:bg-transparent';
const OPEN_FILL =
  'bg-bg-card-hover group-hover/row:bg-bg-overlay group-focus-within/row:bg-bg-overlay group-hover/mesh:bg-bg-overlay';
const HALF_STATE = 'focus-visible:-outline-offset-2 active:translate-y-px disabled:opacity-50 disabled:cursor-not-allowed transition-colors';

export const splitButtonFrame = (isOpen: boolean) =>
  `flex items-center rounded-md border overflow-hidden transition-colors ${isOpen ? 'border-accent-cyan' : 'border-border-strong'}`;

export const splitButtonAction = (compact = false) =>
  `group flex items-center justify-center text-label font-medium text-text-primary ${HALF_HOVER} ${HALF_STATE} ${compact ? 'px-1 min-w-[24px] h-[24px]' : 'px-2 min-w-[34px] h-[28px]'}`;

export const splitButtonDivider = (compact = false) =>
  `w-px shrink-0 bg-border-strong ${compact ? 'h-4' : 'h-5'}`;

export const splitButtonToggle = (isOpen: boolean, compact = false) =>
  `flex shrink-0 items-center justify-center ${compact ? 'w-[24px] h-[24px]' : 'w-[30px] h-[28px]'} ${HALF_HOVER} hover:text-text-primary ${HALF_STATE} ${isOpen ? `text-text-primary ${OPEN_FILL}` : 'text-text-secondary disabled:hover:text-text-secondary'}`;
