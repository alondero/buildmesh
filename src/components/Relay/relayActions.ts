import { formatError } from '../../lib/errorUtils';
import { enterMesh, focusNode, revealRun } from '../../lib/navigation';
import * as api from '../../lib/tauri/relay';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { companionRunning, initializeCompanion, useCompanionStore } from '../../stores/companionStore';
import { useMeshStore } from '../../stores/meshStore';
import { refreshStream, updateRelayComposer, useRelayStore } from '../../stores/relayStore';
import { useUIStore } from '../../stores/uiStore';
import type { RollupCard } from '../../types/generated/RollupCard';
import {
  RELAY_COMMANDS, addressNode, escapeDraft, routeComposer,
  type ComposerRoute, type RelayCommand, type RoutingWorld,
} from './relayRouting';

export function routingWorld(): RoutingWorld {
  const meshes = useMeshStore.getState().meshes.map(mesh => ({ id: mesh.id, name: mesh.name }));
  const nodes = useAgentNodeStore.getState().getAgentNodes()
    .filter(node => node.status !== 'archived' && node.provider !== 'terminal')
    .map(node => ({ id: node.id, meshId: node.mesh_id, name: node.name }));
  return { meshes, nodes };
}

export function openChannel(meshId: number): void {
  enterMesh(meshId, { view: 'chat' });
}

export function openMesh(meshId: number): void {
  enterMesh(meshId, { view: 'mesh' });
}

export function openNode(nodeId: number): boolean {
  return focusNode(nodeId, { view: 'single' });
}

export function openRun(meshId: number, runId: number): void {
  revealRun(meshId, runId);
}

export function backToRelay(): void {
  useUIStore.getState().setShellMode('relay');
}

export function mentionFor(card: Pick<RollupCard, 'meshName' | 'nodeName' | 'nodeId'>): string {
  return card.nodeId === undefined ? `@${card.meshName}` : `@${card.meshName}/${card.nodeName}`;
}

export function draftAnswer(card: Pick<RollupCard, 'meshName' | 'nodeName' | 'nodeId'>, choice: string): void {
  updateRelayComposer({ draft: `${mentionFor(card)} ${escapeDraft(choice)}`, composerError: '', composerNotice: '' });
}

export function draftReply(nodeId: number): void {
  const draft = addressNode(useRelayStore.getState().draft, nodeId, routingWorld());
  updateRelayComposer(draft === undefined
    ? { composerError: 'This node cannot be addressed by name. It has been closed, or another node in its Mesh has the same name.', composerNotice: '' }
    : { draft, composerFocus: true, composerError: '', composerNotice: '' });
}

export function draftDiagnosis(card: RollupCard): void {
  const subject = card.nodeId === undefined ? card.nodeName : `${card.meshName} / ${card.nodeName}`;
  updateRelayComposer({
    draft: `@${card.meshName} Diagnose why ${subject} has stalled and say what you would do next.`,
    composerError: '',
    composerNotice: '',
  });
}

function runCommand(command: RelayCommand): string {
  const ui = useUIStore.getState();
  switch (command.name) {
    case 'help':
      return RELAY_COMMANDS.map(entry => `${entry.usage}: ${entry.does}`).join('\n');
    case 'workspace':
      ui.setShellMode('workspace');
      return '';
    case 'channel':
      openChannel(command.meshId);
      return '';
    case 'open':
      if (command.nodeId === undefined) openMesh(command.meshId);
      else if (!openNode(command.nodeId)) throw new Error('That node is no longer available.');
      return '';
    case 'spawn':
      ui.openCanvasSpawnMenu(command.meshId, command.prompt ? { initialPrompt: command.prompt } : undefined);
      return 'Choose how to start the node in the dialog.';
  }
}

export type SendResult = 'sent' | 'refused' | 'busy';

async function deliver(route: Extract<ComposerRoute, { kind: 'companion' | 'nodes' }>): Promise<SendResult> {
  updateRelayComposer({ sending: true, composerError: '', composerNotice: '' });
  try {
    if (route.kind === 'companion') await initializeCompanion();
    const outcome = await api.relaySend(route.body, route.targets);
    if (outcome.companionTask) useCompanionStore.getState().adopt(outcome.companionTask);
    await refreshStream();
    if (outcome.failures.length > 0) {
      const delivered = route.targets.length - outcome.failures.length;
      const failed = outcome.failures.map(failure => `${failure.target}: ${failure.message}`).join('\n');
      updateRelayComposer({
        composerError: route.kind === 'nodes' && delivered > 0
          ? `Delivered to ${delivered} of ${route.targets.length}. Not delivered:\n${failed}`
          : failed,
      });
      return delivered > 0 ? 'sent' : 'refused';
    }
    updateRelayComposer({ draft: '' });
    return 'sent';
  } catch (error) {
    updateRelayComposer({ composerError: formatError(error) });
    return 'refused';
  } finally {
    updateRelayComposer({ sending: false });
  }
}

export async function sendRelayDraft(options: { cancelRunning?: boolean } = {}): Promise<SendResult> {
  const state = useRelayStore.getState();
  if (state.sending) return 'refused';
  const route = routeComposer(state.draft, routingWorld());
  if (route.kind === 'empty') return 'refused';
  if (route.kind === 'error') {
    updateRelayComposer({ composerError: route.message, composerNotice: '' });
    return 'refused';
  }
  if (route.kind === 'command') {
    try {
      updateRelayComposer({ draft: '', composerError: '', composerNotice: runCommand(route.command) });
      return 'sent';
    } catch (error) {
      updateRelayComposer({ draft: state.draft, composerError: formatError(error) });
      return 'refused';
    }
  }
  if (route.kind === 'companion') {
    const companion = useCompanionStore.getState();
    if (companion.starting || companionRunning(companion.task)) {
      if (!options.cancelRunning) return 'busy';
      await companion.cancel();
      const stopped = await waitForCompanionToStop();
      if (!stopped) {
        updateRelayComposer({ composerError: 'Companion is still stopping its last task. Send again in a moment.' });
        return 'refused';
      }
    }
  }
  return deliver(route);
}

function waitForCompanionToStop(timeoutMs = 10_000): Promise<boolean> {
  const idle = () => {
    const companion = useCompanionStore.getState();
    return !companion.starting && !companionRunning(companion.task);
  };
  if (idle()) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => { stop(); resolve(false); }, timeoutMs);
    const stop = useCompanionStore.subscribe(() => {
      if (!idle()) return;
      clearTimeout(timer);
      stop();
      resolve(true);
    });
  });
}
