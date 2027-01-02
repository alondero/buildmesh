import {
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import "./styles.css";
import { AgentNode, Mesh, Provider, clearStoredToken, isAuthError, listProviders, restoreSession } from "./api";
import {
  launchVisitIsCurrent,
  type LaunchVisit,
} from "./launchVisit";
import Connect from "./screens/Connect";
import NodeList, { type HomeView } from "./screens/NodeList";
import NodeOverview from "./screens/NodeOverview";
import PullRequestsScreen from './screens/PullRequests';
import { isStartingStatus, reportsUplink } from "../lib/status";
import { terminalHasNoProcess } from "./nodeControls";
import { useLiveNode } from "./useLiveNode";
import { useBrowserAttentionNotifications } from "./useBrowserAttentionNotifications";
import { PulseDots, ScreenLoading, Sheet } from "./ui";
import { textSize } from "./textSize";
import { ScreenCache, ScreenCacheProvider } from "./screenCache";
import { lazyComponent, preloadWhenIdle } from "../lib/preload";

// Terminal pulls in xterm.js + FitAddon (~90 KB gzipped). Most mobile
// sessions look at the node list and don't open a terminal; defer the
// chunk until first use to keep the initial load fast.
const { Component: TerminalScreen, preload: loadTerminal } = lazyComponent(() => import("./screens/TerminalScreen"));
const { Component: UplinkScreen, preload: loadUplink } = lazyComponent(() => import("./screens/UplinkScreen"));
const { Component: ChangesScreen, preload: loadChanges } = lazyComponent(() => import("./screens/ChangesScreen"));
const { Component: DiffScreen, preload: loadDiff } = lazyComponent(() => import("./screens/DiffScreen"));
const { Component: CreatePrSheet, preload: loadCreatePr } = lazyComponent(() => import("./screens/CreatePrSheet"));
const { Component: ArchivedNodesScreen, preload: loadArchive } = lazyComponent(() => import("./screens/ArchivedNodesScreen"));
const { Component: IssuesScreen, preload: loadIssues } = lazyComponent(() => import("./screens/IssuesScreen"));
const { Component: UsageScreen, preload: loadUsage } = lazyComponent(() => import("./screens/UsageScreen"));
const { Component: SettingsScreen, preload: loadSettings } = lazyComponent(() => import("./screens/SettingsScreen"));
const { Component: JumpScreen, preload: loadJump } = lazyComponent(() => import("./screens/JumpScreen"));

const NEXT_SCREENS: Partial<Record<Screen["kind"], (() => Promise<unknown>)[]>> = {
  list: [loadUplink, loadJump, loadIssues, loadUsage, loadArchive, loadSettings],
  uplink: [loadTerminal, loadChanges],
  overview: [loadChanges, loadTerminal],
  changes: [loadDiff, loadCreatePr],
};

const PROVIDERS_TIMEOUT_MS = 15000;

function LiveTerminal({
  node: initial,
  onBack,
  onOpenChanges,
  onAuthFailed,
}: {
  node: AgentNode;
  onBack: () => void;
  onOpenChanges: () => void;
  onAuthFailed: () => void;
}) {
  const { node, replaceNode } = useLiveNode(initial, onAuthFailed);
  const [providers, setProviders] = useState<Provider[]>();
  const providersRead = useRef<AbortController | null>(null);
  useEffect(() => () => {
    providersRead.current?.abort();
    providersRead.current = null;
  }, []);
  useEffect(() => {
    if (providers || isStartingStatus(node.status) || !terminalHasNoProcess(node)) return;
    if (providersRead.current && !providersRead.current.signal.aborted) return;
    const controller = new AbortController();
    providersRead.current = controller;
    const timer = window.setTimeout(() => controller.abort(), PROVIDERS_TIMEOUT_MS);
    listProviders(controller.signal)
      .then((rows) => { if (!controller.signal.aborted && Array.isArray(rows)) setProviders(rows); })
      .catch((e: unknown) => { if (!controller.signal.aborted && isAuthError(e)) onAuthFailed(); })
      .finally(() => {
        window.clearTimeout(timer);
        if (providersRead.current === controller) providersRead.current = null;
      });
  }, [node, providers, onAuthFailed]);
  return (
    <TerminalScreen
      node={node}
      providers={providers}
      onNodeChange={replaceNode}
      onBack={onBack}
      onOpenChanges={onOpenChanges}
      onAuthFailed={onAuthFailed}
    />
  );
}

type WorkState = {
  visitId: number;
  uplink?: boolean;
  prompt?: string;
  draft?: string;
  replySending?: boolean;
  replyNotice?: string;
};

export type Screen =
  | { kind: "connect" }
  | { kind: "list"; meshId?: number }
  | { kind: "usage" }
  | { kind: "settings" }
  | { kind: "jump" }
  | ({ kind: "uplink"; node: AgentNode } & WorkState)
  | ({ kind: "overview"; node: AgentNode } & WorkState)
  | ({ kind: "terminal"; node: AgentNode; fromOverview?: boolean } & WorkState)
  | ({
      kind: "changes";
      node: AgentNode;
      fromOverview?: boolean;
      terminalFromOverview?: boolean;
    } & WorkState)
  | ({
      kind: "diff";
      node: AgentNode;
      filePath: string;
      fromOverview?: boolean;
      terminalFromOverview?: boolean;
    } & WorkState)
  | { kind: "sessions"; mesh: Mesh; visitId: number }
  | { kind: "issues"; mesh: Mesh; visitId: number; issueNumber?: number }
  | { kind: "pulls"; mesh: Mesh; prNumber?: number };

type WorkScreen = Extract<
  Screen,
  { kind: "uplink" | "overview" | "terminal" | "changes" | "diff" }
>;

function isWorkScreen(screen: Screen): screen is WorkScreen {
  return (
    screen.kind === "uplink" ||
    screen.kind === "overview" ||
    screen.kind === "terminal" ||
    screen.kind === "changes" ||
    screen.kind === "diff"
  );
}

function preserveWorkState(screen: WorkScreen): WorkState {
  return {
    visitId: screen.visitId,
    uplink: screen.uplink,
    prompt: screen.prompt,
    draft: screen.draft,
    replySending: screen.replySending,
    replyNotice: screen.replyNotice,
  };
}

function patchWorkScreen(
  current: Screen,
  nodeId: number,
  visitId: number,
  patch: Partial<WorkState>,
): Screen {
  if (
    !isWorkScreen(current) ||
    current.node.id !== nodeId ||
    current.visitId !== visitId
  )
    return current;
  const unchanged = Object.entries(patch).every(
    ([key, value]) => current[key as keyof WorkState] === value,
  );
  return unchanged ? current : { ...current, ...patch };
}

/// Where one step "back" lands from each screen. The popstate handler uses
/// this instead of stored history payloads, so the OS back gesture, the
/// Android back button, and in-app ← buttons all converge on the same
/// hierarchy regardless of how a screen was reached (e.g. a terminal entered
/// laterally from the sessions screen still backs out to the list).
export function parentOf(s: Screen): Screen {
  switch (s.kind) {
    case "overview":
      return s.uplink ? { kind: "uplink", node: s.node, ...preserveWorkState(s) } : { kind: "list" };
    case "terminal":
      return s.fromOverview
        ? {
            kind: "overview",
            node: s.node,
            ...preserveWorkState(s),
          }
        : s.uplink
          ? { kind: "uplink", node: s.node, ...preserveWorkState(s) }
          : { kind: "list" };
    case "uplink":
    case "sessions":
    case "usage":
    case "settings":
    case "jump":
    case "issues":
    case "pulls":
      return { kind: "list" };
    case "changes":
      return s.fromOverview
        ? {
            kind: "overview",
            node: s.node,
            ...preserveWorkState(s),
          }
        : s.terminalFromOverview
          ? {
              kind: "terminal",
              node: s.node,
              fromOverview: true,
              ...preserveWorkState(s),
            }
          : { kind: "terminal", node: s.node, ...preserveWorkState(s) };
    case "diff":
      return s.fromOverview
        ? {
            kind: "changes",
            node: s.node,
            fromOverview: true,
            ...preserveWorkState(s),
          }
        : s.terminalFromOverview
          ? {
              kind: "changes",
              node: s.node,
              terminalFromOverview: true,
              ...preserveWorkState(s),
            }
          : { kind: "changes", node: s.node, ...preserveWorkState(s) };
    default:
      return s;
  }
}

export default function App() {
  const [screen, setScreen] = useState<Screen>({ kind: "connect" });
  const workVisitIdRef = useRef(0);
  // Issues / Archive visits are identified separately from work-screen visits:
  // their identity exists to scope a *completion*, not to preserve draft state.
  // Minting one per visit is what makes returning to the same Mesh a new visit
  // rather than a resumption of the request the user walked away from (#2327).
  const launchVisitIdRef = useRef(0);
  const pairingOnLoad = useRef(
    new URLSearchParams(window.location.hash.slice(1)).has("pair"),
  );
  const [booting, setBooting] = useState(!pairingOnLoad.current);
  const bootstrapRef = useRef<Promise<boolean> | null>(null);
  useEffect(() => {
    if (pairingOnLoad.current) return;
    let active = true;
    // Old QR links are deliberately not exchanged as root credentials.
    window.history.replaceState(null, "", window.location.pathname);
    bootstrapRef.current ??= restoreSession();
    void bootstrapRef.current
      .then((ok) => {
        if (active && ok) setScreen({ kind: "list" });
      })
      .catch(() => {
        /* Connect offers an explicit retry while offline. */
      })
      .finally(() => {
        if (active) setBooting(false);
      });
    return () => {
      active = false;
    };
  }, []);
  const [homeView, setHomeView] = useState<HomeView>("agents");
  const [offline, setOffline] = useState(false);
  // Remount key for NodeList: "Try again" bumps it to force an immediate
  // refetch instead of waiting out the 5-second poll.
  const [listKey, setListKey] = useState(0);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [prSheet, setPrSheet] = useState<{
    node: AgentNode;
    branch: string;
    instanceId: number;
  } | null>(null);
  const [prCreatedUrl, setPrCreatedUrl] = useState<string | null>(null);
  const [toastStack, setToastStack] = useState<HTMLElement | null>(null);
  const [screenCache] = useState(() => new ScreenCache());
  const [answered, setAnswered] = useState(false);
  useEffect(
    () => (answered ? preloadWhenIdle(NEXT_SCREENS[screen.kind] ?? []) : undefined),
    [answered, screen.kind],
  );
  const nextWorkVisitId = useCallback(() => ++workVisitIdRef.current, []);
  const nextLaunchVisitId = useCallback(() => ++launchVisitIdRef.current, []);

  // The launch visit the App currently has on display, or null when the visible
  // screen is not a launch screen. Mirrored into a ref during render (the same
  // idiom `prSheetRef` uses) because the completion handlers are registered
  // once by a screen and fire long after that screen may have been replaced.
  const launchVisitRef = useRef<LaunchVisit | null>(null);
  launchVisitRef.current =
    screen.kind === "issues" || screen.kind === "sessions"
      ? { kind: screen.kind, meshId: screen.mesh.id, visitId: screen.visitId }
      : null;

  const prSheetRef = useRef(prSheet);
  prSheetRef.current = prSheet;
  // Distinguishes successive sheets so a create request can be scoped to
  // the one that started it (issue #2024 rank 9).
  const nextPrSheetIdRef = useRef(0);
  // Whether the open sheet has a create request in flight. The sheet gates
  // Cancel and the backdrop itself; the back route reads this so all three
  // dismissal paths honour one decision instead of drifting apart.
  // A ref (not state) because the popstate handler is registered once with
  // [] deps and must stay stable.
  const prSheetBusyRef = useRef(false);
  const nodeActionBusyRef = useRef(false);
  const handleNodeActionBusy = useCallback((busy: boolean) => { nodeActionBusyRef.current = busy; }, []);
  const issuesBackRef = useRef<(() => boolean) | null>(null);
  // The pull request screen owns a Spawn Menu sheet, so the back gesture asks
  // it before it pops the screen (issue #2385).
  const pullsBackRef = useRef<(() => boolean) | null>(null);
  const handlePrSheetBusy = useCallback((busy: boolean) => {
    prSheetBusyRef.current = busy;
  }, []);
  // Recovery is a transition, not an event. The guard makes concurrent 401s
  // share one clear-and-connect transition, while the version invalidates
  // callbacks retained by screens that were unmounted during recovery.
  const authRecoveryRef = useRef(false);
  const recoveryVersionRef = useRef(0);

  // Forward navigation pushes a history entry so back gestures walk back
  // through screens instead of leaving the app entirely.
  const navigate = useCallback((next: Screen) => {
    if (authRecoveryRef.current) return;
    window.history.pushState({ bm: true }, "");
    setScreen(next);
  }, []);

  const workHome = useCallback((node: AgentNode): { kind: "uplink" | "overview"; uplink?: boolean } =>
    reportsUplink(node, screenCache.get("list")?.providers) ? { kind: "uplink", uplink: true } : { kind: "overview" }, [screenCache]);

  const goBack = useCallback(() => {
    window.history.back();
  }, []);

  useEffect(() => {
    const onPop = () => {
      if (nodeActionBusyRef.current) {
        window.history.pushState({ bm: true }, "");
        return;
      }
      if (issuesBackRef.current?.()) {
        window.history.pushState({ bm: true }, "");
        return;
      }
      if (pullsBackRef.current?.()) {
        window.history.pushState({ bm: true }, "");
        return;
      }
      // A sheet counts as the topmost "screen": back closes it first.
      if (prSheetRef.current) {
        // While the sheet has a request in flight it owns the dismissal
        // decision — the same decision its Cancel button and backdrop make.
        // Consume the gesture and re-push the entry we just popped, so the
        // stack keeps its depth and the deferred request keeps its sheet
        // (issue #2024 rank 9).
        if (prSheetBusyRef.current) {
          window.history.pushState({ bm: true }, "");
          return;
        }
        prSheetBusyRef.current = false;
        setPrSheet(null);
        return;
      }
      setScreen((cur) => parentOf(cur));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // Track the visual viewport so the layout (and any sheet/composer pinned
  // to its bottom) shrinks above the soft keyboard rather than hiding
  // behind it. #root's height reads --app-height (styles.css).
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const apply = () => {
      document.documentElement.style.setProperty(
        "--app-height",
        `${Math.round(vv.height)}px`,
      );
      // iOS scrolls the layout viewport when the keyboard opens even with
      // overflow:hidden; pin it back so the app chrome stays on-screen.
      window.scrollTo(0, 0);
    };
    apply();
    vv.addEventListener("resize", apply);
    return () => {
      vv.removeEventListener("resize", apply);
      document.documentElement.style.removeProperty("--app-height");
    };
  }, []);

  const disconnectWithNotice = useCallback((notice: string) => {
    if (authRecoveryRef.current) return;
    authRecoveryRef.current = true;
    recoveryVersionRef.current += 1;
    clearStoredToken();
    screenCache.clear();
    setAuthNotice(notice);
    const sheetWasOpen = prSheetRef.current !== null;
    prSheetRef.current = null;
    prSheetBusyRef.current = false;
    setPrSheet(null);
    setPrCreatedUrl(null);
    setOffline(false);
    setScreen({ kind: "connect" });
    if (sheetWasOpen) {
      window.history.back();
    }
  }, [screenCache]);

  const handleAuthFailed = useCallback(() => {
    disconnectWithNotice("Connection expired — scan the QR code again to reconnect.");
  }, [disconnectWithNotice]);

  const openPrSheet = useCallback((node: AgentNode, branch: string) => {
    if (authRecoveryRef.current) return;
    window.history.pushState({ bm: true }, "");
    prSheetBusyRef.current = false;
    nextPrSheetIdRef.current += 1;
    setPrSheet({ node, branch, instanceId: nextPrSheetIdRef.current });
  }, []);

  const activeRecoveryVersion = recoveryVersionRef.current;
  const handleAuthFailedForActiveScreen = useCallback(() => {
    if (activeRecoveryVersion !== recoveryVersionRef.current) return;
    handleAuthFailed();
  }, [activeRecoveryVersion, handleAuthFailed]);
  // The single navigation transition for both launch screens (issue #2327).
  //
  // `visit` is the identity the screen captured when it *started* the mutation,
  // so this handler — not the screen — decides whether a completion may take
  // the user to its result. A completion whose visit is no longer on display is
  // dropped: the worktree and process were created and stay in the node list's
  // own refresh, but a slow spawn must not move the user off a Mesh or Agent
  // Node they opened after walking away from the launch screen.
  const completeLaunch = useCallback(
    (node: AgentNode, visit: LaunchVisit) => {
      if (activeRecoveryVersion !== recoveryVersionRef.current) return;
      if (!launchVisitIsCurrent(launchVisitRef.current, visit)) return;
      setScreen({ ...workHome(node), node, visitId: nextWorkVisitId() });
    },
    [activeRecoveryVersion, nextWorkVisitId, workHome],
  );
  const handleConnected = useCallback(() => {
    authRecoveryRef.current = false;
    setAuthNotice(null);
    setScreen({ kind: "list" });
  }, []);
  useBrowserAttentionNotifications(
    screen.kind !== "connect",
    handleAuthFailedForActiveScreen,
  );
  const updateWorkPrompt = useCallback(
    (prompt: string | undefined, nodeId: number, visitId: number) => {
      setScreen((current) =>
        patchWorkScreen(current, nodeId, visitId, { prompt }),
      );
    },
    [],
  );
  const updateWorkDraft = useCallback(
    (draft: string, nodeId: number, visitId: number) => {
      setScreen((current) =>
        patchWorkScreen(current, nodeId, visitId, { draft }),
      );
    },
    [],
  );
  const updateReplySending = useCallback(
    (replySending: boolean, nodeId: number, visitId: number) => {
      setScreen((current) =>
        patchWorkScreen(current, nodeId, visitId, { replySending }),
      );
    },
    [],
  );
  const updateReplyNotice = useCallback(
    (replyNotice: string, nodeId: number, visitId: number) => {
      setScreen((current) =>
        patchWorkScreen(current, nodeId, visitId, { replyNotice }),
      );
    },
    [],
  );

  if (booting) return <ScreenLoading />;

  return (
    <ScreenCacheProvider value={screenCache}>
      {screen.kind === "connect" && (
        <Connect notice={authNotice} onConnected={handleConnected} />
      )}
      {screen.kind === "list" && (
        <NodeList
          key={listKey}
          view={homeView}
          toastStack={toastStack}
          focusMeshId={screen.meshId}
          onClearMeshFocus={() => setScreen({ kind: "list" })}
          onViewChange={setHomeView}
          onOpenUsage={() => navigate({ kind: "usage" })}
          onOpenSettings={() => navigate({ kind: "settings" })}
          onOpenJump={() => navigate({ kind: "jump" })}
          onOpenNode={(node, prompt, draft) => {
            if (activeRecoveryVersion !== recoveryVersionRef.current) return;
            navigate({
              ...workHome(node),
              node,
              prompt,
              draft,
              visitId: nextWorkVisitId(),
            });
          }}
          onOpenAgentNodes={(mesh) => {
            if (activeRecoveryVersion !== recoveryVersionRef.current) return;
            navigate({ kind: "sessions", mesh, visitId: nextLaunchVisitId() });
          }}
          onOpenIssues={(mesh, issueNumber?) => {
            if (activeRecoveryVersion !== recoveryVersionRef.current) return;
            navigate({ kind: "issues", mesh, visitId: nextLaunchVisitId(), issueNumber });
          }}
          onOpenPulls={(mesh, prNumber?) => {
            if (activeRecoveryVersion !== recoveryVersionRef.current) return;
            navigate({ kind: 'pulls', mesh, prNumber });
          }}
          onOffline={() => {
            if (activeRecoveryVersion !== recoveryVersionRef.current) return;
            setOffline(true);
          }}
          // Issue #2330: a `503` means the desktop answered but could not read
          // storage. The list keeps its last-known data through that, so the
          // next successful poll must be able to clear an offline overlay that
          // was raised while the read was failing — otherwise the overlay
          // outlives the fault and hides data that is already fresh.
          onReachable={() => {
            if (activeRecoveryVersion !== recoveryVersionRef.current) return;
            setOffline(false);
            setAnswered(true);
          }}
          onAuthFailed={handleAuthFailedForActiveScreen}
        />
      )}
      {screen.kind === "usage" && <Suspense fallback={<ScreenLoading />}>
        <UsageScreen
          onAuthFailed={handleAuthFailedForActiveScreen}
          onNavigate={(destination) => {
            if (destination === "usage") return;
            setHomeView(destination);
            goBack();
          }}
        />
      </Suspense>}
      {screen.kind === "settings" && <Suspense fallback={<ScreenLoading />}>
        <SettingsScreen
          onBack={goBack}
          onDisconnected={disconnectWithNotice}
          onAuthFailed={handleAuthFailedForActiveScreen}
        />
      </Suspense>}
      {screen.kind === "jump" && <Suspense fallback={<ScreenLoading />}>
        <JumpScreen
          onBack={goBack}
          onAuthFailed={handleAuthFailedForActiveScreen}
          onOpenNode={(node) => navigate({
            ...workHome(node),
            node,
            visitId: nextWorkVisitId(),
          })}
          onOpenMesh={(mesh) => {
            setHomeView("agents");
            navigate({ kind: "list", meshId: mesh.id });
          }}
          onOpenIssue={(mesh, issueNumber) => navigate({
            kind: "issues",
            mesh,
            visitId: nextLaunchVisitId(),
            issueNumber,
          })}
          onOpenPull={(mesh, prNumber) => navigate({ kind: "pulls", mesh, prNumber })}
        />
      </Suspense>}
      {screen.kind === "uplink" && (
        <Suspense fallback={<ScreenLoading />}>
          <UplinkScreen
            key={`${screen.node.id}:${screen.visitId}`}
            node={screen.node}
            draft={screen.draft}
            onDraftTaken={() => setScreen((current) => patchWorkScreen(current, screen.node.id, screen.visitId, { draft: undefined }))}
            onBack={goBack}
            onAuthFailed={handleAuthFailedForActiveScreen}
            onTerminal={(node) => navigate({ kind: "terminal", node, ...preserveWorkState(screen) })}
            onDetails={(node) => navigate({ kind: "overview", node, ...preserveWorkState(screen) })}
          />
        </Suspense>
      )}
      {screen.kind === "overview" && (
        <NodeOverview
          key={`${screen.node.id}:${screen.visitId}`}
          node={screen.node}
          visitId={screen.visitId}
          prompt={screen.prompt}
          draft={screen.draft}
          replySending={screen.replySending}
          replyNotice={screen.replyNotice}
          onPromptChange={(prompt, nodeId, visitId) =>
            updateWorkPrompt(prompt, nodeId, visitId)
          }
          onDraftChange={(draft, nodeId, visitId) =>
            updateWorkDraft(draft, nodeId, visitId)
          }
          onReplySendingChange={(sending, nodeId, visitId) =>
            updateReplySending(sending, nodeId, visitId)
          }
          onReplyNoticeChange={(notice, nodeId, visitId) =>
            updateReplyNotice(notice, nodeId, visitId)
          }
          onBack={goBack}
          onAuthFailed={handleAuthFailedForActiveScreen}
          onTerminal={(node) =>
            navigate({
              kind: "terminal",
              node,
              fromOverview: true,
              ...preserveWorkState(screen),
            })
          }
          onTerminalNode={(node) => navigate({ kind: 'terminal', node, visitId: nextWorkVisitId() })}
          onActionBusyChange={handleNodeActionBusy}
          onRenamed={(node) => setScreen((current) =>
            isWorkScreen(current) && current.node.id === node.id ? { ...current, node } : current)}
          onChanges={() =>
            navigate({
              kind: "changes",
              node: screen.node,
              fromOverview: true,
              ...preserveWorkState(screen),
            })
          }
        />
      )}
      {screen.kind === "terminal" && (
        <Suspense
          fallback={
            <ScreenLoading
              testId="terminal-loading"
              label="Loading terminal…"
            />
          }
        >
          <LiveTerminal
            key={screen.node.id}
            node={screen.node}
            onBack={goBack}
            onAuthFailed={handleAuthFailedForActiveScreen}
            onOpenChanges={() => {
              if (activeRecoveryVersion !== recoveryVersionRef.current) return;
              navigate({
                kind: "changes",
                node: screen.node,
                terminalFromOverview: screen.fromOverview,
                ...preserveWorkState(screen),
              });
            }}
          />
        </Suspense>
      )}
      {screen.kind === "changes" && (
        <Suspense fallback={<ScreenLoading />}>
          <ChangesScreen
            node={screen.node}
            onBack={goBack}
            onOpenDiff={(filePath) => {
              if (activeRecoveryVersion !== recoveryVersionRef.current) return;
              navigate({
                kind: "diff",
                node: screen.node,
                filePath,
                fromOverview: screen.fromOverview,
                terminalFromOverview: screen.terminalFromOverview,
                ...preserveWorkState(screen),
              });
            }}
            onOpenPr={(branch) => {
              if (activeRecoveryVersion !== recoveryVersionRef.current) return;
              openPrSheet(screen.node, branch);
            }}
            onAuthFailed={handleAuthFailedForActiveScreen}
          />
        </Suspense>
      )}
      {screen.kind === "diff" && (
        <Suspense fallback={<ScreenLoading />}>
          <DiffScreen
            node={screen.node}
            filePath={screen.filePath}
            onBack={goBack}
            onAuthFailed={handleAuthFailedForActiveScreen}
          />
        </Suspense>
      )}
      {screen.kind === "sessions" && (
        <Suspense fallback={<ScreenLoading />}>
          <ArchivedNodesScreen
            mesh={screen.mesh}
            visitId={screen.visitId}
            onBack={goBack}
            onResumed={completeLaunch}
            onAuthFailed={handleAuthFailedForActiveScreen}
          />
        </Suspense>
      )}
      {screen.kind === "issues" && (
        <Suspense fallback={<ScreenLoading />}>
          <IssuesScreen
            backHandlerRef={issuesBackRef}
            mesh={screen.mesh}
            visitId={screen.visitId}
            initialFilter={screen.issueNumber ? `#${screen.issueNumber}` : undefined}
            onBack={goBack}
            onSpawned={completeLaunch}
            onAuthFailed={handleAuthFailedForActiveScreen}
          />
        </Suspense>
      )}
      {screen.kind === 'pulls' && <Suspense fallback={<ScreenLoading />}>
        <PullRequestsScreen mesh={screen.mesh} focusNumber={screen.prNumber} onBack={goBack} onAuthFailed={handleAuthFailedForActiveScreen} backHandlerRef={pullsBackRef} />
      </Suspense>}
      {prSheet && (
        <Suspense fallback={<Sheet label="Create Pull Request" onClose={goBack}><PulseDots /></Sheet>}>
          <CreatePrSheet
            key={prSheet.instanceId}
            meshId={prSheet.node.mesh_id}
            nodeId={prSheet.node.id}
            sheetId={prSheet.instanceId}
            currentBranch={prSheet.branch}
            onClose={goBack}
            onBusyChange={handlePrSheetBusy}
            onAuthFailed={handleAuthFailedForActiveScreen}
            onCreated={(url, sheetId) => {
              if (activeRecoveryVersion !== recoveryVersionRef.current) return;
              // Scope the completion to the sheet that started it. An auth
              // recovery or a second sheet can retire this one while the
              // request is in flight; popping history then would navigate
              // the screen underneath, silently undoing the user's place.
              if (prSheetRef.current?.instanceId !== sheetId) return;
              // Release the busy gate first so popstate closes the sheet
              // instead of re-pushing its entry.
              prSheetBusyRef.current = false;
              setPrCreatedUrl(url);
              window.history.back(); // pops the sheet's history entry
            }}
          />
        </Suspense>
      )}
      <div ref={setToastStack} className="toast-stack">
        {prCreatedUrl && (
          <div data-testid="pr-success-toast" className="toast success">
            <span style={{ flex: 1 }}>
              PR created:{" "}
              <a
                href={prCreatedUrl}
                target="_blank"
                rel="noreferrer"
              >
                {prCreatedUrl}
              </a>
            </span>
            <button
              onClick={() => setPrCreatedUrl(null)}
              aria-label="Dismiss"
              className="toast-dismiss"
            >
              ×
            </button>
          </div>
        )}
      </div>
      {offline && (
        <div
          data-testid="offline-overlay"
          style={{
            position: "absolute",
            inset: 0,
            zIndex: 400,
            background: "var(--bg)",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
            color: "var(--text)",
            padding: 24,
            textAlign: "center",
          }}
        >
          <div style={{ fontSize: textSize(32) }}>📡</div>
          <h2 style={{ fontSize: textSize(18), margin: 0 }}>
            Can't reach the desktop app
          </h2>
          <p
            style={{
              color: "var(--text-faint)",
              fontSize: textSize(13),
              maxWidth: 300,
              margin: 0,
              lineHeight: 1.5,
            }}
          >
            Make sure Buildmesh is running on your computer and this phone is on
            the same network.
          </p>
          <button
            className="btn-primary"
            style={{ marginTop: 8 }}
            onClick={() => {
              setOffline(false);
              setListKey((k) => k + 1);
            }}
          >
            Try again
          </button>
        </div>
      )}
    </ScreenCacheProvider>
  );
}
