//! Process-level decoded cache for desktop app icons and tray icon loading.

use std::sync::OnceLock;
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};

use tauri::image::Image;

struct DecodedIcon {
    rgba: Vec<u8>,
    width: u32,
    height: u32,
}

static CACHED_APP_ICON: OnceLock<Result<DecodedIcon, String>> = OnceLock::new();
#[cfg(test)]
static APP_ICON_DECODE_COUNT: AtomicUsize = AtomicUsize::new(0);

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

/// Loads the small high-contrast system tray icon.
pub(crate) fn load_tray_icon() -> tauri::Result<Image<'static>> {
    Image::from_bytes(include_bytes!("../icons/tray.png"))
}

#[cfg(test)]
pub(crate) fn app_icon_decode_count() -> usize {
    APP_ICON_DECODE_COUNT.load(Ordering::Relaxed)
}
