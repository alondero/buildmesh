use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::rc::Rc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Url};
use ts_rs::TS;
use wry::{NewWindowResponse, PageLoadEvent, Rect, WebContext, WebView, WebViewBuilder};

pub const BROWSER_UPDATED_EVENT: &str = "browser-updated";

#[derive(Debug, Clone, Copy, PartialEq, Deserialize, TS)]
#[ts(export, export_to = "BrowserBounds.ts")]
pub struct BrowserBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "BrowserAction.ts")]
pub enum BrowserAction {
    Back,
    Forward,
    Reload,
}

#[derive(Debug, Clone, Default, Serialize, TS)]
#[ts(export, export_to = "BrowserUpdate.ts")]
pub struct BrowserUpdate {
    #[ts(as = "i32")]
    pub node_id: i64,
    pub url: Option<String>,
    pub title: Option<String>,
    pub loading: Option<bool>,
    pub new_window_url: Option<String>,
}

const KEEP_PAGE_OPEN_SCRIPT: &str = "Object.defineProperty(window,'close',{value(){}});";

#[derive(Default)]
struct FileAccess {
    expected: bool,
    opened: HashSet<String>,
}

thread_local! {
    static BROWSERS: RefCell<HashMap<i64, Rc<WebView>>> = RefCell::new(HashMap::new());
    static FILES: RefCell<HashMap<i64, FileAccess>> = RefCell::new(HashMap::new());
}

pub fn is_page_url(url: &str) -> bool {
    Url::parse(url).is_ok_and(|url| matches!(url.scheme(), "http" | "https" | "file"))
}

fn file_key(url: &str) -> Option<String> {
    let mut url = Url::parse(url).ok().filter(|url| url.scheme() == "file")?;
    url.set_fragment(None);
    url.set_query(None);
    Some(url.to_string())
}

fn expect_file(node_id: i64, url: &str) {
    let expected = file_key(url).is_some();
    FILES.with(|files| files.borrow_mut().entry(node_id).or_default().expected = expected);
}

fn cancel_expected_file(node_id: i64) {
    FILES.with(|files| {
        if let Some(access) = files.borrow_mut().get_mut(&node_id) {
            access.expected = false;
        }
    });
}

fn page_url(node_id: i64) -> Option<String> {
    let browser = find(node_id)?;
    browser
        .url()
        .inspect_err(|error| tracing::warn!("browser: could not read the page address: {error}"))
        .ok()
}

fn allow_navigation(node_id: i64, current: Option<&str>, url: &str) -> bool {
    let Some(key) = file_key(url) else {
        return may_navigate(url);
    };
    FILES.with(|files| {
        let mut files = files.borrow_mut();
        let access = files.entry(node_id).or_default();
        let expected = std::mem::take(&mut access.expected);
        let allowed = expected || access.opened.contains(&key) || may_open_from(current, url);
        if allowed {
            access.opened.insert(key);
        } else {
            tracing::warn!("browser: a web page was not allowed to open a file");
        }
        allowed
    })
}

fn may_open_from(opener: Option<&str>, url: &str) -> bool {
    let is_file = |url: &str| Url::parse(url).is_ok_and(|url| url.scheme() == "file");
    is_page_url(url) && (!is_file(url) || opener.is_some_and(is_file))
}

fn may_navigate(url: &str) -> bool {
    Url::parse(url).is_ok_and(|url| {
        matches!(
            url.scheme(),
            "http" | "https" | "file" | "about" | "data" | "blob"
        )
    })
}

fn physical_rect(bounds: BrowserBounds, client: PhysicalSize<u32>) -> Rect {
    let unit = |value: f64| {
        if value.is_finite() {
            value.clamp(0.0, 1.0)
        } else {
            0.0
        }
    };
    let (width, height) = (f64::from(client.width), f64::from(client.height));
    let left = (unit(bounds.x) * width).round();
    let top = (unit(bounds.y) * height).round();
    let right = (unit(bounds.x + bounds.width) * width).round();
    let bottom = (unit(bounds.y + bounds.height) * height).round();
    Rect {
        position: PhysicalPosition::new(left as i32, top as i32).into(),
        size: PhysicalSize::new(
            (right - left).max(1.0) as u32,
            (bottom - top).max(1.0) as u32,
        )
        .into(),
    }
}

#[cfg(any(windows, test))]
fn cutout_edges(
    bounds: BrowserBounds,
    cutouts: &[BrowserBounds],
    client: PhysicalSize<u32>,
) -> Vec<[i32; 4]> {
    let edges = |bounds| {
        let rect = physical_rect(bounds, client);
        let position = rect.position.to_physical::<i32>(1.0);
        let size = rect.size.to_physical::<i32>(1.0);
        [
            position.x,
            position.y,
            position.x + size.width,
            position.y + size.height,
        ]
    };
    let [left, top, ..] = edges(bounds);
    cutouts
        .iter()
        .map(|&cutout| {
            let [l, t, r, b] = edges(cutout);
            [l - left, t - top, r - left, b - top]
        })
        .collect()
}

