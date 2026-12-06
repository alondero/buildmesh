import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type Ref,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { bumpRendererActivity } from '../../lib/diagnostics/rendererHealthCounters';
import { ModalDismissalProvider } from './modalDismissal';

// Lets `<ModalCloseButton>` (rendered inside the consumer's children) route
// its click through the Modal's dirty-aware close instead of closing
// unconditionally, so the header × honours the unsaved-changes guard the
// same way Escape and backdrop-click do (issue #808). `null` when a
// ModalCloseButton is used outside a Modal — it then falls back to its own
// `onClose` prop.
const ModalCloseContext = createContext<(() => void) | null>(null);

interface ModalProps {
  onClose: () => void;
  /** id of the heading element inside the modal (preferred accessible name). */
  labelledBy?: string;
  describedBy?: string;
  /** Fallback accessible name when there is no heading to point at. */
  ariaLabel?: string;
  /** Tailwind max-width class for the panel. */
  maxWidth?: string;
  /** Extra classes merged onto the panel (padding overrides etc.). */
  className?: string;
  /** Set false for flows where a stray backdrop click would destroy input. */
  closeOnBackdrop?: boolean;
  /**
   * When true, Escape, backdrop-click, and the header close button
   * (`<ModalCloseButton>`) do NOT immediately close — they surface an inline
   * "Discard unsaved changes?" banner with Keep editing / Discard buttons.
   * Keep editing restores focus to the field the user was in (captured at
   * the moment of the close attempt); only the explicit Discard button calls
   * `onClose`. While the banner is up, a second Escape or backdrop-click
   * dismisses it (Keep editing) rather than confirming the discard — the
   * reflexive "press Escape to dismiss a prompt" gesture maps to the safe
   * option, never to destroying the user's work. The header × routes through
   * the same guard via `ModalCloseContext`. Issues #730, #808.
   */
  dirty?: boolean;
  /** Banner copy when `dirty` and the user tries to close. */
  dirtyMessage?: ReactNode;
  /** Override the Discard button label. */
  discardLabel?: string;
  /** Override the Keep editing button label. */
  cancelLabel?: string;
  /**
   * Override the element that receives focus when the modal mounts. Defaults
   * to the panel itself (`tabIndex={-1}`). Issue #748: lets any consumer
   * pick a focusable target (a header close button, a primary CTA, the
   * first form field) without coupling to `<ModalCloseButton>`'s chrome or
   * any other specific child. The ref MUST be pointing at a focusable
   * element at mount time — if it isn't (e.g. the consumer hasn't attached
   * the ref yet), the modal falls back to the panel. A target that exists but
   * is `disabled` at mount is equally unusable, because `.focus()` on a
   * disabled control is a no-op (issue #2463): the modal then focuses the
   * panel's first tabbable descendant, so a submit button gated on an unfilled
   * form does not leave focus on the trigger behind the dialog. Point the ref
   * at the flow's first *actionable* step when that is where it opens.
   */
  defaultFocusRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

function tabbableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE))
    .filter(element => {
      const nativeSummary = element.matches('details > summary:first-of-type') && !element.hasAttribute('tabindex');
      if ((!nativeSummary && element.tabIndex < 0) || element.matches(':disabled, input[type="hidden"]')) return false;
      if (element.matches('summary') && !element.matches('details > summary:first-of-type')) return false;
      for (let ancestor: HTMLElement | null = element; ancestor; ancestor = ancestor.parentElement) {
        if (ancestor.matches('[hidden], [inert], [aria-hidden="true"]')) return false;
        if (ancestor.matches('details:not([open])') && !ancestor.querySelector(':scope > summary')?.contains(element)) return false;
        const style = getComputedStyle(ancestor);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
        if (ancestor === root) break;
      }
      return true;
    })
    .sort((a, b) => (a.tabIndex > 0 ? a.tabIndex : Number.MAX_SAFE_INTEGER) - (b.tabIndex > 0 ? b.tabIndex : Number.MAX_SAFE_INTEGER));
}

/**
 * Where initial focus lands. Issue #2463: `.focus()` on a `disabled` control is
 * a silent no-op, so a `defaultFocusRef` target gated on a form the user has
 * not filled in yet (a submit button) left focus on the trigger *behind* the
 * dialog. When the consumer named a disabled target, prefer the panel's first
 * tabbable descendant; when they named none, keep the documented default of the
 * panel itself.
 */
function initialFocusTarget(
  requested: HTMLElement | null | undefined,
  panel: HTMLElement | null,
): HTMLElement | null {
  if (!requested) return panel;
  if (!requested.matches(':disabled')) return requested;
  return (panel ? tabbableElements(panel)[0] : undefined) ?? panel;
}

