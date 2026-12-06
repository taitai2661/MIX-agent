//! Platform screenshot adapters for the child WebView.
//!
//! The agent's `screenshot` action still needs a real rendered image. The
//! old Chromium backend used `Page.captureScreenshot`; with a native WebView
//! the platform's own snapshot API is the faithful source.

/// What the host reports back to the caller. `full_page` is false when the
/// platform could only capture the viewport; `truncated` means the document
/// was taller than the capped stitch window.
pub struct ScreenshotCapture {
    pub png: Vec<u8>,
    pub full_page: bool,
    pub height: f64,
    pub truncated: bool,
}

/// macOS only: a scroll-and-stitch full page still needs bounded work — a
/// pathological document must not produce a 500 MB image.
#[cfg(target_os = "macos")]
const MAX_FULL_PAGE_HEIGHT: f64 = 16_000.0;
#[cfg(target_os = "macos")]
const MAX_FULL_PAGE_SEGMENTS: usize = 16;

/// Capture one WKWebView snapshot (the current viewport) as PNG bytes.
#[cfg(target_os = "macos")]
async fn snapshot_png(webview: &tauri::Webview<tauri::Wry>) -> anyhow::Result<Vec<u8>> {
    use objc2::rc::Retained;
    use objc2::MainThreadMarker;
    use objc2_foundation::NSError;
    use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};
    use std::sync::Mutex;

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Vec<u8>, String>>();
    let tx = std::sync::Arc::new(Mutex::new(Some(tx)));

    webview.with_webview(move |platform| {
        let ptr = platform.inner() as *mut WKWebView;
        // SAFETY: `inner()` is the live WKWebView owned by Tauri. Retaining it
        // keeps it valid until the asynchronous completion handler runs.
        let view = match unsafe { Retained::retain(ptr) } {
            Some(view) => view,
            None => {
                if let Some(tx) = tx.lock().ok().and_then(|mut slot| slot.take()) {
                    let _ = tx.send(Err("webview is not available".to_string()));
                }
                return;
            }
        };

        let Some(mtm) = MainThreadMarker::new() else {
            if let Some(tx) = tx.lock().ok().and_then(|mut slot| slot.take()) {
                let _ = tx.send(Err("snapshot must run on the main thread".to_string()));
            }
            return;
        };
        let configuration = unsafe { WKSnapshotConfiguration::new(mtm) };
        unsafe { configuration.setAfterScreenUpdates(true) };
        let sender = tx.clone();
        let handler = block2::RcBlock::new(
            move |image: *mut objc2_app_kit::NSImage, error: *mut NSError| {
                let result = (|| -> Result<Vec<u8>, String> {
                    if !error.is_null() {
                        let message = unsafe { (*error).localizedDescription() };
                        return Err(message.to_string());
                    }
                    if image.is_null() {
                        return Err("WKWebView returned an empty snapshot".to_string());
                    }
                    // SAFETY: AppKit hands us a live NSImage for the duration
                    // of this callback; retain it while converting.
                    let image = unsafe { Retained::retain(image) }
                        .ok_or_else(|| "could not retain the snapshot image".to_string())?;
                    png_from_image(&image).map_err(|err| err.to_string())
                })();
                if let Some(tx) = sender.lock().ok().and_then(|mut slot| slot.take()) {
                    let _ = tx.send(result);
                }
            },
        );

        // SAFETY: the completion handler is retained by WebKit until it runs.
        unsafe {
            view.takeSnapshotWithConfiguration_completionHandler(Some(&configuration), &handler);
        }
    })?;

    match tokio::time::timeout(std::time::Duration::from_secs(10), rx).await {
        Ok(Ok(result)) => result.map_err(anyhow::Error::msg),
        Ok(Err(_)) => Err(anyhow::anyhow!("snapshot callback was dropped")),
        Err(_) => Err(anyhow::anyhow!("snapshot timed out")),
    }
}

