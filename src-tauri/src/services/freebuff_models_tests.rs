use super::*;
use crate::agent::model_catalog::ModelEffortStorage;
use crate::services::usage::adapter::spawn_loopback;
use base64::Engine;
use sha2::Digest;
use std::fs;
use std::time::Duration;

const TEST_PUBLIC_KEY: &str = "cQgJPLF5g2rArx03Y0j2D-QvsqdxZSy6Cihx4EOBE3w";
const TEST_PRIVATE_KEY_PKCS8: &str =
    "MC4CAQAwBQYDK2VwBCIEIPqs307SXwPGqe_7jVDaR7XeDb9xQTrIcro14PAcNb3I";
const ACCOUNT_ID: &str = "user-1";
const AUTH_TOKEN: &str = "tok-123";

fn write_fixture(dir: &std::path::Path, registrations: &str) {
    fs::write(
        dir.join("credentials.json"),
        format!(r#"{{"default":{{"id":"{ACCOUNT_ID}","authToken":"{AUTH_TOKEN}"}}}}"#),
    )
    .unwrap();
    fs::write(
        dir.join("device-key.json"),
        format!(
            r#"{{"version":1,"publicKey":"{TEST_PUBLIC_KEY}","privateKey":"{TEST_PRIVATE_KEY_PKCS8}","registrations":{registrations}}}"#
        ),
    )
    .unwrap();
}

fn header<'a>(headers: &'a [(tiny_http::Header, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(field, _)| field.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

#[test]
fn signed_fetch_maps_rows_to_friendly_models_and_verifies_signature() {
    let dir = tempfile::tempdir().unwrap();
    write_fixture(
        dir.path(),
        r#"{"https://www.codebuff.com user:user-1":"key-abc"}"#,
    );
    let body = r#"{"protocol":1,"version":"v-test","issuedAt":1,"refreshAt":2,"plansUrl":"https://example.invalid","rows":[
        {"key":"m-1111111111","handle":"fbm1.a","displayName":"Model One","tagline":"Fast one","access":"open","efforts":["low","high","low"]},
        {"key":"m-2222222222","handle":"fbm1.b","displayName":"Future Model","tagline":"","access":"open","opensAt":9999999999999},
        {"key":"m-1111111111","handle":"fbm1.c","displayName":"Duplicate","access":"open"},
        {"key":"m-3333333333","handle":"fbm1.d","displayName":"Locked Model","access":"locked"},
        {"key":"not_a_catalog_key","handle":"fbm1.e","displayName":"Bad Shape","access":"open"},
        {"key":"m-4444444444","handle":"fbm1.f","displayName":"Model Three","access":"open","opensAt":-5}
    ]}"#;
    let (send, receive) = std::sync::mpsc::channel();
    let port = spawn_loopback(1, move |request| {
        let headers: Vec<(tiny_http::Header, String)> = request
            .headers()
            .iter()
            .map(|h| (h.clone(), h.value.as_str().to_string()))
            .collect();
        send.send((
            request.method().to_string(),
            request.url().to_string(),
            headers,
        ))
        .unwrap();
        request
            .respond(
                tiny_http::Response::from_string(body).with_header(
                    tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
                        .unwrap(),
                ),
            )
            .unwrap();
    });
    let url = format!("http://127.0.0.1:{port}/api/v1/freebuff/models");
    let catalog = freebuff_model_catalog_with(&[dir.path().to_path_buf()], &url).unwrap();

    assert_eq!(catalog.harness_id, "freebuff");
    assert_eq!(catalog.effort_storage, ModelEffortStorage::Separate);
    assert_eq!(catalog.allow_unlisted_models, Some(true));
    let ids: Vec<&str> = catalog.models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(
        ids,
        ["m-1111111111", "m-4444444444"],
        "locked, future, duplicate, and non-key-shaped rows are omitted"
    );
    assert_eq!(catalog.models[0].name, "Model One");
    assert_eq!(catalog.models[0].description.as_deref(), Some("Fast one"));
    assert_eq!(
        catalog.models[0]
            .efforts
            .iter()
            .map(|e| e.id.as_str())
            .collect::<Vec<_>>(),
        ["low", "high"]
    );
    assert_eq!(catalog.models[1].name, "Model Three");
    assert_eq!(catalog.models[1].description, None);
    assert!(catalog.models[1].efforts.is_empty());

    let (method, path, headers) = receive.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(method, "GET");
    assert_eq!(path, "/api/v1/freebuff/models");
    assert_eq!(header(&headers, "Authorization"), Some("Bearer tok-123"));
    assert_eq!(header(&headers, "x-freebuff-catalog-protocol"), Some("1"));
    assert_eq!(header(&headers, "x-freebuff-client"), Some("cli"));
    assert_eq!(header(&headers, "x-freebuff-device-key"), Some("key-abc"));
    assert_eq!(header(&headers, "Cookie"), None);
    let ts = header(&headers, "x-freebuff-device-ts").unwrap();
    let sig_b64 = header(&headers, "x-freebuff-device-sig").unwrap();
    let empty_sha = hex::encode(sha2::Sha256::digest(b""));
    let message = format!("freebuff-device-v1 GET /api/v1/freebuff/models {ts} {empty_sha} ");
    let signature = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(sig_b64)
        .unwrap();
    let public = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(TEST_PUBLIC_KEY)
        .unwrap();
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &public)
        .verify(message.as_bytes(), &signature)
        .expect("device-key signature must verify over the canonical string");
}

