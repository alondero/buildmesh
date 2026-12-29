import type { RegenerateSelection } from '../../lib/regenerate';
import type { StoreApi } from 'zustand';
import type { AgentNode } from '../../types/generated/AgentNode';
import type { CircuitAgentOwnership } from '../../types/generated/CircuitAgentOwnership';
import type { SemanticTurnPayload } from '../../types/generated/SemanticTurnPayload';
import type { InputStall } from '../../lib/terminalInputQueue';

export interface SpawnAgentOptions {
  rows?: number;
  cols?: number;
  fresh?: boolean;
  prefill?: string;
  startupCommand?: string;
}

export interface MeshRootLaunchOptions {
  nameOverride?: string;
  startupCommand?: string;
}

export interface AgentNodeState {
  nodesById: Record<number, AgentNode>;
  nodeIds: number[];
  circuitOwnerships: Record<number, CircuitAgentOwnership>;
  semanticTurns: Record<number, SemanticTurnPayload>;
  nodeErrors: Record<number, string>;
  taskRequests: Record<number, true>;
  cancelTaskRequest: (nodeId: number) => void;
  activeNodeId: number | null;
  loading: boolean;
  error: string | null;
  closingNodeIds: Set<number>;
  stalledInputs: Record<number, InputStall>;

  getAgentNodes: () => AgentNode[];
  getActiveNode: () => AgentNode | null;
  getActiveMeshId: () => number | null;

  fetchAgentNodes: () => Promise<void>;
  refreshIfStale: (nodeIds?: number[]) => Promise<void>;
  createAgentNode: (meshId: number, name: string, path: string, branch: string, provider?: string, useWorktree?: boolean, configurationId?: string, initialPrompt?: string, loginId?: string, nameOverride?: string) => Promise<AgentNode>;
  createPageNode: (mesh: { id: number; name: string; path: string }, name: string, url: string) => Promise<AgentNode>;
  adoptAgentNode: (node: AgentNode) => void;
  selectProviderForMesh: (meshId: number, meshName: string, meshPath: string, providerId: string, useWorktree?: boolean, initialPrompt?: string, configurationId?: string, loginId?: string, onCreated?: (node: AgentNode) => void, launchOptions?: MeshRootLaunchOptions) => Promise<AgentNode>;
  deleteAgentNode: (id: number, options?: { activeSessionConfirmed?: boolean }) => Promise<void>;
  removeAgentNode: (id: number) => void;
  renameAgentNode: (id: number, name: string) => Promise<void>;
  setNodePinned: (nodeId: number, pinned: boolean) => Promise<AgentNode>;
  toggleNodePinned: (nodeId: number) => Promise<AgentNode>;
  reorderAgentNode: (nodeId: number, insertIndex: number) => Promise<void>;
  swapAgentNodes: (aId: number, bId: number) => Promise<void>;
  setActiveNode: (id: number | null) => void;
  spawnAgent: (
    nodeId: number,
    provider: string,
    rowsOrOptions?: number | SpawnAgentOptions,
    cols?: number,
  ) => Promise<void>;
  regenerateAgentNode: (nodeId: number, newProviderId: string, selection?: RegenerateSelection) => Promise<AgentNode>;
  restartFreshAgent: (
    nodeId: number,
    options?: { rows?: number; cols?: number },
  ) => Promise<void>;
  spawnHandoverAgent: (meshId: number, prefill: string, provider?: string) => Promise<AgentNode>;
  killAgent: (nodeId: number) => Promise<void>;
  sendToAgent: (nodeId: number, input: string) => Promise<void>;
  writeToAgent: (nodeId: number, data: string) => Promise<void>;
  handoverToNode: (nodeId: number, text: string) => Promise<void>;
  clearAttention: (nodeId: number) => Promise<void>;
  patchAgentNode: (id: number, patch: Partial<AgentNode>) => void;
  patchCircuitOwnershipState: (runId: number, state: string) => void;
  refreshCircuitOwnerships: () => Promise<void>;
  setSemanticTurn: (id: number, turn: SemanticTurnPayload | null) => void;
  setNodeError: (id: number, error: string | null) => void;
  setStalledInput: (nodeId: number, stall: InputStall | null) => void;
  findAgentNode: (id: number) => AgentNode | undefined;
  initAttentionListeners: () => Promise<void>;
  initTerminalInputWatch: () => void;
}

export type SetAgentNodeState = StoreApi<AgentNodeState>['setState'];
export type GetAgentNodeState = StoreApi<AgentNodeState>['getState'];

export interface AgentNodeRuntime {
  nodeRevision: number;
  spawnRequests: Map<number, symbol>;
  pageCreation: Promise<unknown>;
}
