import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const MOBILE_CSS = readFileSync(resolve(__dirname, '../../src/mobile/styles.css'), 'utf8');
const DESIGN = readFileSync(resolve(__dirname, '../../DESIGN.md'), 'utf8');
const KOTLIN_PREFS = readFileSync(
  resolve(__dirname, '../../android/app/src/main/java/dev/buildmesh/remote/DisplayPreferences.kt'),
  'utf8',
);
const KOTLIN_THEME = readFileSync(
  resolve(__dirname, '../../android/app/src/main/java/dev/buildmesh/remote/Theme.kt'),
  'utf8',
);
const KOTLIN_MAIN = readFileSync(
  resolve(__dirname, '../../android/app/src/main/java/dev/buildmesh/remote/MainActivity.kt'),
  'utf8',
);
const ANDROID_VALUES = 'android/app/src/main/res/values';
const ANDROID_NIGHT_VALUES = 'android/app/src/main/res/values-night';

function stubMatchMedia(matches: boolean) {
  const listeners = new Set<() => void>();
  const query = {
    matches,
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
    addListener: (cb: () => void) => listeners.add(cb),
    removeListener: (cb: () => void) => listeners.delete(cb),
  };
  vi.stubGlobal('matchMedia', vi.fn(() => query));
  return {
    update(next: boolean) {
      query.matches = next;
      listeners.forEach((listener) => listener());
    },
  };
}

describe('mobile display preferences state', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('data-reduced-motion');
    document.documentElement.style.removeProperty('--mobile-text-scale');
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('data-reduced-motion');
    document.documentElement.style.removeProperty('--mobile-text-scale');
  });

  it('defaults to system appearance, shipped text size and full motion', async () => {
    stubMatchMedia(false);
    const mod = await import('../../src/mobile/displayPreferences');
    expect(mod.currentDisplayPreferences()).toEqual({
      theme: 'system',
      textScalePercent: 100,
      reducedMotion: false,
    });
    expect(mod.TEXT_SCALE_MIN).toBe(100);
    expect(mod.TEXT_SCALE_MAX).toBe(150);
    expect(mod.TEXT_SCALE_STEP).toBe(10);
    mod.applyDisplayPreferences();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--mobile-text-scale')).toBe('1');
    expect(document.documentElement.hasAttribute('data-reduced-motion')).toBe(false);
  });

  it('follows the system dark preference and reacts to media changes', async () => {
    const media = stubMatchMedia(true);
    const mod = await import('../../src/mobile/displayPreferences');
    mod.applyDisplayPreferences();
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    media.update(false);
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });

  it('persists light appearance, larger text and reduced motion across a reload', async () => {
    stubMatchMedia(true);
    let mod = await import('../../src/mobile/displayPreferences');
    mod.setDisplayPreferences({ theme: 'light', textScalePercent: 130, reducedMotion: true });
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--mobile-text-scale')).toBe('1.3');
    expect(document.documentElement.getAttribute('data-reduced-motion')).toBe('true');
    expect(JSON.parse(localStorage.getItem('buildmesh.mobile.display')!)).toEqual({
      theme: 'light',
      textScalePercent: 130,
      reducedMotion: true,
    });
    vi.resetModules();
    mod = await import('../../src/mobile/displayPreferences');
    expect(mod.currentDisplayPreferences()).toEqual({
      theme: 'light',
      textScalePercent: 130,
      reducedMotion: true,
    });
    mod.applyDisplayPreferences();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--mobile-text-scale')).toBe('1.3');
    expect(document.documentElement.getAttribute('data-reduced-motion')).toBe('true');
  });

  it('clamps stored and requested text sizes to the selectable range', async () => {
    stubMatchMedia(false);
    const mod = await import('../../src/mobile/displayPreferences');
    expect(mod.parseDisplayPreferences('{"theme":"neon","textScalePercent":999,"reducedMotion":"yes"}')).toEqual({
      theme: 'system',
      textScalePercent: 150,
      reducedMotion: false,
    });
    expect(mod.parseDisplayPreferences('{"textScalePercent":10}').textScalePercent).toBe(100);
    expect(mod.clampTextScalePercent(Number.NaN)).toBe(100);
    mod.setDisplayPreferences({ textScalePercent: 20 });
    expect(mod.currentDisplayPreferences().textScalePercent).toBe(100);
    mod.setDisplayPreferences({ textScalePercent: 400 });
    expect(mod.currentDisplayPreferences().textScalePercent).toBe(150);
  });

  it('renders inline text sizes through the shared scale variable', async () => {
    const { textSize } = await import('../../src/mobile/textSize');
    expect(textSize(13)).toBe('calc(var(--mobile-type-body) * var(--mobile-text-scale, 1))');
    expect(textSize(14)).toBe('calc(14px * var(--mobile-text-scale, 1))');
  });
});

