import { useCallback, type FocusEvent } from 'react';
import { useDismissalInFlight } from '../components/shared/modalDismissal';

export function useBlurCommit(): (
  commit: () => void | Promise<void>,
  shouldCommit?: (event: FocusEvent<HTMLElement>) => boolean,
) => (event: FocusEvent<HTMLElement>) => void {
  const isDismissalInFlight = useDismissalInFlight();
  return useCallback(
    (commit, shouldCommit) => (event) => {
      if (isDismissalInFlight()) return;
      if (shouldCommit && !shouldCommit(event)) return;
      void commit();
    },
    [isDismissalInFlight],
  );
}
