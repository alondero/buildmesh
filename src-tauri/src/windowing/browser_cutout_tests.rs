use std::num::NonZeroIsize;
use std::time::{Duration, Instant};

use windows_sys::Win32::{
    Foundation::HWND,
    Graphics::Gdi::{GetDC, GetPixel, ReleaseDC},
    UI::{
        Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_MOUSE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
        },
        WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, DispatchMessageW, MsgWaitForMultipleObjects,
            PeekMessageW, SetCursorPos, TranslateMessage, PM_REMOVE, QS_ALLINPUT, WS_CLIPCHILDREN,
            WS_EX_TOPMOST, WS_POPUP, WS_VISIBLE,
        },
    },
};
use wry::raw_window_handle::{
    HandleError, HasWindowHandle, RawWindowHandle, Win32WindowHandle, WindowHandle,
};

use super::*;

const ORIGIN: i32 = 60;
const APP: &str = "<body style='margin:0;background:#f00'><script>
let armed = false;
onpointerdown = () => { armed = true; document.body.style.background = '#ff0'; };
onblur = () => { if (armed) document.body.style.background = '#0f0'; };
</script></body>";
const PAGE: &str = "<body style='margin:0;background:#00f'></body>";

const RED: [bool; 3] = [true, false, false];
const YELLOW: [bool; 3] = [true, true, false];
const GREEN: [bool; 3] = [false, true, false];
const BLUE: [bool; 3] = [false, false, true];
const MAGENTA: [bool; 3] = [true, false, true];

struct Host(HWND);

impl HasWindowHandle for Host {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
        let hwnd = NonZeroIsize::new(self.0 as isize).ok_or(HandleError::Unavailable)?;
        let handle = RawWindowHandle::Win32(Win32WindowHandle::new(hwnd));
        Ok(unsafe { WindowHandle::borrow_raw(handle) })
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        unsafe { DestroyWindow(self.0) };
    }
}

fn pixel(x: i32, y: i32) -> [u8; 3] {
    unsafe {
        let screen = GetDC(std::ptr::null_mut());
        let color = GetPixel(screen, ORIGIN + x, ORIGIN + y);
        ReleaseDC(std::ptr::null_mut(), screen);
        [color as u8, (color >> 8) as u8, (color >> 16) as u8]
    }
}

fn pump() {
    unsafe {
        let mut message = std::mem::zeroed();
        while PeekMessageW(&mut message, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        MsgWaitForMultipleObjects(0, std::ptr::null(), 0, 15, QS_ALLINPUT);
    }
}

fn expect_screen(step: &str, expected: &[(i32, i32, [bool; 3])]) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        pump();
        let seen: Vec<_> = expected.iter().map(|&(x, y, _)| pixel(x, y)).collect();
        let matches = seen.iter().zip(expected).all(|(seen, (_, _, wanted))| {
            seen.iter()
                .zip(wanted)
                .all(|(&channel, &on)| if on { channel > 200 } else { channel < 55 })
        });
        if matches {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "{step}: wanted {expected:?}, the screen shows {seen:?}"
        );
    }
}

fn click(x: i32, y: i32) {
    unsafe {
        SetCursorPos(ORIGIN + x, ORIGIN + y);
        for flags in [MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP] {
            let mut input: INPUT = std::mem::zeroed();
            input.r#type = INPUT_MOUSE;
            input.Anonymous.mi.dwFlags = flags;
            assert_eq!(SendInput(1, &input, std::mem::size_of::<INPUT>() as i32), 1);
        }
    }
}

fn webview(host: &Host, html: &str, context: &mut WebContext, rect: [i32; 4]) -> WebView {
    let [x, y, width, height] = rect;
    WebViewBuilder::new_with_web_context(context)
        .with_html(html)
        .with_focused(false)
        .with_bounds(Rect {
            position: PhysicalPosition::new(x, y).into(),
            size: PhysicalSize::new(width as u32, height as u32).into(),
        })
        .build_as_child(host)
        .unwrap()
}

#[test]
#[ignore = "opens a window and moves the pointer; needs a Windows desktop with WebView2"]
fn a_tooltip_cutout_shows_the_app_while_the_page_keeps_rendering() {
    let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
    let host = Host(unsafe {
        CreateWindowExW(
            WS_EX_TOPMOST,
            class.as_ptr(),
            std::ptr::null(),
            WS_POPUP | WS_VISIBLE | WS_CLIPCHILDREN,
            ORIGIN,
            ORIGIN,
            600,
            400,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null(),
        )
    });
    assert!(!host.0.is_null());
    let profile = tempfile::tempdir().unwrap();
    let mut context = WebContext::new(Some(profile.path().to_path_buf()));
    let _app = webview(&host, APP, &mut context, [0, 0, 600, 400]);
    let page = webview(&host, PAGE, &mut context, [100, 100, 400, 200]);
    expect_screen(
        "no cutout",
        &[(50, 50, RED), (200, 200, BLUE), (440, 200, BLUE)],
    );

    apply_cutouts(&page, &[[300, 50, 380, 150]]).unwrap();
    expect_screen(
        "open",
        &[
            (440, 200, RED),
            (404, 154, RED),
            (476, 246, RED),
            (396, 200, BLUE),
            (484, 200, BLUE),
            (440, 146, BLUE),
            (440, 254, BLUE),
        ],
    );

    apply_cutouts(&page, &[[200, 50, 280, 150]]).unwrap();
    expect_screen("moved", &[(340, 200, RED), (440, 200, BLUE)]);

    page.evaluate_script("document.body.style.background = '#f0f'")
        .unwrap();
    expect_screen(
        "page repaints around the cutout",
        &[(200, 200, MAGENTA), (440, 200, MAGENTA), (340, 200, RED)],
    );

    click(50, 50);
    expect_screen("app clicked", &[(50, 50, YELLOW), (340, 200, YELLOW)]);
    click(200, 200);
    expect_screen(
        "page click blurs the app",
        &[(50, 50, GREEN), (340, 200, GREEN)],
    );

    apply_cutouts(&page, &[]).unwrap();
    expect_screen("closed", &[(340, 200, MAGENTA), (440, 200, MAGENTA)]);
}
