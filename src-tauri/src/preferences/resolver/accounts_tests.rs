//! Tests for the resolver::accounts submodule — effective-account resolution,
//! API key lookups, mutators (upsert/remove), set_account_key_if_absent.

use super::super::super::model::ProviderAccount;
use super::super::effective_pairings;
use crate::preferences::tests::with_store;
use crate::preferences::{ApiSurface, AppPreferences, ModelTiers, ProviderPairing};

#[test]
fn effective_pairings_returns_only_stored_proxiable() {
    let accounts = vec![ProviderAccount {
        id: "minimax".to_string(),
        name: "MiniMax".to_string(),
        enabled: true,
        billing_mode: crate::preferences::BillingMode::PayAsYouGo,
        claude_compatible: true,
        api_key: Some("sk".to_string()),
    }];
    let stored = vec![ProviderPairing {
        harness_id: "claude".to_string(),
        provider_id: "minimax".to_string(),
        surface: ApiSurface::Anthropic,
        base_url: Some("https://api.minimax.io/anthropic".to_string()),
        model_tiers: ModelTiers::default(),
    }];
    let eff = effective_pairings(&accounts, &stored);
    assert_eq!(eff.len(), 1);
    assert_eq!(eff[0].provider_id, "minimax");
}

#[test]
fn effective_pairings_skips_unkeyed_disabled_or_self_auth_accounts() {
    let accounts = vec![
        ProviderAccount {
            // keyed + enabled + claude_compatible → proxiable
            id: "minimax".to_string(),
            name: "MiniMax".to_string(),
            enabled: true,
            billing_mode: crate::preferences::BillingMode::PayAsYouGo,
            claude_compatible: true,
            api_key: Some("sk".to_string()),
        },
        ProviderAccount {
            // disabled → not proxiable
            id: "kimi".to_string(),
            name: "Kimi".to_string(),
            enabled: false,
            billing_mode: crate::preferences::BillingMode::PayAsYouGo,
            claude_compatible: true,
            api_key: Some("sk".to_string()),
        },
        ProviderAccount {
            // keyed but not claude_compatible (self-auth built-in) → not proxiable
            id: "anthropic".to_string(),
            name: "Anthropic".to_string(),
            enabled: true,
            billing_mode: crate::preferences::BillingMode::Plan,
            claude_compatible: false,
            api_key: Some("sk".to_string()),
        },
        ProviderAccount {
            // claude_compatible + enabled but no key → not proxiable
            id: "openrouter".to_string(),
            name: "OpenRouter".to_string(),
            enabled: true,
            billing_mode: crate::preferences::BillingMode::PayAsYouGo,
            claude_compatible: true,
            api_key: None,
        },
    ];
    let stored = vec![
        ProviderPairing {
            harness_id: "claude".to_string(),
            provider_id: "minimax".to_string(),
            surface: ApiSurface::Anthropic,
            base_url: Some("https://api.minimax.io/anthropic".to_string()),
            model_tiers: ModelTiers::default(),
        },
        ProviderPairing {
            harness_id: "claude".to_string(),
            provider_id: "kimi".to_string(),
            surface: ApiSurface::Anthropic,
            base_url: Some("https://api.moonshot.ai/anthropic".to_string()),
            model_tiers: ModelTiers::default(),
        },
        ProviderPairing {
            harness_id: "claude".to_string(),
            provider_id: "anthropic".to_string(),
            surface: ApiSurface::Anthropic,
            base_url: None,
            model_tiers: ModelTiers::default(),
        },
        ProviderPairing {
            harness_id: "claude".to_string(),
            provider_id: "openrouter".to_string(),
            surface: ApiSurface::Anthropic,
            base_url: Some("https://openrouter.ai/api".to_string()),
            model_tiers: ModelTiers::default(),
        },
    ];
    let eff = effective_pairings(&accounts, &stored);
    let ids: Vec<&str> = eff.iter().map(|p| p.provider_id.as_str()).collect();
    assert_eq!(ids, vec!["minimax"]);
}

