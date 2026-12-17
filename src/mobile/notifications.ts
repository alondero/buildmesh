import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'buildmesh.mobile.notifications';

function readStoredPreference(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'on';
  } catch {
    return false;
  }
}

let enabled = readStoredPreference();
const listeners = new Set<() => void>();

export type NotificationPermissionState = 'unsupported' | 'default' | 'granted' | 'denied';

function notificationConstructor(): typeof Notification | null {
  if (typeof window !== 'undefined' && 'Notification' in window) {
    return window.Notification;
  }
  if (typeof Notification !== 'undefined') return Notification;
  return null;
}

export function currentNotificationPreference(): boolean {
  return enabled;
}

export function setNotificationPreference(next: boolean): void {
  enabled = next;
  try {
    if (next) localStorage.setItem(STORAGE_KEY, 'on');
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    return;
  }
  listeners.forEach((listener) => listener());
}

export function subscribeNotificationPreference(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useNotificationPreference(): boolean {
  return useSyncExternalStore(
    subscribeNotificationPreference,
    currentNotificationPreference,
    currentNotificationPreference,
  );
}

export function notificationPermission(): NotificationPermissionState {
  const ctor = notificationConstructor();
  if (!ctor) return 'unsupported';
  if (ctor.permission === 'granted') return 'granted';
  if (ctor.permission === 'denied') return 'denied';
  return 'default';
}

export async function requestNotificationPermission(): Promise<NotificationPermissionState> {
  const ctor = notificationConstructor();
  if (!ctor) return 'unsupported';
  if (ctor.permission === 'granted') return 'granted';
  if (ctor.permission === 'denied') return 'denied';
  try {
    const result = await ctor.requestPermission();
    return result === 'granted' || result === 'denied' ? result : 'default';
  } catch {
    return 'default';
  }
}

export function postAgentNotification(nodeId: number, title: string, body: string): void {
  if (!enabled) return;
  const ctor = notificationConstructor();
  if (!ctor || ctor.permission !== 'granted') return;
  try {
    const notification = new ctor(title, {
      body,
      tag: `buildmesh-node-${nodeId}`,
    });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  } catch {
    return;
  }
}