/// Convert an AppKit image to PNG bytes (shared by viewport and stitched
/// snapshots). Must run on the main thread.
#[cfg(target_os = "macos")]
fn png_from_image(image: &objc2_app_kit::NSImage) -> anyhow::Result<Vec<u8>> {
    use objc2::runtime::AnyObject;
    use objc2::AnyThread;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSBitmapImageRepPropertyKey};
    use objc2_foundation::NSDictionary;

    let tiff = image
        .TIFFRepresentation()
        .ok_or_else(|| anyhow::anyhow!("snapshot has no TIFF representation"))?;
    let bitmap = NSBitmapImageRep::initWithData(NSBitmapImageRep::alloc(), &tiff)
        .ok_or_else(|| anyhow::anyhow!("could not decode the snapshot"))?;
    let properties = NSDictionary::<NSBitmapImageRepPropertyKey, AnyObject>::new();
    let png = unsafe {
        bitmap.representationUsingType_properties(NSBitmapImageFileType::PNG, &properties)
    }
    .ok_or_else(|| anyhow::anyhow!("could not encode the snapshot as PNG"))?;
    Ok(png.to_vec())
}

/// Read the scrollable document size and the current scroll offset. The page
/// is untrusted, so every value is parsed defensively and clamped.
#[cfg(target_os = "macos")]
async fn page_metrics(
    webview: &tauri::Webview<tauri::Wry>,
) -> anyhow::Result<(f64, f64, f64, f64)> {
    use serde_json::Value;

    let script = r#"(() => JSON.stringify({
      height: Math.max(1, Math.round(document.documentElement.scrollHeight || window.innerHeight || 1)),
      viewport: Math.max(1, Math.round(window.innerHeight || 1)),
      x: Math.round(window.scrollX || 0),
      y: Math.round(window.scrollY || 0)
    }))()"#;
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
    webview.eval_with_callback(script, move |raw| {
        if let Some(tx) = tx.lock().ok().and_then(|mut slot| slot.take()) {
            let _ = tx.send(raw);
        }
    })?;
    let raw = tokio::time::timeout(std::time::Duration::from_secs(3), rx)
        .await
        .map_err(|_| anyhow::anyhow!("page metrics timed out"))??;
    let first: Value = serde_json::from_str(&raw)?;
    let value = match first {
        Value::String(inner) => serde_json::from_str(&inner).unwrap_or(Value::Null),
        other => other,
    };
    let number = |key: &str| -> f64 {
        value
            .get(key)
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(0.0)
    };
    Ok((
        number("height"),
        number("viewport").clamp(1.0, MAX_FULL_PAGE_HEIGHT),
        number("x"),
        number("y"),
    ))
}

