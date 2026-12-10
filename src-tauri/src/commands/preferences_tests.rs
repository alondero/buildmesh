//! Tests for `commands::preferences`.
//!
//! The owner keeps only the sibling module declaration; the bodies live here
//! so the production file carries no test code (the repo's rust-test-layout
//! gate).

use super::*;
use crate::preferences::PairingVerificationStatus;

/// Two launches in quick succession must not queue two probes against the
/// same endpoint — the second is refused while the first is in flight.
#[test]
fn a_second_probe_for_the_same_route_is_refused_while_the_first_is_in_flight() {
    let key = "test:dedup:harness:provider:Windows";
    assert!(
        claim_verification_slot(key),
        "the first claim wins the slot"
    );
    assert!(
        !claim_verification_slot(key),
        "the second claim is refused while the probe is in flight"
    );
    release_verification_slot(key);
    assert!(
        claim_verification_slot(key),
        "the slot is reusable once the probe has released it"
    );
    release_verification_slot(key);
}

/// A probe that dies must not leave the route permanently un-re-checkable:
/// the next launch would then silently stop verifying it.
#[test]
fn the_in_flight_slot_is_released_when_the_guard_drops() {
    let key = "test:guard:harness:provider:Windows";
    // The production order: claim the slot, then hand the key to the guard
    // that owns it for the probe's lifetime.
    assert!(claim_verification_slot(key));
    {
        let _guard = InFlightVerification(key.to_string());
        assert!(
            !claim_verification_slot(key),
            "the slot is held while the probe runs"
        );
    }
    assert!(
        claim_verification_slot(key),
        "dropping the guard releases the slot"
    );
    release_verification_slot(key);
}

/// Different routes never share a slot: the key covers the harness, the
/// provider and the runtime.
#[test]
fn different_routes_hold_different_slots() {
    let first = "test:route-a:harness:provider:Windows";
    let second = "test:route-b:harness:provider:Windows";
    assert!(claim_verification_slot(first));
    assert!(
        claim_verification_slot(second),
        "a second route is not blocked by the first"
    );
    release_verification_slot(first);
    release_verification_slot(second);
}

/// A background check that saved a fresh record but forgot to raise
/// `provider-list-changed` would leave the stale caveat on screen: the spawn
/// surfaces read the provider list from a cache that this event invalidates.
#[test]
fn a_completed_verification_publishes_the_record_and_the_provider_list() {
    #[derive(Default)]
    struct Recorder {
        events: std::sync::Mutex<Vec<&'static str>>,
    }

    impl PairingVerificationEvents for Recorder {
        fn verification_changed(&self, _record: &PairingVerification) {
            self.events
                .lock()
                .unwrap()
                .push("pairing-verification-changed");
        }

        fn provider_list_changed(&self) {
            self.events.lock().unwrap().push("provider-list-changed");
        }
    }

    let recorder = Recorder::default();
    publish_verification_result(&recorder, &verification_fixture());
    assert_eq!(
        *recorder.events.lock().unwrap(),
        vec!["pairing-verification-changed", "provider-list-changed"],
        "both events are required: the record event updates Settings, the provider-list event is what clears the Spawn Menu's stale warning"
    );
}

/// A completed verification publishes the same pair of events whether the user
/// asked for it or the spawn scheduled it in the background.
#[test]
fn a_failed_verification_still_publishes_both_events() {
    #[derive(Default)]
    struct Recorder {
        events: std::sync::Mutex<Vec<&'static str>>,
    }

    impl PairingVerificationEvents for Recorder {
        fn verification_changed(&self, _record: &PairingVerification) {
            self.events
                .lock()
                .unwrap()
                .push("pairing-verification-changed");
        }

        fn provider_list_changed(&self) {
            self.events.lock().unwrap().push("provider-list-changed");
        }
    }

    let recorder = Recorder::default();
    // A check that failed still writes its record, so the Spawn Menu has to
    // learn about it: the row's caveat changes to "the last verification
    // failed", not to "not verified yet".
    let mut record = verification_fixture();
    record.status = PairingVerificationStatus::Failed;
    record.reason = Some("authentication failed (401)".into());
    publish_verification_result(&recorder, &record);
    assert_eq!(
        *recorder.events.lock().unwrap(),
        vec!["pairing-verification-changed", "provider-list-changed"]
    );
}

fn verification_fixture() -> PairingVerification {
    PairingVerification {
        harness_id: "codex".into(),
        provider_id: "minimax".into(),
        pairing_signature: "signature".into(),
        endpoint: "https://api.minimax.io/v1".into(),
        model_id: "MiniMax-M3".into(),
        auth_mode: crate::agent::provider::compatibility::ProviderAuthMode::BearerEnv,
        runtime: "native-windows".into(),
        executable: r"C:\npm\codex.cmd".into(),
        codex_version: "0.166.0".into(),
        capability_result: crate::agent::provider::compatibility::CompatibilityDecision {
            compatible: true,
            reason: None,
        },
        status: PairingVerificationStatus::Verified,
        verified_at: Some(chrono::Utc::now()),
        reason: None,
    }
}

#[test]
fn the_circuit_classifier_accepts_snap_models_and_still_refuses_unknown_launches() {
    let dir = tempfile::tempdir().expect("temp dir");
    let store = crate::preferences::PreferencesStore::new(dir.path().to_path_buf());
    for selection in ["snap", "snap:subq-snap-2.0"] {
        set_circuit_classifier_provider_from(&store, Some(selection.into()))
            .unwrap_or_else(|error| panic!("{selection}: {error}"));
        assert_eq!(
            restarted(&store)
                .load()
                .unwrap()
                .circuit_classifier_provider
                .as_deref(),
            Some(selection)
        );
    }
    for refused in ["snap:", "snap:two words", "launch/no-such-configuration"] {
        assert!(
            set_circuit_classifier_provider_from(&store, Some(refused.into())).is_err(),
            "{refused:?} must be refused"
        );
    }
    assert_eq!(
        store.load().unwrap().circuit_classifier_provider.as_deref(),
        Some("snap:subq-snap-2.0"),
        "a refused selection leaves the saved one"
    );
    set_circuit_classifier_provider_from(&store, Some("claude".into())).unwrap();
    assert_eq!(
        store.load().unwrap().circuit_classifier_provider.as_deref(),
        Some("claude")
    );
    set_circuit_classifier_provider_from(&store, None).unwrap();
    let cleared = restarted(&store).load().unwrap();
    assert_eq!(cleared.circuit_classifier_provider, None);
    assert_eq!(crate::circuit::classifier::selection(&cleared), "claude");
}

#[test]
fn the_subq_key_is_trimmed_saved_and_cleared_when_blank() {
    crate::preferences::secrets::test_support::reset();
    let dir = tempfile::tempdir().expect("temp dir");
    let store = crate::preferences::PreferencesStore::new(dir.path().to_path_buf());
    set_subq_api_key_blocking(&store, Some("  subq-key-0001  ".into())).unwrap();
    assert_eq!(
        restarted(&store).load().unwrap().subq_api_key.as_deref(),
        Some("subq-key-0001")
    );
    set_subq_api_key_blocking(&store, Some("   ".into())).unwrap();
    assert_eq!(restarted(&store).load().unwrap().subq_api_key, None);
}

fn restarted(store: &crate::preferences::PreferencesStore) -> crate::preferences::PreferencesStore {
    crate::preferences::PreferencesStore::new(store.profile_dir().to_path_buf())
}
