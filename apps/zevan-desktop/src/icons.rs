//! Process-level decoded cache for desktop app icons and tray icon loading.

use std::sync::OnceLock;
#[cfg(windows)]
use std::sync::atomic::AtomicI8;
#[cfg(test)]
use std::sync::atomic::AtomicUsize;
#[cfg(any(windows, test))]
use std::sync::atomic::Ordering;

use tauri::image::Image;

struct DecodedIcon {
    rgba: Vec<u8>,
    width: u32,
    height: u32,
}

static CACHED_APP_ICON: OnceLock<Result<DecodedIcon, String>> = OnceLock::new();
#[cfg(test)]
static APP_ICON_DECODE_COUNT: AtomicUsize = AtomicUsize::new(0);

#[cfg(any(windows, test))]
const APP_ICO_BYTES: &[u8] = include_bytes!("../icons/icon.ico");
#[cfg(any(windows, test))]
const TRAY_WIN_LIGHT_BYTES: &[u8] = include_bytes!("../icons/tray-win-light.png");
#[cfg(any(windows, test))]
const TRAY_WIN_DARK_BYTES: &[u8] = include_bytes!("../icons/tray-win-dark.png");
#[cfg(any(not(windows), test))]
const TRAY_TEMPLATE_BYTES: &[u8] = include_bytes!("../icons/tray.png");
#[cfg(windows)]
static LAST_WINDOWS_TRAY_LIGHT: AtomicI8 = AtomicI8::new(-1);

/// Selects the best-matching icon image payload from a multi-size `.ico` binary for `target_px`.
#[cfg(any(windows, test))]
pub(crate) fn select_ico_frame(ico: &[u8], target_px: u32) -> Option<&[u8]> {
    if ico.len() < 6 {
        return None;
    }
    let reserved = u16::from_le_bytes([ico[0], ico[1]]);
    let icon_type = u16::from_le_bytes([ico[2], ico[3]]);
    let count = usize::from(u16::from_le_bytes([ico[4], ico[5]]));
    if reserved != 0 || icon_type != 1 || count == 0 {
        return None;
    }
    let dir_end = 6usize.checked_add(count.checked_mul(16)?)?;
    if ico.len() < dir_end {
        return None;
    }

    let mut best_ge: Option<(u32, &[u8])> = None;
    let mut best_lt: Option<(u32, &[u8])> = None;

    for idx in 0..count {
        let base = 6 + idx * 16;
        let width = match ico[base] {
            0 => 256u32,
            w => u32::from(w),
        };
        let size =
            u32::from_le_bytes([ico[base + 8], ico[base + 9], ico[base + 10], ico[base + 11]])
                as usize;
        let offset = u32::from_le_bytes([
            ico[base + 12],
            ico[base + 13],
            ico[base + 14],
            ico[base + 15],
        ]) as usize;
        let end = offset.checked_add(size)?;
        if size == 0 || end > ico.len() {
            continue;
        }
        let frame = &ico[offset..end];
        if width >= target_px {
            if best_ge.is_none_or(|(best_w, _)| width < best_w) {
                best_ge = Some((width, frame));
            }
        } else if best_lt.is_none_or(|(best_w, _)| width > best_w) {
            best_lt = Some((width, frame));
        }
    }

    best_ge.or(best_lt).map(|(_, frame)| frame)
}