/**
 * The one modal shell. Owns the behaviours every dialog needs and that the
 * four hand-rolled modals had drifted apart on: backdrop + blur, Escape to
 * close (works even when the WebView is occluded — issue #643), focus moved
 * into the dialog on open and restored on close, Tab trapped inside, and
 * dialog ARIA semantics. Render it conditionally — mounting is what arms the
 * Escape listener, so an always-mounted Modal would steal Escape from agent
 * terminals.
 *
 * Dirty-check flow (issue #730): with `dirty` set, an Escape or stray
 * backdrop click shows an inline confirm banner instead of closing. The
 * banner is rendered above the panel contents so it doesn't displace the
 * form — the user can still tweak the field, hit Save, etc. before deciding.
 * Keep editing closes the banner and walks focus back to the element that
 * had focus when the close was attempted (captured in `lastFocusRef`).
 *
 * Dismissal-attempt signal (issue #2458): a dismissal gesture moves focus off
 * the field the user was in, so a host field that saves on blur would persist
 * the draft the user is trying to abandon — and the dirty signal would clear
 * before the banner could ask about it. The Modal therefore publishes "a
 * dismissal is in flight" to its subtree (see `modalDismissal.tsx`); a
 * blur-to-save field consults it and skips the commit while it holds.
 */
