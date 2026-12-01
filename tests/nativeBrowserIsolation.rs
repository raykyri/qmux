//! Uses the same Wry builder/id contract as Tauri-runtime-wry. Both native IPC
//! transports must be absent before untrusted page scripts first execute.
use objc2_foundation::ns_string;
use raw_window_handle::WindowHandle;
use std::{cell::Cell, rc::Rc, sync::mpsc};
use wry::{WebViewBuilder, WebViewExtMacOS};

pub fn test_isolation(handle: &WindowHandle<'_>) {
    let ipc_calls = Rc::new(Cell::new(0));
    let protocol_calls = Rc::new(Cell::new(0));
    let received = ipc_calls.clone();
    let protocols = protocol_calls.clone();
    let loaded = Rc::new(Cell::new(false));
    let finished = loaded.clone();
    let browser = WebViewBuilder::new()
        .with_id("human-browser-isolation-probe")
        .with_incognito(true)
        .with_ipc_handler(move |_| received.set(received.get() + 1))
        .with_custom_protocol("ipc".into(), move |_, _| {
            protocols.set(protocols.get() + 1);
            wry::http::Response::new(Vec::new().into())
        })
        .with_on_page_load_handler(move |event, _| {
            if matches!(event, wry::PageLoadEvent::Finished) { finished.set(true); }
        })
        .with_html(r#"<!doctype html><script>
          window.directBlocked = false;
          try { window.webkit.messageHandlers.ipc.postMessage(JSON.stringify({cmd:'plugin:__TAURI_CHANNEL__|fetch',headers:{'Tauri-Channel-Id':'0'}})); }
          catch { window.directBlocked = true; }
          window.fetchBlocked = false;
          fetch('ipc://localhost/plugin:__TAURI_CHANNEL__|fetch', {headers:{'Tauri-Channel-Id':'0'}}).catch(()=>window.fetchBlocked=true);
        </script>"#)
        .build_as_child(handle).unwrap();
    super::wait_until(|| loaded.get());
    assert!(
        unsafe {
            browser
                .webview()
                .configuration()
                .urlSchemeHandlerForURLScheme(ns_string!("ipc"))
        }
        .is_none()
    );
    let (tx, rx) = mpsc::channel();
    browser
        .evaluate_script_with_callback(
            "({direct:window.directBlocked, handler:!!window.webkit?.messageHandlers?.ipc})",
            move |result| tx.send(result).unwrap(),
        )
        .unwrap();
    let mut result = None;
    super::wait_until(|| {
        result = rx.try_recv().ok();
        result.is_some()
    });
    let result = result.unwrap();
    assert!(result.contains("\"direct\":true"), "{result}");
    assert!(result.contains("\"handler\":false"), "{result}");
    assert_eq!(ipc_calls.get(), 0);
    assert_eq!(protocol_calls.get(), 0);
    println!("PASS: untrusted native children have no message IPC or custom-protocol transport");
}
