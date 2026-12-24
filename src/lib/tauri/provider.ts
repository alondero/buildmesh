//! Provider / harness IPC facet (issue #1656).
//!
//! The first facet of the `tauri/` directory split. Owns every typed
//! wrapper around the harness + provider + pairing + usage Tauri commands.
//! Routes through the `_invoke` chokepoint (ADR-0010) defined in
//! `./_invoke.ts` — *not* through raw `@tauri-apps/api/core`, which is
//! the seam-test enforcement point.
//!
//! ## What lives here
//!
//! - **Harness defaults** — `setHarnessDefault`, `clearHarnessDefault`,
//!   `setHarnessOrder`, `setProxiedProviderOrder` (each pair-write busts
//!   the `providerListPromise` cache so a stale menu never lingers).
//! - **Provider catalogue** — `listProviders` (module-scope promise cache
//!   via `providerCache.ts`), `getDefaultProvider` (per-mesh promise
//!   cache).
//! - **Provider accounts** — `getProviderAccounts`,
//!   `getKeyedFirstClassCatalog`, `upsertProviderAccount`,
//!   `removeProviderAccount`.
//! - **Proxied provider pairings** — `getProviderPairings`,
//!   `getPairingVerifications`, `verifyProviderPairing`,
//!   `getPairingDefaults`, `compatibleProvidersForHarness`,
//!   `compatibleProvidersByHarness` (issue #1935 — the one-call form the
//!   Settings Harnesses pane uses), `attachProxiedProvider`,
//!   `updateProviderPairing`, `removeProviderPairing`.
//! - **Usage meters** — `getProviderMeters`, `getMuseSessionTelemetry`
//!   + the `MUSE_SESSION_TELEMETRY_EVENT` constant.
//! - **Resolved harness view** (issue #1656) — `getResolvedHarnessView`
//!   returns the per-harness cascade (per-layer breakdown +
//!   capability-masked resolved value) so the UI reads the cascade
//!   rather than re-implementing it client-side.
//!
//! ## Why this is the first facet
//!
//! `provider.ts` is the natural home for the new `getResolvedHarnessView`
//! IPC command (issue #1656 Phase 1) and owns every read+write to the
//! `AppPreferences.harness_defaults` data.
//! The cache-bust discipline (`finally { setProviderListPromise(null); }`)
//! is co-located with the wrapper that triggers it — moving the
//! wrappers here keeps the discipline intact.
//!
//! ## Co-location invariant
//!
//! Every `finally { setProviderListPromise(null) }` block in this file
//! is co-located with the wrapper that triggers it. Future cache-busting
//! wrappers MUST stay in this file (or a sibling facet) — moving one
//! to the root `tauri.ts` would re-introduce the split-discipline risk
//! the facet refactor was meant to eliminate.

import {
  deleteDefaultProviderPromise,
  deleteDefaultReviewerProviderPromise,
  getDefaultProviderPromise,
  getDefaultReviewerProviderPromise,
  getProviderListPromise,
  resetProviderCachesForTests,
  setDefaultProviderPromise,
  setDefaultReviewerProviderPromise,
  setProviderListPromise,
} from '../providerCache';
import { _invoke } from './_invoke';
// Wire types consumed by the wrappers below. `import type` so the
// ts-rs-generated bindings are erased at compile time — every entry
// here is purely a compile-time type. The runtime payload objects are
// produced by `_invoke<T>(...)` via the bridge.
import type { ProviderInfo } from '../../types/generated/ProviderInfo';
import type { HarnessConfigValue } from '../../types/generated/HarnessConfigValue';
import type { ProviderAccount } from '../../types/generated/ProviderAccount';
import type { EnvType } from '../../types/generated/EnvType';
import type { PairingVerification } from '../../types/generated/PairingVerification';
import type { ProviderPairing } from '../../types/generated/ProviderPairing';
import type { ModelTiers } from '../../types/generated/ModelTiers';
import type { ProviderMeters } from '../../types/generated/ProviderMeters';
import type { ObservedMuseSessionTelemetry } from '../../types/generated/ObservedMuseSessionTelemetry';
import type { ResolvedHarnessView } from '../../types/generated/ResolvedHarnessView';
import type { ResolvedCascadeView } from '../../types/generated/ResolvedCascadeView';
import type { ResolvedCascadeLayer } from '../../types/generated/ResolvedCascadeLayer';
import type { CapabilityMaskForResolver } from '../../types/generated/CapabilityMaskForResolver';
import type { BillingMode } from '../../types/generated/BillingMode';
import type { ApiSurface } from '../../types/generated/ApiSurface';
import type { UsageWindow } from '../../types/generated/UsageWindow';
import type { UsageAmount } from '../../types/generated/UsageAmount';
import type { UsageSample } from '../../types/generated/UsageSample';
import type { PeakSchedule } from '../../types/generated/PeakSchedule';
import type { UsageMeter } from '../../types/generated/UsageMeter';
import type { ProviderUsage } from '../../types/generated/ProviderUsage';
import type { BillingBalance } from '../../types/generated/BillingBalance';
import type { SpawnConfiguration } from '../../types/generated/SpawnConfiguration';

