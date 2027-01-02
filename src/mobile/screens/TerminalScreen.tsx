import { useEffect, useRef, useState, type ClipboardEvent, type CompositionEvent, type FormEvent, type KeyboardEvent, type TouchEvent } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { AgentNode, Provider, isAuthError, isRateLimited, restartNode, terminalWsUrl } from "../api";
import { attachTouchPan } from "../../components/Terminal/attachTouchPan";
import { attachMobileTerminalLinks } from "../../components/Terminal/attachMobileTerminalLinks";
import { QUICK_KEYS } from "./quickKeys";
import { nodeIdentity } from "../../lib/nodeIdentity";
import { AppBar, Sheet } from "../ui";
import { NoProcessNotice } from "../components/NoProcessNotice";
import { terminalHasNoProcess } from "../nodeControls";
import { loadUnicode11Widths } from "../../components/Terminal/loadUnicode11Widths";
import { terminalThemeFor } from "../../components/Terminal/terminalConfig";
import { TerminalWriter } from "../../components/Terminal/TerminalWriter";
import { effectiveDisplayTheme, subscribeDisplayPreferences } from "../displayPreferences";
import { COMPOSE_SUBMIT_GAP_MS, composePaste, ImeTextStream, readTerminalModes, terminalKeyBytes } from "../terminalInput";
import { textSize } from "../textSize";

/**
 * Bounds unparsed PTY output handed to this screen's xterm. `term.write`
 * queues asynchronously and xterm does not cap that queue; the desktop
 * registries use the same writer. One visit, one node, so the key is the
 * node id and unmount unregisters it.
 */
export const mobileTerminalWriter = new TerminalWriter();

const MAX_RECONNECT = 5;
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];

// Swipe-down-to-dismiss (issue #1377): a downward drag on the app bar closes
// the terminal, mirroring the sheet-dismiss muscle memory. Anchored to the
// app bar only — the xterm surface below belongs to pan-scrolling
// (attachTouchPan), and hijacking a scrollback drag to close the screen
// would fire on exactly the users reading history. Mostly-vertical strokes
// only (dy > SWIPE_DISMISS_PX and dy dominating dx) so an accidental
// diagonal during horizontal chrome taps doesn't dismiss.
const SWIPE_DISMISS_PX = 72;
const SWIPE_DISMISS_OPACITY_FLOOR = 0.4;

function sendSize(ws: WebSocket | null, term: XTerm | null) {
  if (ws?.readyState === WebSocket.OPEN && term) {
    ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
  }
}

type Props = {
  node: AgentNode;
  providers?: Provider[];
  onNodeChange?: (node: AgentNode) => void;
  onBack: () => void;
  onOpenChanges?: () => void;
  onAuthFailed?: () => void;
  embedded?: boolean;
};

