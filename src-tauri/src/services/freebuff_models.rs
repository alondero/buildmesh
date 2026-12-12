use base64::Engine;
use serde::Deserialize;
use sha2::Digest;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::agent::capabilities::FREEBUFF_EFFORT_ALLOWED;
use crate::agent::model_catalog::{
    HarnessCatalogEffort, HarnessCatalogModel, HarnessModelCatalog, ModelEffortStorage,
};
use crate::services::freebuff_usage::clamp_error_body;
use crate::services::http_client::blocking_client_builder;

pub(crate) const FREEBUFF_MODELS_URL: &str = "https://www.codebuff.com/api/v1/freebuff/models";

pub(crate) fn is_catalog_key(key: &str) -> bool {
    key.strip_prefix("m-").is_some_and(|rest| {
        (8..=32).contains(&rest.len())
            && rest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
const FREEBUFF_CATALOG_USER_AGENT: &str = "Buildmesh-Freebuff-Catalog/1.0";
const DEVICE_KEYS_PATH: &str = "/api/v1/freebuff/device-keys";

pub fn freebuff_model_catalog() -> Result<HarnessModelCatalog, String> {
    freebuff_model_catalog_with(&freebuff_config_dirs(), FREEBUFF_MODELS_URL)
}

fn freebuff_config_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(dir) = std::env::var_os("FREEBUFF_CONFIG_DIR")
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute())
    {
        dirs.push(dir);
    }
    for path in crate::services::freebuff_usage::freebuff_credential_paths() {
        if let Some(dir) = path.parent() {
            push_unique(&mut dirs, dir.to_path_buf());
        }
    }
    dirs
}

fn push_unique(dirs: &mut Vec<PathBuf>, dir: PathBuf) {
    if !dirs.contains(&dir) {
        dirs.push(dir);
    }
}

struct Credentials {
    id: Option<String>,
    auth_token: String,
}

fn find_credentials(dirs: &[PathBuf]) -> Option<(PathBuf, Credentials)> {
    for dir in dirs {
        let Ok(text) = std::fs::read_to_string(dir.join("credentials.json")) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        let entry = value.get("default").unwrap_or(&value);
        let Some(token) = entry
            .get("authToken")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|t| !t.is_empty())
        else {
            continue;
        };
        let id = entry
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        return Some((
            dir.clone(),
            Credentials {
                id,
                auth_token: token.to_string(),
            },
        ));
    }
    None
}

struct DeviceKey {
    raw: serde_json::Value,
    public_key: String,
    private_key: String,
    registrations: serde_json::Map<String, serde_json::Value>,
}

fn read_device_key(dir: &Path) -> Result<DeviceKey, String> {
    let path = dir.join("device-key.json");
    let text = std::fs::read_to_string(&path)
        .map_err(|e| format!("Freebuff catalog: device key unavailable: {e}"))?;
    let raw: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| format!("Freebuff catalog: device key unavailable: {e}"))?;
    let valid = raw.get("version").and_then(|v| v.as_u64()) == Some(1)
        && raw
            .get("publicKey")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.is_empty())
        && raw
            .get("privateKey")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.is_empty());
    if !valid {
        return Err("Freebuff catalog: device key unavailable: unexpected shape".into());
    }
    let registrations = raw
        .get("registrations")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    Ok(DeviceKey {
        public_key: raw["publicKey"].as_str().unwrap().to_string(),
        private_key: raw["privateKey"].as_str().unwrap().to_string(),
        registrations,
        raw,
    })
}

fn token_scope(token: &str) -> String {
    hex::encode(sha2::Sha256::digest(token.as_bytes()))[..32].to_string()
}

fn existing_registration(
    registrations: &serde_json::Map<String, serde_json::Value>,
    credentials: &Credentials,
) -> Option<(String, String, String)> {
    let mut suffixes = Vec::new();
    if let Some(id) = &credentials.id {
        suffixes.push(format!(" user:{id}"));
    }
    suffixes.push(format!(" token:{}", token_scope(&credentials.auth_token)));
    for (scope, key_id) in registrations {
        let Some(key_id) = key_id.as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        for suffix in &suffixes {
            if let Some(host) = scope.strip_suffix(suffix.as_str()) {
                return Some((host.to_string(), scope.clone(), key_id.to_string()));
            }
        }
    }
    None
}

fn scope_for(host: &str, credentials: &Credentials) -> String {
    match &credentials.id {
        Some(id) => format!("{host} user:{id}"),
        None => format!("{host} token:{}", token_scope(&credentials.auth_token)),
    }
}

