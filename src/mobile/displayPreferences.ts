export type ThemePreference = 'system' | 'light' | 'dark';

export type DisplayPreferences = {
  theme: ThemePreference;
  textScalePercent: number;
  reducedMotion: boolean;
};

export const TEXT_SCALE_MIN = 100;
export const TEXT_SCALE_MAX = 150;
export const TEXT_SCALE_STEP = 10;
export const TEXT_SCALE_DEFAULT = 100;
export const THEME_DEFAULT: ThemePreference = 'system';
export const REDUCED_MOTION_DEFAULT = false;

const STORAGE_KEY = 'buildmesh.mobile.display';
const TEXT_SCALE_VARIABLE = '--mobile-text-scale';

function defaultPreferences(): DisplayPreferences {
  return {
    theme: THEME_DEFAULT,
    textScalePercent: TEXT_SCALE_DEFAULT,
    reducedMotion: REDUCED_MOTION_DEFAULT,
  };
}

export function clampTextScalePercent(value: number): number {
  if (!Number.isFinite(value)) return TEXT_SCALE_DEFAULT;
  const rounded = Math.round(value);
  if (rounded < TEXT_SCALE_MIN) return TEXT_SCALE_MIN;
  if (rounded > TEXT_SCALE_MAX) return TEXT_SCALE_MAX;
  return rounded;
}

function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function parseDisplayPreferences(raw: string | null): DisplayPreferences {
  if (!raw) return defaultPreferences();
  try {
    const parsed = JSON.parse(raw) as Partial<DisplayPreferences> | null;
    if (!parsed || typeof parsed !== 'object') return defaultPreferences();
    return {
      theme: isThemePreference(parsed.theme) ? parsed.theme : THEME_DEFAULT,
      textScalePercent: typeof parsed.textScalePercent === 'number'
        ? clampTextScalePercent(parsed.textScalePercent)
        : TEXT_SCALE_DEFAULT,
      reducedMotion: typeof parsed.reducedMotion === 'boolean'
        ? parsed.reducedMotion
        : REDUCED_MOTION_DEFAULT,
    };
  } catch {
    return defaultPreferences();
  }
}

function readStoredPreferences(): DisplayPreferences {
  try {
    return parseDisplayPreferences(localStorage.getItem(STORAGE_KEY));
  } catch {
    return defaultPreferences();
  }
}

let currentPreferences = readStoredPreferences();
let systemPrefersDark = false;
let installedMediaListener = false;

function readSystemPrefersDark(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false;
  } catch {
    return false;
  }
}

systemPrefersDark = readSystemPrefersDark();

export function effectiveTheme(
  theme: ThemePreference,
  prefersDark: boolean = systemPrefersDark,
): 'light' | 'dark' {
  if (theme === 'light') return 'light';
  if (theme === 'dark') return 'dark';
  return prefersDark ? 'dark' : 'light';
}

export function effectiveDisplayTheme(): 'light' | 'dark' {
  return effectiveTheme(currentPreferences.theme, systemPrefersDark);
}

function applyToDom(preferences: DisplayPreferences): void {
  try {
    const root = document.documentElement;
    root.setAttribute('data-theme', effectiveTheme(preferences.theme));
    root.style.setProperty(
      TEXT_SCALE_VARIABLE,
      String(preferences.textScalePercent / 100),
    );
    if (preferences.reducedMotion) root.setAttribute('data-reduced-motion', 'true');
    else root.removeAttribute('data-reduced-motion');
  } catch {
    return;
  }
}

function writeStoredPreferences(preferences: DisplayPreferences): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences));
  } catch {
    return;
  }
}

function ensureSystemListener(): void {
  if (installedMediaListener) return;
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
  installedMediaListener = true;
  const query = window.matchMedia('(prefers-color-scheme: dark)');
  const update = () => {
    systemPrefersDark = query.matches;
    if (currentPreferences.theme === 'system') {
      applyToDom(currentPreferences);
      listeners.forEach((listener) => listener());
    }
  };
  if (typeof query.addEventListener === 'function') query.addEventListener('change', update);
  else if (typeof query.addListener === 'function') query.addListener(update);
}

export function applyDisplayPreferences(): void {
  ensureSystemListener();
  applyToDom(currentPreferences);
}

export function currentDisplayPreferences(): DisplayPreferences {
  return currentPreferences;
}

export function setDisplayPreferences(patch: Partial<DisplayPreferences>): void {
  const next: DisplayPreferences = {
    theme: patch.theme !== undefined && isThemePreference(patch.theme)
      ? patch.theme
      : currentPreferences.theme,
    textScalePercent: patch.textScalePercent !== undefined
      ? clampTextScalePercent(patch.textScalePercent)
      : currentPreferences.textScalePercent,
    reducedMotion: patch.reducedMotion !== undefined
      ? patch.reducedMotion
      : currentPreferences.reducedMotion,
  };
  currentPreferences = next;
  writeStoredPreferences(next);
  applyToDom(next);
  listeners.forEach((listener) => listener());
}

type DisplayPreferencesListener = () => void;
const listeners = new Set<DisplayPreferencesListener>();

export function subscribeDisplayPreferences(listener: DisplayPreferencesListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
