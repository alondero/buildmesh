//! Account list — effective-account resolution, key lookups, mutators.

use super::super::model::{AppPreferences, ProviderAccount};
use super::super::store::PreferencesStore;
use super::catalog::{
    default_provider_accounts, is_claude_compatible_id, keyed_first_class_template,
};

/// The effective account list: code-defined defaults with the user's stored
/// `provider_accounts` merged over them by `id` (user wins / new ids append).
/// Mirrors [`super::harness::harness_profiles`] so a built-in can never be
/// removed by an empty or partial `preferences.json`.
///
/// An accessor over [`super::snapshot::snapshot_or_default`]: the read and the
/// load-failure policy happen once, in the snapshot loader (issue #2532).
pub fn provider_accounts() -> Vec<ProviderAccount> {
    super::snapshot::snapshot_or_default().accounts
}

/// [`provider_accounts`] against an explicit store.
///
/// The caller owns the store, so the list comes from *that* store's read
/// rather than from the ambient one.
pub fn provider_accounts_from(
    store: &super::super::store::PreferencesStore,
) -> Vec<ProviderAccount> {
    super::snapshot::snapshot_or_default_from(store).accounts
}

/// The effective account list for an already-loaded preferences value: the
/// code-defined defaults with the user's stored `provider_accounts` merged over
/// them by `id`.
///
/// Issue #2411: migrate the **stored** list before it is merged with the
/// code-defined defaults, and persist only that migrated stored list. A PR
/// #1044 `kimi-via-claude` companion row is folded into the first-class
/// `kimi` row and dropped, so the stale row stops haunting subsequent
/// reads — but built-in defaults do not reach the write path, because a load
/// must not turn code-defined rows into stored accounts the user did not
/// choose. Subsequent reads see no companion, so `changed` is false and the
/// save is skipped.
///
/// The stored list is left in place on `prefs` (migrated when it changed), so
/// a caller that reconciles the same preferences value — the Spawn Menu
/// derivation — still sees the user's stored accounts.
///
/// The migration writes through `store`, so a snapshot taken from an explicit
/// store persists its migration to *that* store rather than to the ambient
/// one.
pub(super) fn effective_provider_accounts(
    store: &PreferencesStore,
    prefs: &mut AppPreferences,
) -> Vec<ProviderAccount> {
    let legacy_minimax_key = prefs
        .minimax_api_key
        .as_deref()
        .filter(|key| !key.is_empty())
        .map(str::to_string);
    let (migrated_stored, changed) = migrate_kimi_companion(prefs.provider_accounts.clone());
    if changed {
        prefs.provider_accounts = migrated_stored.clone();
        if let Err(e) = store.update(|current| {
            current.provider_accounts =
                migrate_kimi_companion(std::mem::take(&mut current.provider_accounts)).0;
        }) {
            tracing::warn!(
                "preferences::provider_accounts migration save failed: {}",
                e
            );
        }
    }
    let mut merged = merge_provider_accounts(default_provider_accounts(), migrated_stored);
    // Fold the deprecated MiniMax field into the effective in-memory account
    // snapshot without persisting it as a second account-level copy. Usage
    // polling can now resolve every keyed provider from this one snapshot.
    if let Some(legacy_key) = legacy_minimax_key {
        if let Some(minimax) = merged.iter_mut().find(|account| account.id == "minimax") {
            if minimax.api_key.as_deref().is_none_or(str::is_empty) {
                minimax.api_key = Some(legacy_key);
            }
        }
    }
    let order = prefs.provider_account_order.clone();
    order_provider_accounts(merged, &order)
}

/// Provider-account ids whose API key is persisted in `preferences.json`
/// instead of the OS credential store (issue #2154).
///
/// The read path deliberately cannot answer this — once [`storage::load`]
/// has hydrated a key it looks the same whichever side it came from — so this
/// reads the files themselves. Empty means every key is in the credential
/// store, which is the state that must show no notice.
pub fn provider_accounts_with_keys_in_preferences() -> Vec<String> {
    super::super::store::ambient_store()
        .map(|store| store.provider_accounts_with_keys_in_preferences())
        .unwrap_or_default()
}

