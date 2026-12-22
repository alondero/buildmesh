//! Shared wire types for the Usage Meter seam (issue #1657).
//!
//! This module owns the data shapes every adapter speaks: [`ProviderUsage`],
//! [`UsageWindow`], [`BillingBalance`], [`UsageMeter`], [`ProviderMeters`], plus the
//! [`UsageError`] failure type and the two envelope constructors
//! ([`logged_out`] / [`unavailable`]) that let adapters report
//! "no credential" vs "credential present but fetch failed" precisely.
//!
//! Adapters import from here — never from the fetcher module — so the
//! catalog table can dispatch through the [`crate::services::usage::adapter::UsageAdapter`]
//! seam without pulling in any provider's HTTP code.

use super::peak_hours::PeakSchedule;
use serde::{Deserialize, Serialize};
use std::env;
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[ts(export, export_to = "UsageWindow.ts")]
/// Generated to src/types/generated/UsageWindow.ts (issue #404). The wire
/// field names (`usedPercent` / `resetsAt`) are camelCase per
/// `#[serde(rename = "...")]` + matching `#[ts(rename = "...")]`.
pub struct UsageWindow {
    pub label: String,
    #[serde(rename = "usedPercent")]
    #[ts(rename = "usedPercent")]
    pub used_percent: Option<f64>,
    #[serde(rename = "resetsAt")]
    #[ts(rename = "resetsAt")]
    pub resets_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[ts(export, export_to = "BillingBalance.ts")]
/// Cash-balance view for a pay-as-you-go account (issue #537). The Accounts panel
/// renders this instead of percentage [`UsageWindow`] bars when an account's
/// `billing_mode` is `pay_as_you_go`. Field names are camelCase on the wire.
///
/// Generated to src/types/generated/BillingBalance.ts (issue #537).
pub struct BillingBalance {
    /// Credits / cash remaining, in `currency`.
    pub remaining: f64,
    /// Spend so far in the current billing month, if the provider reports it.
    #[serde(rename = "monthlySpend")]
    #[ts(rename = "monthlySpend")]
    pub monthly_spend: Option<f64>,
    /// ISO 4217 currency code (e.g. "USD", "CNY").
    pub currency: String,
}

/// Amounts reported for a capped budget or uncapped spend meter. `unit` is
/// deliberately broader than a currency code because providers may report
/// credits, tokens, requests, or money. Optional fields stay optional rather
/// than being derived: a missing limit is not zero and a missing percentage is
/// not an unavailable reading when the provider supplied an amount used.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[ts(export, export_to = "UsageAmount.ts")]
pub struct UsageAmount {
    pub used: f64,
    pub limit: Option<f64>,
    pub remaining: Option<f64>,
    pub unit: String,
    #[serde(rename = "usedPercent")]
    #[ts(rename = "usedPercent")]
    pub used_percent: Option<f64>,
    #[serde(rename = "resetsAt")]
    #[ts(rename = "resetsAt")]
    pub resets_at: Option<String>,
}

/// An explicit provider-reported Usage Meter state. This supplements the
/// legacy percentage windows and wallet balance so providers can migrate one
/// at a time without treating a valid non-percentage response as missing data.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(tag = "state", rename_all = "snake_case")]
#[ts(export, export_to = "UsageMeter.ts")]
pub enum UsageMeter {
    /// Usage with a provider-enforced limit (for example a monthly budget).
    Metered { amount: UsageAmount },
    /// Spend is reported, but this account has no individual limit.
    NoIndividualLimit { amount: UsageAmount },
    /// The provider explicitly reports unlimited usage.
    Unlimited,
    /// Another platform owns usage and billing for this authentication source.
    ManagedExternally { platform: String },
    /// The provider genuinely supplied no usable usage information.
    Unavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[ts(export, export_to = "ProviderUsage.ts")]
/// Generated to src/types/generated/ProviderUsage.ts (issue #404). `loggedIn`
/// is camelCase on the wire per `#[ts(rename = "loggedIn")]`.
pub struct ProviderUsage {
    pub provider: String,
    #[serde(rename = "loggedIn")]
    #[ts(rename = "loggedIn")]
    pub logged_in: bool,
    pub windows: Vec<UsageWindow>,
    /// Cash balance for pay-as-you-go accounts; `None` for plan accounts, which
    /// report utilization via `windows` instead (issue #537).
    #[serde(default)]
    pub balance: Option<BillingBalance>,
    /// New explicit meters. Kept alongside `windows` and `balance` so existing
    /// adapters remain source-compatible while provider migrations land.
    #[serde(default)]
    pub meters: Vec<UsageMeter>,
    pub detail: Option<String>,
    pub error: Option<String>,
}

/// A provider-owned usage dashboard or clearly labelled account/help fallback.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[ts(export, export_to = "UsagePage.ts")]
pub struct UsagePage {
    pub url: String,
    pub label: String,
}

impl UsagePage {
    pub(crate) fn new(url: &str, label: &str) -> Self {
        Self {
            url: url.to_string(),
            label: label.to_string(),
        }
    }
}

/// One **Model Provider**'s entry on the Providers page (issue #574): its
/// identity plus the **Usage Meters** it exposes on this host, if any.
///
/// The meters themselves reuse the [`ProviderUsage`] shape — its `windows`
/// (subscription quotas) and `balance` (pay-as-you-go wallet) *are* the meters,
/// and a provider may carry several at once. `usage` is `Some` only for a
/// provider Buildmesh has a fetcher for; `usage_tracked` is `false` for a
/// **Generic Model Provider** (no registry entry / no fetcher), which the UI
/// renders as an explicit "usage not tracked" state rather than an empty gauge.
///
/// Only providers relevant to the host appear in the list this wraps
/// (detection-gated): a native harness's subscription meter only when that
/// harness is installed, a keyed provider only when the user has enabled it.
///
/// Generated to src/types/generated/ProviderMeters.ts (issue #574).
#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[ts(export, export_to = "ProviderMeters.ts")]
pub struct ProviderMeters {
    /// Provider account id ("anthropic", "minimax", a custom slug, …).
    pub provider: String,
    /// Provider-owned usage page, independent of live or cached readings.
    /// Absent when no corresponding web page is known for this billing identity.
    #[serde(default, rename = "usagePage", skip_serializing_if = "Option::is_none")]
    #[ts(optional, rename = "usagePage")]
    pub usage_page: Option<UsagePage>,
    #[serde(default, rename = "peakHours", skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, rename = "peakHours", as = "Option<Vec<PeakSchedule>>")]
    pub peak_hours: Vec<PeakSchedule>,
    /// Whether Buildmesh ships a usage fetcher for this provider. `false` →
    /// the UI shows "usage not tracked" (camelCase on the wire).
    #[serde(rename = "usageTracked")]
    #[ts(rename = "usageTracked")]
    pub usage_tracked: bool,
    /// The fetched meters; `None` when usage isn't tracked.
    pub usage: Option<ProviderUsage>,
    /// Epoch seconds the reading was fetched from the provider. Set only when
    /// `usage` is served from the durable last-known cache instead of a live
    /// fetch (ADR-0037); `null`/absent means fetched live on this call. The UI
    /// labels such a row "Last known value · …" so a stale reading is never
    /// mistaken for a live one.
    // ts-rs: `optional` keeps the field additive so older fixtures still
    // typecheck; `as = "Option<i32>"` only pins the *declared* TS type to
    // `number` (ts-rs would otherwise emit `bigint`, which JSON-over-IPC never
    // sends).
    #[serde(default, rename = "cachedAt", skip_serializing_if = "Option::is_none")]
    #[ts(optional, rename = "cachedAt", as = "Option<i32>")]
    pub cached_at: Option<i64>,
    /// The Harness Login this reading belongs to. Set on every row of a
    /// provider once it has more than one login (Codex), so two subscriptions
    /// of the same provider render as two labelled meters. Absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub login: Option<MeterLogin>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<UsageSample>>")]
    pub history: Vec<UsageSample>,
    #[serde(default, rename = "readAt", skip_serializing_if = "Option::is_none")]
    #[ts(optional, rename = "readAt", as = "Option<i32>")]
    pub read_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "UsageSample.ts")]
pub struct UsageSample {
    pub meter: String,
    #[ts(as = "i32")]
    pub at: i64,
    pub used_percent: f64,
    pub resets_at: Option<String>,
}

/// Which Harness Login a [`ProviderMeters`] row reads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[ts(export, export_to = "MeterLogin.ts")]
pub struct MeterLogin {
    /// Login id; `default` for the runtime's ordinary Codex home.
    pub id: String,
    pub label: String,
    /// Signed-in email from the login's own token, when it carries one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub email: Option<String>,
}

/// Failures that happen before we ever reach an endpoint: no credential on disk,
/// or a credential/response body that doesn't deserialize. Transport- and
/// status-level failures are handled inline in the shared fetch driver.
#[derive(Debug)]
pub enum UsageError {
    NoCredential(String),
    Shape(String),
}

impl std::fmt::Display for UsageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            UsageError::NoCredential(path) => write!(f, "No credential found at {}", path),
            UsageError::Shape(msg) => write!(f, "Unexpected response shape: {}", msg),
        }
    }
}