describe('mobile display preference stylesheet pins', () => {
  it('re-points the mobile palette to the light tokens', () => {
    expect(MOBILE_CSS).toContain(':root[data-theme="light"]');
    expect(MOBILE_CSS).toMatch(/--bg:\s*#fafafa/);
    expect(MOBILE_CSS).toMatch(/--surface:\s*#ffffff/);
    expect(MOBILE_CSS).toMatch(/--text:\s*#0f172a/);
    expect(MOBILE_CSS).toMatch(/--text-dim:\s*#475569/);
    expect(MOBILE_CSS).toMatch(/--text-faint:\s*#5b6471/);
    expect(MOBILE_CSS).toMatch(/--accent:\s*#0891b2/);
  });

  it('scales stylesheet font sizes through --mobile-text-scale and leaves the OS text-size hint alone', () => {
    const sizes = [...MOBILE_CSS.matchAll(/font-size:\s*([^;]+);/g)].map((match) => match[1].trim());
    expect(sizes.length).toBeGreaterThan(20);
    for (const value of sizes) {
      expect(value, `font-size ${value} bypasses the text-size lever`).toContain('var(--mobile-text-scale, 1)');
    }
    expect(MOBILE_CSS).not.toContain('-webkit-text-size-adjust: 100%');
  });

  it('collapses motion for the system query and the in-app preference', () => {
    expect(MOBILE_CSS).toContain('@media (prefers-reduced-motion: reduce)');
    expect(MOBILE_CSS).toContain(':root[data-reduced-motion="true"]');
    expect(MOBILE_CSS).toMatch(/animation-duration:\s*0\.01ms !important/);
    expect(MOBILE_CSS).toMatch(/transition-duration:\s*0\.01ms !important/);
    expect(MOBILE_CSS).toMatch(/animation-iteration-count:\s*1 !important/);
  });

  it('mirrors the scale range and motion switch in the Android client', () => {
    expect(KOTLIN_PREFS).toMatch(/const val TEXT_SCALE_MIN = 100/);
    expect(KOTLIN_PREFS).toMatch(/const val TEXT_SCALE_MAX = 150/);
    expect(KOTLIN_PREFS).toMatch(/const val TEXT_SCALE_STEP = 10/);
    expect(KOTLIN_PREFS).toMatch(/const val TEXT_SCALE_DEFAULT = 100/);
    expect(KOTLIN_PREFS).toContain('reduced_motion');
    expect(KOTLIN_PREFS).toContain('LocalReducedMotion');
    expect(KOTLIN_PREFS).toContain('isLightTheme');
    expect(KOTLIN_THEME).toContain('settings.reducedMotion');
    expect(KOTLIN_THEME).toContain('LocalReducedMotion provides');
    expect(KOTLIN_THEME).toContain('LightMeshColors');
  });

  it('keeps the Android system bars and launch window in step with the appearance', () => {
    expect(KOTLIN_THEME).toContain('isAppearanceLightStatusBars = light');
    expect(KOTLIN_THEME).toContain('isAppearanceLightNavigationBars = light');
    expect(KOTLIN_THEME).toContain('meshSystemBarStyle(light)');
    expect(KOTLIN_MAIN).toContain('DisplayPreferencesStore(this).read()');
    expect(KOTLIN_MAIN).toContain('isLightTheme(');
    expect(KOTLIN_MAIN).toContain('meshSystemBarStyle(');
    expect(KOTLIN_MAIN).not.toMatch(/statusBarStyle\s*=\s*SystemBarStyle\.dark/);
    expect(KOTLIN_MAIN).not.toMatch(/navigationBarStyle\s*=\s*SystemBarStyle\.dark/);

    const lightStyles = readFileSync(resolve(__dirname, '../..', `${ANDROID_VALUES}/styles.xml`), 'utf8');
    const lightColours = readFileSync(resolve(__dirname, '../..', `${ANDROID_VALUES}/colors.xml`), 'utf8');
    const darkStyles = readFileSync(resolve(__dirname, '../..', `${ANDROID_NIGHT_VALUES}/styles.xml`), 'utf8');
    const darkColours = readFileSync(resolve(__dirname, '../..', `${ANDROID_NIGHT_VALUES}/colors.xml`), 'utf8');
    expect(lightStyles).toContain('Theme.Material.Light.NoActionBar');
    expect(lightStyles).toMatch(/android:windowLightStatusBar">true/);
    expect(lightColours).toMatch(/buildmesh_background">#fafafa/);
    expect(darkStyles).toContain('Theme.Material.NoActionBar');
    expect(darkStyles).toMatch(/android:windowLightStatusBar">false/);
    expect(darkColours).toMatch(/buildmesh_background">#0a0a0e/);
  });

  it('documents the values in DESIGN.md', () => {
    expect(DESIGN).toContain('**Mobile display preferences.**');
    expect(DESIGN).toContain('100% (default) to 150%, in 10% steps');
    expect(DESIGN).toContain('`--mobile-text-scale`');
    expect(DESIGN).toContain('`data-reduced-motion="true"`');
    expect(DESIGN).toContain('`LocalReducedMotion`');
    expect(DESIGN).toContain('`prefers-reduced-motion`');
  });
});