#[cfg(windows)]
fn apply_cutouts(browser: &WebView, cutouts: &[[i32; 4]]) -> Result<(), String> {
    use windows_sys::Win32::Graphics::Gdi::{
        CombineRgn, CreateRectRgn, DeleteObject, GetWindowRgnBox, SetWindowRgn, RGN_DIFF, RGN_ERROR,
    };
    const EXTENT: i32 = 0x7fff;

    let hwnd = wry::WebViewExtWindows::hwnd(browser).0;
    unsafe {
        let mut current = std::mem::zeroed();
        if cutouts.is_empty() && GetWindowRgnBox(hwnd, &mut current) == RGN_ERROR {
            return Ok(());
        }
        let mut region = std::ptr::null_mut();
        if !cutouts.is_empty() {
            region = CreateRectRgn(0, 0, EXTENT, EXTENT);
            if region.is_null() {
                return Err("Could not create the page region".into());
            }
            for &[left, top, right, bottom] in cutouts {
                let hole = CreateRectRgn(left, top, right, bottom);
                let combined = CombineRgn(region, region, hole, RGN_DIFF);
                DeleteObject(hole);
                if combined == RGN_ERROR {
                    DeleteObject(region);
                    return Err("Could not cut the page region".into());
                }
            }
        }
        if SetWindowRgn(hwnd, region, 1) == 0 {
            if !region.is_null() {
                DeleteObject(region);
            }
            return Err("Could not set the page region".into());
        }
    }
    Ok(())
}

#[cfg(windows)]
fn reveal(
    browser: &WebView,
    bounds: BrowserBounds,
    cutouts: &[BrowserBounds],
    client: PhysicalSize<u32>,
) -> wry::Result<()> {
    if let Err(error) = apply_cutouts(browser, &cutout_edges(bounds, cutouts, client)) {
        tracing::warn!("browser: hiding the page, its cutouts could not be updated: {error}");
        return browser.set_visible(false);
    }
    browser.set_visible(true)
}

#[cfg(not(windows))]
fn reveal(
    browser: &WebView,
    _bounds: BrowserBounds,
    _cutouts: &[BrowserBounds],
    _client: PhysicalSize<u32>,
) -> wry::Result<()> {
    browser.set_visible(true)
}

async fn on_main<T: Send + 'static>(
    app: &AppHandle,
    work: impl FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = sender.send(work(&handle));
    })
    .map_err(|error| error.to_string())?;
    receiver
        .await
        .map_err(|_| "The window closed before the browser responded".to_string())?
}

fn find(node_id: i64) -> Option<Rc<WebView>> {
    BROWSERS.with(|browsers| browsers.borrow().get(&node_id).cloned())
}

fn emit(app: &AppHandle, update: BrowserUpdate) {
    if let Err(error) = app.emit(BROWSER_UPDATED_EVENT, update) {
        tracing::warn!("browser: could not publish an update: {error}");
    }
}

fn create(
    app: &AppHandle,
    node_id: i64,
    url: &str,
    bounds: BrowserBounds,
    data_dir: PathBuf,
) -> Result<WebView, String> {
    let window = app
        .get_webview_window("main")
        .ok_or("The main window is not available")?;
    let client = window.inner_size().map_err(|error| error.to_string())?;
    let mut context = WebContext::new(Some(data_dir));
    let (load_app, title_app, popup_app) = (app.clone(), app.clone(), app.clone());
    let builder = WebViewBuilder::new_with_web_context(&mut context);
    #[cfg(windows)]
    let builder = wry::WebViewBuilderExtWindows::with_additional_browser_args(
        builder,
        "--disable-features=msWebOOUI,msPdfOOUI",
    );
    builder
        .with_url(url)
        .with_bounds(physical_rect(bounds, client))
        .with_focused(false)
        .with_autoplay(false)
        .with_initialization_script(KEEP_PAGE_OPEN_SCRIPT)
        .with_hotkeys_zoom(true)
        .with_back_forward_navigation_gestures(true)
        .with_background_color((255, 255, 255, 255))
        .with_navigation_handler(move |url| {
            allow_navigation(node_id, page_url(node_id).as_deref(), &url)
        })
        .with_new_window_req_handler(move |url, _features| {
            if may_open_from(page_url(node_id).as_deref(), &url) {
                emit(
                    &popup_app,
                    BrowserUpdate {
                        node_id,
                        new_window_url: Some(url),
                        ..Default::default()
                    },
                );
            }
            NewWindowResponse::Deny
        })
        .with_document_title_changed_handler(move |title| {
            emit(
                &title_app,
                BrowserUpdate {
                    node_id,
                    url: page_url(node_id),
                    title: Some(title),
                    ..Default::default()
                },
            );
        })
        .with_on_page_load_handler(move |event, url| {
            emit(
                &load_app,
                BrowserUpdate {
                    node_id,
                    url: Some(url),
                    loading: Some(matches!(event, PageLoadEvent::Started)),
                    ..Default::default()
                },
            );
        })
        .build_as_child(&window)
        .map_err(|error| format!("Could not open the browser: {error}"))
}