/// Migrate any stored `kimi-via-claude` companion (left over from PR #1044)
/// into the first-class `kimi` row and drop the companion. **Key only**
/// (ADR-0025 — endpoint fields live on pairings; JSON migration handles
/// legacy endpoint → pairing before this runs). Returns the migrated list
/// plus a `changed` flag so the caller can persist the result when the
/// migration actually moved state. Pure — no disk side effects.
///
/// Takes the **stored** list, never the merged effective list (issue #2411):
/// the result is what the caller hands to `save`, so code-defined defaults
/// must not be on this path.
fn migrate_kimi_companion(mut accounts: Vec<ProviderAccount>) -> (Vec<ProviderAccount>, bool) {
    let Some(companion_idx) = accounts.iter().position(|a| a.id == "kimi-via-claude") else {
        return (accounts, false);
    };
    let companion = accounts[companion_idx].clone();
    if let Some(kimi) = accounts.iter_mut().find(|a| a.id == "kimi") {
        if kimi.api_key.as_ref().is_none_or(|v| v.is_empty()) {
            kimi.api_key = companion.api_key.clone();
        }
    } else if let Some(mut kimi) = keyed_first_class_template("kimi") {
        kimi.api_key = companion.api_key.clone();
        if !companion.enabled {
            kimi.enabled = false;
        }
        accounts.push(kimi);
    }
    accounts.remove(companion_idx);
    (accounts, true)
}

/// Pure merge — defaults first, then each stored account overrides by `id` or
/// appends. Split out from [`provider_accounts`] so it's unit-testable without disk.
///
/// `claude_compatible` is **re-derived from the id** on every account afterwards,
/// so it's always correct regardless of what was stored (an older
/// `preferences.json` predating the field, or a stale value sent from the UI).
fn merge_provider_accounts(
    mut accounts: Vec<ProviderAccount>,
    stored: Vec<ProviderAccount>,
) -> Vec<ProviderAccount> {
    for account in stored {
        if let Some(existing) = accounts.iter_mut().find(|a| a.id == account.id) {
            *existing = account;
        } else {
            accounts.push(account);
        }
    }
    for account in accounts.iter_mut() {
        account.claude_compatible = is_claude_compatible_id(&account.id);
    }
    accounts
}

fn order_provider_accounts(
    mut accounts: Vec<ProviderAccount>,
    order: &[String],
) -> Vec<ProviderAccount> {
    if order.is_empty() {
        return accounts;
    }
    accounts.sort_by_key(|account| {
        order
            .iter()
            .position(|id| *id == account.id)
            .unwrap_or(usize::MAX - 1)
    });
    accounts
}

/// Resolve the effective MiniMax API key: the minimax account's `api_key`, then
/// the legacy flat `minimax_api_key` field (read-through so a key stored before
/// #537 isn't lost). Empty strings are treated as absent. A single `load()` feeds
/// both layers so the result is a consistent snapshot even under a concurrent save.
pub fn minimax_api_key_resolved() -> Option<String> {
    match super::super::store::ambient_store() {
        Ok(store) => minimax_api_key_resolved_from(&store),
        Err(_) => None,
    }
}

/// [`minimax_api_key_resolved`] against an explicit store.
///
/// The caller owns the store, so the key comes from *that* store's read
/// rather than from the ambient one.
pub fn minimax_api_key_resolved_from(
    store: &super::super::store::PreferencesStore,
) -> Option<String> {
    let non_empty = |s: Option<String>| s.filter(|v| !v.is_empty());
    let prefs = match store.load() {
        Ok(prefs) => prefs,
        Err(_) => return None,
    };
    let from_account =
        merge_provider_accounts(default_provider_accounts(), prefs.provider_accounts.clone())
            .into_iter()
            .find(|a| a.id == "minimax")
            .and_then(|a| a.api_key);
    non_empty(from_account).or_else(|| non_empty(prefs.minimax_api_key))
}