/// macOS WebKit has no "capture whole document" API. Scroll the WebView one
/// viewport at a time, take a snapshot per step, then stitch the PNGs into a
/// single NSImage on the main thread. Fixed/sticky elements repeat per tile;
/// horizontal overflow beyond the viewport is not captured.
#[cfg(target_os = "macos")]
// AppKit's focus-drawing API is deprecated in favour of block-based images,
// but a WKWebView snapshot stitch still needs a mutable canvas to composite
// tiles. Revisit when objc2 exposes a resolution-independent equivalent.
#[allow(deprecated)]
async fn capture_full_page(
    webview: &tauri::Webview<tauri::Wry>,
) -> anyhow::Result<ScreenshotCapture> {
    use objc2::AnyThread;
    use objc2_app_kit::NSImage;
    use objc2_foundation::{NSData, NSRect};
    use std::sync::Mutex;

    let (doc_height, viewport, scroll_x, scroll_y) = page_metrics(webview).await?;
    let height = doc_height.min(MAX_FULL_PAGE_HEIGHT);
    let truncated = doc_height > height;
    let segments = ((height / viewport).ceil() as usize).clamp(1, MAX_FULL_PAGE_SEGMENTS);
    // Spread the tiles so the final one lands at the bottom of the captured
    // region even when the segment cap forced fewer tiles than viewports.
    let max_offset = (height - viewport.min(height)).max(0.0);
    let step = if segments > 1 {
        max_offset / (segments - 1) as f64
    } else {
        0.0
    };
    let mut tiles: Vec<(f64, Vec<u8>)> = Vec::with_capacity(segments);

    for index in 0..segments {
        let offset = (index as f64 * step).min(max_offset);
        let _ = webview.eval(format!("window.scrollTo({}, {});", scroll_x, offset));
        // Let WebKit commit the scroll before asking for a snapshot.
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        tiles.push((offset, snapshot_png(webview).await?));
    }
    // Restore the user's scroll position even when a tile failed.
    let _ = webview.eval(format!("window.scrollTo({}, {});", scroll_x, scroll_y));

    let width = viewport.max(1.0);
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Vec<u8>, String>>();
    let tx = std::sync::Arc::new(Mutex::new(Some(tx)));
    webview.with_webview(move |_| {
        let result = (|| -> Result<Vec<u8>, String> {
            let size = objc2_foundation::NSSize {
                width,
                height: height.max(1.0),
            };
            let mut decoded: Vec<(f64, objc2::rc::Retained<NSImage>)> =
                Vec::with_capacity(tiles.len());
            for (offset, png) in &tiles {
                let data = unsafe { NSData::dataWithBytes_length(png.as_ptr().cast(), png.len()) };
                let tile = NSImage::initWithData(NSImage::alloc(), &data)
                    .ok_or_else(|| "could not decode a snapshot tile".to_string())?;
                decoded.push((*offset, tile));
            }
            let canvas = NSImage::initWithSize(NSImage::alloc(), size);
            // `lockFocusFlipped(true)` gives a top-left origin, which matches
            // `window.scrollTo` offsets used above.
            canvas.lockFocusFlipped(true);
            for (offset, tile) in &decoded {
                let tile_size = tile.size();
                tile.drawInRect(NSRect {
                    origin: objc2_foundation::NSPoint { x: 0.0, y: *offset },
                    size: objc2_foundation::NSSize {
                        width: tile_size.width,
                        height: tile_size.height,
                    },
                });
            }
            canvas.unlockFocus();
            png_from_image(&canvas).map_err(|err| err.to_string())
        })();
        if let Some(tx) = tx.lock().ok().and_then(|mut slot| slot.take()) {
            let _ = tx.send(result);
        }
    })?;
    let png = match tokio::time::timeout(std::time::Duration::from_secs(10), rx).await {
        Ok(Ok(result)) => result.map_err(anyhow::Error::msg)?,
        Ok(Err(_)) => anyhow::bail!("stitch callback was dropped"),
        Err(_) => anyhow::bail!("stitch timed out"),
    };
    Ok(ScreenshotCapture {
        png,
        full_page: true,
        height,
        truncated,
    })
}

#[cfg(target_os = "macos")]
pub async fn capture(
    webview: &tauri::Webview<tauri::Wry>,
    full_page: bool,
) -> anyhow::Result<ScreenshotCapture> {
    if full_page {
        return capture_full_page(webview).await;
    }
    Ok(ScreenshotCapture {
        png: snapshot_png(webview).await?,
        full_page: false,
        height: page_metrics(webview).await.map(|m| m.1).unwrap_or(0.0),
        truncated: false,
    })
}

#[cfg(not(target_os = "macos"))]
pub async fn capture(
    _webview: &tauri::Webview<tauri::Wry>,
    _full_page: bool,
) -> anyhow::Result<ScreenshotCapture> {
    anyhow::bail!(
        "screenshot_unsupported_on_this_platform: native screenshots are macOS-only for now \
         (WKWebView.takeSnapshot, including `full_page` stitching); Windows (WebView2 \
         CapturePreview) and Linux (WebKitGTK snapshot) adapters are planned"
    )
}