fn persist_registration(dir: &Path, raw: &serde_json::Value, scope: &str, key_id: &str) {
    let mut updated = raw.clone();
    let Some(object) = updated.as_object_mut() else {
        return;
    };
    let registrations = object
        .entry("registrations")
        .or_insert_with(|| serde_json::json!({}));
    if let Some(map) = registrations.as_object_mut() {
        map.insert(
            scope.to_string(),
            serde_json::Value::String(key_id.to_string()),
        );
    }
    let Ok(text) = serde_json::to_string_pretty(&updated) else {
        return;
    };
    let target = dir.join("device-key.json");
    static TEMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let counter = TEMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let temporary = dir.join(format!(
        "device-key.json.{}.{counter}.tmp",
        std::process::id()
    ));
    if std::fs::write(&temporary, text).is_err() {
        tracing::warn!("freebuff catalog: could not persist device key registration");
        return;
    }
    if std::fs::rename(&temporary, &target).is_err() {
        let _ = std::fs::remove_file(&temporary);
        tracing::warn!("freebuff catalog: could not persist device key registration");
    }
}

fn origin_of(url: &str) -> String {
    let Some((scheme, rest)) = url.split_once("://") else {
        return url.trim_end_matches('/').to_string();
    };
    let authority = rest.split('/').next().unwrap_or_default();
    format!("{scheme}://{authority}")
}

fn path_of(url: &str) -> String {
    let Some((_, rest)) = url.split_once("://") else {
        return url.to_string();
    };
    match rest.find('/') {
        Some(index) => rest[index..].to_string(),
        None => "/".to_string(),
    }
}

fn b64url_decode(text: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(text)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(text))
        .map_err(|e| format!("Freebuff catalog: device key could not be read: {e}"))
}

fn register_device_key(
    client: &reqwest::blocking::Client,
    host: &str,
    credentials: &Credentials,
    public_key: &str,
) -> Result<String, String> {
    let response = client
        .post(format!("{host}{DEVICE_KEYS_PATH}"))
        .header(
            "Authorization",
            format!("Bearer {}", credentials.auth_token),
        )
        .json(&serde_json::json!({"publicKey": public_key, "client": "cli"}))
        .send()
        .map_err(|e| format!("Freebuff catalog: device key registration failed: {e}"))?;
    let status = response.status().as_u16();
    let body = response.text().unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(format!(
            "Freebuff catalog: device key registration failed: HTTP {status}: {}",
            clamp_error_body(&body)
        ));
    }
    let value: serde_json::Value = serde_json::from_str(&body)
        .map_err(|e| format!("Freebuff catalog: unexpected registration answer: {e}"))?;
    value
        .get("keyId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "Freebuff catalog: registration answer carried no keyId".to_string())
}

fn url_origin_is_trusted(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    if scheme == "https" {
        return true;
    }
    let authority = rest.split('/').next().unwrap_or_default();
    let host = authority.split(':').next().unwrap_or_default();
    matches!(host, "127.0.0.1" | "localhost" | "::1")
}

pub(crate) fn freebuff_model_catalog_with(
    dirs: &[PathBuf],
    url: &str,
) -> Result<HarnessModelCatalog, String> {
    if !url_origin_is_trusted(url) {
        return Err("Freebuff catalog: refusing to send credentials to a non-HTTPS origin".into());
    }
    let Some((dir, credentials)) = find_credentials(dirs) else {
        return Err(
            "Freebuff catalog: no Freebuff credentials found (run `freebuff login`)".into(),
        );
    };
    let device_key = read_device_key(&dir)?;
    let client = blocking_client_builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("Freebuff catalog: client error: {e}"))?;

    let key_id = match existing_registration(&device_key.registrations, &credentials) {
        Some((_, _, key_id)) => key_id,
        None => {
            let host = origin_of(url);
            let scope = scope_for(&host, &credentials);
            let key_id = register_device_key(&client, &host, &credentials, &device_key.public_key)?;
            persist_registration(&dir, &device_key.raw, &scope, &key_id);
            key_id
        }
    };

    let timestamp_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default();
    let path = path_of(url);
    let body_sha = hex::encode(sha2::Sha256::digest(b""));
    let canonical = format!("freebuff-device-v1 GET {path} {timestamp_ms} {body_sha} ");
    let pkcs8 = b64url_decode(&device_key.private_key)?;
    let key_pair = ed25519_key_pair(&pkcs8, &device_key.public_key)?;
    let signature = key_pair.sign(canonical.as_bytes());
    let signature_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(signature.as_ref());

    let response = client
        .get(url)
        .header(
            "Authorization",
            format!("Bearer {}", credentials.auth_token),
        )
        .header("User-Agent", FREEBUFF_CATALOG_USER_AGENT)
        .header("x-freebuff-catalog-protocol", "1")
        .header("x-freebuff-client", "cli")
        .header("x-freebuff-device-key", key_id)
        .header("x-freebuff-device-ts", timestamp_ms.to_string())
        .header("x-freebuff-device-sig", signature_b64)
        .send()
        .map_err(|e| format!("Freebuff catalog: request failed: {e}"))?;
    let status = response.status().as_u16();
    let body = response.text().unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(format!(
            "Freebuff catalog failed: HTTP {status}: {}",
            clamp_error_body(&body)
        ));
    }
    parse_catalog(&body, timestamp_ms)
}

