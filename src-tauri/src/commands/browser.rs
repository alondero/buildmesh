use std::path::{Path, PathBuf};

use tauri::{command, AppHandle, Url};

use crate::commands::run_blocking;
use crate::windowing::browser::{self, BrowserAction, BrowserBounds};
use crate::{db, env};

#[command]
pub async fn show_browser(
    app: AppHandle,
    node_id: i64,
    url: String,
    bounds: BrowserBounds,
    cutouts: Vec<BrowserBounds>,
) -> Result<(), String> {
    browser::show(&app, node_id, url, bounds, cutouts).await
}

#[command]
pub async fn hide_browser(app: AppHandle, node_id: i64) -> Result<(), String> {
    browser::hide(&app, node_id).await
}

#[command]
pub async fn navigate_browser(app: AppHandle, node_id: i64, url: String) -> Result<(), String> {
    browser::navigate(&app, node_id, url).await
}

#[command]
pub async fn browser_action(
    app: AppHandle,
    node_id: i64,
    action: BrowserAction,
) -> Result<(), String> {
    browser::act(&app, node_id, action).await
}

#[command]
pub async fn close_browser(app: AppHandle, node_id: Option<i64>) -> Result<(), String> {
    browser::close(&app, node_id).await
}

#[command]
pub async fn open_browser_externally(
    app: AppHandle,
    node_id: i64,
    fallback_url: String,
) -> Result<(), String> {
    let url = browser::current_url(&app, node_id)
        .await?
        .unwrap_or(fallback_url);
    if !browser::is_page_url(&url) {
        return Err(format!("Buildmesh cannot open this address: {url}"));
    }
    run_blocking("open_browser_externally", move || {
        tauri_plugin_opener::open_url(url, None::<&str>).map_err(|error| error.to_string())
    })
    .await
}

#[command]
pub async fn resolve_browser_url(
    mesh_id: i64,
    node_id: Option<i64>,
    target: String,
) -> Result<String, String> {
    run_blocking("resolve_browser_url", move || {
        resolve_browser_url_blocking(mesh_id, node_id, &target)
    })
    .await
}

fn resolve_browser_url_blocking(
    mesh_id: i64,
    node_id: Option<i64>,
    target: &str,
) -> Result<String, String> {
    let base = match node_id {
        Some(id) => {
            let node = db::get_agent_node_by_id(id).map_err(|error| error.to_string())?;
            env::node_working_path(&node).host_path
        }
        None => {
            let mesh = db::get_mesh_by_id(mesh_id).map_err(|error| error.to_string())?;
            env::to_host_path(&mesh.path)
        }
    };
    resolve_target(Path::new(&base), target)
}

fn resolve_target(base: &Path, target: &str) -> Result<String, String> {
    let target = target.trim();
    if target.is_empty() {
        return Err("Enter a web address or an HTML file".into());
    }
    if target.contains("://") {
        return match Url::parse(target) {
            Ok(url) if browser::is_page_url(url.as_str()) => Ok(url.into()),
            _ => Err(format!("Buildmesh cannot open this address: {target}")),
        };
    }
    let (path, suffix) = target.split_at(target.find(['?', '#']).unwrap_or(target.len()));
    if let Some(file) = existing_file(base, target) {
        return file_url(&file, "");
    }
    if let Some(file) = existing_file(base, path) {
        return file_url(&file, suffix);
    }
    if names_local_html(path) {
        return Err(format!(
            "There is no file named {path} in {}",
            base.display()
        ));
    }
    web_url(target).ok_or_else(|| format!("This is not a web address or a file: {target}"))
}

fn existing_file(base: &Path, path: &str) -> Option<PathBuf> {
    let file = base.join(path);
    file.is_file().then_some(file)
}

fn file_url(file: &Path, suffix: &str) -> Result<String, String> {
    let normalized: PathBuf = file.components().collect();
    Url::from_file_path(&normalized)
        .map(|url| format!("{url}{suffix}"))
        .map_err(|()| format!("Could not open {}", file.display()))
}

fn names_local_html(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    if !lower.ends_with(".html") && !lower.ends_with(".htm") {
        return false;
    }
    match path.split_once(['/', '\\']) {
        None => true,
        Some((first, _)) => first.starts_with('.') || !first.contains(['.', ':']),
    }
}

fn web_url(target: &str) -> Option<String> {
    if target.contains(char::is_whitespace)
        || target.contains('\\')
        || target.starts_with(['/', '.'])
    {
        return None;
    }
    let authority = target.split(['/', '?', '#']).next()?;
    let host = if authority.starts_with('[') {
        authority.split_inclusive(']').next()?
    } else {
        authority.split(':').next()?
    };
    let numeric = host.parse::<std::net::Ipv4Addr>().is_ok() || host.starts_with('[');
    let local = host.eq_ignore_ascii_case("localhost") || numeric;
    if !local && !host.contains('.') {
        return None;
    }
    let scheme = if local { "http" } else { "https" };
    Url::parse(&format!("{scheme}://{target}"))
        .ok()
        .map(Into::into)
}

#[cfg(test)]
#[path = "browser_tests.rs"]
mod tests;
