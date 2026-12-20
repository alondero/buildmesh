interface MeshSetupProposalBannerProps {
  changes: number;
  onReview: () => void;
}

export function MeshSetupProposalBanner({ changes, onReview }: MeshSetupProposalBannerProps) {
  const message = changes === 1
    ? '1 proposed settings change is waiting for your review'
    : `${changes} proposed settings changes are waiting for your review`;
  return (
    <div
      role="status"
      data-mesh-setup-proposal-banner
      className="flex min-h-9 shrink-0 items-center gap-2 border-b border-accent-cyan/30 bg-accent-cyan/10 px-2 py-0.5 text-micro text-text-primary"
    >
      <span className="min-w-0 flex-1 truncate font-medium" title={`${message}. Nothing is applied until you choose Apply.`}>
        {message}
      </span>
      <button
        type="button"
        onClick={(event) => { event.stopPropagation(); onReview(); }}
        className="min-h-6 shrink-0 rounded-sm border border-accent-cyan/20 bg-accent-cyan/10 px-2 py-1 font-semibold text-accent-cyan hover:bg-accent-cyan/15 focus-visible:outline-2 focus-visible:outline-accent-cyan"
      >
        Review changes
      </button>
    </div>
  );
}