// Re-export so consumers of `lib/tauri` (the facade) can keep importing
// types from the same place they used to. `export type` is the right
// shape here because the underlying imports are `import type` — TypeScript
// preserves `export type` re-exports through the facade's `export *`.
// The list below mirrors the import list above; add names to BOTH lists
// when extending the facet's wire-type surface.
export type {
  ProviderInfo,
  HarnessConfigValue,
  ProviderAccount,
  BillingMode,
  ModelTiers,
  ApiSurface,
  EnvType,
  ProviderPairing,
  PairingVerification,
  UsageWindow,
  UsageAmount, UsageSample,
  PeakSchedule,
  UsageMeter,
  ProviderUsage,
  BillingBalance,
  ProviderMeters,
  ObservedMuseSessionTelemetry,
  ResolvedCascadeView,
  ResolvedCascadeLayer,
  CapabilityMaskForResolver,
  ResolvedHarnessView,
};

/**
 * Test-only: clear the module-level provider caches between cases. Exported
 * with a leading-underscore name so accidental production use is loud.
 * Re-exported by the `tauri.ts` facade so existing test imports
 * (`import { __resetProviderCachesForTests } from '../../src/lib/tauri'`)
 * continue to work post-facet split.
 */
export function __resetProviderCachesForTests(): void {
  resetProviderCachesForTests();
}

/**
 * Cross-surface invalidation event. Emitted by
 * `commands::preferences::{upsert,remove}_provider_account` (and siblings)
 * after a successful save, and re-emitted frontend-side after
 * default-provider writes (`updateMeshColumn` / `setAppDefaultProvider`).
 *
 * The constant is declared by the module that OWNS the stream —
 * `lib/streams/providerListStream` (issue #2531) — so the emitters
 * (`lib/tauri/mesh.ts`, `lib/tauri/preferences.ts`) and the single
 * subscriber import the same symbol from the same place. It is
 * re-exported here for the callers that still import it from this
 * facet.
 */
export { PROVIDER_LIST_CHANGED_EVENT } from '../streams/providerListStream';

// ----- Provider catalogue ------------------------------------------------

/** Per-mesh provider lookup. Cached by mesh id (issue #405). */
export const getDefaultProvider = (meshId: number): Promise<string> => {
  const existing = getDefaultProviderPromise(meshId);
  if (existing) return existing;
  const next = _invoke<string>('get_default_provider', { meshId })
    .catch((e) => {
      deleteDefaultProviderPromise(meshId);
      throw e;
    }) as Promise<string>;
  setDefaultProviderPromise(meshId, next);
  return next;
};

export const getDefaultReviewerProvider = (meshId: number): Promise<string> => {
  const existing = getDefaultReviewerProviderPromise(meshId);
  if (existing) return existing;
  const next = _invoke<string>('get_default_reviewer_provider', { meshId })
    .catch((e) => {
      deleteDefaultReviewerProviderPromise(meshId);
      throw e;
    }) as Promise<string>;
  setDefaultReviewerProviderPromise(meshId, next);
  return next;
};

/** Global provider list. Cached module-scope promise (issue #405). */
export const listRoutingOptions = (): Promise<ProviderInfo[]> => _invoke('list_routing_options');

export const listProviders = (): Promise<
  ProviderInfo[]
> => {
  const existing = getProviderListPromise();
  if (existing) return existing;
  const next = _invoke<ProviderInfo[]>(
    'list_providers',
  ).catch((e) => {
    setProviderListPromise(null);
    throw e;
  }) as Promise<
    ProviderInfo[]
  >;
  setProviderListPromise(next);
  return next;
};

// ----- Harness defaults --------------------------------------------------

export const setHarnessDefault = (
  profileId: string,
  value: HarnessConfigValue,
) =>
  _invoke<void>('set_harness_default', {
    profileId,
    value,
  });

