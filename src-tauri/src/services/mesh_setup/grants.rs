use std::collections::HashMap;
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;
use parking_lot::Mutex;

pub const TOKEN_VARIABLE: &str = "BUILDMESH_SETUP_TOKEN";
pub const URL_VARIABLE: &str = "BUILDMESH_MCP_URL";
pub const TOKEN_PREFIX: &str = "bm_setup_";
pub const GRANT_LIFETIME: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Grant {
    pub mesh_id: i64,
    pub node_id: i64,
}

struct Entry {
    token: String,
    grant: Grant,
    expires: Instant,
}

#[derive(Default)]
pub struct Registry {
    by_node: HashMap<i64, Entry>,
}

impl Registry {
    pub fn arm(&mut self, grant: Grant, now: Instant) -> String {
        if let Some(entry) = self.by_node.get_mut(&grant.node_id) {
            if entry.grant.mesh_id == grant.mesh_id && entry.expires > now {
                entry.expires = now + GRANT_LIFETIME;
                return entry.token.clone();
            }
        }
        let token = mint_token();
        self.by_node.insert(
            grant.node_id,
            Entry {
                token: token.clone(),
                grant,
                expires: now + GRANT_LIFETIME,
            },
        );
        token
    }

    pub fn token_for(&self, node_id: i64, now: Instant) -> Option<String> {
        self.by_node
            .get(&node_id)
            .filter(|entry| entry.expires > now)
            .map(|entry| entry.token.clone())
    }

    pub fn resolve(&self, presented: &str, now: Instant) -> Option<Grant> {
        if !presented.starts_with(TOKEN_PREFIX) {
            return None;
        }
        self.by_node
            .values()
            .find(|entry| {
                entry.expires > now
                    && bool::from(subtle::ConstantTimeEq::ct_eq(
                        entry.token.as_bytes(),
                        presented.as_bytes(),
                    ))
            })
            .map(|entry| entry.grant)
    }

    pub fn revoke(&mut self, node_id: i64) -> bool {
        self.by_node.remove(&node_id).is_some()
    }
}

fn mint_token() -> String {
    use rand::RngExt;
    let mut rng = rand::rng();
    let bytes: [u8; 32] = std::array::from_fn(|_| rng.random());
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{TOKEN_PREFIX}{hex}")
}

static REGISTRY: Lazy<Mutex<Registry>> = Lazy::new(|| Mutex::new(Registry::default()));

pub fn arm(grant: Grant) -> String {
    REGISTRY.lock().arm(grant, Instant::now())
}

pub fn token_for(node_id: i64) -> Option<String> {
    REGISTRY.lock().token_for(node_id, Instant::now())
}

pub fn resolve(presented: &str) -> Option<Grant> {
    REGISTRY.lock().resolve(presented, Instant::now())
}

pub fn revoke(node_id: i64) -> bool {
    REGISTRY.lock().revoke(node_id)
}

pub fn endpoint_url() -> String {
    format!(
        "http://localhost:{}/mcp",
        crate::http_server::current_http_port()
    )
}

pub fn apply_to_command(
    cmd: &mut portable_pty::CommandBuilder,
    env_type: crate::models::EnvType,
    node_id: i64,
) {
    let Some(token) = token_for(node_id) else {
        return;
    };
    cmd.env(TOKEN_VARIABLE, token);
    cmd.env(URL_VARIABLE, endpoint_url());
    if !matches!(
        env_type,
        crate::models::EnvType::Wsl | crate::models::EnvType::WindowsInterop
    ) {
        return;
    }
    let direction = if env_type == crate::models::EnvType::WindowsInterop {
        "/w"
    } else {
        "/u"
    };
    let mut wslenv = cmd
        .get_env("WSLENV")
        .map(|value| value.to_string_lossy().into_owned())
        .or_else(|| std::env::var("WSLENV").ok())
        .unwrap_or_default();
    for name in [TOKEN_VARIABLE, URL_VARIABLE] {
        crate::agent::spawn_environment::append_to_wslenv(&mut wslenv, name, direction);
    }
    cmd.env("WSLENV", wslenv);
}
