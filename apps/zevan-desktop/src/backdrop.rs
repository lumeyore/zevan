//! Windows 11 opaque frameless window chrome (rounded corners + DWM dark-mode sync) and preload script

use serde::Serialize;

/// Backdrop capability snapshot returned to the main window UI
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowBackdropSupport {
    pub(crate) native_acrylic: bool,
    pub(crate) backdrop: &'static str,
}

impl WindowBackdropSupport {
    /// Returns the opaque shell backdrop capability descriptor.
    pub(crate) const fn opaque() -> Self {
        Self {
            native_acrylic: false,
            backdrop: "none",
        }
    }
}

/// Builds the preload script exposing native backdrop availability and unblocking hidden-window first-frame reveal
pub(crate) fn build_backdrop_init_script(native_backdrop: bool) -> String {
    format!(
        r#"window.__ZEVAN_NATIVE_ACRYLIC__ = {native_backdrop};
(function () {{
  var sent = false;
  var notify = function () {{
    if (sent) return;
    var invoke = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
    if (typeof invoke !== 'function') return;
    sent = true;
    Promise.resolve(invoke('notify_main_window_ready')).catch(function () {{}});
  }};
  var scheduleAfterCommit = function () {{
    if (sent) return;
    if (typeof MessageChannel === 'function') {{
      var ch1 = new MessageChannel();
      ch1.port1.onmessage = function () {{
        var ch2 = new MessageChannel();
        ch2.port1.onmessage = notify;
        ch2.port2.postMessage(null);
      }};
      ch1.port2.postMessage(null);
    }} else {{
      setTimeout(notify, 0);
    }}
  }};
  var watchRoot = function () {{
    var root = document.getElementById('root');
    if (!root) {{
      setTimeout(watchRoot, 16);
      return;
    }}
    if (root.childElementCount > 0) {{
      scheduleAfterCommit();
      return;
    }}
    var observer = new MutationObserver(function () {{
      if (root.childElementCount > 0) {{
        observer.disconnect();
        scheduleAfterCommit();
      }}
    }});
    observer.observe(root, {{ childList: true }});
  }};
  if (document.readyState === 'loading') {{
    document.addEventListener('DOMContentLoaded', watchRoot, {{ once: true }});
  }} else {{
    watchRoot();
  }}
}})();"#,
    )
}

/// Applies `DWMWA_USE_IMMERSIVE_DARK_MODE` directly to a Win32 HWND without enabling translucent backdrop
#[cfg(windows)]
#[expect(
    unsafe_code,
    reason = "Win32 DwmSetWindowAttribute updates DWMWA_USE_IMMERSIVE_DARK_MODE directly on HWND"
)]
pub(crate) fn apply_hwnd_immersive_dark_mode(
    hwnd: windows::Win32::Foundation::HWND,
    dark: bool,
) -> bool {
    use std::{ffi::c_void, mem::size_of};
    use windows::Win32::Graphics::Dwm::{DWMWA_USE_IMMERSIVE_DARK_MODE, DwmSetWindowAttribute};
    use windows::core::BOOL;

    let dark_flag = BOOL::from(dark);
    // SAFETY: hwnd is a valid window handle and dark_flag lives on the stack
    unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            (&raw const dark_flag).cast::<c_void>(),
            size_of::<BOOL>() as u32,
        )
        .is_ok()
    }
}

/// Applies Windows 11 rounded corners and immersive dark-mode border polarity on an opaque HWND
#[cfg(windows)]
#[expect(
    unsafe_code,
    reason = "Win32 DwmSetWindowAttribute configures rounded corners and dark mode on an opaque HWND"
)]
pub(crate) fn apply_hwnd_opaque_chrome(
    hwnd: windows::Win32::Foundation::HWND,
    dark: bool,
    flush: bool,
) {
    use std::{ffi::c_void, mem::size_of};
    use windows::Win32::Graphics::Dwm::{
        DWM_WINDOW_CORNER_PREFERENCE, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND, DwmFlush,
        DwmSetWindowAttribute,
    };

    let _ = apply_hwnd_immersive_dark_mode(hwnd, dark);
    let corner_pref: DWM_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND;
    // SAFETY: hwnd is a valid window handle and corner_pref lives on the stack
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            (&raw const corner_pref).cast::<c_void>(),
            size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
        );
        if flush {
            let _ = DwmFlush();
        }
    }
}

/// Configures Windows 11 rounded corners and dark-mode border polarity on an opaque main window
#[cfg(windows)]
pub(crate) fn apply_window_opaque_chrome(window: &tauri::WebviewWindow, dark: bool) {
    use windows::Win32::Foundation::HWND;

    let Ok(raw_hwnd) = window.hwnd() else {
        return;
    };
    let flush = window.is_visible().unwrap_or(false);
    apply_hwnd_opaque_chrome(HWND(raw_hwnd.0), dark, flush);
}