export function Modal({
  onClose,
  labelledBy,
  describedBy,
  ariaLabel,
  maxWidth = 'max-w-sm',
  className = 'p-6',
  closeOnBackdrop = true,
  dirty = false,
  dirtyMessage,
  discardLabel = 'Discard changes',
  cancelLabel = 'Keep editing',
  defaultFocusRef,
  children,
}: ModalProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  // Set when the user attempts a dirty-gated close. We use it both to swap
  // the JSX (banner vs children) and to keep the Escape handler from
  // re-triggering after the banner is already up.
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  // Element that had focus at the moment of the close attempt. Click on the
  // backdrop moves focus to body BEFORE the click handler fires, so we
  // capture on pointerdown; on Escape we capture synchronously in keydown.
  const lastFocusRef = useRef<HTMLElement | null>(null);
  // Mirror `dirty` into a ref so the once-armed Escape handler (registered
  // with `useEffect([], ...)`) sees the live prop value. Without this, a
  // dirty toggle that lands AFTER mount is invisible to Escape — the captured
  // closure still has the mount-time `dirty = false`. (Backdrop is fine
  // because its handler is an inline JSX prop that re-renders with the new
  // value; the Escape listener is the only one registered globally.) Use
  // useLayoutEffect so the ref is updated synchronously before the browser
  // commits the new render, closing the same-tick race that useEffect opens
  // (commit → effect → read window — could land on stale `false` if a user
  // keystroke + Escape land in the same microtask burst).
  const dirtyRef = useRef(dirty);
  useLayoutEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  // Issue #2458 — a dismissal attempt in flight. True from the moment the
  // user starts a dismissal gesture (Escape, the header ×, a backdrop click,
  // or one of the discard banner's buttons) until that attempt resolves.
  //
  // Fields that save on blur ask `isDismissalInFlight()` before committing:
  // the dismissal gesture is itself a focus move, so the blur fires while
  // the user is trying to ABANDON the edit, and an unguarded commit would
  // persist the very draft the discard prompt is asking about — the prompt
  // then does not appear (the dirty signal cleared first) or is dismissed
  // again on the next frame.
  //
  // A ref, not state: the attempt is latched on `mousedown`, before the
  // browser moves focus and fires `blur`, and React state is not committed
  // until after the event handler returns.
  const dismissalRef = useRef(false);
  const isDismissalInFlight = useCallback(() => dismissalRef.current, []);

  // When `dirty` flips false while the banner is up (e.g. the user typed in
  // an API key, hit Escape, then hit Save — Save succeeds, draft re-syncs
  // to account, parent removes the site from dirtySites), the banner would
  // otherwise keep rendering and clicking Discard would close the modal over
  // content that was just saved. Auto-dismiss on the dirty→false transition.
  //
  // The dismissal attempt ends with it: the edit was committed by another
  // path, so the banner's question is settled and a blur-to-save field may
  // commit normally again (issue #2458). Without this the latch could
  // outlive the banner and swallow the next blur-commit in this modal.
  useEffect(() => {
    if (!dirty) {
      dismissalRef.current = false;
      setConfirmingDiscard(false);
    }
  }, [dirty]);

  // Issue #2833 — the renderer health line counts the dialogs this session
  // opened. Mounting IS the open: the Modal's own contract is "render it
  // conditionally — mounting is what arms the Escape listener", so a mount is
  // the one moment that means "a dialog appeared". A count at the call sites
  // would miss every dialog that is opened by a state flag rather than by
  // the component that owns the flag.
  useEffect(() => {
    bumpRendererActivity('dialog');
  }, []);

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    // Issue #748: `defaultFocusRef` lets consumers pick a different focus
    // target than the panel. The ref is attached during the children's
    // render (which happens before this effect runs), so the consumer's
    // element is mounted by the time we read it. Falls back to the
    // panel itself when the consumer doesn't pass a ref (preserves the
    // existing behaviour for every modal that doesn't opt in), and to the
    // first tabbable descendant when the named target is disabled (#2463).
    initialFocusTarget(defaultFocusRef?.current, panelRef.current)?.focus();

    return () => {
      previouslyFocused?.focus?.();
    };
    // Arm focus-once per mount; onClose identity churn must not re-run focus moves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Issue #649 — Escape is now driven by the shared `useEscapeKey` hook
  // (module-level LIFO stack + bubble-phase dispatcher). The handler body
  // stays here: dirty-banner re-fire, focus restoration, and `onClose`
  // remain Modal-local concerns. The hook only owns listener-attachment.
  useEscapeKey(() => {
    if (confirmingDiscardRef.current) {
      // Banner already showing — Escape dismisses the prompt (Keep editing),
      // it must NOT confirm the discard. Reflexively pressing Escape to
      // dismiss a confirmation is the near-universal OS gesture, and it maps
      // to the SAFE option; only the explicit Discard button abandons the
      // edits (issue #808). Restore focus to where the user was.
      setConfirmingDiscard(false);
      // The attempt is over: a blur-to-save field may commit normally again.
      dismissalRef.current = false;
      requestAnimationFrame(() => lastFocusRef.current?.focus?.());
      return;
    }
    if (dirtyRef.current) {
      lastFocusRef.current = document.activeElement as HTMLElement | null;
      // Latch the attempt BEFORE the banner moves focus: opening the banner
      // focuses "Keep editing", which blurs the field the user was editing,
      // and that blur must not persist the draft (issue #2458).
      dismissalRef.current = true;
      setConfirmingDiscard(true);
      return;
    }
    // Not dirty — Escape closes.
    onClose();
  });

  // Mirror `confirmingDiscard` into a ref so the unmount-once Escape handler
  // sees the live value without re-subscribing (re-subscribing on each toggle
  // would race with the keystroke that triggered it).
  const confirmingDiscardRef = useRef(false);
  useEffect(() => {
    confirmingDiscardRef.current = confirmingDiscard;
  }, [confirmingDiscard]);

  // WAI-ARIA APG alertdialog: when the banner appears, move focus to the
  // safer action (Keep editing) so a screen reader user gets the prompt in
  // their focus-driven virtual cursor, and a keyboard user can hit Space/
  // Enter to dismiss the discard threat without moving the mouse. The
  // captured focus is restored on cancel.
  useEffect(() => {
    if (confirmingDiscard) cancelButtonRef.current?.focus();
  }, [confirmingDiscard]);

  // Recompute from the visible pane on every keypress. Mounted inactive
  // Settings panes and the discard banner must not leak into the tab order.
  const trapTab = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab' || !panelRef.current) return;
    const root = confirmingDiscard
      ? panelRef.current.querySelector<HTMLElement>('[data-testid="modal-discard-banner"]') ?? panelRef.current
      : panelRef.current;
    const focusable = tabbableElements(root);
    if (focusable.length === 0) {
      e.preventDefault();
      panelRef.current.focus();
      return;
    }
    const index = focusable.findIndex(element => element === document.activeElement);
    if (index < 0 || (e.shiftKey ? index === 0 : index === focusable.length - 1)) {
      e.preventDefault();
      focusable[e.shiftKey ? focusable.length - 1 : 0].focus();
    }
  };

  // Backdrop click. The wrapper has two children: the absolute-positioned
  // dimmer div and the panel. The panel's onClick stopPropagation handles
  // in-panel clicks (banner, form, etc.). Backdrop clicks come from the
  // dimmer or the wrapper itself, so this handler fires for them.
  //
  // We do NOT gate on e.target !== e.currentTarget — the dimmer div is the
  // actual click target for real users, so the strict check rejects every
  // real backdrop click (regression caught in code review). The panel
  // stopPropagation is the discriminator.
  const handleBackdropClick = () => {
    if (!closeOnBackdrop) return;
    if (confirmingDiscard) {
      // Banner is up — a stray backdrop click dismisses the prompt (Keep
      // editing), it must not confirm the discard (issue #808).
      handleCancelDiscard();
      return;
    }
    if (dirty) {
      // Latch the attempt before the banner moves focus to "Keep editing":
      // that focus move blurs the field the user was editing, and the blur
      // must not persist the draft the prompt is asking about (#2458).
      dismissalRef.current = true;
      setConfirmingDiscard(true);
      return;
    }
    onClose();
  };

  /**
   * Dismissal chrome, recognised from the event target.
   *
   * `close` — the header ×, marked by `<ModalCloseButton>`.
   * `banner` — the discard banner's own buttons. They are part of the
   * attempt too: "Discard" must not let the blur that precedes it persist
   * the draft, and "Keep editing" must not save it either.
   * `backdrop` — anything outside the panel, but only when
   * `closeOnBackdrop` makes the backdrop a dismissal target at all.
   */
  const dismissalChrome = (target: EventTarget | null): 'close' | 'banner' | 'backdrop' | null => {
    if (!(target instanceof Element)) return null;
    const marker = target.closest('[data-modal-dismiss]');
    if (marker) {
      const kind = marker instanceof HTMLElement ? marker.dataset.modalDismiss : undefined;
      return kind === 'banner' ? 'banner' : 'close';
    }
    if (!closeOnBackdrop) return null;
    if (!panelRef.current) return null;
    return panelRef.current.contains(target) ? null : 'backdrop';
  };

  /**
   * Latch the dismissal attempt on `mousedown` — before the browser moves
   * focus.
   *
   * The focus move is what fires the field's `blur`, and the blur is what a
   * blur-to-save field would commit on, so the attempt has to be known
   * *before* that blur, not after the `click` that follows it (#2458).
   *
   * Capture phase, so the header × is seen too: it lives inside the panel,
   * whose `mousedown` stops propagation to keep in-panel clicks from being
   * read as backdrop clicks.
   */
  const handleMouseDownCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    const chrome = dismissalChrome(event.target);
    if (chrome === null) {
      // An ordinary interaction ends a stale attempt — e.g. the user
      // pressed the × down, dragged off it and released elsewhere.
      dismissalRef.current = false;
      return;
    }
    dismissalRef.current = true;
    if (chrome === 'close' || chrome === 'backdrop') {
      // Capture the field the user was in before focus leaves it, so
      // "Keep editing" can walk focus back to it. The banner's own buttons
      // already hold focus, so they must not clobber that capture.
      const active = document.activeElement as HTMLElement | null;
      if (active && active !== document.body) lastFocusRef.current = active;
    }
  };

  const handleCancelDiscard = () => {
    setConfirmingDiscard(false);
    // The attempt is over — a blur-to-save field may commit normally again.
    dismissalRef.current = false;
    // Restore focus to the field the user was last in — captured at the
    // moment Escape/backdrop intercepted. Defer one tick so React has
    // finished unmounting the banner before we move focus, otherwise the
    // captured element may still be a child of the now-unrendered banner.
    requestAnimationFrame(() => {
      lastFocusRef.current?.focus?.();
    });
  };
  const handleConfirmDiscard = () => {
    setConfirmingDiscard(false);
    dismissalRef.current = false;
    onClose();
  };

  // Dirty-aware close for the header × (issue #808). Provided to
  // `<ModalCloseButton>` via context so the most obvious close target honours
  // the same unsaved-changes guard as Escape/backdrop instead of discarding
  // silently. A no-op while the banner is already up (its own buttons decide);
  // a passthrough to `onClose` when the modal isn't dirty.
  const requestClose = () => {
    if (confirmingDiscard) return;
    if (dirty) {
      // The pointer gesture already captured the field the user was in
      // (the `mousedown` on the × precedes this click, and the browser
      // moves focus between the two) — keep that capture, because
      // `document.activeElement` is now the × itself. Without a pointer
      // gesture — keyboard activation — fall back to whatever holds focus.
      if (!dismissalRef.current) {
        lastFocusRef.current = document.activeElement as HTMLElement | null;
      }
      dismissalRef.current = true;
      setConfirmingDiscard(true);
      return;
    }
    onClose();
  };

  // Issue #1292 — portal the modal to `document.body` so the fixed-
  // positioned wrapper resolves against the viewport, not against an
  // ancestor that creates a containing block (`filter`, `transform`,
  // `opacity`, `backdrop-filter`, `will-change`). The NodeItem row
  // applies `hover:brightness-125` (`filter`); the MeshItem parent
  // applies dnd-kit's `transform`. With the wrapper nested under either
  // of those, `fixed inset-0` shrinks to the ancestor's box and the
  // dialog stops covering the window. Doing this once at the Modal
  // boundary covers every consumer (ConfirmDialog, AppSettingsModal,
  // and the per-tab dialogs in Probe) without patching call sites.
  // Focus trap, defaultFocusRef, Escape/backdrop close, and the dirty
  // discard banner all keep working unchanged — the React tree is
  // identical, only the DOM parent moves.
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      onMouseDownCapture={handleMouseDownCapture}
      onClick={handleBackdropClick}
    >
      <div className="absolute inset-0 bg-bg-base/70 backdrop-blur-sm animate-fade-in" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        aria-label={ariaLabel}
        tabIndex={-1}
        onKeyDown={trapTab}
        // Stop mousedown propagation too — an in-panel click must not be
        // read as a backdrop click. The dismissal gesture is recognised in
        // the CAPTURE phase on the wrapper (above), which runs before this
        // handler and therefore still sees the header ×.
        onMouseDown={e => e.stopPropagation()}
        className={`relative bg-bg-overlay border border-border-default rounded-lg shadow-md animate-scale-in outline-none w-full ${maxWidth} ${className}`}
        onClick={e => e.stopPropagation()}
      >
        {confirmingDiscard && (
          <div
            role="alertdialog"
            aria-labelledby="modal-discard-title"
            data-testid="modal-discard-banner"
            // The banner's buttons are part of the dismissal attempt: a
            // click on "Discard" must not let the blur that precedes it
            // persist the draft the user is discarding (#2458).
            data-modal-dismiss="banner"
            className="m-4 mb-0 border border-status-warning/40 bg-status-warning/10 rounded-md px-4 py-3 text-status-warning"
          >
            <p id="modal-discard-title" className="text-base mb-2">
              {dirtyMessage ?? 'Discard unsaved changes?'}
            </p>
            <div className="flex gap-2 justify-end">
              <button
                ref={cancelButtonRef}
                type="button"
                onClick={handleCancelDiscard}
                data-testid="modal-discard-cancel"
                className="px-3 py-1 text-sm rounded-md bg-bg-card text-text-secondary hover:bg-border-subtle"
              >
                {cancelLabel}
              </button>
              <button
                type="button"
                onClick={handleConfirmDiscard}
                data-testid="modal-discard-confirm"
                className="px-3 py-1 text-sm rounded-md text-on-destructive bg-destructive/80 hover:bg-destructive active:bg-destructive-strong disabled:bg-bg-card-hover disabled:text-text-muted"
              >
                {discardLabel}
              </button>
            </div>
          </div>
        )}
        <ModalDismissalProvider isInFlight={isDismissalInFlight}>
          <ModalCloseContext.Provider value={requestClose}>
            {children}
          </ModalCloseContext.Provider>
        </ModalDismissalProvider>
      </div>
    </div>,
    document.body,
  );
}