/// Applies DPI-matched `ICON_BIG` (taskbar/Alt+Tab) and `ICON_SMALL` (titlebar) Win32 icons to a window.
#[cfg(windows)]
#[expect(
    unsafe_code,
    reason = "tao leaves WM_SETICON ICON_BIG unset; Win32 CreateIconFromResourceEx/SendMessageW sets crisp taskbar HICONs"
)]
pub(crate) fn apply_windows_window_icons(window: &tauri::WebviewWindow) {
    use windows::Win32::{
        Foundation::{HWND, LPARAM, WPARAM},
        UI::WindowsAndMessaging::{
            CreateIconFromResourceEx, GetSystemMetrics, ICON_BIG, ICON_SMALL, LR_DEFAULTCOLOR,
            SM_CXICON, SM_CXSMICON, SM_CYICON, SM_CYSMICON, SendMessageW, WM_SETICON,
        },
    };

    static CACHED_HICONS: OnceLock<(isize, isize)> = OnceLock::new();

    let (big_hicon, small_hicon) = *CACHED_HICONS.get_or_init(|| {
        // SAFETY: Querying system metrics and creating process-lifetime HICONs from embedded ICO bytes.
        unsafe {
            let big_w = GetSystemMetrics(SM_CXICON).max(32);
            let big_h = GetSystemMetrics(SM_CYICON).max(32);
            let small_w = GetSystemMetrics(SM_CXSMICON).max(16);
            let small_h = GetSystemMetrics(SM_CYSMICON).max(16);

            let create_hicon = |label: &str, w: i32, h: i32| -> isize {
                let Some(frame) = select_ico_frame(APP_ICO_BYTES, w as u32) else {
                    tracing::warn!(
                        icon = label,
                        width = w,
                        height = h,
                        "no matching frame found in embedded icon.ico"
                    );
                    return 0;
                };
                match CreateIconFromResourceEx(frame, true, 0x0003_0000, w, h, LR_DEFAULTCOLOR) {
                    Ok(handle) => handle.0 as isize,
                    Err(err) => {
                        tracing::warn!(
                            icon = label,
                            width = w,
                            height = h,
                            %err,
                            "CreateIconFromResourceEx failed"
                        );
                        0
                    }
                }
            };

            let big = create_hicon("ICON_BIG", big_w, big_h);
            let small = create_hicon("ICON_SMALL", small_w, small_h);

            (big, small)
        }
    });

    let Ok(raw_hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = HWND(raw_hwnd.0);
    // SAFETY: `hwnd` is a live Tauri window handle and cached HICONs stay valid for the process lifetime.
    unsafe {
        if big_hicon != 0 {
            let _ = SendMessageW(
                hwnd,
                WM_SETICON,
                Some(WPARAM(ICON_BIG as usize)),
                Some(LPARAM(big_hicon)),
            );
        }
        if small_hicon != 0 {
            let _ = SendMessageW(
                hwnd,
                WM_SETICON,
                Some(WPARAM(ICON_SMALL as usize)),
                Some(LPARAM(small_hicon)),
            );
        }
    }
}

/// Loads and caches the decoded desktop window app icon for the process lifetime.
pub(crate) fn load_app_icon() -> tauri::Result<Image<'static>> {
    let cached = CACHED_APP_ICON.get_or_init(|| {
        #[cfg(test)]
        APP_ICON_DECODE_COUNT.fetch_add(1, Ordering::Relaxed);
        let img = Image::from_bytes(include_bytes!("../icons/icon.png"))
            .map_err(|err| err.to_string())?;
        Ok(DecodedIcon {
            rgba: img.rgba().to_vec(),
            width: img.width(),
            height: img.height(),
        })
    });
    match cached {
        Ok(icon) => Ok(Image::new_owned(icon.rgba.clone(), icon.width, icon.height)),
        Err(msg) => Err(tauri::Error::Io(std::io::Error::other(msg.clone()))),
    }
}

/// Selects the colored transparent-background Windows tray PNG matching taskbar light/dark polarity.
#[cfg(any(windows, test))]
pub(crate) fn select_windows_tray_icon_bytes(taskbar_is_light: bool) -> &'static [u8] {
    if taskbar_is_light {
        TRAY_WIN_LIGHT_BYTES
    } else {
        TRAY_WIN_DARK_BYTES
    }
}

/// Queries whether the Windows system taskbar currently uses the light theme.
#[cfg(windows)]
fn is_windows_taskbar_light() -> bool {
    use winreg::{RegKey, enums::HKEY_CURRENT_USER};
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok(key) = hkcu.open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
    else {
        return false;
    };
    matches!(key.get_value::<u32, _>("SystemUsesLightTheme"), Ok(1))
}

/// Loads the system tray icon: colored H1 lightning on Windows, monochrome template on macOS/Linux.
pub(crate) fn load_tray_icon() -> tauri::Result<Image<'static>> {
    #[cfg(windows)]
    {
        let light = is_windows_taskbar_light();
        LAST_WINDOWS_TRAY_LIGHT.store(i8::from(light), Ordering::Relaxed);
        let img = Image::from_bytes(select_windows_tray_icon_bytes(light))?;
        Ok(img.to_owned())
    }
    #[cfg(not(windows))]
    {
        let img = Image::from_bytes(TRAY_TEMPLATE_BYTES)?;
        Ok(img.to_owned())
    }
}

/// Refreshes the Windows tray icon on the main thread when taskbar light/dark polarity changes.
#[cfg(windows)]
pub(crate) fn refresh_windows_tray_icon_if_theme_changed(app: &tauri::AppHandle) {
    let light = is_windows_taskbar_light();
    let encoded = i8::from(light);
    if LAST_WINDOWS_TRAY_LIGHT.swap(encoded, Ordering::Relaxed) == encoded {
        return;
    }
    let Ok(img) = Image::from_bytes(select_windows_tray_icon_bytes(light)) else {
        return;
    };
    let icon = img.to_owned();
    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(tray) = app_handle.tray_by_id(crate::tray::TRAY_ID) {
            let _ = tray.set_icon(Some(icon));
        }
    });
}