#[test]
fn missing_registration_registers_the_device_key_and_persists_it() {
    let dir = tempfile::tempdir().unwrap();
    write_fixture(dir.path(), "{}");
    let (send, receive) = std::sync::mpsc::channel();
    let port = spawn_loopback(2, move |mut request| {
        let url = request.url().to_string();
        let mut body = String::new();
        let _ = request.as_reader().read_to_string(&mut body);
        let headers: Vec<(tiny_http::Header, String)> = request
            .headers()
            .iter()
            .map(|h| (h.clone(), h.value.as_str().to_string()))
            .collect();
        send.send((request.method().to_string(), url.clone(), headers, body))
            .unwrap();
        let response_body: &str = if url.ends_with("/api/v1/freebuff/device-keys") {
            r#"{"keyId":"key-registered"}"#
        } else {
            r#"{"rows":[{"key":"m-1111111111","handle":"fbm1.a","displayName":"Model One","access":"open"}]}"#
        };
        request
            .respond(tiny_http::Response::from_string(response_body))
            .unwrap();
    });
    let url = format!("http://127.0.0.1:{port}/api/v1/freebuff/models");
    let catalog = freebuff_model_catalog_with(&[dir.path().to_path_buf()], &url).unwrap();
    assert_eq!(catalog.models.len(), 1);
    assert_eq!(
        catalog.effort_storage,
        ModelEffortStorage::Undiscovered,
        "rows without efforts keep the harness effort vocabulary"
    );

    let (method, path, _, register_body) = receive.recv().unwrap();
    assert_eq!(method, "POST");
    assert!(path.ends_with("/api/v1/freebuff/device-keys"), "{path}");
    assert!(register_body.contains(TEST_PUBLIC_KEY), "{register_body}");
    assert!(
        register_body.contains(r#""client":"cli""#),
        "{register_body}"
    );
    let (method, _, headers, _) = receive.recv().unwrap();
    assert_eq!(method, "GET");
    assert_eq!(
        header(&headers, "x-freebuff-device-key"),
        Some("key-registered")
    );

    let device_key: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(dir.path().join("device-key.json")).unwrap())
            .unwrap();
    let registrations = device_key["registrations"].as_object().unwrap();
    assert!(
        registrations
            .values()
            .any(|value| value.as_str() == Some("key-registered")),
        "registration must persist for the next fetch: {registrations:?}"
    );
}