/// Builds a `ProviderUsage` envelope for the "no credential / bad
/// credential" state — the UI's re-enter affordance reads `error` verbatim.
///
/// **Visibility-fence** (issue #1745): only the [`super::outcome`] projection
/// is supposed to mint this envelope. Every adapter and fetcher must
/// construct a [`super::outcome::UsageOutcome`] variant and let
/// [`super::outcome::UsageOutcome::into_usage`] be the sole projection site —
/// the table test in `outcome.rs` pins the projection, and `cargo clippy`
/// along with code review enforces the no-direct-construction convention.
/// A future tightening (e.g. `pub(in crate::services::usage::outcome)`) is
/// feasible once the path-resolution edge case is resolved.
pub(crate) fn logged_out(provider: &str, error: String) -> ProviderUsage {
    ProviderUsage {
        provider: provider.to_string(),
        logged_in: false,
        windows: vec![],
        balance: None,
        meters: vec![],
        detail: None,
        error: Some(error),
    }
}

/// Builds a `ProviderUsage` for the "logged-in but couldn't fetch" state — the
/// credential is presumed present (so this is NOT the empty-key / no-credential
/// case [`logged_out`] handles), but the fetch failed for a transport, status,
/// or parse reason.
///
/// **Visibility-fence** (issue #1745): see [`logged_out`].
pub(crate) fn unavailable(provider: &str, error: String) -> ProviderUsage {
    ProviderUsage {
        provider: provider.to_string(),
        logged_in: true,
        windows: vec![],
        balance: None,
        meters: vec![],
        detail: None,
        error: Some(error),
    }
}

