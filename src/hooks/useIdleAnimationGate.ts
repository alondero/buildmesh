import { useEffect } from 'react';
import { watchWindowFocus } from '../lib/windowFocus';
import { applyWindowIdle, isWindowIdle } from '../lib/idleAnimationGate';

export function useIdleAnimationGate(): void {
  useEffect(() => {
    let focused = true;

    const apply = () => {
      applyWindowIdle(isWindowIdle(focused, document.visibilityState));
    };

    const stopFocus = watchWindowFocus((next) => {
      focused = next;
      apply();
    });

    const onVisibilityChange = () => {
      apply();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    apply();

    return () => {
      stopFocus();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      applyWindowIdle(false);
    };
  }, []);
}