#[test]
fn http_error_is_reported_with_status_and_clamped_body() {
    let dir = tempfile::tempdir().unwrap();
    write_fixture(
        dir.path(),
        r#"{"https://www.codebuff.com user:user-1":"key-abc"}"#,
    );
    let port = spawn_loopback(1, |request| {
        request
            .respond(tiny_http::Response::from_string("x".repeat(300)).with_status_code(500))
            .unwrap();
    });
    let url = format!("http://127.0.0.1:{port}/api/v1/freebuff/models");
    let error = freebuff_model_catalog_with(&[dir.path().to_path_buf()], &url).unwrap_err();
    assert!(error.contains("500"), "{error}");
    assert!(error.chars().count() < 220, "body must be clamped: {error}");
}

#[test]
fn malformed_success_body_is_an_error() {
    let dir = tempfile::tempdir().unwrap();
    write_fixture(
        dir.path(),
        r#"{"https://www.codebuff.com user:user-1":"key-abc"}"#,
    );
    let port = spawn_loopback(1, |request| {
        request
            .respond(tiny_http::Response::from_string("not json"))
            .unwrap();
    });
    let url = format!("http://127.0.0.1:{port}/api/v1/freebuff/models");
    let error = freebuff_model_catalog_with(&[dir.path().to_path_buf()], &url).unwrap_err();
    assert!(!error.is_empty());
}

#[test]
#[ignore = "live: reads the real Freebuff login (~/.config/manicode) and network"]
fn live_catalog_fetch_returns_friendly_rows() {
    let catalog = freebuff_model_catalog().unwrap();
    assert!(!catalog.models.is_empty());
    assert!(
        catalog
            .models
            .iter()
            .all(|m| is_catalog_key(&m.id) && !m.name.is_empty()),
        "every live row must carry a catalog key and a friendly name"
    );
    eprintln!(
        "live catalog: {} models; first: {}",
        catalog.models.len(),
        catalog
            .models
            .first()
            .map(|m| format!("{} ({})", m.name, m.id))
            .unwrap_or_default()
    );
}

#[test]
fn flat_credentials_and_token_scope_registration_resolve() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("credentials.json"),
        r#"{"default":{"authToken":""},"unused":true}"#,
    )
    .unwrap();
    let later = tempfile::tempdir().unwrap();
    fs::write(
        later.path().join("credentials.json"),
        r#"{"id":"user-9","authToken":"tok-9"}"#,
    )
    .unwrap();

    let (found_dir, credentials) =
        find_credentials(&[dir.path().to_path_buf(), later.path().to_path_buf()]).unwrap();
    assert_eq!(found_dir, later.path());
    assert_eq!(credentials.auth_token, "tok-9");
    assert_eq!(credentials.id.as_deref(), Some("user-9"));

    let mut registrations = serde_json::Map::new();
    let scope = format!(
        "http://127.0.0.1:9 token:{}",
        &hex::encode(sha2::Sha256::digest(b"tok-9"))[..32]
    );
    registrations.insert(scope, serde_json::Value::String("key-t".into()));
    let anonymous = Credentials {
        id: None,
        auth_token: "tok-9".into(),
    };
    let (host, _, key_id) = existing_registration(&registrations, &anonymous).unwrap();
    assert_eq!(host, "http://127.0.0.1:9");
    assert_eq!(key_id, "key-t");
}

#[test]
fn non_https_catalog_url_is_refused_before_credentials_are_sent() {
    let dir = tempfile::tempdir().unwrap();
    write_fixture(
        dir.path(),
        r#"{"https://www.codebuff.com user:user-1":"key-abc"}"#,
    );
    let error = freebuff_model_catalog_with(
        &[dir.path().to_path_buf()],
        "http://127.0.0.1.evil.example/api/v1/freebuff/models",
    )
    .unwrap_err();
    assert!(error.contains("HTTPS"), "{error}");
}

#[test]
fn missing_credentials_is_an_error() {
    let dir = tempfile::tempdir().unwrap();
    let error =
        freebuff_model_catalog_with(&[dir.path().to_path_buf()], FREEBUFF_MODELS_URL).unwrap_err();
    assert!(error.contains("credentials"), "{error}");
}