/// Upsert a provider account into `prefs` (by `id`). Pure: mutates the passed
/// `prefs` so the command layer stays a thin load→mutate→save.
///
/// No longer materializes a paired [`super::super::model::HarnessProfile`]: the spawn menu is now
/// *derived* from the accounts list (see `agent::provider_menu::compose_provider_menu`),
/// so an enabled, keyed, Claude-compatible account — built-in MiniMax or a
/// custom endpoint alike — appears automatically, and clearing its key or
/// disabling it removes it with no second list to keep in sync (issue #568).
pub fn upsert_provider_account(prefs: &mut AppPreferences, account: ProviderAccount) {
    if let Some(existing) = prefs
        .provider_accounts
        .iter_mut()
        .find(|a| a.id == account.id)
    {
        *existing = account;
    } else {
        prefs.provider_accounts.push(account);
    }
}

/// Remove a stored provider account by `id`. Built-in defaults can't truly be
/// deleted — removing a built-in's stored override just reverts it to the code
/// default (which carries no key, so it drops out of the derived spawn menu).
pub fn remove_provider_account(prefs: &mut AppPreferences, id: &str) {
    prefs.provider_accounts.retain(|a| a.id != id);
}

/// Set a provider account's **global** API key only if it currently has none
/// (the "set-if-absent from the attach flow" rule, ADR-0016 §4 / issue #576).
/// Returns whether a key was written. The canonical key editor stays on the
/// Providers page; this lets the harness-config attach flow seed a key for a
/// provider the user hasn't configured yet without ever *overwriting* one.
///
/// Looks up the effective account (defaults + stored). For a keyed first-class
/// id not yet materialised, seeds from [`super::catalog::keyed_first_class_catalog`].
pub fn set_account_key_if_absent(prefs: &mut AppPreferences, provider_id: &str, key: &str) -> bool {
    if key.is_empty() {
        return false;
    }
    let effective =
        merge_provider_accounts(default_provider_accounts(), prefs.provider_accounts.clone());
    let Some(account) = effective
        .into_iter()
        .find(|a| a.id == provider_id)
        .or_else(|| keyed_first_class_template(provider_id))
    else {
        return false;
    };
    if account.api_key.as_deref().is_some_and(|k| !k.is_empty()) {
        return false; // already keyed — never overwrite
    }
    upsert_provider_account(
        prefs,
        ProviderAccount {
            api_key: Some(key.to_string()),
            ..account
        },
    );
    true
}

pub fn set_provider_account_order(order: Vec<String>) -> Result<(), String> {
    set_provider_account_order_in(&super::super::store::ambient_store()?, order)
}

pub fn set_provider_account_order_in(
    store: &super::super::store::PreferencesStore,
    order: Vec<String>,
) -> Result<(), String> {
    store
        .update(|prefs| store_provider_account_order(prefs, order))
        .map(drop)
}

fn store_provider_account_order(prefs: &mut AppPreferences, order: Vec<String>) {
    let (migrated_stored, _) = migrate_kimi_companion(prefs.provider_accounts.clone());
    let known: std::collections::HashSet<String> =
        merge_provider_accounts(default_provider_accounts(), migrated_stored)
            .into_iter()
            .map(|account| account.id)
            .collect();
    let incoming =
        super::harness::dedupe_keeping_first(order.into_iter().filter(|id| known.contains(id)));
    prefs.provider_account_order =
        merge_provider_account_order(&prefs.provider_account_order, incoming);
}

fn merge_provider_account_order(stored: &[String], incoming: Vec<String>) -> Vec<String> {
    let is_dormant = |id: &String| !incoming.iter().any(|x| x == id);
    let mut slots: Vec<Option<String>> = stored
        .iter()
        .map(|id| is_dormant(id).then(|| id.clone()))
        .collect();
    let mut gaps = slots
        .iter()
        .enumerate()
        .filter(|(_, slot)| slot.is_none())
        .map(|(i, _)| i)
        .collect::<Vec<_>>()
        .into_iter();
    for id in incoming {
        match gaps.next() {
            Some(i) => slots[i] = Some(id),
            None => slots.push(Some(id)),
        }
    }
    slots.into_iter().flatten().collect()
}

#[cfg(test)]
#[path = "accounts_tests.rs"]
mod tests;
