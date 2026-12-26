import { readProjectFiles, readAgentChanges, readAgentRunRecord, readMeshOverlap } from './probePathReads';
import { readGitPruneInfo } from './gitPruneInfo';
import { FilesIcon, ReviewIcon, RunRecordIcon, OverlapsIcon, UsageIcon, MachineIcon, TokensIcon, BellIcon, WorktreesIcon, PropertiesIcon, CircuitsIcon, IssuesIcon, PullsIcon, ArchiveIcon, NotesIcon, PromptsIcon, type ProbeIcon } from '../components/Probe/probeIcons';
import type { ComponentType } from 'react';
import { probeTabAdapter } from './probeTabAdapter';
import type { ProbeLoader } from './probeResource';
import type { ViewMode } from '../stores/uiStore';
import { selectionMeshId } from './viewModes';
import { getNodeGitPath } from './paths';

// The destination vocabulary and presentation order derive from the registry.
// Tab modules remain dynamic imports so domain consumers do not initialize stores.
export type ProbeTab = keyof typeof PROBE_TAB_DEFINITIONS;

/**
 * The three ownership lenses available to a Probe destination.
 *
 * A lens is the thing a view is about, not merely the store value that
 * happened to be selected when the view rendered. Keeping this vocabulary in
 * one module gives the inspector header, empty states, and destination
 * implementations a shared seam for context decisions.
 */
export type ProbeLens = 'host' | 'mesh' | 'agent';

/**
 * How a destination resolves its subject: `fixed` for a Host-owned
 * destination that reads the machine rather than the selection, and
 * `following` for a Mesh/Agent destination that tracks the sidebar selection.
 * There is no third, captured mode — issue #2073 removed Probe Context Pins,
 * so a destination can no longer hold a subject that disagrees with the
 * sidebar selection.
 */
export type ProbeContextMode = 'fixed' | 'following';

/** Baseline or data ownership that a destination presents. */
export type ProbeBaseline = 'host' | 'mesh' | 'head' | 'node-base';

export interface ProbeTabDefinition {
  icon: ProbeIcon;
  command: { subtitle: string; keywords: readonly string[] };
  discovery: { group: 'code' | 'project' | 'github' | 'automate' | 'remember' | 'app'; order: number };
  Component: ComponentType;
  load: ProbeLoader<unknown>;
  preload: () => Promise<unknown>;
  /** Human-readable title used by the inspector header. */
  label: string;
  /** Longer accessible label for destinations whose short title is ambiguous. */
  tooltip?: string;
  /** The primary ownership lens this destination uses. */
  lens: ProbeLens;
  /** Whether this destination follows the current UI selection. */
  followsSelection: boolean;
  /** The baseline/data family that makes the ownership decision concrete. */
  baseline: ProbeBaseline;
  /** True when the destination contains edits or other stateful actions. */
  stateful: boolean;
  /** Mixed-ownership tools may still browse global content without a Mesh. */
  allowsMissingContext?: boolean;
  /** Explicit decision for a destination that reads a secondary ownership. */
  mixedOwnership?: string;
}

/**
 * The authoritative ownership map for every current Probe destination.
 *
 * This is deliberately a Record<ProbeTab, ...>, rather than a partial map or
 * a switch in ProbePanel. Adding a new ProbeTab therefore requires an
 * ownership decision before TypeScript will allow the destination to ship.
 */
