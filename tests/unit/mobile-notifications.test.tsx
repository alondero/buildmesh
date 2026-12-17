import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { postAgentNotification, setNotificationPreference } from '../../src/mobile/notifications';
import { useBrowserAttentionNotifications } from '../../src/mobile/useBrowserAttentionNotifications';

class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static requestPermission = vi.fn(async () => FakeNotification.permission);
  static instances: FakeNotification[] = [];
  onclick: (() => void) | null = null;
  close = vi.fn();
  constructor(public title: string, public options?: NotificationOptions) {
    FakeNotification.instances.push(this);
  }
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  close() {}
}

function response(data: unknown) {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function Probe({ paired = true }: { paired?: boolean }) {
  useBrowserAttentionNotifications(paired, vi.fn());
  return null;
}

describe('browser attention notifications', () => {
  beforeEach(() => {
    localStorage.clear();
    setNotificationPreference(false);
    FakeNotification.permission = 'granted';
    FakeNotification.instances = [];
    FakeWebSocket.instances = [];
    Reflect.set(window, 'Notification', FakeNotification);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/ws-ticket') return response({ ticket: 't' });
      if (url === '/api/nodes') {
        return response([{ id: 7, mesh_id: 1, name: 'Fix search', provider: 'claude', status: 'awaiting_input' }]);
      }
      return response([]);
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, 'Notification');
  });

  it('posts a tagged notification only when the preference is on and permission is granted', () => {
    postAgentNotification(7, 'Fix search needs you', 'Which branch?');
    expect(FakeNotification.instances).toHaveLength(0);
    setNotificationPreference(true);
    postAgentNotification(7, 'Fix search needs you', 'Which branch?');
    expect(FakeNotification.instances).toHaveLength(1);
    expect(FakeNotification.instances[0].title).toBe('Fix search needs you');
    expect(FakeNotification.instances[0].options).toMatchObject({
      body: 'Which branch?',
      tag: 'buildmesh-node-7',
    });
    FakeNotification.permission = 'denied';
    postAgentNotification(7, 'No permission', 'body');
    expect(FakeNotification.instances).toHaveLength(1);
  });

  it('does not open an event socket while notifications are off', async () => {
    render(<Probe />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it('notifies from an awaiting-input lifecycle event while notifications are on', async () => {
    setNotificationPreference(true);
    render(<Probe />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    await waitFor(() => expect(FakeWebSocket.instances[0].onmessage).toBeTypeOf('function'));
    act(() => {
      FakeWebSocket.instances[0].onmessage?.({
        data: JSON.stringify({
          type: 'agent-lifecycle',
          session_id: 7,
          provider: 'claude',
          kind: 'question_requested',
          status: 'awaiting_input',
          message: 'Which branch?',
          provider_event: null,
          provider_session_id: null,
          completion_reason: null,
          transcript_path: null,
          timestamp: '2026-12-17T12:00:00Z',
          signal_health: 'ok',
          semantic_turn: null,
        }),
      });
    });
    await waitFor(() => expect(FakeNotification.instances).toHaveLength(1));
    expect(FakeNotification.instances[0].title).toBe('Fix search needs you');
    expect(FakeNotification.instances[0].options?.body).toBe('Which branch?');
  });
});
