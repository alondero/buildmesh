import { useEffect, useState } from 'react';
import { isDocumentHidden } from '../lib/documentVisibility';

export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => !isDocumentHidden());
  useEffect(() => {
    const update = () => setVisible(!isDocumentHidden());
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}