export const PROBE_TAB_DEFINITIONS = {
  files: {
    discovery: { group: 'code', order: 0 },
    command: {
      // Issue #1548 — the row was "Open Files" while the header read "Project
      // Files", which broke ADR-0030's one-name rule for the third destination
      // the issue had not enumerated. The row now follows its header.
      subtitle: 'Browse the project explorer',
      keywords: ['project', 'explorer', 'file tree'],
    },
    icon: FilesIcon,
    ...probeTabAdapter(() => import('../components/Probe/ProjectFilesTab').then(m => ({ Component: m.ProjectFilesTab, load: readProjectFiles })), readProjectFiles),
    label: 'Project Files',
    lens: 'mesh',
    followsSelection: true,
    baseline: 'head',
    stateful: false,
    mixedOwnership:
      'Mesh-owned repository view; when an Agent Node in that Mesh is focused, its working tree is the displayed path.',
  },
  review: {
    discovery: { group: 'code', order: 1 },
    command: {
      subtitle: 'Review what the focused agent changed',
      keywords: ['changes', 'diff', 'review'],
    },
    icon: ReviewIcon,
    ...probeTabAdapter(() => import('../components/Probe/AgentChangesTab').then(m => ({ Component: m.AgentChangesTab, load: readAgentChanges })), readAgentChanges),
    label: 'Agent Changes',
    lens: 'agent',
    followsSelection: true,
    baseline: 'node-base',
    stateful: false,
  },
  runRecord: {
    discovery: { group: 'code', order: 2 },
    command: {
      subtitle: 'See what the focused agent did during its run',
      keywords: ['run', 'record', 'prompts', 'commands', 'tests', 'commits', 'evidence'],
    },
    icon: RunRecordIcon,
    ...probeTabAdapter(() => import('../components/Probe/AgentRunRecordTab').then(m => ({ Component: m.AgentRunRecordTab, load: readAgentRunRecord })), readAgentRunRecord),
    label: 'Agent Run Record',
    tooltip: 'Prompts, commands, changed files, commits and final message for the focused agent',
    lens: 'agent',
    followsSelection: true,
    baseline: 'node-base',
    stateful: false,
  },
  overlaps: {
    discovery: { group: 'code', order: 2 },
    command: {
      subtitle: 'Spot overlapping files and stale bases across agents before landing',
      keywords: ['overlap', 'conflicts', 'stale', 'merge', 'base ref', 'collision'],
    },
    icon: OverlapsIcon,
    ...probeTabAdapter(() => import('../components/Probe/MeshOverlapsTab').then(m => ({ Component: m.MeshOverlapsTab, load: m.loadMeshOverlap })), readMeshOverlap),
    label: 'Mesh Overlaps',
    tooltip: 'Overlapping files, stale bases, and base conflicts across agents in this Mesh',
    lens: 'mesh',
    followsSelection: true,
    baseline: 'mesh',
    stateful: false,
    mixedOwnership:
      'Mesh-owned comparison of every active Agent Node in the Mesh; a focused node never changes the subject.',
  },
  usage: {
    discovery: { group: 'app', order: 0 },
    command: {
      subtitle: 'Check provider usage and limits',
      keywords: ['meters', 'limits', 'quota', 'balance'],
    },
    icon: UsageIcon,
    ...probeTabAdapter(() => import('../components/Probe/UsageTab').then(m => ({ Component: m.UsageTab, load: m.loadUsage }))),
    label: 'Usage',
    tooltip: 'Provider usage meters',
    lens: 'host',
    followsSelection: false,
    baseline: 'host',
    stateful: false,
  },
  machine: {
    discovery: { group: 'app', order: 2 },
    command: {
      label: 'Open Machine Load',
      subtitle: 'See CPU and memory per mesh and how many more agents fit',
      keywords: ['cpu', 'memory', 'ram', 'resources', 'telemetry', 'performance', 'headroom', 'parallelism', 'load'],
    },
    icon: MachineIcon,
    ...probeTabAdapter(() => import('../components/Probe/MachineLoadTab').then(m => ({ Component: m.MachineLoadTab, load: m.loadMachineLoad }))),
    label: 'Machine Load',
    tooltip: 'CPU and memory per mesh, and headroom for more agents',
    lens: 'host',
    followsSelection: false,
    baseline: 'host',
    stateful: false,
    mixedOwnership:
      'Host-owned machine view; it names Meshes and Agent Nodes only to attribute load and never follows the selection.',
  },
  tokens: {
    discovery: { group: 'app', order: 3 },
    command: {
      label: 'Open Token Use',
      subtitle: 'See tokens each agent in this mesh has used',
      keywords: ['tokens', 'context', 'per agent', 'per mesh', 'subagents', 'cache', 'observed'],
    },
    icon: TokensIcon,
    ...probeTabAdapter(() => import('../components/Probe/TokenUseTab').then(m => ({ Component: m.TokenUseTab, load: m.loadTokenUse }))),
    label: 'Token Use',
    tooltip: 'Tokens observed per agent and for this mesh — not quota or spend',
    lens: 'mesh',
    followsSelection: true,
    baseline: 'mesh',
    stateful: false,
    mixedOwnership:
      'Mesh-owned rollup that lists each of its Agent Nodes; a focused node never changes the subject.',
  },
  notifications: {
    discovery: { group: 'app', order: 1 },
    command: {
      subtitle: 'Review app activity and resolve worktree problems',
      keywords: ['bell', 'toast', 'history', 'errors', 'cleanup', 'attention'],
    },
    icon: BellIcon,
    ...probeTabAdapter(() => import('../components/Probe/NotificationsTab').then(m => ({ Component: m.NotificationsTab, load: m.loadNotifications }))),
    label: 'Notifications',
    tooltip: 'App activity and problems needing attention',
    lens: 'host',
    followsSelection: false,
    baseline: 'host',
    stateful: true,
  },
  worktrees: {
    discovery: { group: 'project', order: 1 },
    command: {
      subtitle: 'Check health, recover, and clean up branches',
      keywords: ['repository', 'worktrees', 'branches', 'git', 'prune', 'cleanup', 'maintenance'],
    },
    icon: WorktreesIcon,
    // The prune read is shared with the destination's own cache-backed hook
    // (issue #2580), so it lives in `gitPruneInfo` rather than in the tab
    // body: the shared read must not import tab bodies.
    ...probeTabAdapter(() => import('../components/Probe/RepositoryTab').then(m => ({ Component: m.RepositoryTab, load: m.loadRepository })), readGitPruneInfo),
    // Issue #1460 — renamed from "Worktree Manager". The destination is
    // maintenance only (health, recovery, cleanup, prune); the worktree
    // *configuration* that used to sit here moved to Project Settings, and
    // keeping the old name would keep promising configuration the
    // destination no longer offers. The id stays `worktrees` — ADR-0030
    // keeps `probe-<tab>` ids stable for callers and deep links.
    label: 'Repository',
    tooltip: 'Repository health, recovery, and cleanup',
    lens: 'mesh',
    followsSelection: true,
    baseline: 'mesh',
    stateful: true,
    mixedOwnership:
      'Mesh-owned maintenance: health and cleanup act on the project root, never on a focused Agent Node worktree.',
  },
  properties: {
    discovery: { group: 'project', order: 0 },
    command: {
      subtitle: 'Identity, agent defaults, commands, worktrees',
      keywords: [
        'project',
        'properties',
        'build',
        'run',
        'worktrees',
        'base ref',
        'harness',
        'sandbox',
        'pool',
      ],
    },
    icon: PropertiesIcon,
    ...probeTabAdapter(() => import('../components/Probe/ProjectSettingsTab').then(m => ({ Component: m.ProjectSettingsTab, load: m.loadProjectSettings }))),
    // Issue #1375 — the inspector header and the palette entry must agree on
    // the user-facing task name ("Open Project Settings" in the palette).
    // Issue #1460 — this destination also absorbed the worktree strategy
    // block (use-worktree, base ref, mode, warm pool, worktree directory)
    // from the Repository destination, so it is now the only place project
    // configuration is edited.
    label: 'Project Settings',
    tooltip: 'Project identity, agent defaults, commands, and worktree strategy',
    lens: 'mesh',
    followsSelection: true,
    baseline: 'mesh',
    stateful: true,
  },
  circuits: {
    discovery: { group: 'automate', order: 0 },
    command: {
      subtitle: 'Inspect connected automations',
      keywords: ['automation', 'flows', 'graphs'],
    },
    icon: CircuitsIcon,
    ...probeTabAdapter(() => import('../components/Probe/CircuitsProbeTab').then(m => ({ Component: m.CircuitsProbeTab, load: m.loadCircuits }))),
    label: 'Circuits',
    lens: 'mesh',
    followsSelection: true,
    baseline: 'mesh',
    stateful: true,
  },
  prompts: {
    discovery: { group: 'automate', order: 1 },
    command: {
      subtitle: 'Reuse prompts to start fresh agents',
      keywords: ['prompt library', 'saved prompts', 'templates', 'spawn'],
    },
    icon: PromptsIcon,
    ...probeTabAdapter(() => import('../components/Probe/PromptsProbeTab').then(m => ({ Component: m.PromptsProbeTab, load: m.loadPrompts }))),
    label: 'Prompts',
    lens: 'mesh',
    followsSelection: true,
    baseline: 'mesh',
    stateful: true,
    allowsMissingContext: true,
    mixedOwnership: 'The library is shared across Meshes. Only fresh spawning needs the selected Mesh; a focused agent never supplies its checkout or conversation.',
  },
  issues: {
    discovery: { group: 'github', order: 0 },
    command: {
      subtitle: 'Find work to pick up',
      keywords: ['github', 'bugs', 'backlog'],
    },
    icon: IssuesIcon,
    ...probeTabAdapter(() => import('../components/Probe/GitIssuesTab').then(m => ({ Component: m.GitIssuesTab, load: m.loadIssues }))),
    // Issue #1375 — the header names the user-facing destination; the palette
    // entry is "Open GitHub Issues".
    label: 'GitHub Issues',
    lens: 'mesh',
    followsSelection: true,
    baseline: 'mesh',
    stateful: true,
  },
  pulls: {
    discovery: { group: 'github', order: 1 },
    command: {
      subtitle: 'See what is ready to merge',
      keywords: ['github', 'pr', 'merge'],
    },
    icon: PullsIcon,
    ...probeTabAdapter(() => import('../components/Probe/GitPullRequestsTab').then(m => ({ Component: m.GitPullRequestsTab, load: m.loadPulls }))),
    // Issue #1548 — the header was "Pull Requests" while the palette row read
    // "Open GitHub Pull Requests", which broke ADR-0030's one-name rule
    // ("Open <Header>"). The header now carries the same "GitHub" qualifier as
    // its sibling destination ("GitHub Issues"), so the row, the inspector
    // header and the palette tile all read "GitHub Pull Requests". The id
    // stays `pulls` — ADR-0030 keeps `probe-<tab>` ids stable for callers and
    // deep links.
    label: 'GitHub Pull Requests',
    lens: 'mesh',
    followsSelection: true,
    baseline: 'mesh',
    stateful: true,
  },
  sessions: {
    discovery: { group: 'remember', order: 0 },
    command: {
      subtitle: 'Return to previous agent work',
      keywords: ['archived', 'resume', 'history', 'completed', 'failed'],
    },
    icon: ArchiveIcon,
    ...probeTabAdapter(() => import('../components/Probe/AgentHistoryTab').then(m => ({ Component: m.AgentHistoryTab, load: m.loadHistory }))),
    // Issue #1375 — "Agent History" is the user-facing destination name (the
    // palette entry matches); the body lists completed, archived, failed, and
    // resumable agent work.
    label: 'Agent History',
    tooltip: 'Completed, archived, failed, and resumable agent work',
    lens: 'host',
    followsSelection: false,
    baseline: 'host',
    stateful: true,
    mixedOwnership:
      'Host-wide lifecycle finder. Repository filters and discovery select an explicit Mesh; reopen/resume acts on the listed Agent Node.',
  },
  scratchpad: {
    discovery: { group: 'remember', order: 1 },
    command: {
      subtitle: 'Keep notes beside the work',
      keywords: ['scratch pad', 'notes', 'memo'],
    },
    icon: NotesIcon,
    ...probeTabAdapter(() => import('../components/Probe/ScratchpadTab').then(m => ({ Component: m.ScratchpadTab, load: m.loadNotes }))),
    // Issue #1375 — "Notes" is the user-facing destination name; the body it
    // opens is the mesh-aware Scratch Pad (the textarea label keeps that name).
    label: 'Notes',
    tooltip: 'Scratch Pad',
    lens: 'mesh',
    followsSelection: true,
    baseline: 'mesh',
    stateful: true,
  },
} as const;

