use std::sync::atomic::{AtomicU64, Ordering};
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{take_pwstr, ProcessFailedEventHandler};
use windows_core::{Interface, PWSTR};

static FAILURES: AtomicU64 = AtomicU64::new(0);

pub(super) fn failure_count() -> u64 {
    FAILURES.load(Ordering::Relaxed)
}

pub(crate) fn subscribe(window: &tauri::WebviewWindow) {
    if !super::diagnostics_enabled() {
        return;
    }
    if let Err(error) = window.with_webview(|webview| {
        let result = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| attach(&core))
        };
        if let Err(error) = result {
            tracing::warn!(%error, "WebView2 ProcessFailed subscription failed");
        }
    }) {
        tracing::warn!(%error, "Could not access the WebView2 for crash diagnostics");
    }
}

unsafe fn attach(webview: &ICoreWebView2) -> windows_core::Result<()> {
    let handler = ProcessFailedEventHandler::create(Box::new(|_, args| {
        FAILURES.fetch_add(1, Ordering::Relaxed);
        unsafe { record(args.as_ref()) };
        Ok(())
    }));
    let mut token = 0;
    unsafe { webview.add_ProcessFailed(&handler, &mut token) }
}

unsafe fn record(args: Option<&ICoreWebView2ProcessFailedEventArgs>) {
    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
    let mut reason = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
    let mut exit_code = 0;
    let mut description = PWSTR::null();
    let kind = args
        .and_then(|args| unsafe { args.ProcessFailedKind(&mut kind) }.ok())
        .map(|()| kind_name(kind));
    let extended = args.and_then(|args| args.cast::<ICoreWebView2ProcessFailedEventArgs2>().ok());
    let reason = extended
        .as_ref()
        .and_then(|args| unsafe { args.Reason(&mut reason) }.ok())
        .map(|()| reason_name(reason));
    let exit_code = extended
        .as_ref()
        .and_then(|args| unsafe { args.ExitCode(&mut exit_code) }.ok())
        .map(|()| exit_code.to_string());
    let description = extended
        .as_ref()
        .and_then(|args| unsafe { args.ProcessDescription(&mut description) }.ok())
        .map(|()| take_pwstr(description));

    tracing::error!(
        git_sha = env!("GIT_SHA"),
        kind = %kind.as_deref().unwrap_or("unavailable"),
        reason = %reason.as_deref().unwrap_or("unavailable"),
        exit_code = %exit_code.as_deref().unwrap_or("unavailable"),
        process_description = ?description.as_deref().unwrap_or("unavailable"),
        "WebView2 ProcessFailed"
    );
}

fn kind_name(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> String {
    match kind {
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => "BrowserProcessExited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => "RenderProcessExited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => "RenderProcessUnresponsive",
        COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED => "FrameRenderProcessExited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED => "GpuProcessExited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED => "UtilityProcessExited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_SANDBOX_HELPER_PROCESS_EXITED => {
            "SandboxHelperProcessExited"
        }
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_PLUGIN_PROCESS_EXITED => "PpapiPluginProcessExited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_BROKER_PROCESS_EXITED => "PpapiBrokerProcessExited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED => "UnknownProcessExited",
        _ => return format!("Unknown({})", kind.0),
    }
    .to_owned()
}

fn reason_name(reason: COREWEBVIEW2_PROCESS_FAILED_REASON) -> String {
    match reason {
        COREWEBVIEW2_PROCESS_FAILED_REASON_UNEXPECTED => "Unexpected",
        COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE => "Unresponsive",
        COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED => "Terminated",
        COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED => "Crashed",
        COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED => "LaunchFailed",
        COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY => "OutOfMemory",
        COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED => "ProfileDeleted",
        _ => return format!("Unknown({})", reason.0),
    }
    .to_owned()
}
