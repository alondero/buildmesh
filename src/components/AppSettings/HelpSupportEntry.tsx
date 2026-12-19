
import { useUIStore } from '../../stores/uiStore';

export function HelpSupportEntry() {
  return (
    <section
      className="space-y-3 border-t border-border-subtle pt-6"
      data-testid="settings-help-support"
    >
      <div>
        <h3 className="text-lg font-medium text-text-secondary">Help &amp; Support</h3>
        <p className="mt-1 text-meta text-text-muted">
          User guide, troubleshooting, keyboard shortcuts and bug-report preparation.
        </p>
      </div>
      <button
        type="button"
        data-testid="settings-open-help-support"
        onClick={(event) => {
          event.currentTarget.focus();
          useUIStore.getState().openHelpSupport();
        }}
        className="rounded-md border border-border-default bg-bg-card px-3 py-2 text-meta font-medium text-text-primary transition-colors hover:bg-bg-card-hover"
      >
        Open Help &amp; Support
      </button>
    </section>
  );
}