export const clearHarnessDefault = (profileId: string) =>
  _invoke<void>('clear_harness_default', { profileId });

/** Reorder the spawn-menu harness rows. Busts the provider-list cache. */
export const setHarnessOrder = async (order: string[]): Promise<void> => {
  try {
    await _invoke<void>('set_harness_order', { order });
  } finally {
    setProviderListPromise(null);
  }
};

/** Reorder the proxied-provider list under one harness. Busts cache. */
export const setProxiedProviderOrder = async (
  harnessId: string,
  providerIds: string[],
): Promise<void> => {
  try {
    await _invoke<void>('set_proxied_provider_order', { harnessId, providerIds });
  } finally {
    setProviderListPromise(null);
  }
};

export const setProviderAccountOrder = async (order: string[]): Promise<void> => {
  try {
    await _invoke<void>('set_provider_account_order', { order });
  } finally {
    setProviderListPromise(null);
  }
};

// ----- Provider accounts -------------------------------------------------

export const getProviderAccounts = () =>
  _invoke<ProviderAccount[]>(
    'get_provider_accounts',
  );

export const getKeyedFirstClassCatalog = () =>
  _invoke<ProviderAccount[]>(
    'get_keyed_first_class_catalog',
  );

/**
 * Ids of provider accounts whose API key is persisted in `preferences.json`
 * rather than in the OS credential store, because the credential store could
 * not be used (issue #2154). Empty is the healthy state — every key is in the
 * credential store, and Settings shows no notice.
 *
 * Rejection means "unknown", not "fine": Settings renders nothing rather than
 * claiming a key is safe when the probe could not answer. See
 * `useSettingsResources`'s accounts loader.
 */
export const getProviderAccountsWithPreferencesKeys = () =>
  _invoke<string[]>(
    'get_provider_accounts_with_preferences_keys',
  );

/** Upsert a provider account. Busts the provider-list cache. */
export const upsertProviderAccount = async (
  account: ProviderAccount,
): Promise<void> => {
  try {
    await _invoke<void>('upsert_provider_account', { account });
  } finally {
    setProviderListPromise(null);
  }
};

/** Save a custom credential, route and launch configuration in one transaction. */
export const createCustomProvider = async (
  name: string,
  apiKey: string,
  surface: ProviderPairing['surface'],
  baseUrl: string,
  model: string,
): Promise<SpawnConfiguration> => {
  try {
    return await _invoke<SpawnConfiguration>('create_custom_provider', {
      name, apiKey, surface, baseUrl, model,
    });
  } finally {
    setProviderListPromise(null);
  }
};

/** Remove a provider account by id. Busts the provider-list cache. */
export const removeProviderAccount = async (id: string): Promise<void> => {
  try {
    await _invoke<void>('remove_provider_account', { id });
  } finally {
    setProviderListPromise(null);
  }
};

// ----- Proxied provider pairings ----------------------------------------

export const getProviderPairings = () =>
  _invoke<ProviderPairing[]>(
    'get_provider_pairings',
  );

export const getPairingVerifications = (
  envType: EnvType = 'windows',
) =>
  _invoke<
    PairingVerification[]
  >('get_pairing_verifications', { envType });

export const verifyProviderPairing = (
  harnessId: string,
  providerId: string,
  envType: EnvType,
) =>
  _invoke<
    PairingVerification
  >('verify_provider_pairing', { harnessId, providerId, envType });

export const getPairingDefaults = (harnessId: string, providerId: string) =>
  _invoke<
    ProviderPairing
  >('get_pairing_defaults', { harnessId, providerId });

export const compatibleProvidersForHarness = (harnessId: string) =>
  _invoke<
    ProviderAccount[]
  >('compatible_providers_for_harness', { harnessId });

/** The whole attach-picker map — `harnessId → compatible accounts` — in one
 *  call (issue #1935). Replaces the per-harness `compatibleProvidersForHarness`
 *  fan-out, which cost N round trips and made the Settings Harnesses pane's
 *  pairings load wait on the Spawn Menu load it derived its harness ids from.
 *  The key is a harness id; a harness that speaks no proxy surface is present
 *  with an empty list, so `map[id] ?? []` is the whole contract. */
export const compatibleProvidersByHarness = () =>
  _invoke<
    Record<string, ProviderAccount[]>
  >('compatible_providers_by_harness');

