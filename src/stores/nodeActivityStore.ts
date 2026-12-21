import { create } from 'zustand';
import { useAgentNodeStore } from './agentNodeStore';
import { activityRootId, resolveNodeGroups, type NodeGroups } from '../lib/nodeActivities';

const GROUPS_KEY = 'buildmesh.node-groups';
function loadGroups(): NodeGroups {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(GROUPS_KEY) ?? '[]');
    const seen = new Set<number>();
    if (!Array.isArray(value)) return [];
    return value.filter((ids): ids is number[] => Array.isArray(ids)
      && ids.length > 1 && ids.every(id => Number.isSafeInteger(id) && id > 0))
      .map(ids => ids.filter(id => { if (seen.has(id)) return false; seen.add(id); return true; }))
      .filter(ids => ids.length > 1);
  } catch { return []; }
}

function saveGroups(groups: NodeGroups) {
  try { localStorage.setItem(GROUPS_KEY, JSON.stringify(groups)); } catch {}
}

export type UtilityMode = 'build' | 'run' | 'terminal';
type Selection = { nodeId: number; utility: boolean; overview?: boolean; browser?: boolean };
export type TerminalFocusRequest = { sequence: number; target: Element | null };

export const useNodeActivityStore = create<{
  selections: Record<number, Selection>;
  utilities: Record<number, UtilityMode>;
  terminalFocusRequests: Record<number, TerminalFocusRequest>;
  consumedTerminalFocusRequests: Record<number, number>;
  groups: NodeGroups;
  groupNodes: (sourceId: number, targetId: number) => void;
  ungroupNode: (nodeId: number) => void;
  activateNode: (nodeId: number, utility?: boolean, utilityMode?: UtilityMode, focusTerminal?: boolean) => void;
  consumeTerminalFocusRequest: (nodeId: number) => void;
  select: (rootId: number, nodeId: number, utility?: boolean) => void;
  showOverview: (rootId: number, nodeId: number) => void;
  showBrowser: (nodeId: number) => void;
  openUtility: (rootId: number, nodeId: number, mode: UtilityMode) => void;
  closeUtility: (rootId: number, nodeId: number) => void;
  prune: (validNodeIds: ReadonlySet<number>) => void;
}>((set, get) => ({
  selections: {},
  utilities: {},
  terminalFocusRequests: {},
  consumedTerminalFocusRequests: {},
  groups: loadGroups(),
  groupNodes: (sourceId, targetId) => {
    const { nodesById, circuitOwnerships } = useAgentNodeStore.getState();
    const source = nodesById[sourceId];
    const target = nodesById[targetId];
    if (!source || !target || source.status === 'archived' || target.status === 'archived'
      || source.mesh_id !== target.mesh_id) return;
    set(s => {
      const currentGroups = resolveNodeGroups(s.groups, nodesById, circuitOwnerships);
      const sourceRoot = activityRootId(sourceId, nodesById, circuitOwnerships, currentGroups);
      const targetRoot = activityRootId(targetId, nodesById, circuitOwnerships, currentGroups);
      if (sourceRoot === targetRoot) return s;
      const sourceGroup = currentGroups.find(ids => ids.includes(sourceRoot));
      const targetGroup = currentGroups.find(ids => ids.includes(targetRoot));
      const groups = [...currentGroups.filter(ids => ids !== sourceGroup && ids !== targetGroup),
        [...(targetGroup ?? [targetRoot]), ...(sourceGroup ?? [sourceRoot])]];
      saveGroups(groups);
      return { groups, selections: { ...s.selections, [targetRoot]: { nodeId: sourceId, utility: false } } };
    });
    get().activateNode(sourceId);
  },
  ungroupNode: (nodeId) => {
    const { nodesById, circuitOwnerships } = useAgentNodeStore.getState();
    const root = activityRootId(nodeId, nodesById, circuitOwnerships);
    set(s => {
      const currentGroups = resolveNodeGroups(s.groups, nodesById, circuitOwnerships);
      const groups = currentGroups.map(ids => ids.filter(id => id !== root))
        .filter(ids => ids.length > 1);
      const selections = { ...s.selections };
      const oldRepresentative = currentGroups.find(ids => ids.includes(root))?.[0];
      const representativeSelection = oldRepresentative == null ? undefined : s.selections[oldRepresentative];
      if (oldRepresentative != null && oldRepresentative !== root && representativeSelection) {
        const newRoot = activityRootId(representativeSelection.nodeId, nodesById, circuitOwnerships, groups);
        if (newRoot !== oldRepresentative) {
          const keyNode = nodesById[oldRepresentative];
          if (keyNode && keyNode.status !== 'archived') {
            selections[oldRepresentative] = { nodeId: oldRepresentative, utility: false };
          } else {
            delete selections[oldRepresentative];
          }
        }
      }
      saveGroups(groups);
      return { groups, selections };
    });
    get().activateNode(nodeId);
  },
  activateNode: (nodeId, utility = false, utilityMode, focusTerminal = false) => {
    const agentState = useAgentNodeStore.getState();
    const rootId = activityRootId(nodeId, agentState.nodesById, agentState.circuitOwnerships, get().groups);
    agentState.setActiveNode(nodeId);
    const focusRequests = (s: { terminalFocusRequests: Record<number, TerminalFocusRequest> }) => focusTerminal
      ? {
        ...s.terminalFocusRequests,
        [nodeId]: {
          sequence: (s.terminalFocusRequests[nodeId]?.sequence ?? 0) + 1,
          target: typeof document === 'undefined' ? null : document.activeElement,
        },
      }
      : s.terminalFocusRequests;
    if (utility && utilityMode) {
      set(s => ({
        utilities: { ...s.utilities, [nodeId]: utilityMode },
        selections: { ...s.selections, [rootId]: { nodeId, utility: true } },
        terminalFocusRequests: focusRequests(s),
      }));
      return;
    }
    set(s => ({
      selections: { ...s.selections, [rootId]: { nodeId, utility } },
      terminalFocusRequests: focusRequests(s),
    }));
  },
  consumeTerminalFocusRequest: (nodeId) => set(s => {
    const request = s.terminalFocusRequests[nodeId];
    if (request === undefined || (s.consumedTerminalFocusRequests[nodeId] ?? 0) >= request.sequence) return s;
    return {
      terminalFocusRequests: { ...s.terminalFocusRequests, [nodeId]: { ...request, target: null } },
      consumedTerminalFocusRequests: { ...s.consumedTerminalFocusRequests, [nodeId]: request.sequence },
    };
  }),
  select: (rootId, nodeId, utility = false) => set(s => ({
    selections: { ...s.selections, [rootId]: { nodeId, utility } },
  })),
  showOverview: (rootId, nodeId) => {
    useAgentNodeStore.getState().setActiveNode(nodeId);
    set(s => ({ selections: { ...s.selections, [rootId]: { nodeId, utility: false, overview: true } } }));
  },
  showBrowser: (nodeId) => {
    const { nodesById, circuitOwnerships, setActiveNode } = useAgentNodeStore.getState();
    const rootId = activityRootId(nodeId, nodesById, circuitOwnerships, get().groups);
    setActiveNode(nodeId);
    set(s => ({ selections: { ...s.selections, [rootId]: { nodeId, utility: false, browser: true } } }));
  },
  openUtility: (rootId, nodeId, mode) => set(s => ({
    utilities: { ...s.utilities, [nodeId]: mode },
    selections: { ...s.selections, [rootId]: { nodeId, utility: true } },
  })),
  closeUtility: (rootId, nodeId) => set(s => {
    const utilities = { ...s.utilities };
    delete utilities[nodeId];
    const selected = s.selections[rootId];
    return { utilities, selections: selected?.nodeId === nodeId && selected.utility
      ? { ...s.selections, [rootId]: { nodeId, utility: false } }
      : s.selections };
  }),
  prune: (validNodeIds) => set(s => {
    const selections = Object.fromEntries(
      Object.entries(s.selections).filter(([rootId, selection]) =>
        validNodeIds.has(Number(rootId)) && validNodeIds.has(selection.nodeId),
      ),
    );
    const utilities = Object.fromEntries(
      Object.entries(s.utilities).filter(([nodeId]) => validNodeIds.has(Number(nodeId))),
    );
    const terminalFocusRequests = Object.fromEntries(
      Object.entries(s.terminalFocusRequests).filter(([nodeId]) => validNodeIds.has(Number(nodeId))),
    );
    const consumedTerminalFocusRequests = Object.fromEntries(
      Object.entries(s.consumedTerminalFocusRequests).filter(([nodeId]) => validNodeIds.has(Number(nodeId))),
    );
    const groups = validNodeIds.size === 0
      ? s.groups
      : s.groups.map(ids => ids.filter(id => validNodeIds.has(id))).filter(ids => ids.length > 1);
    const groupsChanged = groups.length !== s.groups.length
      || groups.some((ids, index) => ids.length !== s.groups[index]?.length
        || ids.some((id, memberIndex) => id !== s.groups[index]?.[memberIndex]));
    if (groupsChanged) saveGroups(groups);
    if (Object.keys(selections).length === Object.keys(s.selections).length
      && Object.keys(utilities).length === Object.keys(s.utilities).length
      && Object.keys(terminalFocusRequests).length === Object.keys(s.terminalFocusRequests).length
      && Object.keys(consumedTerminalFocusRequests).length === Object.keys(s.consumedTerminalFocusRequests).length
      && !groupsChanged) return s;
    return { selections, utilities, terminalFocusRequests, consumedTerminalFocusRequests, groups };
  }),
}));
