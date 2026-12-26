import { useState } from "react";
import {
  forgetDesktop,
  isAuthError,
  revokeThisDevice,
} from "../api";
import {
  TEXT_SCALE_MAX,
  TEXT_SCALE_MIN,
  TEXT_SCALE_STEP,
  setDisplayPreferences,
  type ThemePreference,
} from "../displayPreferences";
import {
  notificationPermission,
  requestNotificationPermission,
  setNotificationPreference,
  useNotificationPreference,
} from "../notifications";
import { AppBar } from "../ui";
import { useDisplayPreferences } from "../useDisplayPreferences";

type ActionConfirmation = "revoke" | "forget" | null;

function parseDesktopTarget(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export default function SettingsScreen({
  onBack,
  onDisconnected,
  onAuthFailed,
  navigateToDesktop = (url: string) => window.location.assign(url),
}: {
  onBack: () => void;
  onDisconnected: (notice: string) => void;
  onAuthFailed: () => void;
  navigateToDesktop?: (url: string) => void;
}) {
  const display = useDisplayPreferences();
  const notificationsEnabled = useNotificationPreference();
  const [permission, setPermission] = useState(notificationPermission);
  const [notificationError, setNotificationError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<ActionConfirmation>(null);
  const [switchInput, setSwitchInput] = useState("");
  const [switchError, setSwitchError] = useState<string | null>(null);
  const origin = window.location.origin;

  async function toggleNotifications(next: boolean) {
    setNotificationError(null);
    if (!next) {
      setNotificationPreference(false);
      return;
    }
    const result = await requestNotificationPermission();
    setPermission(result);
    if (result === "granted") {
      setNotificationPreference(true);
      return;
    }
    setNotificationPreference(false);
    if (result === "unsupported") {
      setNotificationError("This browser does not support notifications.");
    } else if (result === "denied") {
      setNotificationError("Notifications are blocked for this site. Allow them in your browser's site settings to turn them on.");
    } else {
      setNotificationError("Notification permission was not granted.");
    }
  }

  async function runConfirmed() {
    if (busy || !confirming) return;
    setBusy(true);
    setActionError(null);
    try {
      if (confirming === "revoke") {
        await revokeThisDevice();
        setConfirming(null);
        onDisconnected("This device was revoked. Scan a new invitation from the desktop to pair again.");
        return;
      }
      await forgetDesktop();
      setConfirming(null);
      onDisconnected("This browser forgot the desktop. Scan a new invitation from the desktop to pair again.");
    } catch (e) {
      if (isAuthError(e)) {
        onAuthFailed();
        return;
      }
      setActionError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function switchDesktop() {
    const target = parseDesktopTarget(switchInput);
    if (!target) {
      setSwitchError("Paste a desktop address or an invitation link beginning with http:// or https://.");
      return;
    }
    setSwitchError(null);
    navigateToDesktop(target);
  }

  return (
    <div className="screen" data-testid="settings-screen">
      <AppBar title="Settings" onBack={onBack} />
      <main className="mobile-page list-scroll settings-page">
        <section className="settings-section" aria-labelledby="settings-desktop-heading">
          <h2 id="settings-desktop-heading">Paired desktop</h2>
          <p className="settings-code" data-testid="settings-desktop-origin">{origin}</p>
          <p className="settings-note">
            This browser holds a device session for this desktop. Revoking it ends access for this browser only; forgetting it removes the local session without revoking the desktop record.
          </p>
          {actionError && <p role="alert" className="inline-error">{actionError}</p>}
          {confirming ? (
            <div className="settings-confirm" role="alertdialog" aria-label={confirming === "revoke" ? "Confirm revoke this device" : "Confirm forget this desktop"}>
              <p>
                {confirming === "revoke"
                  ? "Revoke this browser's access to the desktop? You will need a fresh invitation to reconnect."
                  : "Forget this desktop in this browser? The desktop's Authorized Devices entry stays until you revoke it there."}
              </p>
              <div className="settings-actions">
                <button className="btn-ghost" disabled={busy} onClick={() => setConfirming(null)}>
                  Cancel
                </button>
                <button className="btn-danger" disabled={busy} onClick={() => void runConfirmed()}>
                  {busy
                    ? confirming === "revoke" ? "Revoking…" : "Forgetting…"
                    : confirming === "revoke" ? "Revoke this device" : "Forget this desktop"}
                </button>
              </div>
            </div>
          ) : (
            <div className="settings-actions">
              <button
                className="btn-danger"
                disabled={busy}
                data-testid="settings-revoke"
                onClick={() => { setActionError(null); setConfirming("revoke"); }}
              >
                Revoke this device
              </button>
              <button
                className="btn-ghost"
                disabled={busy}
                data-testid="settings-forget"
                onClick={() => { setActionError(null); setConfirming("forget"); }}
              >
                Forget this desktop
              </button>
            </div>
          )}
          <div className="settings-row">
            <label htmlFor="settings-switch-desktop">Switch desktop</label>
            <input
              id="settings-switch-desktop"
              className="field"
              type="url"
              inputMode="url"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder="https://192.168.1.20:2992/#pair=…"
              value={switchInput}
              onChange={(e) => { setSwitchInput(e.target.value); setSwitchError(null); }}
            />
            <p className="settings-note">
              Open another desktop's address or invitation link. This desktop's pairing stays in this browser's site data.
            </p>
            {switchError && <p role="alert" className="inline-error">{switchError}</p>}
            <div className="settings-actions">
              <button
                className="btn-ghost"
                disabled={busy || !switchInput.trim()}
                data-testid="settings-switch-desktop"
                onClick={switchDesktop}
              >
                Switch desktop
              </button>
            </div>
          </div>
        </section>

        <section className="settings-section" aria-labelledby="settings-appearance-heading">
          <h2 id="settings-appearance-heading">Appearance</h2>
          <div className="settings-row">
            <label htmlFor="settings-appearance">Theme</label>
            <select
              id="settings-appearance"
              className="field"
              value={display.theme}
              onChange={(e) => setDisplayPreferences({ theme: e.target.value as ThemePreference })}
            >
              <option value="system">System</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
            <p className="settings-note">System follows your phone's light or dark appearance.</p>
          </div>
          <div className="settings-row">
            <div className="settings-switch-row">
              <label htmlFor="settings-text-size">Text size</label>
              <output htmlFor="settings-text-size" data-testid="settings-text-size-value" className="settings-value">
                {display.textScalePercent}%
              </output>
            </div>
            <input
              id="settings-text-size"
              className="settings-range"
              type="range"
              min={TEXT_SCALE_MIN}
              max={TEXT_SCALE_MAX}
              step={TEXT_SCALE_STEP}
              value={display.textScalePercent}
              onChange={(e) => setDisplayPreferences({ textScalePercent: Number(e.target.value) })}
            />
            <p className="settings-note">Enlarges interface text from {TEXT_SCALE_MIN}% to {TEXT_SCALE_MAX}%. Terminal output keeps its own size.</p>
          </div>
          <label className="settings-switch-row">
            <span>
              <span id="settings-reduced-motion">Reduce motion</span>
              <span className="settings-note">Stops pulses, sheet entrances and other interface animations.</span>
            </span>
            <input
              aria-labelledby="settings-reduced-motion"
              className="settings-switch"
              type="checkbox"
              role="switch"
              checked={display.reducedMotion}
              onChange={(e) => setDisplayPreferences({ reducedMotion: e.target.checked })}
            />
          </label>
        </section>

        <section className="settings-section" aria-labelledby="settings-notifications-heading">
          <h2 id="settings-notifications-heading">Notifications</h2>
          <label className="settings-switch-row">
            <span>
              <span id="settings-notifications">Agent needs you</span>
              <span className="settings-note">Show a browser notification when an agent asks for you while Buildmesh is open on this device.</span>
            </span>
            <input
              aria-labelledby="settings-notifications"
              className="settings-switch"
              type="checkbox"
              role="switch"
              checked={notificationsEnabled && permission === "granted"}
              disabled={permission === "unsupported" || permission === "denied"}
              onChange={(e) => void toggleNotifications(e.target.checked)}
            />
          </label>
          {permission === "denied" && (
            <p className="settings-note">Notifications are blocked for this site. Allow them in your browser's site settings, then reload.</p>
          )}
          {permission === "unsupported" && (
            <p className="settings-note">This browser does not support notifications.</p>
          )}
          {notificationError && <p role="alert" className="inline-error">{notificationError}</p>}
        </section>
      </main>
    </div>
  );
}