#[test]
fn minimax_api_key_resolved_prefers_account_then_legacy_field() {
    with_store(|store| {
        // Legacy field only
        store
            .update(|p| {
                p.minimax_api_key = Some("legacy".to_string());
            })
            .unwrap();
        assert_eq!(
            crate::preferences::minimax_api_key_resolved_from(store),
            Some("legacy".to_string())
        );
        // Account wins over legacy
        let mut prefs = store.load().unwrap();
        prefs.provider_accounts.push(ProviderAccount {
            id: "minimax".to_string(),
            name: "MiniMax".to_string(),
            enabled: true,
            billing_mode: crate::preferences::BillingMode::PayAsYouGo,
            claude_compatible: true,
            api_key: Some("account-key".to_string()),
        });
        store.save(prefs).unwrap();
        assert_eq!(
            crate::preferences::minimax_api_key_resolved_from(store),
            Some("account-key".to_string())
        );
    });
}

#[test]
fn provider_accounts_folds_legacy_minimax_key_into_effective_snapshot() {
    with_store(|store| {
        store
            .update(|prefs| {
                prefs.minimax_api_key = Some("legacy".to_string());
                prefs.provider_accounts.push(ProviderAccount {
                    id: "minimax".to_string(),
                    name: "MiniMax".to_string(),
                    enabled: true,
                    billing_mode: crate::preferences::BillingMode::PayAsYouGo,
                    claude_compatible: true,
                    api_key: None,
                });
            })
            .unwrap();

        let accounts = crate::preferences::provider_accounts_from(store);
        let minimax = accounts
            .iter()
            .find(|account| account.id == "minimax")
            .expect("materialized MiniMax account");
        assert_eq!(minimax.api_key.as_deref(), Some("legacy"));
    });
}

/// The `id`s actually stored in `preferences.json` — the list a load must not
/// grow on its own.
fn stored_account_ids(store: &crate::preferences::PreferencesStore) -> Vec<String> {
    let path = store.preferences_path();
    let value: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    value["provider_accounts"]
        .as_array()
        .expect("provider_accounts array")
        .iter()
        .map(|account| account["id"].as_str().unwrap_or_default().to_string())
        .collect()
}

/// Issue #2411: loading preferences must not persist a built-in default
/// account into the user's stored `provider_accounts`. The companion migration
/// used to write back the **merged** list, so folding a PR #1044
/// `kimi-via-claude` row also stored the code-defined self-auth defaults as
/// accounts the user had not chosen.
#[test]
fn loading_preferences_never_persists_builtin_defaults_as_stored_accounts() {
    with_store(|store| {
        store
            .update(|prefs| {
                prefs.provider_accounts = vec![ProviderAccount {
                    id: "kimi-via-claude".to_string(),
                    name: "Kimi (via Claude)".to_string(),
                    enabled: true,
                    billing_mode: crate::preferences::BillingMode::PayAsYouGo,
                    claude_compatible: true,
                    api_key: Some("key-from-companion".to_string()),
                }];
            })
            .unwrap();

        let accounts = crate::preferences::provider_accounts_from(store);
        assert!(
            !accounts.iter().any(|a| a.id == "kimi-via-claude"),
            "the stale companion row survived the load"
        );
        let kimi = accounts
            .iter()
            .find(|a| a.id == "kimi")
            .expect("materialized kimi account");
        assert_eq!(kimi.api_key.as_deref(), Some("key-from-companion"));

        // The migration owns one stored row: the kimi row the
        // companion's key was folded into. Whatever `default_provider_accounts()`
        // contributes stays code-defined and out of the file.
        assert_eq!(
            stored_account_ids(store),
            vec!["kimi"],
            "a read wrote built-in defaults into the user's stored accounts"
        );
    });
}

