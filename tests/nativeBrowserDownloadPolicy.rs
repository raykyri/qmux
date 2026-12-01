//! Verify downloads and redirected responses cannot bypass the URL policy.
use objc2::{define_class, msg_send, rc::Retained, AllocAnyThread, DefinedClass};
use objc2_foundation::{
    MainThreadMarker, NSObjectProtocol, NSString, NSURLRequest, NSURLResponse, NSURL,
};
use objc2_web_kit::{
    WKNavigationAction, WKNavigationActionPolicy, WKNavigationDelegate, WKNavigationResponse,
    WKNavigationResponsePolicy,
};
use raw_window_handle::WindowHandle;
use std::{cell::Cell, rc::Rc};
use wry::{WebViewBuilder, WebViewExtMacOS};

define_class!(
    #[unsafe(super(WKNavigationAction))]
    #[name = "QmuxDownloadPolicyAction"]
    #[ivars = Retained<NSURLRequest>]
    struct DownloadAction;
    unsafe impl NSObjectProtocol for DownloadAction {}
    impl DownloadAction {
        #[unsafe(method_id(request))]
        fn request(&self) -> Retained<NSURLRequest> { self.ivars().clone() }
        #[unsafe(method(shouldPerformDownload))]
        fn should_download(&self) -> bool { true }
    }
);
define_class!(
    #[unsafe(super(WKNavigationResponse))]
    #[name = "QmuxDownloadPolicyResponse"]
    #[ivars = Retained<NSURLResponse>]
    struct DownloadResponse;
    unsafe impl NSObjectProtocol for DownloadResponse {}
    impl DownloadResponse {
        #[unsafe(method_id(response))]
        fn response(&self) -> Retained<NSURLResponse> { self.ivars().clone() }
        #[unsafe(method(canShowMIMEType))]
        fn can_show(&self) -> bool { false }
    }
);

pub fn test_download_policy(handle: &WindowHandle<'_>) {
    let mtm = MainThreadMarker::new().unwrap();
    let called = Rc::new(Cell::new(0));
    let calls = called.clone();
    let browser = WebViewBuilder::new()
        .with_incognito(true)
        .with_navigation_handler(move |url| {
            calls.set(calls.get() + 1);
            url == "http://allowed.localhost:8123/export"
        })
        .with_download_started_handler(|_, _| true)
        .build_as_child(handle)
        .unwrap();
    let native = browser.webview();
    let delegate = unsafe { native.navigationDelegate().unwrap() };
    for allowed in [false, true] {
        let host = if allowed { "allowed" } else { "forbidden" };
        let url = NSURL::URLWithString(&NSString::from_str(&format!(
            "http://{host}.localhost:8123/export"
        )))
        .unwrap();
        let action = mtm
            .alloc::<DownloadAction>()
            .set_ivars(NSURLRequest::requestWithURL(&url));
        let action: Retained<DownloadAction> = unsafe { msg_send![super(action), init] };
        let decisions = Rc::new(Cell::new(0));
        let received = decisions.clone();
        let decision = block2::RcBlock::new(move |policy| {
            assert_eq!(
                policy,
                if allowed {
                    WKNavigationActionPolicy::Download
                } else {
                    WKNavigationActionPolicy::Cancel
                }
            );
            received.set(received.get() + 1);
        });
        unsafe {
            delegate.webView_decidePolicyForNavigationAction_decisionHandler(
                &native, &action, &decision,
            );
        }
        assert_eq!(decisions.get(), 1);
        let response = NSURLResponse::initWithURL_MIMEType_expectedContentLength_textEncodingName(
            NSURLResponse::alloc(),
            &url,
            Some(&NSString::from_str("application/octet-stream")),
            0,
            None,
        );
        let response = mtm.alloc::<DownloadResponse>().set_ivars(response);
        let response: Retained<DownloadResponse> = unsafe { msg_send![super(response), init] };
        let decisions = Rc::new(Cell::new(0));
        let received = decisions.clone();
        let decision = block2::RcBlock::new(move |policy| {
            assert_eq!(
                policy,
                if allowed {
                    WKNavigationResponsePolicy::Download
                } else {
                    WKNavigationResponsePolicy::Cancel
                }
            );
            received.set(received.get() + 1);
        });
        unsafe {
            delegate.webView_decidePolicyForNavigationResponse_decisionHandler(
                &native, &response, &decision,
            );
        }
        assert_eq!(decisions.get(), 1);
        // This synthetic subclass has no WebKit internal response backing;
        // superclass deallocation requires that private backing object.
        std::mem::forget(response);
    }
    assert_eq!(called.get(), 4);
    println!("PASS: download actions and final responses obey navigation policy");
}

