export function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

export function onDocumentVisible(callback: () => void): () => void {
  if (typeof document === 'undefined') return () => undefined;
  const listener = () => {
    if (!isDocumentHidden()) callback();
  };
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

export function onNextDocumentVisible(callback: () => void): () => void {
  let unsubscribe: () => void = () => undefined;
  unsubscribe = onDocumentVisible(() => {
    unsubscribe();
    callback();
  });
  return unsubscribe;
}