/** Attach a proxied provider under a harness. Busts the provider-list cache. */
export const attachProxiedProvider = async (
  harnessId: string,
  providerId: string,
  apiKey: string | null,
  baseUrl: string | null,
  modelTiers: ModelTiers | null,
): Promise<void> => {
  try {
    await _invoke<void>('attach_proxied_provider', {
      harnessId,
      providerId,
      apiKey,
      baseUrl,
      modelTiers,
    });
  } finally {
    setProviderListPromise(null);
  }
};

/** Update an existing proxied-provider pairing. Busts the cache. */
export const updateProviderPairing = async (
  harnessId: string,
  providerId: string,
  baseUrl: string | null,
  modelTiers: ModelTiers | null,
): Promise<void> => {
  try {
    await _invoke<void>('update_provider_pairing', {
      harnessId,
      providerId,
      baseUrl,
      modelTiers,
    });
  } finally {
    setProviderListPromise(null);
  }
};

/** Detach a proxied-provider pairing. Busts the cache. */
export const removeProviderPairing = async (
  harnessId: string,
  providerId: string,
): Promise<void> => {
  try {
    await _invoke<void>('remove_provider_pairing', { harnessId, providerId });
  } finally {
    setProviderListPromise(null);
  }
};

// ----- Usage meters -----------------------------------------------------

export const getProviderMeters = (forceRefresh: boolean) =>
  _invoke<ProviderMeters[]>(
    'get_provider_meters',
    { forceRefresh },
  );

/** Telemetry event name (mirror of the Rust `MUSE_SESSION_TELEMETRY_EVENT`). */
export const MUSE_SESSION_TELEMETRY_EVENT = 'muse-session-telemetry';

export const getMuseSessionTelemetry = (nodeId: number) =>
  _invoke<
    ObservedMuseSessionTelemetry
  >('get_muse_session_telemetry', { nodeId });

// ----- Resolved harness view (issue #1656) ------------------------------

/**
 * Compute the per-harness cascade for one harness id (issue #1656).
 *
 * Returns the full breakdown (each layer's value + the capability-masked
 * resolved value for both `model` and `effort`) so the Settings modal +
 * spawn menu display the same cascade the spawn path enforces. The
 * backend command routes through the same
 * `preferences::resolver::cascade` helper the spawn path uses — the
 * cascade order lives in exactly one place.
 */
export const getResolvedHarnessView = (
  harnessId: string,
  meshId?: number | null,
) =>
  _invoke<
    ResolvedHarnessView
  >('get_resolved_harness_view', { harnessId, meshId });

export const listSpawnConfigurations = () => _invoke<SpawnConfiguration[]>('list_spawn_configurations');
export const getLaunchTargets = () => _invoke<import('../../types/generated/LaunchTarget').LaunchTarget[]>('get_launch_targets');
export const getHarnessModelCatalog = (harnessId: string, loginId?: string) =>
  _invoke<import('../../types/generated/HarnessModelCatalog').HarnessModelCatalog>('get_harness_model_catalog', { harnessId, loginId });
export const verifyLaunchConfiguration = (value: SpawnConfiguration, route?: ProviderPairing) =>
  _invoke<PairingVerification>('verify_launch_configuration', { value, route });
export const saveSpawnConfiguration = async (value: SpawnConfiguration, route?: ProviderPairing): Promise<SpawnConfiguration> => {
  try {
    return await _invoke<SpawnConfiguration>('save_spawn_configuration', { value, route });
  } finally {
    setProviderListPromise(null);
  }
};
export const deleteSpawnConfiguration = async (id: string): Promise<void> => {
  try {
    await _invoke<void>('delete_spawn_configuration', { id });
  } finally {
    setProviderListPromise(null);
  }
};
/** Reorder saved Launch Configurations within one harness. Busts cache. */
export const reorderSpawnConfigurations = async (
  harnessId: string,
  configurationIds: string[],
): Promise<void> => {
  try {
    await _invoke<void>('reorder_spawn_configurations', { harnessId, configurationIds });
  } finally {
    setProviderListPromise(null);
  }
};

import type { HarnessLogin } from '../../types/generated/HarnessLogin';
import type { HarnessLoginRef } from '../../types/generated/HarnessLoginRef';
import type { HarnessLoginStatus } from '../../types/generated/HarnessLoginStatus';
import type { SignInState } from '../../types/generated/HarnessLoginSignIn';
import type { MeterLogin } from '../../types/generated/MeterLogin';

export type { HarnessLogin, HarnessLoginRef, HarnessLoginStatus, SignInState, MeterLogin };

