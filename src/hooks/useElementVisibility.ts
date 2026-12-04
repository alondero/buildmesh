import { useEffect, useState, type RefObject } from 'react';

export function useElementVisibility<T extends Element>(ref: RefObject<T | null>): boolean {
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined');

  useEffect(() => {
    const element = ref.current;
    if (!element || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.target !== element) continue;
        setVisible(current => current === entry.isIntersecting ? current : entry.isIntersecting);
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);

  return visible;
}
