import type { ReactNode } from "react";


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
export const AgentsIcon = ({ size }: IconProps) => (
  <Icon size={size}><rect x="3" y="4" width="18" height="6" rx="1.5" /><rect x="3" y="14" width="18" height="6" rx="1.5" /><path d="M7 7h.01" /><path d="M7 17h.01" /></Icon>
);
export const UsageIcon = ({ size }: IconProps) => (
  <Icon size={size}><path d="M4 18a9 9 0 1 1 16 0" /><path d="m12 14 4-5" /></Icon>
);
export const ChevronDownIcon = ({ size }: IconProps) => (
  <Icon size={size}><path d="m6 9 6 6 6-6" /></Icon>
);
export const CloseIcon = ({ size }: IconProps) => (
  <Icon size={size}><path d="M6 6l12 12" /><path d="M18 6 6 18" /></Icon>
);
export const SettingsIcon = ({ size }: IconProps) => (
  <Icon size={size}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21h-4v-.09a1.7 1.7 0 0 0-1.03-1.56 1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.6 15 1.7 1.7 0 0 0 3 14H3v-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 9 4.6 1.7 1.7 0 0 0 10 3V3h4v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.4 9 1.7 1.7 0 0 0 21 10v4a1.7 1.7 0 0 0-1.6 1Z" /></Icon>
);
export const SearchIcon = ({ size }: IconProps) => (
  <Icon size={size}><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></Icon>
);
export const MicIcon = ({ size }: IconProps) => (
  <Icon size={size}><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0" /><path d="M12 18v3" /></Icon>
);
export const StopIcon = ({ size }: IconProps) => (
  <Icon size={size}><rect x="6" y="6" width="12" height="12" rx="1.5" /></Icon>
);
export const MeshIcon = ({ size }: IconProps) => (
  <Icon size={size}><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /></Icon>
);
export const IssueIcon = ({ size }: IconProps) => (
  <Icon size={size}><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="2" /></Icon>
);
export const PullRequestIcon = ({ size }: IconProps) => (
  <Icon size={size}><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="19" r="2" /><path d="M6 7v10" /><path d="M18 17v-5a4 4 0 0 0-4-4h-3" /><path d="m13 6-2 2 2 2" /></Icon>
);
export const PromptIcon = ({ size }: IconProps) => (
  <Icon size={size}><path d="M6 3h9l4 4v14H6Z" /><path d="M15 3v4h4" /><path d="M9 12h6" /><path d="M9 16h6" /></Icon>
);