pub async fn show(
    app: &AppHandle,
    node_id: i64,
    url: String,
    bounds: BrowserBounds,
    cutouts: Vec<BrowserBounds>,
) -> Result<(), String> {
    if !is_page_url(&url) {
        return Err(format!("Buildmesh cannot open this address: {url}"));
    }
    if !cfg!(windows) && !cutouts.is_empty() {
        return hide(app, node_id).await;
    }
    on_main(app, move |app| {
        if let Some(browser) = find(node_id) {
            let window = app
                .get_webview_window("main")
                .ok_or("The main window is not available")?;
            let client = window.inner_size().map_err(|error| error.to_string())?;
            match browser
                .set_bounds(physical_rect(bounds, client))
                .and_then(|()| reveal(&browser, bounds, &cutouts, client))
            {
                Ok(()) => return Ok(()),
                Err(error) => tracing::warn!("browser: replacing an unusable page: {error}"),
            }
            BROWSERS.with(|browsers| browsers.borrow_mut().remove(&node_id));
        }
        let data_dir = app
            .path()
            .app_local_data_dir()
            .map_err(|error| error.to_string())?
            .join("browser");
        expect_file(node_id, &url);
        let browser = create(app, node_id, &url, bounds, data_dir)
            .inspect_err(|_| cancel_expected_file(node_id))?;
        if !cutouts.is_empty() {
            let window = app
                .get_webview_window("main")
                .ok_or("The main window is not available")?;
            let client = window.inner_size().map_err(|error| error.to_string())?;
            reveal(&browser, bounds, &cutouts, client).map_err(|error| error.to_string())?;
        }
        BROWSERS.with(|browsers| browsers.borrow_mut().insert(node_id, Rc::new(browser)));
        Ok(())
    })
    .await
}

pub async fn hide(app: &AppHandle, node_id: i64) -> Result<(), String> {
    on_main(app, move |app| {
        let Some(browser) = find(node_id) else {
            return Ok(());
        };
        browser
            .set_visible(false)
            .map_err(|error| error.to_string())?;
        focus_app(app)
    })
    .await
}

fn focus_app(app: &AppHandle) -> Result<(), String> {
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    if window.is_focused().unwrap_or(false) {
        window
            .as_ref()
            .set_focus()
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub async fn navigate(app: &AppHandle, node_id: i64, url: String) -> Result<(), String> {
    if !is_page_url(&url) {
        return Err(format!("Buildmesh cannot open this address: {url}"));
    }
    on_main(app, move |_| match find(node_id) {
        Some(browser) => {
            expect_file(node_id, &url);
            browser.load_url(&url).map_err(|error| {
                cancel_expected_file(node_id);
                error.to_string()
            })
        }
        None => Ok(()),
    })
    .await
}

pub async fn act(app: &AppHandle, node_id: i64, action: BrowserAction) -> Result<(), String> {
    on_main(app, move |_| {
        let Some(browser) = find(node_id) else {
            return Ok(());
        };
        match action {
            BrowserAction::Back => browser.evaluate_script("history.back()"),
            BrowserAction::Forward => browser.evaluate_script("history.forward()"),
            BrowserAction::Reload => browser.reload(),
        }
        .map_err(|error| error.to_string())
    })
    .await
}

pub async fn current_url(app: &AppHandle, node_id: i64) -> Result<Option<String>, String> {
    on_main(app, move |_| {
        Ok(page_url(node_id).filter(|url| is_page_url(url)))
    })
    .await
}

pub async fn close(app: &AppHandle, node_id: Option<i64>) -> Result<(), String> {
    on_main(app, move |app| {
        let closed: Vec<Rc<WebView>> = BROWSERS.with(|browsers| {
            let mut browsers = browsers.borrow_mut();
            match node_id {
                Some(id) => browsers.remove(&id).into_iter().collect(),
                None => browsers.drain().map(|(_, browser)| browser).collect(),
            }
        });
        FILES.with(|files| match node_id {
            Some(id) => {
                files.borrow_mut().remove(&id);
            }
            None => files.borrow_mut().clear(),
        });
        if closed.is_empty() {
            return Ok(());
        }
        drop(closed);
        focus_app(app)
    })
    .await
}

#[cfg(test)]
#[path = "browser_tests.rs"]
mod tests;

#[cfg(all(test, windows))]
#[path = "browser_cutout_tests.rs"]
mod cutout_tests;
