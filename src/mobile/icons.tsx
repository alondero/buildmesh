import type { ReactNode } from "react";

// The phone's icon set. One 24-unit stroke grid at one weight, drawn in
// `currentColor`, so an icon takes its colour and its pressed state from the
// button it sits in. Unicode symbols rendered at a different weight and
// baseline on every platform font, which is why none are used as icons.

function Icon({ size = 20, children }: { size?: number; children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

type IconProps = { size?: number };

export const BackIcon = ({ size }: IconProps) => (
  <Icon size={size}><path d="M19 12H5" /><path d="m11 6-6 6 6 6" /></Icon>
);
export const PlusIcon = ({ size }: IconProps) => (
  <Icon size={size}><path d="M12 5v14" /><path d="M5 12h14" /></Icon>
);
export const MoreIcon = ({ size }: IconProps) => (
  <Icon size={size}><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></Icon>
);
/** Agents: the node list. */
export const AgentsIcon = ({ size }: IconProps) => (
  <Icon size={size}><rect x="3" y="4" width="18" height="6" rx="1.5" /><rect x="3" y="14" width="18" height="6" rx="1.5" /><path d="M7 7h.01" /><path d="M7 17h.01" /></Icon>
);
/** Usage: a gauge. */
export const UsageIcon = ({ size }: IconProps) => (
  <Icon size={size}><path d="M4 18a9 9 0 1 1 16 0" /><path d="m12 14 4-5" /></Icon>
);
export const ChevronRightIcon = ({ size }: IconProps) => (
  <Icon size={size}><path d="m9 6 6 6-6 6" /></Icon>
);
export const ChevronDownIcon = ({ size }: IconProps) => (
  <Icon size={size}><path d="m6 9 6 6 6-6" /></Icon>
);
export const CloseIcon = ({ size }: IconProps) => (
  <Icon size={size}><path d="M6 6l12 12" /><path d="M18 6 6 18" /></Icon>
);
