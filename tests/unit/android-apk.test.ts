import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ANDROID_DEV_APK_NAME,
  ANDROID_DEV_RELEASE_TAG,
  androidApkDownload,
} from '../../src/components/RemoteAccess/androidApk';

describe('androidApkDownload', () => {
  it('links a release desktop to the signed APK on its own release tag', () => {
    expect(androidApkDownload('1.8.0')).toEqual({
      url: 'https://github.com/alondero/buildmesh/releases/download/v1.8.0/Buildmesh_1.8.0_android.apk',
      channel: 'release',
    });
  });

  it('links a between-release desktop to the rolling development APK', () => {
    expect(androidApkDownload('1.9.0-0')).toEqual({
      url: 'https://github.com/alondero/buildmesh/releases/download/android-dev/Buildmesh_android_dev.apk',
      channel: 'dev',
    });
  });

  it('treats any non-release version as a development build', () => {
    for (const version of ['1.9.0-1', '1.9', 'unknown', '']) {
      expect(androidApkDownload(version).channel).toBe('dev');
    }
  });

  it('matches the release asset name the Release workflow uploads', () => {
    const workflow = readFileSync(resolve(__dirname, '../../.github/workflows/release.yml'), 'utf8');
    expect(workflow).toContain('NAME="Buildmesh_${TAG#v}_android.apk"');
    expect(workflow).toMatch(/tags:\s*\n\s*- "v\*"/);
  });

  it('matches the tag and asset name the development workflow publishes', () => {
    const workflow = readFileSync(resolve(__dirname, '../../.github/workflows/android-dev.yml'), 'utf8');
    expect(workflow).toContain(`DEV_TAG: ${ANDROID_DEV_RELEASE_TAG}\n`);
    expect(workflow).toContain(`APK_NAME: ${ANDROID_DEV_APK_NAME}\n`);
    expect(workflow).toContain('--prerelease --latest=false');
    expect(workflow).toMatch(/push:\s*\n\s*branches: \[main\]/);
    expect(workflow).toMatch(/verify:[\s\S]*uses: \.\/\.github\/workflows\/verify\.yml/);
    expect(workflow).not.toMatch(/profile:/);
    expect(workflow).toMatch(/publish:[\s\S]*needs: verify/);
  });
});
