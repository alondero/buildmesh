import { useEffect } from 'react';
import { getNodeGlance } from '../../../lib/tauri/agentNode';
import { getRepoPulls } from '../../../lib/tauri/github';
import { listCircuitsWithRuns } from '../../../lib/tauri/circuit';
import { lookupOpenPrForNode } from '../../../hooks/useOpenPr';
import { isDocumentHidden, onNextDocumentVisible } from '../../../lib/documentVisibility';
import { isTerminalRunState, ledgerTimestampMs } from '../../Circuits/circuitGraphModel';
import { useAgentNodeStore } from '../../../stores/agentNodeStore';
import {
  inRoom, noteOpenPr, reportCircuitRun, reportClosedPullRequest, reportPullRequest,
} from '../../../stores/meshRoomStore';
import type { AgentNode } from '../../../types/generated/AgentNode';

const TRANSCRIPT_POLL_INTERVAL_MS = 8000;
const REPOSITORY_POLL_INTERVAL_MS = 5 * 60_000;
export const ACTIVITY_BACKFILL_MS = 72 * 60 * 60_000;

export async function reportRepositoryActivity(meshId: number, isCurrent: () => boolean, now: number = Date.now()): Promise<void> {
  const horizon = now - ACTIVITY_BACKFILL_MS;
  const pulls = getRepoPulls(meshId, 'closed').then(feed => {
    if (!isCurrent()) return;
    for (const pr of feed.items) {
      const mergedAt = pr.merged_at ? Date.parse(pr.merged_at) : Number.NaN;
      if (pr.merged_at && !(mergedAt >= horizon)) continue;
      void reportClosedPullRequest(meshId, { number: pr.number, url: pr.url, title: pr.title, author: pr.author, mergedAt: pr.merged_at ?? null }, now);
    }
  }).catch(() => undefined);
  const circuits = listCircuitsWithRuns(meshId, 20).then(rows => {
    if (!isCurrent()) return;
    for (const { circuit, runs } of rows) {
      for (const { run } of runs) {
        if (!isTerminalRunState(run.state)) continue;
        const at = ledgerTimestampMs(run.updated_at);
        if (!(at >= horizon)) continue;
        void reportCircuitRun(meshId, { runId: run.id, name: circuit.name, state: run.state }, at);
      }
    }
  }).catch(() => undefined);
  await Promise.all([pulls, circuits]);
}

export function useRoomActivity(meshId: number) {
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let repositoryReadAt = 0;
    const lastSeen = new Map<number, string>();
    async function reportTranscript(node: AgentNode) {
      if (node.status === 'archived') return;
      try {
        const glance = await getNodeGlance(node.id);
        const transcript = glance.transcript;
        const lastMessage = transcript?.last_message;
        if (!active || !transcript?.message_after_prompt || !lastMessage) return;
        const current = useAgentNodeStore.getState().nodesById[node.id];
        if (!current || current.mesh_id !== meshId || current.status === 'archived') return;
        if (lastSeen.get(node.id) === lastMessage) return;
        const at = transcript.updated_at_ms ?? glance.observed_at_ms;
        await inRoom(meshId, (room, post) => {
          let latestText: string | undefined;
          for (let i = room.length - 1; i >= 0; i -= 1) {
            const message = room[i];
            if (message.nodeId === node.id && message.id.startsWith('transcript/')) {
              latestText = message.text;
              break;
            }
          }
          if (latestText === lastMessage) return;
          return post({ id: `transcript/${node.id}/${at}`, at: glance.observed_at_ms, author: node.name,
            nodeId: node.id, kind: 'node', event: 'transcript', text: lastMessage });
        });
        lastSeen.set(node.id, lastMessage);
      } catch { return; }
    }
    async function reportOpenPr(node: AgentNode) {
      if (node.status === 'archived') return;
      const pr = await lookupOpenPrForNode(node.id);
      if (!active || isDocumentHidden()) return;
      const current = useAgentNodeStore.getState().nodesById[node.id];
      if (!current || current.mesh_id !== meshId || current.status === 'archived') return;
      if (pr) reportPullRequest(current, pr);
      else noteOpenPr(node.id, null);
    }
    let resumeVisible: (() => void) | null = null;
    async function refresh() {
      const nodes = useAgentNodeStore.getState().getAgentNodes();
      if (active && !isDocumentHidden()) {
        for (const node of nodes) {
          if (node.mesh_id === meshId) void reportOpenPr(node).catch(() => undefined);
        }
        if (Date.now() - repositoryReadAt >= REPOSITORY_POLL_INTERVAL_MS) {
          repositoryReadAt = Date.now();
          void reportRepositoryActivity(meshId, () => active);
        }
        for (const node of nodes) {
          if (!active || isDocumentHidden()) break;
          if (node.mesh_id !== meshId) continue;
          await reportTranscript(node);
        }
      }
      if (!active) return;
      if (isDocumentHidden()) {
        resumeVisible ??= onNextDocumentVisible(() => {
          resumeVisible = null;
          if (active) void refresh();
        });
      } else {
        timer = setTimeout(() => void refresh(), TRANSCRIPT_POLL_INTERVAL_MS);
      }
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); resumeVisible?.(); };
  }, [meshId]);
}
