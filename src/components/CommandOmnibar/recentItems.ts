export const RECENT_STORAGE_KEY = 'buildmesh.omnibar.recent';

export const RECENT_STORED_LIMIT = 12;

export const RECENT_SHOWN_LIMIT = 5;

export interface RecentEntry {
  id: string;
  at: number;
}

function isRecentEntry(value: unknown): value is RecentEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.id === 'string' && typeof entry.at === 'number' && Number.isFinite(new Date(entry.at).getTime());
}

export function loadRecentItems(): RecentEntry[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(RECENT_STORAGE_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRecentEntry).slice(0, RECENT_STORED_LIMIT);
  } catch {
    return [];
  }
}

export function recordRecentItem(id: string, now: number = Date.now()): RecentEntry[] {
  const next = [{ id, at: now }, ...loadRecentItems().filter((entry) => entry.id !== id)]
    .slice(0, RECENT_STORED_LIMIT);
  try {
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
  } catch {
  }
  return next;
}