#[cfg(test)]
pub(crate) fn app_icon_decode_count() -> usize {
    APP_ICON_DECODE_COUNT.load(Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

    fn list_ico_frames(ico: &[u8]) -> Vec<(u32, &[u8])> {
        let count = usize::from(u16::from_le_bytes([ico[4], ico[5]]));
        let mut out = Vec::with_capacity(count);
        for idx in 0..count {
            let base = 6 + idx * 16;
            let width = match ico[base] {
                0 => 256u32,
                w => u32::from(w),
            };
            let size =
                u32::from_le_bytes([ico[base + 8], ico[base + 9], ico[base + 10], ico[base + 11]])
                    as usize;
            let offset = u32::from_le_bytes([
                ico[base + 12],
                ico[base + 13],
                ico[base + 14],
                ico[base + 15],
            ]) as usize;
            out.push((width, &ico[offset..offset + size]));
        }
        out
    }

    #[test]
    fn windows_colored_tray_icons_use_transparent_bg_teal_wings_and_polarity_mid_bar() {
        let light_bytes = select_windows_tray_icon_bytes(true);
        let dark_bytes = select_windows_tray_icon_bytes(false);
        assert_ne!(light_bytes, dark_bytes);

        let inspect = |bytes: &[u8]| {
            let img = Image::from_bytes(bytes).expect("decode tray png");
            assert_eq!((img.width(), img.height()), (32, 32));
            let rgba = img.rgba();
            let px = |x: u32, y: u32| -> [u8; 4] {
                let off = ((y * 32 + x) * 4) as usize;
                [rgba[off], rgba[off + 1], rgba[off + 2], rgba[off + 3]]
            };
            for (cx, cy) in [(0, 0), (31, 0), (0, 31), (31, 31)] {
                assert_eq!(px(cx, cy)[3], 0, "corner ({cx},{cy}) must be transparent");
            }
            let mut teal_px = 0usize;
            let mut slate_px = 0usize;
            let mut white_px = 0usize;
            for chunk in rgba.as_chunks::<4>().0 {
                let [r, g, b, a] = *chunk;
                if a < 200 {
                    continue;
                }
                if (15..=38).contains(&r) && (185..=210).contains(&g) && (165..=190).contains(&b) {
                    teal_px += 1;
                } else if (45..=65).contains(&r) && (55..=75).contains(&g) && (78..=98).contains(&b)
                {
                    slate_px += 1;
                } else if r >= 245 && g >= 245 && b >= 245 {
                    white_px += 1;
                }
            }
            (teal_px, slate_px, white_px)
        };

        let (light_teal, light_slate, light_white) = inspect(light_bytes);
        assert!(light_teal > 20, "light tray icon must render teal wings");
        assert!(
            light_slate > 20,
            "light tray icon must render slate mid bar"
        );
        assert_eq!(light_white, 0, "light tray icon must have no white plate");

        let (dark_teal, dark_slate, dark_white) = inspect(dark_bytes);
        assert!(dark_teal > 20, "dark tray icon must render teal wings");
        assert!(dark_white > 20, "dark tray icon must render white mid bar");
        assert_eq!(dark_slate, 0, "dark tray icon must not use dark mid bar");

        // macOS template tray icon remains a pure monochrome white silhouette
        let tpl = Image::from_bytes(TRAY_TEMPLATE_BYTES).expect("decode template tray png");
        assert_eq!((tpl.width(), tpl.height()), (32, 32));
        for chunk in tpl.rgba().as_chunks::<4>().0 {
            if chunk[3] > 0 {
                assert_eq!(&chunk[..3], &[255, 255, 255]);
            }
        }
    }

    #[test]
    fn select_ico_frame_picks_exact_and_fallback_sizes_from_embedded_icon() {
        // Embedded icon.ico ships all 7 sizes as 32-bit RGBA PNG frames
        let frames = list_ico_frames(APP_ICO_BYTES);
        let widths: Vec<u32> = frames.iter().map(|(w, _)| *w).collect();
        assert_eq!(widths, vec![16, 24, 32, 48, 64, 128, 256]);
        for (size, payload) in &frames {
            assert_eq!(&payload[..8], PNG_SIG, "{size}px frame must be PNG");
            assert_eq!(&payload[12..16], b"IHDR");
            let ihdr_w = u32::from_be_bytes([payload[16], payload[17], payload[18], payload[19]]);
            let ihdr_h = u32::from_be_bytes([payload[20], payload[21], payload[22], payload[23]]);
            assert_eq!((ihdr_w, ihdr_h), (*size, *size));
            assert_eq!(payload[24], 8, "{size}px frame must be 8-bit per channel");
            assert_eq!(payload[25], 6, "{size}px frame must be 32-bit RGBA");
        }

        // Exact matches for ICON_SMALL (16/24) and ICON_BIG (32/48)
        let f16 = select_ico_frame(APP_ICO_BYTES, 16).unwrap();
        let f24 = select_ico_frame(APP_ICO_BYTES, 24).unwrap();
        let f32 = select_ico_frame(APP_ICO_BYTES, 32).unwrap();
        let f48 = select_ico_frame(APP_ICO_BYTES, 48).unwrap();
        let f256 = select_ico_frame(APP_ICO_BYTES, 256).unwrap();
        assert_eq!(f16, frames[0].1);
        assert_eq!(f24, frames[1].1);
        assert_eq!(f32, frames[2].1);
        assert_eq!(f48, frames[3].1);
        assert_eq!(f256, frames[6].1);

        // Intermediate DPI sizes (20px small at 125%, 40px big at 125%) select smallest frame >= target
        assert_eq!(select_ico_frame(APP_ICO_BYTES, 20).unwrap(), f24);
        assert_eq!(select_ico_frame(APP_ICO_BYTES, 40).unwrap(), f48);
        assert_eq!(select_ico_frame(APP_ICO_BYTES, 512).unwrap(), f256);

        // Malformed buffers return None safely
        assert!(select_ico_frame(&[], 32).is_none());
        assert!(select_ico_frame(&[0, 0, 2, 0, 1, 0], 32).is_none());
    }

    #[test]
    fn ico_24px_and_32px_frames_have_no_dark_aliasing_on_rounded_corners() {
        for size in [24u32, 32u32] {
            let frame = select_ico_frame(APP_ICO_BYTES, size).expect("select ICO frame");
            let img = Image::from_bytes(frame).expect("decode ICO PNG frame");
            assert_eq!((img.width(), img.height()), (size, size));
            let rgba = img.rgba();
            let px = |x: u32, y: u32| -> [u8; 4] {
                let off = ((y * size + x) * 4) as usize;
                [rgba[off], rgba[off + 1], rgba[off + 2], rgba[off + 3]]
            };

            // Four outer canvas corners remain fully transparent due to inset padding
            for (cx, cy) in [(0, 0), (size - 1, 0), (0, size - 1), (size - 1, size - 1)] {
                assert_eq!(
                    px(cx, cy)[3],
                    0,
                    "{size}px corner ({cx},{cy}) must be transparent"
                );
            }

            let mut mid_bar_dark_pixels = 0usize;
            for y in 0..size {
                for x in 0..size {
                    let [r, g, b, a] = px(x, y);
                    if a == 0 {
                        continue;
                    }
                    // Normalized coordinates in [0.0, 1.0]
                    let nx = (x as f32 + 0.5) / size as f32;
                    let ny = (y as f32 + 0.5) / size as f32;

                    // Dark pixels (R<80 && G<80 && B<80) must never appear outside the central mid-bar band
                    if r < 80 && g < 80 && b < 80 {
                        assert!(
                            (0.14..=0.86).contains(&nx) && (0.34..=0.66).contains(&ny),
                            "{size}px unexpected dark pixel ({r},{g},{b},{a}) at ({x},{y})"
                        );
                    }

                    // Slate mid-bar (#354057, RGB 53/64/87) pixels must stay strictly inside the central band
                    if r < 110 && g < 120 && b < 140 {
                        assert!(
                            (0.14..=0.86).contains(&nx) && (0.34..=0.66).contains(&ny),
                            "{size}px unexpected slate pixel ({r},{g},{b},{a}) at ({x},{y})"
                        );
                        mid_bar_dark_pixels += 1;
                    }

                    // Semi-transparent outer plate edge pixels must stay pure bright white
                    if a < 255 {
                        assert!(
                            r >= 245 && g >= 245 && b >= 245,
                            "{size}px anti-aliased edge pixel ({r},{g},{b},{a}) at ({x},{y}) must be pure white"
                        );
                    }
                }
            }
            assert!(
                mid_bar_dark_pixels > 0,
                "{size}px frame must still render the slate mid-bar core"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    #[expect(
        unsafe_code,
        reason = "verifies Win32 CreateIconFromResourceEx accepts all 7 embedded PNG ICO frames"
    )]
    fn windows_create_icon_from_resource_accepts_all_png_ico_frames() {
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateIconFromResourceEx, DestroyIcon, LR_DEFAULTCOLOR,
        };

        for size in [16u32, 24, 32, 48, 64, 128, 256] {
            let frame = select_ico_frame(APP_ICO_BYTES, size).expect("select frame");
            let handle = unsafe {
                CreateIconFromResourceEx(
                    frame,
                    true,
                    0x0003_0000,
                    size as i32,
                    size as i32,
                    LR_DEFAULTCOLOR,
                )
            }
            .expect("CreateIconFromResourceEx must accept 32-bit PNG ICO frame");
            assert!(!handle.0.is_null());
            unsafe {
                let _ = DestroyIcon(handle);
            }
        }
    }
}
