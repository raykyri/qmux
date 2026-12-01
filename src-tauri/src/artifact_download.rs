//! User-selected destinations for downloads from isolated artifact webviews.

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Url, webview::DownloadEvent};

static SAVE_PANEL_OPEN: AtomicBool = AtomicBool::new(false);

fn belongs_to_artifact(url: &Url, origin: &Url) -> bool {
    let candidate = if url.scheme() == "blob" {
        Url::parse(url.path()).ok()
    } else {
        Some(url.clone())
    };
    candidate.is_some_and(|candidate| candidate.origin() == origin.origin())
}

/// WebKit calls this on the main thread. Use AppKit's modal run loop directly;
/// waiting for the dialog plugin's asynchronous completion here would deadlock.
pub fn handle(_app: &AppHandle, origin: &Url, event: DownloadEvent<'_>) -> bool {
    let DownloadEvent::Requested { url, destination } = event else {
        return false;
    };
    if !belongs_to_artifact(&url, origin) || SAVE_PANEL_OPEN.swap(true, Ordering::AcqRel) {
        return false;
    }
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            SAVE_PANEL_OPEN.store(false, Ordering::Release);
        }
    }
    let _reset = Reset;
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::NSSavePanel;
        use objc2_foundation::{MainThreadMarker, NSString};
        let Some(mtm) = MainThreadMarker::new() else {
            return false;
        };
        let panel = NSSavePanel::savePanel(mtm);
        panel.setTitle(Some(&NSString::from_str("Save artifact export")));
        // Treat the browser's suggestion only as a filename, never as an
        // authorized directory or automatic destination.
        let name = destination
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("export");
        panel.setNameFieldStringValue(&NSString::from_str(name));
        panel.setCanCreateDirectories(true);
        if panel.runModal() != 1 {
            return false;
        }
        let Some(path) = panel.URL().and_then(|url| url.path()) else {
            return false;
        };
        let path = std::path::PathBuf::from(path.to_string());
        if !path.is_absolute() {
            return false;
        }
        *destination = path;
        true
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = destination;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_artifact_origin_and_its_blobs_can_download() {
        let origin = Url::parse("http://artifact.localhost:8123/token/report.html").unwrap();
        for allowed in [
            "http://artifact.localhost:8123/token/export.csv",
            "blob:http://artifact.localhost:8123/uuid",
        ] {
            assert!(belongs_to_artifact(&Url::parse(allowed).unwrap(), &origin));
        }
        for denied in [
            "http://other.localhost:8123/token/export.csv",
            "http://artifact.localhost:8124/export",
            "blob:http://other.localhost:8123/uuid",
            "blob:null/uuid",
            "file:///tmp/export",
            "https://example.com/export",
        ] {
            assert!(!belongs_to_artifact(&Url::parse(denied).unwrap(), &origin));
        }
    }
}
