use crate::process_util::command_no_window;
use crate::{db, env, preferences};
use base64::Engine;
use serde::Serialize;
use std::fs;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use tauri::command;
use ts_rs::TS;

pub const CHAT_IMAGE_MAX_BYTES: u64 = 10 * 1024 * 1024;
pub const CHAT_PREVIEW_MAX_BYTES: u64 = 1024 * 1024;
const NO_EDITOR: &str =
    "No External editor is set. Choose one in Settings → General to open files from chat.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "ChatFileStatus.ts")]
pub enum ChatFileStatus {
    Ok,
    Missing,
    Outside,
    NotFile,
    TooLarge,
    Unsupported,
}

#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "ChatImage.ts")]
pub struct ChatImage {
    pub status: ChatFileStatus,
    pub mime: Option<String>,
    pub data: Option<String>,
    #[ts(as = "Option<i32>")]
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "ChatFilePreview.ts")]
pub struct ChatFilePreview {
    pub status: ChatFileStatus,
    pub content: Option<String>,
    #[ts(as = "Option<i32>")]
    pub size: Option<u64>,
}

impl ChatImage {
    fn refused(status: ChatFileStatus, size: Option<u64>) -> Self {
        Self {
            status,
            mime: None,
            data: None,
            size,
        }
    }
}

impl ChatFilePreview {
    fn refused(status: ChatFileStatus, size: Option<u64>) -> Self {
        Self {
            status,
            content: None,
            size,
        }
    }
}

fn is_absolute_request(requested: &str) -> bool {
    let bytes = requested.as_bytes();
    requested.starts_with('/')
        || (bytes.len() > 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\'))
}

fn has_scheme(requested: &str) -> bool {
    match requested.split_once(':') {
        Some((scheme, _)) => {
            scheme.len() > 1
                && scheme
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
        }
        None => false,
    }
}

fn normalize(path: &Path) -> Option<Vec<String>> {
    let mut parts: Vec<String> = Vec::new();
    let mut anchored = 0;
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if parts.len() <= anchored {
                    return None;
                }
                parts.pop();
            }
            Component::Prefix(_) | Component::RootDir => {
                parts.push(component_key(component));
                anchored = parts.len();
            }
            Component::Normal(_) => parts.push(component_key(component)),
        }
    }
    Some(parts)
}

fn component_key(component: Component<'_>) -> String {
    let text = component.as_os_str().to_string_lossy();
    if cfg!(windows) {
        text.replace('/', "\\").to_lowercase()
    } else {
        text.into_owned()
    }
}

fn lexically_inside(root: &Path, candidate: &Path) -> bool {
    match (normalize(root), normalize(candidate)) {
        (Some(root), Some(candidate)) => candidate.starts_with(&root),
        _ => false,
    }
}

pub(crate) fn confine(root: &Path, requested: &str) -> Result<PathBuf, ChatFileStatus> {
    let requested = requested.trim();
    if requested.is_empty()
        || requested.starts_with('~')
        || requested.starts_with("//")
        || requested.starts_with("\\\\")
        || has_scheme(requested)
    {
        return Err(ChatFileStatus::Outside);
    }
    let absolute = is_absolute_request(requested);
    let candidate = if absolute {
        PathBuf::from(env::to_host_path(requested))
    } else {
        root.join(requested)
    };
    let lexical = lexically_inside(root, &candidate);
    if !lexical && !absolute {
        return Err(ChatFileStatus::Outside);
    }
    let canonical_root = fs::canonicalize(root).map_err(|_| ChatFileStatus::Missing)?;
    match fs::canonicalize(&candidate) {
        Ok(target) if target.starts_with(&canonical_root) => Ok(simplified(target)),
        Ok(_) => Err(ChatFileStatus::Outside),
        Err(_) if lexical => Err(ChatFileStatus::Missing),
        Err(_) => Err(ChatFileStatus::Outside),
    }
}

