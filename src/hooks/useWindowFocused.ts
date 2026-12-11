import { useEffect, useState } from 'react';
import { watchWindowFocus } from '../lib/windowFocus';

export function useWindowFocused(): boolean {
  const [focused, setFocused] = useState(true);

  useEffect(() => watchWindowFocus(setFocused), []);

  return focused;
}
