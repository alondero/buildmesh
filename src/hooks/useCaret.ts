import { useCallback, useLayoutEffect, useState, type RefObject } from 'react';

export function useCaret(input: RefObject<HTMLTextAreaElement | null>, start: number) {
  const [caret, setCaret] = useState(start);
  const [placed, setPlaced] = useState<{ at: number } | null>(null);
  useLayoutEffect(() => {
    if (!placed) return;
    input.current?.focus();
    input.current?.setSelectionRange(placed.at, placed.at);
  }, [placed, input]);
  const placeCaret = useCallback((at: number) => { setCaret(at); setPlaced({ at }); }, []);
  return { caret, setCaret, placeCaret };
}
