const RELEASES_DOWNLOAD_URL = 'https://github.com/alondero/buildmesh/releases/download';

export const ANDROID_DEV_RELEASE_TAG = 'android-dev';
export const ANDROID_DEV_APK_NAME = 'Buildmesh_android_dev.apk';

export type AndroidApkChannel = 'release' | 'dev';

export interface AndroidApkDownload {
  url: string;
  channel: AndroidApkChannel;
}

export function androidApkDownload(appVersion: string): AndroidApkDownload {
  const version = appVersion.trim().replace(/^v/, '');
  if (/^\d+\.\d+\.\d+$/.test(version)) {
    return {
      url: `${RELEASES_DOWNLOAD_URL}/v${version}/Buildmesh_${version}_android.apk`,
      channel: 'release',
    };
  }
  return {
    url: `${RELEASES_DOWNLOAD_URL}/${ANDROID_DEV_RELEASE_TAG}/${ANDROID_DEV_APK_NAME}`,
    channel: 'dev',
  };
}