// Check completeness without contextually widening each loader's data type.
void (PROBE_TAB_DEFINITIONS satisfies Record<string, ProbeTabDefinition>);

/** Inspector destination order — feeds the `PROBE_TABS` presentation list
 *  (header chip + placeholder lookups) and, via the omnibar's
 *  `PROBE_TAB_COMMANDS` alias, the palette destination coverage. The
 *  palette's DISPLAY order is `APP_COMMANDS`' array order, not this one. */
export const PROBE_TAB_ORDER = Object.keys(PROBE_TAB_DEFINITIONS) as ProbeTab[];

export interface ProbeContextMesh {
  id: number;
  name: string;
  path: string;
}

export interface ProbeContextNode {
  id: number;
  mesh_id: number;
  name: string;
  path: string;
  use_worktree?: boolean;
  worktree_name?: string | null;
}

export interface ProbeSubject {
  lens: ProbeLens;
  id: number | null;
  name: string | null;
  available: boolean;
}

export interface ProbeContext {
  /** Ownership vocabulary used by the current destination. */
  lens: ProbeLens;
  /** Stable subject the current destination reads or mutates. */
  subject: ProbeSubject;
  /** Formatted subject, e.g. `Host`, `Mesh: buildmesh`, or `Agent: node-a`. */
  subjectLabel: string;
  /** Whether this destination is Host-fixed or follows live selection. */
  mode: ProbeContextMode;
  /** True while a selection-following context is active. */
  followsSelection: boolean;
  /** True when a valid target is available for this destination. */
  hasRequiredContext: boolean;
  /** Parent Mesh name for Agent lenses, when the Mesh row is available. */
  activeMeshName: string | null;
  /**
   * For the mixed Project Files view, explains why the path can be a node
   * worktree even though the destination is Mesh-owned. For Agent lenses this
   * identifies the parent Mesh.
   */
  detailLabel: string | null;