export default function TerminalScreen({
  node,
  providers,
  onNodeChange,
  onBack,
  onOpenChanges,
  onAuthFailed,
  embedded = false,
}: Props) {
  const termHostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const countdownRef = useRef<number | null>(null);
  const closedByUserRef = useRef(false);
  const authFailedRef = useRef(false);
  const connectInFlightRef = useRef(false);
  const keyInputRef = useRef<HTMLTextAreaElement>(null);
  const imeStreamRef = useRef(new ImeTextStream());
  const composingRef = useRef(false);

  const [reconnectIn, setReconnectIn] = useState<number | null>(null);
  // Issue #552: a 429 from the mint (server rate-cap; see api.ts) is shown
  // as a "server is busy" banner with a Retry button — distinct from the
  // "Connection lost — reconnecting in N s…" copy so the user knows it's
  // a pacing delay, not an outage. Cleared on the next successful mint.
  const [rateLimited, setRateLimited] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const [copyMode, setCopyMode] = useState(false);
  const [bufferText, setBufferText] = useState("");
  const [copied, setCopied] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeDraft, setComposeDraft] = useState("");
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState("");
  const noProcess = terminalHasNoProcess(node);
  const noProcessRef = useRef(noProcess);
  noProcessRef.current = noProcess;
  const processRunning = node.process_running === true;

  // Touch anchor + wrapper element for the app bar swipe-down dismiss
  // (issue #1377, post-review). The wrapper element receives a CSS custom
  // property `--appbar-translate` + `--appbar-opacity` driven directly by
  // ref (no React re-renders during the drag) — see the JSX below for the
  // `style={{ ... }}` attribute that reads them.
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const swipeWrapperRef = useRef<HTMLDivElement | null>(null);
  const applySwipeVisual = (dy: number) => {
    const el = swipeWrapperRef.current;
    if (!el) return;
    // Cap the translate at the screen height — anything larger is a
    // glitch from an OS-level interruption, not a real drag. The
    // opacity ramps from 1.0 at dy=0 down to OPACITY_FLOOR as the user
    // pulls past the dismiss threshold, then bounces back to 1.0 if
    // the gesture is cancelled below threshold.
    const clamped = Math.max(0, Math.min(dy, 400));
    el.style.setProperty("--appbar-translate", `${clamped}px`);
    const ratio = Math.max(SWIPE_DISMISS_OPACITY_FLOOR, 1 - clamped / 400);
    el.style.setProperty("--appbar-opacity", ratio.toFixed(2));
  };
  const resetSwipeVisual = () => {
    const el = swipeWrapperRef.current;
    if (!el) return;
    el.style.setProperty("--appbar-translate", "0px");
    el.style.setProperty("--appbar-opacity", "1");
  };
  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    swipeStartRef.current = { x: t.clientX, y: t.clientY };
  };
  const onTouchMove = (e: TouchEvent) => {
    const start = swipeStartRef.current;
    if (!start) return;
    const t = e.touches[0];
    const dy = t.clientY - start.y;
    const dx = t.clientX - start.x;
    // Horizontal-axis lock (review feedback #3): if a horizontal swipe
    // takes over (xterm pan-scroll, deck carousel, etc.), drop the
    // anchor so a later vertical drag from this same touch isn't
    // mis-attributed to the original start point. NO direction
    // qualifier on dy — a horizontal stroke with a 1–2px downward
    // drift is still horizontal, and falling through to the translate
    // path with dy > 0 would leak a small downward translation onto
    // the app bar during a clearly horizontal swipe.
    if (Math.abs(dx) > Math.abs(dy) * 1.5) {
      swipeStartRef.current = null;
      resetSwipeVisual();
      return;
    }
    // Only translate on positive dy — upward strokes aren't a dismiss.
    if (dy > 0) applySwipeVisual(dy);
  };
  const onTouchEnd = (e: TouchEvent) => {
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start) {
      resetSwipeVisual();
      return;
    }
    const t = e.changedTouches[0];
    const dy = t.clientY - start.y;
    const dx = t.clientX - start.x;
    if (dy > SWIPE_DISMISS_PX && dy > Math.abs(dx) * 1.5) {
      onBack();
      // No need to reset the visual — `onBack` unmounts the screen.
      return;
    }
    resetSwipeVisual();
  };
  const onTouchCancel = () => {
    swipeStartRef.current = null;
    resetSwipeVisual();
  };

  function sendToPty(data: string): boolean {
    if (noProcessRef.current) return false;
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(data);
      mobileTerminalWriter.recordInput(node.id);
      return true;
    }
    return false;
  }

  function sendAgentInput(data: string): boolean {
    if (!data || !sendToPty(data)) return false;
    termRef.current?.scrollToBottom();
    return true;
  }

  function inputModes() {
    return readTerminalModes(termRef.current);
  }

  function focusKeyInput() {
    keyInputRef.current?.focus({ preventScroll: true });
  }

  function onKeyInputKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    const sequence = terminalKeyBytes(e.key, {
      shift: e.shiftKey,
      ctrl: e.ctrlKey,
      alt: e.altKey,
      modes: inputModes(),
    });
    if (!sequence) return;
    if (e.key.length === 1 && !e.ctrlKey && !e.altKey) return;
    e.preventDefault();
    sendAgentInput(sequence);
  }

  function onKeyInputBeforeInput(e: FormEvent<HTMLTextAreaElement>) {
    const input = e.nativeEvent as InputEvent;
    const inputType = input.inputType ?? "";
    if (input.isComposing || inputType === "insertCompositionText") return;
    if (inputType === "insertText" || inputType === "insertReplacementText") {
      e.preventDefault();
      if (input.data) sendAgentInput(imeStreamRef.current.commit(input.data));
      return;
    }
    if (inputType === "insertLineBreak" || inputType === "insertParagraph") {
      e.preventDefault();
      sendAgentInput("\r");
      return;
    }
    if (inputType === "insertFromPaste" || inputType === "insertFromDrop") {
      e.preventDefault();
      const text = input.dataTransfer?.getData("text") ?? input.data ?? "";
      if (text) sendAgentInput(composePaste(text, inputModes()));
      return;
    }
    if (inputType.startsWith("delete")) {
      e.preventDefault();
      if (inputType.includes("Forward")) sendAgentInput("\x1b[3~");
      else sendAgentInput(imeStreamRef.current.deleteBefore(1));
    }
  }

  function onKeyInput(e: FormEvent<HTMLTextAreaElement>) {
    const input = e.nativeEvent as InputEvent;
    const inputType = input.inputType ?? "";
    const element = e.currentTarget;
    if (composingRef.current || input.isComposing || inputType === "insertCompositionText") {
      composingRef.current = true;
      sendAgentInput(imeStreamRef.current.setComposing(element.value));
      return;
    }
    if (inputType.startsWith("delete")) {
      sendAgentInput(inputType.includes("Forward") ? "\x1b[3~" : imeStreamRef.current.deleteBefore(1));
      element.value = "";
      return;
    }
    if (!element.value) return;
    sendAgentInput(imeStreamRef.current.commit(element.value));
    element.value = "";
  }

  function onCompositionStart() {
    composingRef.current = true;
    imeStreamRef.current.finishComposing();
  }

  function onCompositionEnd(e: CompositionEvent<HTMLTextAreaElement>) {
    sendAgentInput(imeStreamRef.current.commit(e.data || e.currentTarget.value));
    composingRef.current = false;
    e.currentTarget.value = "";
  }

  function onPasteKeyInput(e: ClipboardEvent<HTMLTextAreaElement>) {
    e.preventDefault();
    const text = e.clipboardData.getData("text");
    if (text) sendAgentInput(composePaste(text, inputModes()));
  }

  function quickSequence(key: (typeof QUICK_KEYS)[number]): string {
    const named = { up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" }[key.id];
    if (!named) return key.seq;
    return terminalKeyBytes(named, { modes: inputModes() }) ?? key.seq;
  }

  function insertCompose(submit: boolean) {
    const text = composeDraft;
    if (!text) {
      if (submit && sendAgentInput("\r")) setComposeOpen(false);
      return;
    }
    if (!sendAgentInput(composePaste(text, inputModes()))) return;
    setComposeDraft("");
    setComposeOpen(false);
    if (submit) window.setTimeout(() => sendAgentInput("\r"), COMPOSE_SUBMIT_GAP_MS);
  }

  function enterCopyMode() {
    const term = termRef.current;
    if (!term) return;
    const buf = term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      lines.push(line ? line.translateToString(true) : "");
    }
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    setBufferText(lines.join("\n"));
    setCopied(false);
    setCopyMode(true);
  }

  async function copyAll() {
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(bufferText);
        ok = true;
      }
    } catch {
      /* fall through to selection fallback */
    }
    if (!ok) {
      // The async clipboard API needs a secure context, and the embedded
      // server is plain http over LAN — select the buffer so execCommand
      // (or the native copy callout) can take over.
      const pre = document.querySelector('[data-testid="copy-buffer"]');
      const sel = window.getSelection();
      if (pre && sel) {
        sel.removeAllRanges();
        const range = document.createRange();
        range.selectNodeContents(pre);
        sel.addRange(range);
        try {
          ok = document.execCommand("copy");
        } catch {
          ok = false;
        }
      }
    }
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  }

  useEffect(() => {
    const term = new XTerm({
      cursorBlink: true,
      fontSize: 13,
      fontFamily:
        '"JetBrains Mono", "Fira Code", "Cascadia Code", "Consolas", monospace',
      // The shared desktop dark palette — one terminal look across
      // platforms (xterm.js takes literals, not CSS vars, so the palette
      // lives in code rather than in styles.css).
      theme: terminalThemeFor(effectiveDisplayTheme()),
      scrollback: 1000,
      disableStdin: true,
      // Required so Unicode11Addon can override the glyph-width tables below.
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    // Match modern agent CLIs' Unicode 11+ widths so emoji rows don't shear
    // table borders (xterm defaults to Unicode 6 widths otherwise).
    // loadUnicode11Widths also patches the small set of BMP emoji the
    // upstream addon ships with the wrong width (notably ⚠ U+26A0) — see
    // loadUnicode11Widths.ts.
    loadUnicode11Widths(term);
    termRef.current = term;
    fitRef.current = fit;

    let detachTouchPan: (() => void) | undefined;
    let detachLinks: (() => void) | undefined;
    let detachScroll: (() => void) | null = null;
    let detachTapFocus: (() => void) | null = null;
    let detachTerminalFocusRedirect: (() => void) | null = null;
    let resizeObserver: ResizeObserver | null = null;

    if (termHostRef.current) {
      term.open(termHostRef.current);
      term.textarea?.setAttribute("inputmode", "none");
      const redirectTerminalFocus = () => {
        if (document.activeElement === term.textarea) focusKeyInput();
      };
      term.textarea?.addEventListener("focus", redirectTerminalFocus);
      detachTerminalFocusRedirect = () => term.textarea?.removeEventListener("focus", redirectTerminalFocus);
      fit.fit();
      detachTouchPan = attachTouchPan(termHostRef.current, term);
      detachLinks = attachMobileTerminalLinks(term, uri => window.open(uri, "_blank", "noopener,noreferrer"));

      let terminalTap: { x: number; y: number; time: number } | null = null;
      const tapStart = (event: globalThis.TouchEvent) => {
        const touch = event.touches[0];
        terminalTap = event.touches.length === 1 && touch ? { x: touch.clientX, y: touch.clientY, time: event.timeStamp } : null;
      };
      const tapMove = (event: globalThis.TouchEvent) => {
        const touch = event.touches[0];
        if (!terminalTap || !touch || Math.hypot(touch.clientX - terminalTap.x, touch.clientY - terminalTap.y) > 8) terminalTap = null;
      };
      const tapEnd = (event: globalThis.TouchEvent) => {
        const start = terminalTap;
        terminalTap = null;
        const touch = event.changedTouches[0];
        if (!start || !touch || event.defaultPrevented || event.timeStamp - start.time > 500) return;
        if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 8) return;
        focusKeyInput();
      };
      termHostRef.current.addEventListener("touchstart", tapStart, { passive: true });
      termHostRef.current.addEventListener("touchmove", tapMove, { passive: true });
      termHostRef.current.addEventListener("touchend", tapEnd, { passive: true });
      termHostRef.current.addEventListener("touchcancel", tapMove, { passive: true });
      detachTapFocus = () => {
        termHostRef.current?.removeEventListener("touchstart", tapStart);
        termHostRef.current?.removeEventListener("touchmove", tapMove);
        termHostRef.current?.removeEventListener("touchend", tapEnd);
        termHostRef.current?.removeEventListener("touchcancel", tapMove);
      };

      // Drive the "jump to latest" pill off xterm's public scroll event and
      // buffer coordinates. In v6 the DOM `.xterm-viewport` is not the real
      // scroll axis (SmoothScrollableElement owns the scroll state), so a DOM
      // scroll listener would not fire. `buffer.active.viewportY` tracks the
      // top line of the viewport in scrollback coords, and equals `baseY`
      // when the viewport sits on the tail. xterm fires the scroll event per
      // line feed (`BufferService.scroll`), so this also runs while output
      // streams — the comparison is what decides, and at the tail the two stay
      // equal.
      const updateAtBottom = () => {
        const buf = term.buffer.active;
        setAtBottom(buf.viewportY >= buf.baseY);
      };
      const scrollDisposable = term.onScroll(updateAtBottom);
      updateAtBottom();
      detachScroll = () => scrollDisposable.dispose(); // allow-dispose — event-listener disposable, not the terminal
    }

    const detachTheme = subscribeDisplayPreferences(() => {
      term.options.theme = terminalThemeFor(effectiveDisplayTheme());
    });

    term.onResize(() => sendSize(wsRef.current, term));

    // Refit whenever the host box changes — covers rotation, the soft
    // keyboard shrinking --app-height, and the reconnect banner appearing.
    // A window resize listener misses the keyboard case on iOS.
    const onWindowResize = () => fitRef.current?.fit();
    if (typeof ResizeObserver !== "undefined" && termHostRef.current) {
      resizeObserver = new ResizeObserver(onWindowResize);
      resizeObserver.observe(termHostRef.current);
    } else {
      window.addEventListener("resize", onWindowResize);
    }

    // Completion-aware so a parser that falls behind stops this screen from
    // queueing one unparsed payload per WebSocket frame (issue #2765).
    mobileTerminalWriter.register(
      node.id,
      (data, done) => term.write(data, done),
      { completionAware: true },
    );

    connect();

    // Mobile backgrounding is the normal case: the OS suspends timers and
    // drops the WebSocket, so a socket can silently exhaust its retries while
    // the tab is hidden. Resume the moment the document is foregrounded or the
    // network returns, instead of stranding the user on a manual Retry tap.
    const onForeground = () => {
      if (document.visibilityState === "visible") resumeConnection();
    };
    document.addEventListener("visibilitychange", onForeground);
    window.addEventListener("online", resumeConnection);

    return () => {
      closedByUserRef.current = true;
      window.removeEventListener("resize", onWindowResize);
      document.removeEventListener("visibilitychange", onForeground);
      window.removeEventListener("online", resumeConnection);
      resizeObserver?.disconnect();
      detachTouchPan?.();
      detachLinks?.();
      detachTapFocus?.();
      detachTerminalFocusRedirect?.();
      detachScroll?.();
      detachTheme();
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
      }
      if (countdownRef.current) {
        clearInterval(countdownRef.current);
      }
      wsRef.current?.close();
      mobileTerminalWriter.unregister(node.id);
      term.dispose(); // allow-dispose — mobile SPA owns this per-mount xterm; no TerminalManager here
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the mobile SPA owns the per-mount terminal lifecycle (no TerminalManager singleton here). The effect re-keys only on `node.id`; re-running on every ref / store mutation would tear down and re-open the websocket for nothing.
  }, [node.id]);

  useEffect(() => {
    if (noProcess) return;
    setStartError("");
    sendSize(wsRef.current, termRef.current);
  }, [noProcess, processRunning]);

  async function startAgent() {
    if (starting) return;
    setStarting(true);
    setStartError("");
    try {
      const restarted = await restartNode(node.id);
      if (closedByUserRef.current) return;
      onNodeChange?.(restarted);
    } catch (e) {
      if (closedByUserRef.current) return;
      if (isAuthError(e)) handleAuthFailure();
      else setStartError((e as Error).message);
    } finally {
      setStarting(false);
    }
  }

  function handleAuthFailure() {
    if (authFailedRef.current) return;
    authFailedRef.current = true;
    closedByUserRef.current = true;
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (countdownRef.current !== null) {
      window.clearInterval(countdownRef.current);
      countdownRef.current = null;
    }
    setReconnectIn(null);
    onAuthFailed?.();
  }

  async function connect(authProbe = false) {
    if (connectInFlightRef.current || closedByUserRef.current || authFailedRef.current) {
      return;
    }
    connectInFlightRef.current = true;
    // Mint a fresh single-use WS ticket (issue #500) before opening the socket.
    let url: string;
    try {
      url = await terminalWsUrl(node.id);
    } catch (e) {
      // A 401/403 from the mint means the session cookie is gone — reconnecting
      // would just re-mint and re-fail forever, so bounce to Connect instead.
      // Any other failure is a transient connect error → normal backoff.
      if (isAuthError(e)) {
        connectInFlightRef.current = false;
        handleAuthFailure();
        return;
      }
      // Issue #552: a 429 that survives the helper's one-shot back-off
      // means the server is genuinely oversaturated. DON'T count this
      // against the reconnect ladder (it's a server-pacing signal, not a
      // connectivity failure); surface a brief, non-alarming toast instead
      // and try once more on the manual "Now" tap.
      if (isRateLimited(e)) {
        // Issue #552: 429 → "Server is busy" toast + manual Retry. No
        // scheduleReconnect(), so this never enters the 1/2/4/8/16s ladder
        // and the user is not woken by a fake "Connection lost" banner.
        setRateLimited(true);
        connectInFlightRef.current = false;
        return;
      }
      connectInFlightRef.current = false;
      scheduleReconnect();
      return;
    }
    // The component may have unmounted while awaiting the ticket.
    if (closedByUserRef.current || authFailedRef.current) {
      connectInFlightRef.current = false;
      return;
    }

    // Issue #1256: neuter the old socket's handlers BEFORE opening a new
    // one. A socket whose browser-driven close is still in the CLOSING
    // state keeps its handlers attached until the handshake finishes, so
    // any late `onclose`/`onerror` would otherwise schedule a parallel
    // reconnect ladder and a late `onmessage` would still write PTY bytes
    // to xterm (duplicated output). Detaching the handlers turns the
    // about-to-close socket into a passive no-op while the new one comes
    // up. Belt-and-suspenders alongside the staleness check inside each
    // handler below.
    const oldWs = wsRef.current;
    if (oldWs) {
      oldWs.onopen = null;
      oldWs.onmessage = null;
      oldWs.onclose = null;
      oldWs.onerror = null;
    }

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
    } catch {
      connectInFlightRef.current = false;
      scheduleReconnect();
      return;
    }
    wsRef.current = ws;
    connectInFlightRef.current = false;

    // A single socket's failure must charge the backoff counter exactly
    // once. Browsers fire BOTH `error` and `close` for the same failure
    // (in that order). Without deduping here, two events from one dropped
    // socket increment the counter twice, schedule overlapping timers that
    // race each other, and burn through MAX_RECONNECT at twice the rate the
    // user expects — exactly the "fails while backgrounded and gives up"
    // symptom from issue #806.
    let reconnectScheduled = false;
    let socketOpened = false;

    ws.onopen = () => {
      if (ws !== wsRef.current) return; // stale: a newer connect() has replaced us
      socketOpened = true;
      reconnectAttemptRef.current = 0;
      setReconnectIn(null);
      setRateLimited(false);
      sendSize(ws, termRef.current);
    };

    ws.onmessage = (event) => {
      if (ws !== wsRef.current) return; // stale: don't write PTY bytes from a dead socket
      if (!termRef.current) return;
      const nodeId = node.id;
      if (typeof event.data === "string") {
        mobileTerminalWriter.append(nodeId, event.data);
      } else if (event.data instanceof Blob) {
        // The bytes arrive on a later turn. Drop them when this socket is no
        // longer current, or the visit has ended, so a late blob does not
        // paint into the next connection's writer.
        const socket = ws;
        void event.data.arrayBuffer().then((buf) => {
          if (socket !== wsRef.current || closedByUserRef.current) return;
          mobileTerminalWriter.append(nodeId, new Uint8Array(buf));
        });
      } else {
        mobileTerminalWriter.append(nodeId, new Uint8Array(event.data as ArrayBuffer));
      }
    };

    const onSocketFailure = () => {
      if (closedByUserRef.current || reconnectScheduled) return;
      if (ws !== wsRef.current) return; // stale: a newer connect() owns reconnect now
      reconnectScheduled = true;
      // A failed handshake carries the server's 401/403 as the HTTP upgrade
      // response, which browsers expose only as error/close. Mint once
      // immediately so an expired cookie reaches the auth recovery path
      // instead of waiting through the reconnect ladder. Once that probe has
      // been made, ordinary network failures use the visible backoff.
      if (!socketOpened && !authProbe) {
        void connect(true);
      } else {
        scheduleReconnect();
      }
    };

    ws.onclose = onSocketFailure;
    ws.onerror = onSocketFailure;
  }

  function scheduleReconnect() {
    if (reconnectAttemptRef.current >= MAX_RECONNECT) {
      setReconnectIn(-1); // sentinel: gave up
      return;
    }
    const delayMs =
      RECONNECT_DELAYS_MS[reconnectAttemptRef.current] ??
      RECONNECT_DELAYS_MS[RECONNECT_DELAYS_MS.length - 1];
    reconnectAttemptRef.current++;
    setReconnectIn(Math.ceil(delayMs / 1000));

    // Tick the countdown each second so the user sees something happening.
    let remaining = Math.ceil(delayMs / 1000);
    countdownRef.current = window.setInterval(() => {
      remaining--;
      setReconnectIn(remaining > 0 ? remaining : 0);
      if (remaining <= 0 && countdownRef.current) {
        window.clearInterval(countdownRef.current);
        countdownRef.current = null;
      }
    }, 1000);

    reconnectTimerRef.current = window.setTimeout(() => {
      if (countdownRef.current) {
        window.clearInterval(countdownRef.current);
        countdownRef.current = null;
      }
      reconnectTimerRef.current = null;
      setReconnectIn(null);
      connect(true);
    }, delayMs);
  }

  function retryNow() {
    if (reconnectTimerRef.current) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (countdownRef.current) {
      window.clearInterval(countdownRef.current);
      countdownRef.current = null;
    }
    reconnectAttemptRef.current = 0;
    setReconnectIn(null);
    connect();
  }

  // Foreground/online resume: leave a healthy or in-flight socket alone (this
  // fires on every tab switch), but a dead or exhausted one gets its backoff
  // reset and reconnects immediately — same effect as tapping Retry.
  //
  // Issue #1256: CLOSING counts as "still alive." The browser enters
  // CLOSING when it begins the close handshake and only fires `onclose`
  // on a later tick — if we proceed here we open a duplicate socket
  // while the old one's handlers are still attached, leading to
  // duplicated PTY bytes written to the same xterm and a parallel
  // reconnect ladder scheduled by the old socket's late onclose.
  function resumeConnection() {
    if (closedByUserRef.current) return;
    const ws = wsRef.current;
    if (
      ws &&
      (ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING ||
        ws.readyState === WebSocket.CLOSING)
    ) {
      return;
    }
    retryNow();
  }

  const identity = nodeIdentity(node);
  const processNotice = noProcess && (
    <NoProcessNotice
      node={node}
      providers={providers}
      busy={starting}
      error={startError}
      onStart={() => void startAgent()}
    />
  );

  return (
    <div data-testid="terminal-screen" className={embedded ? "uplink-terminal-body" : "screen"}>
      {/* Swipe-down on the app bar dismisses back to the list (issue #1377).
          The wrapper owns the gesture so AppBar itself stays generic chrome. */}
      {!embedded && <div
        ref={swipeWrapperRef}
        data-testid="terminal-appbar"
        className="appbar-swipe"
        style={{
          transform: "translateY(var(--appbar-translate, 0px))",
          opacity: "var(--appbar-opacity, 1)",
          // `will-change` keeps the translate on the GPU compositor —
          // the JS handler writes the CSS variable on every touchmove,
          // so the visual update skips React entirely.
          willChange: "transform, opacity",
        }}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchCancel}
      >
        <AppBar
          onBack={onBack}
          backTestId="terminal-back"
          title={node.name}
          subtitle={
            identity.isWorktree
              ? `${node.provider} · branch: ${identity.worktreeSlug}`
              : node.branch ? `${node.provider} · ⎇ ${node.branch}` : node.provider
          }
        >
          <button
            onClick={enterCopyMode}
            aria-label="Copy text"
            data-testid="terminal-copy"
            className="chip-btn"
          >
            Copy
          </button>
          {onOpenChanges && (
            <button
              onClick={onOpenChanges}
              aria-label="Changes"
              data-testid="terminal-open-changes"
              className="chip-btn"
            >
              Changes
            </button>
          )}
        </AppBar>
      </div>}

      {rateLimited && (
        <div data-testid="rate-limited-toast" className="banner warn">
          <span style={{ flex: 1 }}>Server is busy — please try again.</span>
          <button
            className="chip-btn"
            onClick={retryNow}
            data-testid="rate-limited-retry"
          >
            Retry
          </button>
        </div>
      )}
      {reconnectIn !== null && !rateLimited && (
        <div
          data-testid="reconnect-overlay"
          className={`banner ${reconnectIn < 0 ? "error" : "warn"}`}
        >
          <span style={{ flex: 1 }}>
            {reconnectIn < 0
              ? "Connection lost."
              : `Connection lost — reconnecting in ${reconnectIn}s…`}
          </span>
          <button className="chip-btn" onClick={retryNow} data-testid="reconnect-now">
            {reconnectIn < 0 ? "Retry" : "Now"}
          </button>
        </div>
      )}
      {processNotice && <div inert={composeOpen}>{processNotice}</div>}

      <div
        style={{
          position: "relative",
          flex: 1,
          minHeight: 0,
          display: "flex",
        }}
      >
        <div
          ref={termHostRef}
          style={{ flex: 1, padding: 8, overflow: "hidden", minHeight: 0 }}
        />
        <textarea
          ref={keyInputRef}
          data-testid="terminal-key-input"
          className="terminal-key-input"
          aria-label="Type into the agent"
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          tabIndex={-1}
          rows={1}
          onKeyDown={onKeyInputKeyDown}
          onBeforeInput={onKeyInputBeforeInput}
          onInput={onKeyInput}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={onCompositionEnd}
          onPaste={onPasteKeyInput}
        />
        {!atBottom && !copyMode && (
          <button
            onClick={() => termRef.current?.scrollToBottom()}
            aria-label="Jump to latest output"
            data-testid="jump-to-bottom"
            style={{
              position: "absolute",
              right: 14,
              bottom: 14,
              background: "var(--accent-rest)",
              color: "var(--on-accent)",
              border: "none",
              borderRadius: 999,
              padding: "8px 14px",
              minHeight: 44,
              fontSize: textSize(13),
              fontWeight: 500,
              boxShadow: "0 4px 12px rgba(0,0,0,0.4)",
              cursor: "pointer",
              zIndex: 50,
              display: "flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            ↓ Latest
          </button>
        )}
      </div>

      <div className="term-footer">
        <div className="qk-row" data-testid="quick-keys">
          <button
            className="qk-btn"
            data-testid="terminal-type"
            aria-label="Type into the agent"
            onPointerDown={(e) => e.preventDefault()}
            onClick={focusKeyInput}
          >
            Type
          </button>
          <button
            className="qk-btn"
            data-testid="terminal-compose"
            aria-label="Compose text"
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => setComposeOpen(true)}
          >
            Compose
          </button>
          {QUICK_KEYS.map((k) => (
            <button
              key={k.id}
              className="qk-btn"
              data-testid={`qk-${k.id}`}
              aria-label={k.id}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => sendAgentInput(quickSequence(k))}
            >
              {k.label}
            </button>
          ))}
        </div>
      </div>

      {composeOpen && (
        <Sheet label="Compose text" testId="terminal-compose-sheet" onClose={() => setComposeOpen(false)}>
          <textarea
            className="field compose-textarea"
            data-testid="terminal-compose-text"
            value={composeDraft}
            onChange={(e) => setComposeDraft(e.target.value)}
            placeholder="Write or dictate text for the agent…"
            autoCapitalize="sentences"
            rows={5}
          />
          {processNotice}
          <div className="input-row">
            <button
              type="button"
              className="chip-btn"
              data-testid="terminal-compose-insert"
              disabled={noProcess}
              onClick={() => insertCompose(false)}
            >
              Insert
            </button>
            <button
              type="button"
              className="btn-primary"
              data-testid="terminal-compose-send"
              disabled={noProcess}
              onClick={() => insertCompose(true)}
            >
              Send
            </button>
          </div>
        </Sheet>
      )}

      {copyMode && (
        <div
          data-testid="copy-overlay"
          style={{
            position: "absolute",
            inset: 0,
            background: "var(--bg)",
            zIndex: 200,
            display: "flex",
            flexDirection: "column",
          }}
        >
          <div className="appbar">
            <span style={{ flex: 1, fontSize: textSize(13), color: "var(--text-dim)" }}>
              Long-press to select, or copy everything
            </span>
            <button
              onClick={copyAll}
              data-testid="copy-all"
              className="chip-btn"
              style={copied ? { color: "var(--green-strong)", borderColor: "var(--green)" } : undefined}
            >
              {copied ? "Copied ✓" : "Copy all"}
            </button>
            <button
              onClick={() => setCopyMode(false)}
              data-testid="copy-done"
              className="btn-primary"
              style={{ padding: "8px 14px", fontSize: textSize(13) }}
            >
              Done
            </button>
          </div>
          <pre
            data-testid="copy-buffer"
            style={{
              flex: 1,
              margin: 0,
              padding: 12,
              overflow: "auto",
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              fontFamily:
                '"JetBrains Mono", "Fira Code", "Cascadia Code", "Consolas", monospace',
              fontSize: 13,
              lineHeight: 1.4,
              color: "var(--text)",
              background: "var(--bg)",
              userSelect: "text",
              WebkitUserSelect: "text",
              WebkitTouchCallout: "default",
            }}
          >
            {bufferText}
          </pre>
        </div>
      )}
    </div>
  );
}