fn simplified(path: PathBuf) -> PathBuf {
    if !cfg!(windows) {
        return path;
    }
    let text = path.to_string_lossy();
    if let Some(share) = text.strip_prefix("\\\\?\\UNC\\") {
        return PathBuf::from(format!("\\\\{share}"));
    }
    match text.strip_prefix("\\\\?\\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => path,
    }
}

fn confine_file(root: &Path, requested: &str) -> Result<(PathBuf, u64), ChatFileStatus> {
    let path = confine(root, requested)?;
    let metadata = fs::metadata(&path).map_err(|_| ChatFileStatus::Missing)?;
    if !metadata.is_file() {
        return Err(ChatFileStatus::NotFile);
    }
    Ok((path, metadata.len()))
}

fn read_limited(path: &Path, limit: u64) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn looks_like_svg(bytes: &[u8]) -> bool {
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]);
    let mut rest = head.trim_start_matches('\u{feff}').trim_start();
    loop {
        let (open, close) = if rest.starts_with("<?") {
            ("<?", "?>")
        } else if rest.starts_with("<!--") {
            ("<!--", "-->")
        } else if rest.starts_with("<!") {
            ("<!", ">")
        } else {
            break;
        };
        match rest[open.len()..].find(close) {
            Some(end) => rest = rest[open.len() + end + close.len()..].trim_start(),
            None => return false,
        }
    }
    rest.strip_prefix("<svg")
        .is_some_and(|after| after.starts_with(|c: char| c.is_whitespace() || c == '>' || c == '/'))
}

fn sniff_image(path: &Path, bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    let svg_name = path
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("svg"));
    (svg_name && looks_like_svg(bytes)).then_some("image/svg+xml")
}

pub(crate) fn read_image_at(root: &Path, requested: &str, limit: u64) -> ChatImage {
    let (path, size) = match confine_file(root, requested) {
        Ok(found) => found,
        Err(status) => return ChatImage::refused(status, None),
    };
    if size > limit {
        return ChatImage::refused(ChatFileStatus::TooLarge, Some(size));
    }
    let Ok(bytes) = read_limited(&path, limit) else {
        return ChatImage::refused(ChatFileStatus::Missing, None);
    };
    if bytes.len() as u64 > limit {
        return ChatImage::refused(ChatFileStatus::TooLarge, Some(bytes.len() as u64));
    }
    match sniff_image(&path, &bytes) {
        Some(mime) => ChatImage {
            status: ChatFileStatus::Ok,
            mime: Some(mime.to_string()),
            data: Some(base64::engine::general_purpose::STANDARD.encode(&bytes)),
            size: Some(bytes.len() as u64),
        },
        None => ChatImage::refused(ChatFileStatus::Unsupported, Some(bytes.len() as u64)),
    }
}

pub(crate) fn read_preview_at(root: &Path, requested: &str, limit: u64) -> ChatFilePreview {
    let (path, size) = match confine_file(root, requested) {
        Ok(found) => found,
        Err(status) => return ChatFilePreview::refused(status, None),
    };
    if size > limit {
        return ChatFilePreview::refused(ChatFileStatus::TooLarge, Some(size));
    }
    let Ok(bytes) = read_limited(&path, limit) else {
        return ChatFilePreview::refused(ChatFileStatus::Missing, None);
    };
    let size = bytes.len() as u64;
    if size > limit {
        return ChatFilePreview::refused(ChatFileStatus::TooLarge, Some(size));
    }
    if bytes[..bytes.len().min(8192)].contains(&0) {
        return ChatFilePreview::refused(ChatFileStatus::Unsupported, Some(size));
    }
    match String::from_utf8(bytes) {
        Ok(content) => ChatFilePreview {
            status: ChatFileStatus::Ok,
            content: Some(content),
            size: Some(size),
        },
        Err(_) => ChatFilePreview::refused(ChatFileStatus::Unsupported, Some(size)),
    }
}