  // Existing consumers use these resolved paths/IDs. They remain part of the
  // contract, but are now resolved through the destination's explicit lens.
  activeMeshId: number | null;
  activeNodeId: number | null;
  activePath: string | null;
  activeMeshPath: string | null;
  activeNodeName: string | null;
}

interface ResolveProbeContextInput {
  tab: ProbeTab;
  selectedMeshId: number | null;
  meshesById: ReadonlyMap<number, ProbeContextMesh>;
  activeNodeId: number | null;
  nodesById: Readonly<Record<number, ProbeContextNode | undefined>>;
  viewMode: ViewMode;
}

function lensLabel(lens: ProbeLens): string {
  if (lens === 'host') return 'Host';
  if (lens === 'mesh') return 'Mesh';
  return 'Agent';
}

export function formatProbeSubject(subject: ProbeSubject): string {
  const prefix = lensLabel(subject.lens);
  if (subject.lens === 'host') return prefix;
  if (subject.name) return `${prefix}: ${subject.name}`;
  return subject.id === null ? prefix : `${prefix}: unavailable`;
}

function currentSelectionMeshId(
  selectedMeshId: number | null,
  activeNode: ProbeContextNode | null,
  viewMode: ViewMode,
): number | null {
  // #2070 review — this used to be a local copy of the chain, including the
  // View Mode special case, which made the resolver a second scope
  // derivation that could drift from the one `deriveScope` serves. The rule
  // now lives with that derivation (`selectionMeshId`); Single keeps its
  // explicit-Agent-lens precedence because the soloed node IS the canvas
  // there, and every other mode keeps an explicitly selected Mesh
  // authoritative.
  return selectionMeshId(viewMode, selectedMeshId, activeNode?.mesh_id ?? null);
}