/// A server-side redirect is not necessarily reported as a new navigation
/// action by WebKit. The final response policy still prevents rendering it,
/// but cannot retract an HTTP request that WebKit has already sent.
pub fn test_redirect_policy(handle: &WindowHandle<'_>) {
    use objc2_foundation::{ns_string, NSDate, NSRunLoop};
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
        thread,
        time::{Duration, Instant},
    };
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let stop = Arc::new(AtomicBool::new(false));
    let sink = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    let reached = sink.clone();
    let server = thread::spawn(move || {
        while !stopped.load(Ordering::Acquire) {
            let Ok((mut stream, _)) = listener.accept() else {
                thread::sleep(Duration::from_millis(5));
                continue;
            };
            stream
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            let mut bytes = [0; 4096];
            let count = stream.read(&mut bytes).unwrap_or(0);
            let request = String::from_utf8_lossy(&bytes[..count]);
            if request.starts_with("GET /redirect ") {
                write!(stream,"HTTP/1.1 302 Found\r\nLocation: http://localhost:{port}/sink\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
            } else {
                reached.store(true, Ordering::Release);
                stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 13\r\nConnection: close\r\n\r\n<p>sink</p>\n\n").unwrap();
            }
        }
    });
    let denied = Rc::new(Cell::new(false));
    let rejected = denied.clone();
    let browser = WebViewBuilder::new()
        .with_incognito(true)
        .with_navigation_handler(move |url| {
            let allowed = url.starts_with(&format!("http://127.0.0.1:{port}/"));
            if !allowed {
                rejected.set(true);
            }
            allowed
        })
        .with_url(format!("http://127.0.0.1:{port}/redirect"))
        .build_as_child(handle)
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !denied.get() && Instant::now() < deadline {
        NSRunLoop::mainRunLoop().runMode_beforeDate(
            ns_string!("NSDefaultRunLoopMode"),
            &NSDate::dateWithTimeIntervalSinceNow(0.01),
        );
    }
    stop.store(true, Ordering::Release);
    server.join().unwrap();
    assert!(
        denied.get(),
        "redirect URL must be checked by navigation policy"
    );
    println!(
        "PASS: redirected response denied; network request already sent: {}",
        sink.load(Ordering::Acquire)
    );
    drop(browser);
}

pub fn test_reentrant_download(handle: &WindowHandle<'_>) {
    use objc2_web_kit::{WKDownloadDelegate, WKNavigationDelegate};
    use std::cell::RefCell;
    let mtm = MainThreadMarker::new().unwrap();
    let reenter: Rc<RefCell<Option<Box<dyn Fn()>>>> = Rc::new(RefCell::new(None));
    let callback = reenter.clone();
    let starts = Rc::new(Cell::new(0));
    let started = starts.clone();
    let browser = WebViewBuilder::new()
        .with_incognito(true)
        .with_download_started_handler(move |_, _| {
            started.set(started.get() + 1);
            if let Some(callback) = callback.borrow().as_ref() {
                callback();
            }
            true
        })
        .build_as_child(handle)
        .unwrap();
    let native = browser.webview();
    let url =
        NSURL::URLWithString(&NSString::from_str("http://artifact.localhost/export.csv")).unwrap();
    let request = NSURLRequest::requestWithURL(&url);
    let action = super::ProbeAction::new(mtm, request.clone());
    let download = super::ProbeDownload::new(mtm, Some(request));
    let navigation = unsafe { native.navigationDelegate().unwrap() };
    unsafe {
        navigation.webView_navigationAction_didBecomeDownload(&native, &action, &download);
    }
    let delegate = download.ivars().delegate.borrow().as_ref().unwrap().clone();
    let nested_delegate = delegate.clone();
    let nested_download = download.clone();
    let nested_decisions = Rc::new(Cell::new(0));
    let nested_count = nested_decisions.clone();
    *reenter.borrow_mut() = Some(Box::new(move || {
        let count = nested_count.clone();
        let completion = block2::RcBlock::new(move |url: *mut NSURL| {
            assert!(url.is_null());
            count.set(count.get() + 1)
        });
        unsafe {
            nested_delegate
                .download_decideDestinationUsingResponse_suggestedFilename_completionHandler(
                    &nested_download,
                    &NSURLResponse::new(),
                    &NSString::from_str("nested.csv"),
                    &completion,
                );
        }
    }));
    let outer_decisions = Rc::new(Cell::new(0));
    let outer_count = outer_decisions.clone();
    let completion = block2::RcBlock::new(move |url: *mut NSURL| {
        assert!(!url.is_null());
        outer_count.set(outer_count.get() + 1)
    });
    unsafe {
        delegate.download_decideDestinationUsingResponse_suggestedFilename_completionHandler(
            &download,
            &NSURLResponse::new(),
            &NSString::from_str("export.csv"),
            &completion,
        );
    }
    assert_eq!(starts.get(), 1);
    assert_eq!(nested_decisions.get(), 1);
    assert_eq!(outer_decisions.get(), 1);
    reenter.borrow_mut().take();
    std::mem::forget(download);
    println!("PASS: reentrant download destination callback cancelled without panic");
}