fn refusal_message(requested: &str, status: ChatFileStatus) -> String {
    match status {
        ChatFileStatus::Outside => {
            format!("{requested} is outside this checkout, so chat does not open it.")
        }
        ChatFileStatus::NotFile => format!("{requested} is a folder, not a file."),
        _ => format!("{requested} is not in this checkout."),
    }
}

pub(crate) fn open_confined_in_editor(
    root: &Path,
    requested: &str,
    editor: Option<&str>,
    spawn: impl FnOnce(&str, &Path) -> io::Result<()>,
) -> Result<(), String> {
    let editor = editor
        .map(str::trim)
        .filter(|editor| !editor.is_empty())
        .ok_or_else(|| NO_EDITOR.to_string())?;
    let (target, _) =
        confine_file(root, requested).map_err(|status| refusal_message(requested, status))?;
    spawn(editor, &target)
        .map_err(|error| format!("Could not start the External editor `{editor}`: {error}"))
}

fn spawn_editor(editor: &str, target: &Path) -> io::Result<()> {
    let program = which::which(editor)
        .map_err(|error| io::Error::new(io::ErrorKind::NotFound, error.to_string()))?;
    let mut child = command_no_window(program)
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

fn chat_root(mesh_id: i64, node_id: Option<i64>) -> Result<PathBuf, String> {
    match node_id {
        Some(node_id) => {
            let node = db::get_agent_node_by_id(node_id)
                .map_err(|error| format!("node {node_id} not found: {error}"))?;
            if node.mesh_id != mesh_id {
                return Err(format!("node {node_id} is not in mesh {mesh_id}"));
            }
            Ok(PathBuf::from(env::node_git_path(&node).host_path))
        }
        None => {
            let mesh = db::get_mesh_by_id(mesh_id)
                .map_err(|error| format!("mesh {mesh_id} not found: {error}"))?;
            Ok(PathBuf::from(env::to_host_path(&mesh.path)))
        }
    }
}

fn read_chat_image_blocking(
    mesh_id: i64,
    node_id: Option<i64>,
    path: String,
) -> Result<ChatImage, String> {
    Ok(read_image_at(
        &chat_root(mesh_id, node_id)?,
        &path,
        CHAT_IMAGE_MAX_BYTES,
    ))
}

fn read_chat_file_preview_blocking(
    mesh_id: i64,
    node_id: Option<i64>,
    path: String,
) -> Result<ChatFilePreview, String> {
    Ok(read_preview_at(
        &chat_root(mesh_id, node_id)?,
        &path,
        CHAT_PREVIEW_MAX_BYTES,
    ))
}

fn open_chat_file_in_editor_blocking(
    mesh_id: i64,
    node_id: Option<i64>,
    path: String,
) -> Result<(), String> {
    let root = chat_root(mesh_id, node_id)?;
    let editor = preferences::load()?.external_editor;
    open_confined_in_editor(&root, &path, editor.as_deref(), spawn_editor)
}

#[command]
pub async fn read_chat_image(
    mesh_id: i64,
    node_id: Option<i64>,
    path: String,
) -> Result<ChatImage, String> {
    crate::commands::run_blocking("read_chat_image", move || {
        read_chat_image_blocking(mesh_id, node_id, path)
    })
    .await
}

#[command]
pub async fn read_chat_file_preview(
    mesh_id: i64,
    node_id: Option<i64>,
    path: String,
) -> Result<ChatFilePreview, String> {
    crate::commands::run_blocking("read_chat_file_preview", move || {
        read_chat_file_preview_blocking(mesh_id, node_id, path)
    })
    .await
}

#[command]
pub async fn open_chat_file_in_editor(
    mesh_id: i64,
    node_id: Option<i64>,
    path: String,
) -> Result<(), String> {
    crate::commands::run_blocking("open_chat_file_in_editor", move || {
        open_chat_file_in_editor_blocking(mesh_id, node_id, path)
    })
    .await
}

#[cfg(test)]
#[path = "chat_files_tests.rs"]
mod tests;