/**
 * The standard close "×" for modal headers — labelled, hover state, red-shift on hover.
 *
 * Issue #748: used to be wrapped in `forwardRef` so `<ShortcutCheatsheet>`
 * could override the Modal's default focus target. Replaced by the
 * `<Modal defaultFocusRef>` prop, which lets any consumer target an
 * arbitrary focusable element. React 19 accepts `ref` as a regular prop on
 * function components natively, so no wrapper is needed — consumers that
 * still want a handle on the button can pass `<ModalCloseButton ref={...} />`
 * directly (e.g. the cheatsheet uses this to point the Modal at the close
 * button via `defaultFocusRef`).
 */
export function ModalCloseButton({
  onClose,
  label = 'Close',
  ref,
}: {
  onClose: () => void;
  label?: string;
  ref?: Ref<HTMLButtonElement>;
}) {
  // When rendered inside a <Modal>, route the click through the Modal's
  // dirty-aware close so the × honours the unsaved-changes guard (issue #808).
  // Outside a Modal, fall back to the caller's own onClose.
  const requestClose = useContext(ModalCloseContext);
  return (
    <button
      ref={ref}
      type="button"
      onClick={requestClose ?? onClose}
      aria-label={label}
      // Marks the header × as dismissal chrome so the Modal recognises the
      // dismissal gesture on `mousedown` — before the browser moves focus
      // and fires the field's `blur` (issue #2458).
      data-modal-dismiss="close"
      className="shrink-0 flex items-center justify-center w-7 h-7 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-card-hover transition-colors text-xl leading-none"
    >
      ×
    </button>
  );
}