/// Issue #2411: the companion migration must not need a write-back. A legacy
/// file carrying the companion row is folded into the first-class `kimi` row in
/// memory by `migrate_prefs_json` on load, so reading it leaves the bytes on
/// disk as it found them.
#[test]
fn loading_a_legacy_kimi_companion_file_leaves_it_byte_identical() {
    with_store(|store| {
        // No plaintext key, so the #830 scrub (which legitimately rewrites the
        // file on load) is not what this assertion is measuring.
        let path = store.preferences_path();
        std::fs::write(
            &path,
            r#"{"provider_accounts": [{"id": "kimi-via-claude", "name": "Kimi (via Claude)", "enabled": true, "billing_mode": "pay_as_you_go", "claude_compatible": true}], "provider_pairings": []}"#,
        )
        .unwrap();
        let before = std::fs::read(&path).unwrap();

        let accounts = crate::preferences::provider_accounts_from(store);
        assert!(!accounts.iter().any(|a| a.id == "kimi-via-claude"));
        assert!(
            accounts.iter().any(|a| a.id == "kimi"),
            "the legacy companion row was not folded into kimi"
        );

        assert_eq!(
            std::fs::read(&path).unwrap(),
            before,
            "a read rewrote preferences.json"
        );
    });
}

#[test]
fn upsert_account_stores_it_without_a_paired_profile() {
    let mut prefs = AppPreferences::default();
    crate::preferences::upsert_provider_account(
        &mut prefs,
        ProviderAccount {
            id: "deepseek".to_string(),
            name: "DeepSeek".to_string(),
            enabled: true,
            billing_mode: crate::preferences::BillingMode::PayAsYouGo,
            claude_compatible: true,
            api_key: Some("sk".to_string()),
        },
    );
    assert_eq!(prefs.provider_accounts.len(), 1);
    assert_eq!(prefs.provider_pairings.len(), 0);
}

#[test]
fn upsert_existing_account_overrides_in_place() {
    let mut prefs = AppPreferences::default();
    crate::preferences::upsert_provider_account(
        &mut prefs,
        ProviderAccount {
            id: "deepseek".to_string(),
            name: "DeepSeek".to_string(),
            enabled: true,
            billing_mode: crate::preferences::BillingMode::PayAsYouGo,
            claude_compatible: true,
            api_key: Some("sk-1".to_string()),
        },
    );
    crate::preferences::upsert_provider_account(
        &mut prefs,
        ProviderAccount {
            id: "deepseek".to_string(),
            name: "DeepSeek".to_string(),
            enabled: false,
            billing_mode: crate::preferences::BillingMode::PayAsYouGo,
            claude_compatible: true,
            api_key: Some("sk-2".to_string()),
        },
    );
    assert_eq!(prefs.provider_accounts.len(), 1);
    assert!(!prefs.provider_accounts[0].enabled);
    assert_eq!(prefs.provider_accounts[0].api_key.as_deref(), Some("sk-2"));
}

#[test]
fn remove_account_drops_it() {
    let mut prefs = AppPreferences::default();
    crate::preferences::upsert_provider_account(
        &mut prefs,
        ProviderAccount {
            id: "deepseek".to_string(),
            name: "DeepSeek".to_string(),
            enabled: true,
            billing_mode: crate::preferences::BillingMode::PayAsYouGo,
            claude_compatible: true,
            api_key: Some("sk".to_string()),
        },
    );
    crate::preferences::remove_provider_account(&mut prefs, "deepseek");
    assert!(prefs.provider_accounts.is_empty());
}

#[test]
fn set_account_key_if_absent_only_fills_an_empty_key() {
    let mut prefs = AppPreferences::default();
    // Already keyed → refuse overwrite.
    crate::preferences::upsert_provider_account(
        &mut prefs,
        ProviderAccount {
            id: "deepseek".to_string(),
            name: "DeepSeek".to_string(),
            enabled: true,
            billing_mode: crate::preferences::BillingMode::PayAsYouGo,
            claude_compatible: true,
            api_key: Some("existing".to_string()),
        },
    );
    let wrote = crate::preferences::set_account_key_if_absent(&mut prefs, "deepseek", "fresh");
    assert!(!wrote);
    assert_eq!(
        prefs.provider_accounts[0].api_key.as_deref(),
        Some("existing")
    );
    // Empty → fill.
    crate::preferences::remove_provider_account(&mut prefs, "deepseek");
    let wrote = crate::preferences::set_account_key_if_absent(&mut prefs, "deepseek", "fresh");
    assert!(wrote);
    assert_eq!(prefs.provider_accounts[0].api_key.as_deref(), Some("fresh"));
}