/// Resolves the user's home directory. Prefers `USERPROFILE` on Windows so
/// `<home>/.config/...` is identical across the two platforms.
pub(crate) fn home_dir() -> PathBuf {
    env::var("USERPROFILE")
        .or_else(|_| env::var("HOME"))
        .map(PathBuf::from)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_provider_usage_deserializes_without_new_fields() {
        let usage: ProviderUsage = serde_json::from_str(
            r#"{"provider":"anthropic","loggedIn":true,"windows":[],"balance":null,"detail":null,"error":null}"#,
        )
        .expect("legacy ProviderUsage should remain compatible");

        assert!(usage.meters.is_empty());
    }

    #[test]
    fn provider_meters_usage_page_is_additive_and_camel_case() {
        let mut meter: ProviderMeters =
            serde_json::from_str(r#"{"provider":"codex","usageTracked":true,"usage":null}"#)
                .expect("older meter payloads remain compatible");
        assert_eq!(meter.usage_page, None);
        assert!(serde_json::to_value(&meter)
            .unwrap()
            .get("usagePage")
            .is_none());

        meter.usage_page = Some(UsagePage::new(
            "https://chatgpt.com/codex/settings/usage",
            "View usage",
        ));
        let value = serde_json::to_value(&meter).unwrap();
        assert_eq!(
            value["usagePage"]["url"],
            "https://chatgpt.com/codex/settings/usage"
        );
        assert_eq!(value["usagePage"]["label"], "View usage");
        assert!(value.get("usage_page").is_none());
        let restored: ProviderMeters = serde_json::from_value(value).unwrap();
        assert_eq!(restored.usage_page, meter.usage_page);
    }

    // After #1689 dropped `plan: Option<String>` from ProviderUsage, a
    // cached payload from before that cut must still parse: the IPC
    // route and the mobile HTTP route both replay cached
    // `get_provider_meters` responses on reconnect. Serde's default
    // ignores unknown fields, but a regression that re-introduces
    // `#[serde(deny_unknown_fields)]` would break this — pin the lenient
    // behavior here so the regression is caught at the type layer.
    #[test]
    fn legacy_payload_with_plan_field_still_deserializes() {
        let usage: ProviderUsage = serde_json::from_str(
            r#"{"provider":"anthropic","loggedIn":true,"windows":[],"balance":null,"plan":"pro","meters":[],"detail":null,"error":null}"#,
        )
        .expect("pre-#1689 payload with plan field must still parse");

        assert_eq!(usage.provider, "anthropic");
        assert!(usage.logged_in);
        assert!(usage.meters.is_empty());
    }

    #[test]
    fn explicit_usage_states_have_stable_tagged_wire_shapes() {
        let amount = UsageAmount {
            used: 25.0,
            limit: Some(100.0),
            remaining: Some(75.0),
            unit: "USD".to_string(),
            used_percent: Some(25.0),
            resets_at: Some("2026-10-01T00:00:00Z".to_string()),
        };
        let states = vec![
            UsageMeter::Metered {
                amount: amount.clone(),
            },
            UsageMeter::NoIndividualLimit { amount },
            UsageMeter::Unlimited,
            UsageMeter::ManagedExternally {
                platform: "AWS Bedrock".to_string(),
            },
            UsageMeter::Unavailable,
        ];

        let value = serde_json::to_value(states).expect("serialize explicit usage states");
        assert_eq!(value[0]["state"], "metered");
        assert_eq!(value[0]["amount"]["used"], 25.0);
        assert_eq!(value[0]["amount"]["usedPercent"], 25.0);
        assert_eq!(value[1]["state"], "no_individual_limit");
        assert_eq!(value[2]["state"], "unlimited");
        assert_eq!(value[3]["state"], "managed_externally");
        assert_eq!(value[3]["platform"], "AWS Bedrock");
        assert_eq!(value[4]["state"], "unavailable");
    }
}
