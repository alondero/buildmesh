import { useEffect, useRef } from 'react';
import { listNodes } from './api';
import { postAgentNotification, useNotificationPreference } from './notifications';
import { useWsEvents } from './useWsEvents';

export function useBrowserAttentionNotifications(
  paired: boolean,
  onAuthFailed: () => void,
): void {
  const enabled = useNotificationPreference();
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  useWsEvents((msg) => {
    if (!enabled) return;
    if (msg.type !== 'agent-lifecycle') return;
    if (msg.status !== 'awaiting_input') return;
    const body = msg.semantic_turn?.description || msg.message || 'An agent is waiting for you.';
    void listNodes()
      .then((nodes) => {
        if (!active.current) return;
        const node = nodes.find((candidate) => candidate.id === msg.session_id);
        postAgentNotification(
          msg.session_id,
          node ? `${node.name} needs you` : 'Agent needs you',
          body,
        );
      })
      .catch(() => {
        if (!active.current) return;
        postAgentNotification(msg.session_id, 'Agent needs you', body);
      });
  }, onAuthFailed, paired && enabled);
}