export function resolveProbeContext({
  tab,
  selectedMeshId,
  meshesById,
  activeNodeId,
  nodesById,
  viewMode,
}: ResolveProbeContextInput): ProbeContext {
  const definition = PROBE_TAB_DEFINITIONS[tab];
  const selectedNode = activeNodeId === null
    ? null
    : nodesById[activeNodeId] ?? null;
  const selectedMeshIdForContext = currentSelectionMeshId(
    selectedMeshId,
    selectedNode,
    viewMode,
  );
  const mode: ProbeContextMode = definition.lens === 'host'
    ? 'fixed'
    : 'following';

  if (definition.lens === 'host') {
    const subject: ProbeSubject = {
      lens: 'host',
      id: null,
      name: null,
      available: true,
    };
    return {
      lens: 'host',
      subject,
      subjectLabel: formatProbeSubject(subject),
      mode,
      followsSelection: false,
      hasRequiredContext: true,
      activeMeshName: null,
      detailLabel: null,
      activeMeshId: null,
      activeNodeId: null,
      activePath: null,
      activeMeshPath: null,
      activeNodeName: null,
    };
  }

  const targetMeshId = selectedMeshIdForContext;
  const mesh = targetMeshId === null ? null : meshesById.get(targetMeshId) ?? null;

  if (definition.lens === 'agent') {
    const targetNodeId = activeNodeId;
    const node = targetNodeId === null ? null : nodesById[targetNodeId] ?? null;
    const agentMeshId = node?.mesh_id ?? targetMeshId;
    const agentMesh = agentMeshId === null ? null : meshesById.get(agentMeshId) ?? null;
    const subject: ProbeSubject = {
      lens: 'agent',
      id: targetNodeId,
      name: node?.name ?? null,
      available: node !== null,
    };

    return {
      lens: 'agent',
      subject,
      subjectLabel: formatProbeSubject(subject),
      mode,
      followsSelection: definition.followsSelection,
      hasRequiredContext: subject.available,
      activeMeshName: agentMesh?.name ?? null,
      detailLabel: agentMesh ? `Mesh: ${agentMesh.name}` : null,
      activeMeshId: agentMeshId,
      activeNodeId: targetNodeId,
      activePath: node ? getNodeGitPath(node) : null,
      activeMeshPath: agentMesh?.path ?? null,
      activeNodeName: node?.name ?? null,
    };
  }

  // Mesh destinations own the Mesh even when a destination has a secondary
  // node-aware presentation. Only Project Files uses the focused Agent
  // working directory; other Mesh destinations deliberately ignore node
  // selection so their target cannot drift with an unrelated card.
  const meshNodeId = tab !== 'files'
    ? null
    : selectedNode?.mesh_id === targetMeshId
      ? selectedNode.id
      : null;
  const candidateMeshNode = meshNodeId === null ? null : nodesById[meshNodeId] ?? null;
  const meshNode = candidateMeshNode?.mesh_id === targetMeshId ? candidateMeshNode : null;
  const subject: ProbeSubject = {
    lens: 'mesh',
    id: targetMeshId,
    name: mesh?.name ?? null,
    available: mesh !== null,
  };

  return {
    lens: 'mesh',
    subject,
    subjectLabel: formatProbeSubject(subject),
    mode,
    followsSelection: definition.followsSelection,
    hasRequiredContext: subject.available,
    activeMeshName: mesh?.name ?? null,
    detailLabel: mesh === null
      ? null
      : tab === 'files'
        ? meshNode
          ? `Working tree: ${meshNode.name}`
          : 'Repository root'
        : null,
    activeMeshId: targetMeshId,
    activeNodeId: meshNode?.id ?? null,
    activePath: meshNode
      ? getNodeGitPath(meshNode)
      : mesh?.path ?? null,
    activeMeshPath: mesh?.path ?? null,
    activeNodeName: meshNode?.name ?? null,
  };
}