/// No-op on non-Windows hosts where Tauri theme sync handles appearance natively
#[cfg(not(windows))]
pub(crate) fn apply_window_opaque_chrome(_window: &tauri::WebviewWindow, _dark: bool) {}

/// Synchronizes `DWMWA_USE_IMMERSIVE_DARK_MODE` on Windows and flushes DWM only when the window is visible
#[cfg(windows)]
#[expect(
    unsafe_code,
    reason = "Win32 DwmFlush commits the updated DWMWA_USE_IMMERSIVE_DARK_MODE attribute before IPC returns"
)]
pub(crate) fn apply_window_immersive_dark_mode(window: &tauri::WebviewWindow, dark: bool) {
    use windows::Win32::{Foundation::HWND, Graphics::Dwm::DwmFlush};

    let Ok(raw_hwnd) = window.hwnd() else {
        return;
    };
    if apply_hwnd_immersive_dark_mode(HWND(raw_hwnd.0), dark)
        && window.is_visible().unwrap_or(false)
    {
        // SAFETY: DwmFlush synchronizes with the next DWM composition frame without pointer arguments
        unsafe {
            let _ = DwmFlush();
        }
    }
}

/// No-op on non-Windows hosts where Tauri theme sync handles appearance natively
#[cfg(not(windows))]
pub(crate) fn apply_window_immersive_dark_mode(_window: &tauri::WebviewWindow, _dark: bool) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opaque_backdrop_dto_and_preload_script_format() {
        let inactive = WindowBackdropSupport::opaque();
        assert_eq!(
            serde_json::to_value(inactive).unwrap(),
            serde_json::json!({ "nativeAcrylic": false, "backdrop": "none" })
        );

        let false_script = build_backdrop_init_script(false);
        assert!(false_script.starts_with("window.__ZEVAN_NATIVE_ACRYLIC__ = false;"));
        assert!(false_script.contains("notify_main_window_ready"));
        assert!(false_script.contains("MessageChannel"));
        assert!(false_script.contains("MutationObserver"));
    }

    #[cfg(windows)]
    #[test]
    #[expect(
        unsafe_code,
        reason = "verifies real Win11 opaque HWND rounded corners and bidirectional DWMWA_USE_IMMERSIVE_DARK_MODE sync"
    )]
    fn windows_opaque_chrome_sets_rounded_corners_and_syncs_dark_mode() {
        use std::{ffi::c_void, mem::size_of};
        use windows::Win32::{
            Foundation::HWND,
            Graphics::Dwm::{
                DWM_WINDOW_CORNER_PREFERENCE, DWMWA_USE_IMMERSIVE_DARK_MODE,
                DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND, DwmGetWindowAttribute,
            },
            UI::WindowsAndMessaging::{
                CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE, WS_OVERLAPPEDWINDOW,
            },
        };
        use windows::core::{BOOL, w};

        struct HiddenTestWindow(HWND);
        impl Drop for HiddenTestWindow {
            fn drop(&mut self) {
                unsafe {
                    let _ = DestroyWindow(self.0);
                }
            }
        }

        let hwnd = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("STATIC"),
                w!(""),
                WS_OVERLAPPEDWINDOW,
                0,
                0,
                120,
                120,
                None,
                None,
                None,
                None,
            )
        }
        .expect("create hidden Win32 test window");
        let win = HiddenTestWindow(hwnd);

        apply_hwnd_opaque_chrome(win.0, false, false);

        let read_dark = |target: HWND| -> bool {
            let mut val = BOOL::from(false);
            unsafe {
                DwmGetWindowAttribute(
                    target,
                    DWMWA_USE_IMMERSIVE_DARK_MODE,
                    (&raw mut val).cast::<c_void>(),
                    size_of::<BOOL>() as u32,
                )
            }
            .expect("read DWMWA_USE_IMMERSIVE_DARK_MODE");
            val.as_bool()
        };

        let read_corner = |target: HWND| -> DWM_WINDOW_CORNER_PREFERENCE {
            let mut val = DWM_WINDOW_CORNER_PREFERENCE::default();
            unsafe {
                DwmGetWindowAttribute(
                    target,
                    DWMWA_WINDOW_CORNER_PREFERENCE,
                    (&raw mut val).cast::<c_void>(),
                    size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
                )
            }
            .expect("read DWMWA_WINDOW_CORNER_PREFERENCE");
            val
        };

        assert!(!read_dark(win.0));
        assert_eq!(read_corner(win.0), DWMWCP_ROUND);

        assert!(apply_hwnd_immersive_dark_mode(win.0, true));
        assert!(read_dark(win.0));
        assert_eq!(read_corner(win.0), DWMWCP_ROUND);

        assert!(apply_hwnd_immersive_dark_mode(win.0, false));
        assert!(!read_dark(win.0));
        assert_eq!(read_corner(win.0), DWMWCP_ROUND);
    }
}