export const listHarnessLogins = () => _invoke<HarnessLoginStatus[]>('list_harness_logins');
export const addHarnessLogin = (harnessId: string, label: string) =>
  _invoke<HarnessLogin>('add_harness_login', { harnessId, label });
export const renameHarnessLogin = (id: string, label: string) =>
  _invoke<HarnessLogin>('rename_harness_login', { id, label });
export const removeHarnessLogin = async (id: string): Promise<void> => {
  try {
    await _invoke<void>('remove_harness_login', { id });
  } finally {
    // Removal unpins Launch Configurations, which the provider list carries.
    setProviderListPromise(null);
  }
};
export const startHarnessLoginSignIn = (harnessId: string, id: string) =>
  _invoke<SignInState>('start_harness_login_sign_in', { harnessId, id });
export const cancelHarnessLoginSignIn = (harnessId: string, id: string) =>
  _invoke<void>('cancel_harness_login_sign_in', { harnessId, id });

import type { OpenCodeWorkspace } from '../../types/generated/OpenCodeWorkspace';
import type { OpenCodeDeviceFlowStart } from '../../types/generated/OpenCodeDeviceFlowStart';
import type { OpenCodeDeviceCodeStatus } from '../../types/generated/OpenCodeDeviceCodeStatus';
import type { OpenCodeTokenResponse } from '../../types/generated/OpenCodeTokenResponse';
import type { OpenCodeConsoleStatus } from '../../types/generated/OpenCodeConsoleStatus';

export const setMinimaxApiKey = (key: string | null) =>
  _invoke('set_minimax_api_key', { key });

export type {
  OpenCodeWorkspace,
  OpenCodeDeviceFlowStart,
  OpenCodeDeviceCodeStatus,
  OpenCodeTokenResponse,
  OpenCodeConsoleStatus,
};

export const startOpencodeDeviceFlowConsole = () =>
  _invoke<OpenCodeDeviceFlowStart>('start_device_flow_console');

export const pollOpencodeDeviceToken = (
  deviceCode: string,
  currentIntervalSecs: number,
  // Renamed from `expiresInSecs` for issue #1010: this is the ORIGINAL
  // window length captured at dance-start, NOT a per-tick countdown.
  // The Rust gate `now_ms - started_at_ms >= original_expires_in_secs*1000`
  // must stay monotonic across the full window.
  originalExpiresInSecs: number,
  startedAtMs: number,
) =>
  _invoke<OpenCodeDeviceCodeStatus>('poll_opencode_device_token', {
    deviceCode,
    currentIntervalSecs,
    originalExpiresInSecs,
    startedAtMs,
  });

export const listOpencodeWorkspaces = (accessToken?: string) =>
  _invoke<OpenCodeWorkspace[]>('list_opencode_workspaces', { accessToken });

export const persistOpencodeTokens = (
  token: OpenCodeTokenResponse,
  workspaceId?: string,
  serverId?: string,
) =>
  _invoke<void>('persist_opencode_tokens', {
    token,
    workspaceId,
    serverId,
  });

export const revokeOpencodeConsole = () =>
  _invoke<void>('revoke_opencode_console');

// Read-only session state for the Settings → OpenCode Console card.
// Returns `signed_in: true` plus the workspace picker list, the
// active workspace id, the access-token expiry epoch (in ms), and a
// `session_expired` flag when the credential's `expires_at` is in
// the past. Consumed by `OpenCodeAccountCard` on mount to render
// `signedIn` without re-running the dance. See
// `services::opencode_oauth::OpenCodeConsoleStatus` for the Rust
// side; ts-rs export lives at `src/types/generated/OpenCodeConsoleStatus.ts`.
// Re-exported at the top of the OpenCode block alongside the other
// `OpenCode*` types so the type is in scope for `_invoke<OpenCodeConsoleStatus>(…)`.
export const getOpencodeConsoleStatus = () =>
  _invoke<OpenCodeConsoleStatus>('get_opencode_console_status');

// Persist a workspace switch without rotating the bearer. The Rust
// side re-writes the credential blob with a new `workspace_id` and
// keeps `access_token` / `refresh_token` / `expires_at` / `server_id`
// verbatim. On success, `opencode-console-changed` is emitted so the
// Usage tab re-fetches the live probe with `force=true`. The dropdown
// in `OpenCodeAccountCard` is the only caller today.
export const setOpencodeConsoleWorkspace = (workspaceId: string) =>
  _invoke<void>('set_opencode_console_workspace', { workspaceId });