#[test]
fn provider_accounts_follow_the_stored_order() {
    with_store(|store| {
        store
            .update(|prefs| {
                prefs.provider_account_order = vec!["codex".to_string(), "anthropic".to_string()];
            })
            .unwrap();

        let accounts = crate::preferences::provider_accounts_from(store);
        let ids: Vec<&str> = accounts.iter().map(|account| account.id.as_str()).collect();
        let codex = ids.iter().position(|id| *id == "codex").unwrap();
        let anthropic = ids.iter().position(|id| *id == "anthropic").unwrap();
        assert!(codex < anthropic, "the stored order wins: {ids:?}");
        let agy = ids.iter().position(|id| *id == "agy").unwrap();
        assert!(
            codex < agy,
            "an account outside the stored order follows the listed ones: {ids:?}"
        );
    });
}

#[test]
fn provider_accounts_keep_the_merge_order_without_a_stored_order() {
    with_store(|store| {
        let accounts = crate::preferences::provider_accounts_from(store);
        let ids: Vec<&str> = accounts.iter().map(|account| account.id.as_str()).collect();
        let anthropic = ids.iter().position(|id| *id == "anthropic").unwrap();
        let codex = ids.iter().position(|id| *id == "codex").unwrap();
        assert!(
            anthropic < codex,
            "an unset order leaves the catalog order alone: {ids:?}"
        );
    });
}

#[test]
fn set_provider_account_order_persists_the_new_order() {
    with_store(|store| {
        crate::preferences::set_provider_account_order_in(
            store,
            vec!["grok".to_string(), "codex".to_string()],
        )
        .unwrap();

        assert_eq!(
            store.load().unwrap().provider_account_order,
            vec!["grok".to_string(), "codex".to_string()]
        );

        let accounts = crate::preferences::provider_accounts_from(store);
        let ids: Vec<&str> = accounts.iter().map(|account| account.id.as_str()).collect();
        let grok = ids.iter().position(|id| *id == "grok").unwrap();
        let codex = ids.iter().position(|id| *id == "codex").unwrap();
        assert!(grok < codex, "the persisted order drives the list: {ids:?}");
    });
}

#[test]
fn set_provider_account_order_drops_a_repeated_id() {
    with_store(|store| {
        crate::preferences::set_provider_account_order_in(
            store,
            vec!["codex".to_string(), "codex".to_string()],
        )
        .unwrap();

        assert_eq!(
            store.load().unwrap().provider_account_order,
            vec!["codex".to_string()]
        );
    });
}

#[test]
fn set_provider_account_order_drops_an_unknown_account_id() {
    with_store(|store| {
        crate::preferences::set_provider_account_order_in(
            store,
            vec!["not-a-provider".to_string(), "codex".to_string()],
        )
        .unwrap();

        assert_eq!(
            store.load().unwrap().provider_account_order,
            vec!["codex".to_string()]
        );
    });
}

#[test]
fn set_provider_account_order_keeps_the_slot_of_a_missing_account() {
    with_store(|store| {
        crate::preferences::set_provider_account_order_in(
            store,
            vec!["grok".to_string(), "codex".to_string()],
        )
        .unwrap();

        crate::preferences::set_provider_account_order_in(store, vec!["codex".to_string()])
            .unwrap();

        assert_eq!(
            store.load().unwrap().provider_account_order,
            vec!["grok".to_string(), "codex".to_string()]
        );
    });
}

#[test]
fn set_provider_account_order_fills_a_released_slot_with_an_account_added_after_the_last_reorder() {
    with_store(|store| {
        crate::preferences::set_provider_account_order_in(store, vec!["codex".to_string()])
            .unwrap();

        crate::preferences::set_provider_account_order_in(
            store,
            vec!["anthropic".to_string(), "codex".to_string()],
        )
        .unwrap();

        assert_eq!(
            store.load().unwrap().provider_account_order,
            vec!["anthropic".to_string(), "codex".to_string()]
        );
    });
}
