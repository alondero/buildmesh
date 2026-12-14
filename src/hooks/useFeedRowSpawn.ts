import { useCallback, useRef, useState } from 'react';
import { formatError } from '../lib/errorUtils';

export interface FeedRowSpawn<K extends string | number> {
  spawningKey: K | null;
  openDropdownKey: K | null;
  busy: boolean;
  errorFor: (key: K) => string | undefined;
  isSpawning: (key: K) => boolean;
  isOpen: (key: K) => boolean;
  toggleDropdown: (key: K) => void;
  closeDropdown: () => void;
  run: (key: K, action: () => Promise<void>) => Promise<void>;
}

export function useFeedRowSpawn<K extends string | number>(options?: {
  onError?: (error: unknown, key: K) => void;
  logLabel?: string;
}): FeedRowSpawn<K> {
  const [spawningKey, setSpawningKey] = useState<K | null>(null);
  const [openDropdownKey, setOpenDropdownKey] = useState<K | null>(null);
  const [errors, setErrors] = useState<ReadonlyMap<K, string>>(new Map());

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const toggleDropdown = useCallback((key: K) => {
    setOpenDropdownKey((prev) => (prev === key ? null : key));
  }, []);

  const closeDropdown = useCallback(() => {
    setOpenDropdownKey(null);
  }, []);

  const run = useCallback(async (key: K, action: () => Promise<void>) => {
    setErrors((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
    setSpawningKey(key);
    try {
      await action();
      setOpenDropdownKey(null);
    } catch (e) {
      const { onError, logLabel } = optionsRef.current ?? {};
      console.error(logLabel ?? 'Failed to spawn from feed row:', e);
      setErrors((prev) => new Map(prev).set(key, formatError(e)));
      onError?.(e, key);
    } finally {
      setSpawningKey((prev) => (prev === key ? null : prev));
    }
  }, []);

  const errorFor = useCallback((key: K) => errors.get(key), [errors]);
  const isSpawning = useCallback((key: K) => spawningKey === key, [spawningKey]);
  const isOpen = useCallback((key: K) => openDropdownKey === key, [openDropdownKey]);

  return {
    spawningKey,
    openDropdownKey,
    busy: spawningKey !== null,
    errorFor,
    isSpawning,
    isOpen,
    toggleDropdown,
    closeDropdown,
    run,
  };
}