fn ed25519_key_pair(
    pkcs8: &[u8],
    public_key_b64: &str,
) -> Result<ring::signature::Ed25519KeyPair, String> {
    const ED25519_PKCS8_PREFIX: &[u8] = &[
        0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04,
        0x20,
    ];
    let unreadable = || "Freebuff catalog: device key private key could not be read".to_string();
    if pkcs8.len() == ED25519_PKCS8_PREFIX.len() + 32 && pkcs8.starts_with(ED25519_PKCS8_PREFIX) {
        let seed = &pkcs8[ED25519_PKCS8_PREFIX.len()..];
        let public = b64url_decode(public_key_b64)?;
        if public.len() != 32 {
            return Err(unreadable());
        }
        return ring::signature::Ed25519KeyPair::from_seed_and_public_key(seed, &public)
            .map_err(|_| unreadable());
    }
    ring::signature::Ed25519KeyPair::from_pkcs8(pkcs8).map_err(|_| unreadable())
}

#[derive(Deserialize)]
struct CatalogResponse {
    rows: Vec<CatalogRow>,
}

#[derive(Deserialize)]
struct CatalogRow {
    key: String,
    #[serde(rename = "displayName")]
    display_name: String,
    #[serde(default)]
    tagline: Option<String>,
    #[serde(default)]
    efforts: Option<Vec<String>>,
    #[serde(default, rename = "opensAt")]
    opens_at: Option<i64>,
    #[serde(default)]
    access: Option<String>,
}

fn parse_catalog(body: &str, now_ms: u128) -> Result<HarnessModelCatalog, String> {
    let response: CatalogResponse = serde_json::from_str(body)
        .map_err(|e| format!("Freebuff catalog: unexpected response: {e}"))?;
    let mut seen = std::collections::HashSet::new();
    let mut models = Vec::new();
    for row in response.rows {
        let key = row.key.trim();
        let name = row.display_name.trim();
        if !is_catalog_key(key) || name.is_empty() || !seen.insert(key.to_string()) {
            continue;
        }
        if row.access.as_deref() == Some("locked") {
            continue;
        }
        if row
            .opens_at
            .is_some_and(|opens_at| opens_at > 0 && opens_at as u128 > now_ms)
        {
            continue;
        }
        let mut seen_efforts = std::collections::HashSet::new();
        let efforts: Vec<HarnessCatalogEffort> = row
            .efforts
            .unwrap_or_default()
            .iter()
            .filter(|effort| FREEBUFF_EFFORT_ALLOWED.contains(&effort.as_str()))
            .filter(|effort| seen_efforts.insert(effort.as_str()))
            .map(|effort| HarnessCatalogEffort {
                id: effort.clone(),
                name: effort.clone(),
                description: None,
                model: None,
            })
            .collect();
        let description = row
            .tagline
            .as_deref()
            .map(str::trim)
            .filter(|tagline| !tagline.is_empty())
            .map(str::to_string);
        models.push(HarnessCatalogModel {
            id: key.to_string(),
            name: name.to_string(),
            description,
            efforts,
        });
    }
    if models.is_empty() {
        return Err("Harness model catalog returned no models".into());
    }
    let effort_storage = if models.iter().any(|model| !model.efforts.is_empty()) {
        ModelEffortStorage::Separate
    } else {
        ModelEffortStorage::Undiscovered
    };
    Ok(HarnessModelCatalog {
        harness_id: "freebuff".into(),
        effort_storage,
        allow_unlisted_models: Some(true),
        models,
    })
}

#[cfg(test)]
#[path = "freebuff_models_tests.rs"]
mod tests;
