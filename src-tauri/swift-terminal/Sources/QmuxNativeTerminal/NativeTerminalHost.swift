@preconcurrency import AppKit
import GhosttyTerminal
import WebKit

@_silgen_name("qmux_native_terminal_did_receive_app_shortcut")
private func nativeTerminalDidReceiveAppShortcut(
    _ key: UnsafePointer<CChar>,
    _ shift: Int32,
    _ control: Int32,
    _ option: Int32,
    _ command: Int32,
    _ repeat: Int32
) -> Int32

@_silgen_name("qmux_native_terminal_did_request_browser_escape")
private func nativeTerminalDidRequestBrowserEscape() -> Int32

@_silgen_name("qmux_native_terminal_did_commit_geometry")
private func nativeTerminalDidCommitGeometry(_ paneID: UnsafePointer<CChar>)

@_silgen_name("qmux_native_terminal_did_begin_interface_health_check")
private func nativeTerminalDidBeginInterfaceHealthCheck() -> UInt64

@_silgen_name("qmux_native_terminal_did_cancel_interface_health_check")
private func nativeTerminalDidCancelInterfaceHealthCheck()

@_silgen_name("qmux_native_terminal_did_detect_unhealthy_webview")
private func nativeTerminalDidDetectUnhealthyWebView(_ generation: UInt64)

@_silgen_name("qmux_native_terminal_system_sleep_changed")
private func nativeTerminalSystemSleepChanged(_ sleeping: Int32)

@MainActor
final class NativeTerminalHost {
    static let shared = NativeTerminalHost()

    private(set) var container: NativeTerminalContainerView?
    /// Tauri owns these views; the terminal bridge only needs their identity
    /// to distinguish the privileged app from the external child browser.
    private weak var appWebView: WKWebView?
    private weak var humanBrowserWebView: WKWebView?
    private var panes: [String: NativeTerminalPane] = [:]
    private var backstop: NSView?
    private var chromeBackstop: NSView?
    private var eventMonitor: Any?
    private var resignKeyObserver: NSObjectProtocol?
    private var becomeKeyObserver: NSObjectProtocol?
    private var appBecameActiveObserver: NSObjectProtocol?
    private var appResignedActiveObserver: NSObjectProtocol?
    private var windowMiniaturizedObserver: NSObjectProtocol?
    private var windowDeminiaturizedObserver: NSObjectProtocol?
    private var screenParametersObserver: NSObjectProtocol?
    private var workspaceWakeObserver: NSObjectProtocol?
    private var workspaceWillSleepObserver: NSObjectProtocol?
    private var interfaceHealthCheckPending = false
    private var interfaceHealthCheckInFlight = false
    private var memoryPressureSource: DispatchSourceMemoryPressure?
    private var lifecycleGapTimer: DispatchSourceTimer?
    private var memoryPressureCritical = false
    private var inactiveSince: TimeInterval?
    private var lastLifecycleTick = ProcessInfo.processInfo.systemUptime
    private var webViewHealthProbeGeneration: UInt64 = 0
    private var webViewHealthRustGeneration: UInt64?
    private var webViewHealthSnapshotAttempt = 0
    /// React's logical keyboard target, ordered independently from geometry.
    /// The pane may not exist or be eligible yet; reconciliation applies it
    /// once creation/visibility catches up without letting a resize choose a
    /// different owner.
    private var desiredKeyboardOwnerPaneID: String?
    private var desiredKeyboardOwnerRevision: UInt64 = 0
    /// Newest layout revision applied (or accepted as deferred) per pane. Stale
    /// fire-and-forget invokes from React must not overwrite a newer frame.
    private var layoutRevisionByPaneID: [String: UInt64] = [:]
    private weak var keyboardOwnerPane: NativeTerminalPane?
    private weak var pointerCapturePane: NativeTerminalPane?
    /// Cancels a deferred release handoff (see setKeyboardOwner) when
    /// ownership changes again before it fires — most often a pane-to-pane
    /// move whose claim lands one bridge call after the release.
    private var webViewHandoffGeneration: UInt64 = 0
    private var consumedAppShortcutKeyCodes: Set<UInt16> = []
    private var webPointerClaim = TerminalWebPointerClaim.released
    /// True while a pointer gesture that began over web content — an overlay
    /// region, chrome outside any pane rect, or a pane with pointer input
    /// disabled — is still in progress. Its drags and final release must keep
    /// flowing to WKWebView: hit-testing them by position would hand them to
    /// whichever terminal surface the pointer crosses mid-gesture, so Ghostty
    /// would receive a drag it never saw a press for while the DOM selection or
    /// control that owns the gesture never sees its pointer-up (a text
    /// selection freezes, a pressed button sticks in its active state).
    private var webGesturePointerActive = false
    /// Pane whose keyboard should return after a press that WebKit also
    /// received. Restoring on the next turn, while the button is still down,
    /// pointer-cancels a scrubber drag started from that press.
    private weak var deferredKeyboardRestorePane: NativeTerminalPane?
    private var deferredKeyboardRestoreScheduled = false
    /// Bumped when a newer gesture or a reset retires a queued restore, so
    /// that restore cannot run against the pane the newer gesture recorded.
    private var deferredKeyboardRestoreGeneration: UInt64 = 0
    /// DOM rectangles (webview CSS coordinates, matching the flipped container)
    /// that own pointer events even where they overlap a terminal surface —
    /// small controls floating over the terminal, like the right-bar restore
    /// button. Unlike a web pointer claim, the rest of the terminal stays live.
    private var webOverlayRegions: [String: CGRect] = [:]
    /// True while the frontend reports DOM focus inside a cross-document
    /// iframe (the browser overlay's page). Keys typed there are delivered to
    /// the framed document only — the host document's window-level shortcut
    /// handlers never fire — so the key monitor must claim recognized ⌘ app
    /// shortcuts itself or they die inside the frame.
    private var iframeShortcutFallbackActive = false
    /// True while the currently selected browser overlay is rendered. Its
    /// Escape claim is resolved before responder dispatch so neither Ghostty
    /// nor a child browsing document can strand the key.
    private var browserOverlayOpen = false
    private var windowLiveResizeActive = false
    private var clientDeferredGeometryPaneIDs: Set<String> = []
    private var pendingPaneFrames: [String: CGRect] = [:]
    private var pendingFitPaneIDs: Set<String> = []
    /// The theme every pane currently uses. Settings arrive per pane, but the
    /// frontend sends one theme for all of them; new panes and the stage
    /// backstop read this instead of waiting for their first settings update.
    private var currentThemeName = QmuxTerminalTheme.defaultName
    /// The newest revisioned full settings snapshot, seeded by the frontend at
    /// startup and refreshed by every per-pane settings update. A pane created
    /// while a snapshot exists applies it immediately, which assigns its
    /// view's controller and creates the Ghostty surface at creation time —
    /// concurrent with the webview's mount/layout work — instead of after
    /// that pane's own settings round-trip. Panes created before any snapshot
    /// arrives keep the original deferred-controller behavior.
    private var currentSettings: TerminalPaneSettings?

    private init() {}

    /// Resolved live rather than captured at attach time: attach can run before
    /// the supplied view tree is windowed, and a stale/nil reference here would
    /// silently disable first-responder handoff and all key/pointer routing
    /// while leaving rendering intact.
    private var window: NSWindow? {
        container?.window
    }

    func attach(to suppliedView: NSView) -> Bool {
        if container != nil {
            return true
        }

        let webView = findWebView(in: suppliedView)
        appWebView = webView as? WKWebView
        if let appWebView {
            Self.disableWindowOcclusionDetection(for: appWebView)
        }
        let parent = webView?.superview ?? suppliedView
        let container = NativeTerminalContainerView(
            frame: webView?.frame ?? parent.bounds
        )
        // Always track the parent's size ourselves. A constraint-managed
        // WKWebView reports an empty autoresizingMask, and copying that would
        // freeze the container's bounds on window resize while pointer
        // hit-testing keeps converting window coordinates through them.
        container.autoresizingMask = [.width, .height]
        container.onLiveResizeChange = { [weak self] active in
            self?.setWindowLiveResizeActive(active)
        }
        parent.addSubview(container, positioned: .below, relativeTo: webView)

        self.container = container
        installEventMonitor()
        return true
    }

    /// WebKit can discard web content surfaces when a window is fully covered
    /// or on another Space. When switching back, the transparent webview then
    /// exposes the window's vibrancy material until WebKit repaints. Disabling
    /// occlusion detection retains the last frame while the window is covered.
    /// Hidden and minimized windows still count as not visible. This uses a
    /// private WebKit setter, checked at runtime in case it is unavailable.
    private static func disableWindowOcclusionDetection(for webView: WKWebView) {
        let selector = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
        guard webView.responds(to: selector),
              let implementation = webView.method(for: selector)
        else {
            return
        }
        typealias Setter = @convention(c) (AnyObject, Selector, ObjCBool) -> Void
        unsafeBitCast(implementation, to: Setter.self)(webView, selector, false)
    }

    /// Adds an opaque workspace background to the right of the sidebar, below
    /// the stage backstop and panes. It covers the window's vibrancy material
    /// when the webview has no frame to display, such as when restoring a hidden
    /// window. The webview normally covers this background. The sidebar stays
    /// uncovered so its vibrancy remains visible.
    func setChromeBackstop(sidebarWidth: CGFloat, color: CGColor) -> Bool {
        guard let container else { return false }
        let view: NSView
        if let chromeBackstop {
            view = chromeBackstop
        } else {
            let created = NSView(frame: .zero)
            created.wantsLayer = true
            created.autoresizingMask = [.width, .height]
            container.addSubview(created, positioned: .below, relativeTo: nil)
            chromeBackstop = created
            view = created
        }
        view.layer?.backgroundColor = color
        let frame = Self.chromeBackstopFrame(
            sidebarWidth: sidebarWidth,
            bounds: container.bounds
        )
        if view.frame != frame {
            view.frame = frame
        }
        return true
    }

    nonisolated static func chromeBackstopFrame(sidebarWidth: CGFloat, bounds: CGRect) -> CGRect {
        let inset = min(max(sidebarWidth, 0), bounds.width)
        return CGRect(
            x: bounds.minX + inset,
            y: bounds.minY,
            width: bounds.width - inset,
            height: bounds.height
        )
    }

    /// Keeps an opaque terminal-colored view under the webview's terminal stage
    /// rectangle, below every pane surface. The webview's stage pixels are fully
    /// transparent while panes are shown, and pane surfaces chase their DOM rects
    /// asynchronously (rAF + IPC + layout), so without this any transient gap —
    /// pane spawn, Home→pane switches, split-resize lag — would expose the
    /// window's vibrancy material instead of terminal-colored pixels.
    func setStageBackstop(frame: CGRect) -> Bool {
        guard let container else { return false }
        let view: NSView
        if let backstop {
            view = backstop
        } else {
            let created = NSView(frame: frame)
            created.wantsLayer = true
            created.layer?.backgroundColor = QmuxTerminalTheme.backgroundColor(
                named: currentThemeName
            )
            // Place the stage below the panes and above the chrome backstop
            // so the terminal background color stays visible.
            if let chromeBackstop {
                container.addSubview(created, positioned: .above, relativeTo: chromeBackstop)
            } else {
                container.addSubview(created, positioned: .below, relativeTo: nil)
            }
            backstop = created
            view = created
        }
        if view.frame != frame {
            view.frame = frame
        }
        return true
    }

    func createPane(id: String, workingDirectory: String?) -> Bool {
        guard let container else { return false }
        if panes[id] != nil {
            return true
        }

        let pane = NativeTerminalPane(
            paneID: id,
            workingDirectory: workingDirectory,
            themeName: currentThemeName
        )
        pane.view.isHidden = true
        pane.view.setSurfaceVisible(false)
        container.addSubview(pane.view)
        panes[id] = pane
        // Publish the session for the lock-based receive path (PTY output
        // bytes resolve it from Rust reader threads without a main-thread hop).
        TerminalSessionRegistry.shared.register(pane.terminalSession, for: id)
        // Applying the cached snapshot assigns the view's controller, creating
        // the Ghostty surface now rather than after this pane's mount-time
        // settings round-trip. A failure is not a creation failure: the pane's
        // first settings update retries the same assignment.
        if let currentSettings {
            _ = pane.applySettings(currentSettings)
        }
        if desiredKeyboardOwnerPaneID == id {
            _ = reconcileDesiredKeyboardOwner()
        }
        return true
    }

    /// True once the pane's surface is live and has been fitted to a real
    /// frame, i.e. replayed scrollback would render at the width the pane
    /// actually keeps rather than the zero-frame default grid.
    func paneIsReadyForReplay(id: String) -> Bool {
        guard let pane = panes[id] else { return false }
        return pane.hasCommittedGeometry && pane.view.isSurfaceLive
    }

    func annotationSelectionSnapshot(id: String) -> TerminalAnnotationSelectionSnapshot? {
        panes[id]?.annotationSelectionSnapshot()
    }

    func setAnnotationMonitoring(id: String, enabled: Bool) -> Bool {
        guard let pane = panes[id] else { return false }
        pane.setAnnotationMonitoring(enabled)
        return true
    }

    func annotationContentDidChange(id: String) {
        panes[id]?.annotationContentDidChange()
    }

    func removePane(id: String) {
        guard let pane = panes.removeValue(forKey: id) else { return }
        TerminalSessionRegistry.shared.unregister(id)
        if desiredKeyboardOwnerPaneID == id {
            desiredKeyboardOwnerPaneID = nil
        }
        if keyboardOwnerPane === pane {
            // Schedules the deferred webview handoff; the removal below then
            // strands the responder on the window, a state that handoff's
            // guard accepts and routes to the webview one hop later.
            setKeyboardOwner(nil)
        } else {
            // A view can hold AppKit first responder without being the
            // tracked owner (responder churn qmux never granted). Removing
            // it while it holds the responder would strand the responder on
            // the window with no handoff pending, dead-ending keys the DOM
            // should receive.
            releaseFirstResponderIfHeld(by: pane.view)
        }
        if pointerCapturePane === pane {
            pointerCapturePane = nil
        }
        pane.cancelPendingPtyResize()
        clientDeferredGeometryPaneIDs.remove(id)
        pendingPaneFrames.removeValue(forKey: id)
        pendingFitPaneIDs.remove(id)
        layoutRevisionByPaneID.removeValue(forKey: id)
        // Invalidate queued writes and wait for any active parse before
        // discarding its annotation generations. Other references may keep
        // the pane alive after it leaves the view hierarchy.
        pane.view.controller = nil
        TerminalAnnotationContentRegistry.shared.remove(id)
        pane.view.removeFromSuperview()
    }

    /// Host-managed PTY size follows Ghostty's grid, but `TIOCSWINSZ` is
    /// deferred one present so a SIGWINCH redraw cannot hit a stale
    /// IOSurface. The in-memory session resize callback is `@Sendable` and
    /// fires on Ghostty's IO thread after resize coalescing; view geometry
    /// delegates must not bypass this callback.
    nonisolated static func enqueuePanePtyResizeFromAnyThread(
        id: String,
        columns: Int32,
        rows: Int32
    ) {
        DispatchQueue.main.async {
            // Same queue Ghostty uses to present the new IOSurface. FIFO
            // with that hop keeps isolation without jumping ahead via Task.
            MainActor.assumeIsolated {
                NativeTerminalHost.shared.enqueuePanePtyResize(
                    id: id,
                    columns: columns,
                    rows: rows
                )
            }
        }
    }

    func enqueuePanePtyResize(id: String, columns: Int32, rows: Int32) {
        panes[id]?.enqueuePtyResize(columns: columns, rows: rows)
    }

    func surfaceDidClose(id: String) {
        DispatchQueue.main.async { [weak self] in
            self?.removePane(id: id)
        }
    }

    /// Applies a complete, revisioned layout from React. Stale invokes
    /// (revision ≤ last applied for this pane) are successful no-ops so an
    /// out-of-order Tauri completion cannot shrink the surface after a newer
    /// split-close / right-pane frame already landed.
    func setLayout(
        id: String,
        frame: CGRect,
        visible: Bool,
        acceptsPointerInput: Bool,
        acceptsKeyboardClaim: Bool,
        deferGeometry: Bool,
        revision: UInt64
    ) -> Bool {
        guard let pane = panes[id] else { return false }
        if let lastRevision = layoutRevisionByPaneID[id], revision <= lastRevision {
            return true
        }
        layoutRevisionByPaneID[id] = revision
        let keyboardClaimChanged = pane.acceptsKeyboardClaim != acceptsKeyboardClaim
        pane.acceptsPointerInput = acceptsPointerInput
        pane.acceptsKeyboardClaim = acceptsKeyboardClaim
        if !acceptsPointerInput, pointerCapturePane === pane {
            pointerCapturePane = nil
        }
        let visibilityChanged = pane.view.isHidden != !visible
        if visibilityChanged {
            if !visible,
               let window,
               let responder = window.firstResponder as? NSView,
               responder === pane.view || responder.isDescendant(of: pane.view)
            {
                // Hiding the view that holds first responder makes AppKit
                // promote the next valid key view on its own — in a split
                // that is the still-visible sibling surface, which then
                // draws a focused cursor and receives keystrokes qmux never
                // granted it. Promotion also skips the release handoff below:
                // its guards would find the responder already moved. Park the
                // responder on the window instead — deliberately not the
                // webview, which would have WebKit re-emit focus on its
                // remembered element (the churn the deferred release handoff
                // exists to avoid). The ownership release or the next claim
                // then routes it from the window.
                window.makeFirstResponder(nil)
            }
            pane.view.isHidden = !visible
            pane.view.setSurfaceVisible(visible)
        }
        // A newly-created surface starts with Ghostty's zero-frame grid and
        // must be fitted on its first reveal even when its NSView already has
        // the requested frame. Once real geometry has been committed, merely
        // hiding and showing that same frame must not fit again: Ghostty treats
        // the fit as a terminal resize, which resets a parked scroll viewport.
        let needsInitialRevealFit =
            visible && visibilityChanged && !pane.hasCommittedGeometry

        if deferGeometry {
            clientDeferredGeometryPaneIDs.insert(id)
        } else {
            clientDeferredGeometryPaneIDs.remove(id)
        }
        let shouldDeferGeometry =
            deferGeometry
            || windowLiveResizeActive
            || container?.inLiveResize == true
        if shouldDeferGeometry {
            pendingPaneFrames[id] = frame
            if needsInitialRevealFit {
                pendingFitPaneIDs.insert(id)
            }
        } else {
            pendingPaneFrames.removeValue(forKey: id)
            let needsDeferredFit = pendingFitPaneIDs.remove(id) != nil
            applyGeometry(
                frame,
                to: pane,
                forceFit: needsInitialRevealFit || needsDeferredFit
            )
        }
        // Layout is never allowed to select or transfer keyboard ownership.
        // It may release an owner that has become invalid, or apply the
        // already-stored desired owner when that exact target becomes newly
        // eligible after creation/visibility/policy catches up.
        if keyboardOwnerPane === pane, !visible || !acceptsKeyboardClaim {
            setKeyboardOwner(nil)
        }
        if desiredKeyboardOwnerPaneID == id,
           visible,
           acceptsKeyboardClaim,
           visibilityChanged || keyboardClaimChanged
        {
            _ = reconcileDesiredKeyboardOwner()
        }
        return true
    }

    /// Applies a complete, revisioned desired owner from React. Stale invokes
    /// are successful no-ops: their state was superseded before reaching the
    /// main actor and must never reclaim the keyboard.
    func setDesiredKeyboardOwner(id: String?, revision: UInt64) -> Bool {
        guard revision > desiredKeyboardOwnerRevision else { return true }
        desiredKeyboardOwnerRevision = revision
        desiredKeyboardOwnerPaneID = id
        return reconcileDesiredKeyboardOwner()
    }

    @discardableResult
    private func reconcileDesiredKeyboardOwner() -> Bool {
        guard let desiredKeyboardOwnerPaneID else {
            return setKeyboardOwner(nil)
        }
        guard let pane = panes[desiredKeyboardOwnerPaneID],
              !pane.view.isHidden,
              pane.acceptsKeyboardClaim
        else {
            // Keep the desired id pending so create/show/unblock can apply it,
            // but no ineligible or unrelated pane may retain the keyboard.
            return setKeyboardOwner(nil)
        }
        return setKeyboardOwner(pane)
    }

    /// Hands first responder to the webview when `view` (or a descendant)
    /// currently holds it despite not going through an ownership release —
    /// pathological responder state ahead of removing the view, where AppKit
    /// would otherwise strand the responder on the window with no release
    /// handoff pending. Ordinary ownership changes route the responder via
    /// setKeyboardOwner and its deferred webview handoff instead.
    private func releaseFirstResponderIfHeld(by view: NSView) {
        guard let window,
              let responder = window.firstResponder as? NSView,
              responder === view || responder.isDescendant(of: view)
        else { return }
        if let webView = appWebView {
            window.makeFirstResponder(webView)
        } else {
            window.makeFirstResponder(nil)
        }
    }

    private func setWindowLiveResizeActive(_ active: Bool) {
        windowLiveResizeActive = active
        if !active {
            flushPendingGeometry()
        }
    }

    private func flushPendingGeometry() {
        let paneIDs = pendingPaneFrames.keys.filter {
            !clientDeferredGeometryPaneIDs.contains($0)
        }
        for paneID in paneIDs {
            guard let frame = pendingPaneFrames.removeValue(forKey: paneID),
                  let pane = panes[paneID]
            else { continue }
            let needsDeferredFit = pendingFitPaneIDs.remove(paneID) != nil
            applyGeometry(frame, to: pane, forceFit: needsDeferredFit)
        }
    }

    func surfaceDidAttach(_ pane: NativeTerminalPane) {
        // A queued callback must not commit a removed/replaced pane or fit the
        // old frame while a newer layout is intentionally deferred.
        guard panes[pane.paneID] === pane,
              !clientDeferredGeometryPaneIDs.contains(pane.paneID),
              !windowLiveResizeActive,
              container?.inLiveResize != true,
              pendingPaneFrames[pane.paneID] == nil
        else { return }
        applyGeometry(pane.view.frame, to: pane, forceFit: false)
    }

    /// Assigning a TerminalView frame and fitting it recomputes Ghostty's grid,
    /// which resizes the PTY. Keep that work out of live resize loops.
    private func applyGeometry(
        _ frame: CGRect,
        to pane: NativeTerminalPane,
        forceFit: Bool
    ) {
        let frameChanged = pane.view.frame != frame
        if frameChanged {
            pane.view.frame = frame
        }
        // Vendor frame assignment already fits hidden views. The missing step
        // was qmux's readiness commitment, also needed when the surface first
        // becomes live after the frame was assigned.
        let needsInitialFit = !pane.hasCommittedGeometry && pane.view.isSurfaceLive
            && frame.width > 0 && frame.height > 0
        if (!pane.view.isHidden && (frameChanged || forceFit)) || needsInitialFit {
            // fitToSize requests Ghostty's grid resize. Its IO thread coalesces
            // that work before reporting the backend size. The ioctl is not issued
            // here: NativeTerminalPane coalesces grid reports and flushes
            // TIOCSWINSZ after that present so a TUI redraw cannot race a
            // stale backing store.
            pane.view.fitToSize()
            // First fit to a real frame: the surface's grid now matches the
            // pane's actual size, so restored scrollback can replay without
            // being scrambled by a later reflow. Tell Rust, which parks
            // replay (pane_attach) until this moment.
            if needsInitialFit {
                pane.hasCommittedGeometry = true
                pane.paneID.withCString { nativeTerminalDidCommitGeometry($0) }
            }
        }
    }

    func focusPane(id: String) -> Bool {
        // Imperative recovery may reassert the logical owner after WebKit
        // first-responder churn, but it cannot choose a new owner.
        guard desiredKeyboardOwnerPaneID == id else { return false }
        return reconcileDesiredKeyboardOwner()
    }

    func setWebPointerRoutingClaim(_ claim: TerminalWebPointerClaim) -> Bool {
        guard container != nil else { return false }
        webPointerClaim = claim
        if claim != .released {
            // React can identify a web-owned gesture after the native monitor
            // optimistically captured its initial press for Ghostty.
            pointerCapturePane = nil
        }
        return true
    }

    func setWebOverlayRegion(id: String, frame: CGRect?) -> Bool {
        guard container != nil else { return false }
        if let frame {
            webOverlayRegions[id] = frame
        } else {
            webOverlayRegions.removeValue(forKey: id)
        }
        return true
    }

    func setIframeShortcutFallback(_ active: Bool) -> Bool {
        guard container != nil else { return false }
        iframeShortcutFallbackActive = active
        return true
    }

    func setBrowserOverlayOpen(_ active: Bool) -> Bool {
        guard container != nil else { return false }
        browserOverlayOpen = active
        return true
    }

    /// Registers Tauri's external child WKWebView for responder routing. Rust
    /// owns its lifecycle and geometry; Swift retains only a weak reference.
    func setHumanBrowserWebView(_ webView: WKWebView?, active: Bool) -> Bool {
        guard container != nil else { return false }
        if active {
            guard let webView else { return false }
            humanBrowserWebView = webView
            iframeShortcutFallbackActive = false
            return true
        }

        guard humanBrowserWebView == nil || humanBrowserWebView === webView else {
            return true
        }
        if let humanBrowserWebView,
           let window,
           let responder = window.firstResponder as? NSView,
           responder === humanBrowserWebView
               || responder.isDescendant(of: humanBrowserWebView)
        {
            // Hiding a clicked artifact and restoring the terminal arrive as
            // separate bridge calls. Synchronously focusing the app webview
            // here revives its remembered DOM focus during that handoff.
            // Park on the window before detaching the child, then use the
            // normal cancellable web handoff if no terminal is ready yet.
            window.makeFirstResponder(nil)
            reconcileDesiredKeyboardOwner()
        }
        humanBrowserWebView = nil
        return true
    }

    /// Covers WebKit's otherwise-white canvas before an external document has
    /// painted. Clear it once loading finishes so transparent websites retain
    /// the browser's normal steady-state appearance.
    func setHumanBrowserLoadingBackground(_ webView: WKWebView?, active: Bool) -> Bool {
        guard let webView else { return false }
        webView.underPageBackgroundColor = active
            ? NSColor(cgColor: QmuxTerminalTheme.backgroundColor(named: currentThemeName))
            : nil
        return true
    }

    func applyBrowserSurface(_ webView: WKWebView, rect: CGRect, visible: Bool, retire: Bool) -> Bool {
        // Release the responder before hiding/detaching its view. Activation
        // only registers shortcut routing; it must not steal keyboard focus.
        let routed = setHumanBrowserWebView(webView, active: visible)
        let applied = applyHumanBrowserSurface(webView, rect: rect, visible: visible, retire: retire)
        if ProcessInfo.processInfo.environment["QMUX_BROWSER_TRACE"] != nil {
            NSLog("qmux: browser native view=%@ hidden=%d frame=%@ attached=%d retire=%d",
                  String(describing: Unmanaged.passUnretained(webView).toOpaque()),
                  webView.isHidden ? 1 : 0, NSStringFromRect(webView.frame),
                  webView.superview != nil ? 1 : 0, retire ? 1 : 0)
        }
        if !applied || (visible && !routed) {
            NSLog("qmux: browser surface rejected visible=%d retire=%d hidden=%d frame=%@ attached=%d",
                  visible ? 1 : 0, retire ? 1 : 0, webView.isHidden ? 1 : 0,
                  NSStringFromRect(webView.frame), webView.superview != nil ? 1 : 0)
            return false
        }
        return true
    }

    /// Drops routing state owned by the current DOM document before WKWebView
    /// reloads. Terminal panes and their Ghostty surfaces deliberately survive;
    /// the new document will republish layout, pointer policy, and keyboard
    /// ownership after its event listener is live.
    func prepareForWebViewReload() -> Bool {
        guard container != nil else { return false }
        webViewHealthProbeGeneration &+= 1
        interfaceHealthCheckPending = false
        interfaceHealthCheckInFlight = false
        webViewHealthRustGeneration = nil
        desiredKeyboardOwnerPaneID = nil
        desiredKeyboardOwnerRevision = 0
        _ = setKeyboardOwner(nil)
        consumedAppShortcutKeyCodes.removeAll()
        for pane in panes.values {
            pane.consumedShortcutKeyCodes.removeAll()
        }
        pointerCapturePane = nil
        webPointerClaim = .released
        webGesturePointerActive = false
        clearDeferredKeyboardRestore()
        webOverlayRegions.removeAll()
        iframeShortcutFallbackActive = false
        browserOverlayOpen = false
        humanBrowserWebView = nil
        // Layout revisions and deferred frames belong to the old document. A
        // replacement document must be able to publish a complete layout even
        // if its clock-derived revision seed is lower (clock correction), and
        // an old deferred resize must never land after that replacement.
        clientDeferredGeometryPaneIDs.removeAll()
        pendingPaneFrames.removeAll()
        pendingFitPaneIDs.removeAll()
        layoutRevisionByPaneID.removeAll()
        windowLiveResizeActive = false
        return true
    }

    func sendText(id: String, text: String) -> Bool {
        guard let pane = panes[id] else { return false }
        // Report a dead/not-yet-created surface as failure: the surface only
        // exists after the frontend's first settings round-trip, and Rust
        // callers record successful writes as delivered turns.
        return pane.view.paste(text: text)
    }

    func submit(id: String) -> Bool {
        guard let pane = panes[id], pane.view.isSurfaceLive, let window else { return false }
        let timestamp = ProcessInfo.processInfo.systemUptime
        let makeEvent = { (type: NSEvent.EventType) in
            NSEvent.keyEvent(
                with: type,
                location: .zero,
                modifierFlags: [],
                timestamp: timestamp,
                windowNumber: window.windowNumber,
                context: nil,
                characters: "\r",
                charactersIgnoringModifiers: "\r",
                isARepeat: false,
                keyCode: 0x24
            )
        }
        guard let keyDown = makeEvent(.keyDown),
              let keyUp = makeEvent(.keyUp)
        else { return false }
        pane.view.keyDown(with: keyDown)
        pane.view.keyUp(with: keyUp)
        return true
    }

    func pasteApprovedText(
        id: String,
        text: String,
        includeCapturedImage: Bool = false
    ) -> Bool {
        guard let pane = panes[id] else { return false }
        return pane.pasteApprovedText(text, includeCapturedImage: includeCapturedImage)
    }

    func pasteApproved(id: String, payload: TerminalApprovedPastePayload) -> Bool {
        guard let pane = panes[id] else { return false }
        return pane.pasteApproved(payload)
    }

    func performAction(id: String, action: String) -> Bool {
        guard let pane = panes[id] else { return false }
        return pane.view.performBindingAction(action)
    }

    /// Caches `settings` without touching any pane, so panes created later can
    /// build their surface immediately. Called by the frontend at startup and
    /// whenever terminal settings change; deliberately independent of pane or
    /// container state so a seed can never fail.
    func seedSettings(_ settings: TerminalPaneSettings) {
        rememberSettings(settings)
    }

    func updateSettings(id: String, settings: TerminalPaneSettings) -> Bool {
        guard let pane = panes[id] else { return false }
        rememberSettings(settings)
        return pane.applySettings(settings)
    }

    private func rememberSettings(_ settings: TerminalPaneSettings) {
        guard currentSettings == nil || settings.revision > currentSettings!.revision else {
            return
        }
        currentSettings = settings
        if settings.themeName != currentThemeName {
            currentThemeName = settings.themeName
            backstop?.layer?.backgroundColor = QmuxTerminalTheme.backgroundColor(
                named: settings.themeName
            )
        }
    }

    func shutdown() {
        if let eventMonitor {
            NSEvent.removeMonitor(eventMonitor)
            self.eventMonitor = nil
        }
        if let resignKeyObserver {
            NotificationCenter.default.removeObserver(resignKeyObserver)
            self.resignKeyObserver = nil
        }
        if let becomeKeyObserver {
            NotificationCenter.default.removeObserver(becomeKeyObserver)
            self.becomeKeyObserver = nil
        }
        if let appBecameActiveObserver {
            NotificationCenter.default.removeObserver(appBecameActiveObserver)
            self.appBecameActiveObserver = nil
        }
        if let appResignedActiveObserver {
            NotificationCenter.default.removeObserver(appResignedActiveObserver)
            self.appResignedActiveObserver = nil
        }
        if let windowMiniaturizedObserver {
            NotificationCenter.default.removeObserver(windowMiniaturizedObserver)
            self.windowMiniaturizedObserver = nil
        }
        if let windowDeminiaturizedObserver {
            NotificationCenter.default.removeObserver(windowDeminiaturizedObserver)
            self.windowDeminiaturizedObserver = nil
        }
        if let screenParametersObserver {
            NotificationCenter.default.removeObserver(screenParametersObserver)
            self.screenParametersObserver = nil
        }
        if let workspaceWakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(workspaceWakeObserver)
            self.workspaceWakeObserver = nil
        }
        if let workspaceWillSleepObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(workspaceWillSleepObserver)
            self.workspaceWillSleepObserver = nil
        }
        memoryPressureSource?.cancel()
        memoryPressureSource = nil
        lifecycleGapTimer?.cancel()
        lifecycleGapTimer = nil
        interfaceHealthCheckPending = false
        interfaceHealthCheckInFlight = false
        memoryPressureCritical = false
        inactiveSince = nil
        webViewHealthProbeGeneration &+= 1
        webViewHealthRustGeneration = nil
        setKeyboardOwner(nil)
        desiredKeyboardOwnerPaneID = nil
        consumedAppShortcutKeyCodes.removeAll()
        pointerCapturePane = nil
        webPointerClaim = .released
        webGesturePointerActive = false
        clearDeferredKeyboardRestore()
        webOverlayRegions.removeAll()
        iframeShortcutFallbackActive = false
        browserOverlayOpen = false
        TerminalSessionRegistry.shared.unregisterAll()
        for (id, pane) in panes {
            pane.cancelPendingPtyResize()
            pane.view.controller = nil
            TerminalAnnotationContentRegistry.shared.remove(id)
            pane.view.removeFromSuperview()
        }
        panes.removeAll()
        clientDeferredGeometryPaneIDs.removeAll()
        pendingPaneFrames.removeAll()
        pendingFitPaneIDs.removeAll()
        layoutRevisionByPaneID.removeAll()
        windowLiveResizeActive = false
        backstop?.removeFromSuperview()
        backstop = nil
        chromeBackstop?.removeFromSuperview()
        chromeBackstop = nil
        container?.onLiveResizeChange = nil
        container?.removeFromSuperview()
        container = nil
        humanBrowserWebView = nil
        appWebView = nil
    }

    /// The React layout is the authority for normal ownership changes, while a
    /// pointer-down can claim a pane optimistically until that layout arrives.
    /// Keeping one explicit owner avoids inferring intent from AppKit's current
    /// first responder, which WKWebView may replace during unrelated focus churn.
    @discardableResult
    private func setKeyboardOwner(_ pane: NativeTerminalPane?) -> Bool {
        let previous = keyboardOwnerPane
        if previous !== pane {
            previous?.isFocused = false
            previous?.acceptsKeyboardInput = false
            previous?.consumedShortcutKeyCodes.removeAll()
            keyboardOwnerPane = pane
            if pane == nil {
                previous?.reportCommandModifier(active: false)
            }
        }
        // Every ownership call supersedes a still-pending release handoff: a
        // new owner takes the responder directly below, and a re-release
        // schedules its own.
        webViewHandoffGeneration &+= 1

        guard let pane else {
            let previousView = previous?.view
            if let window,
               let responder = window.firstResponder,
               responder === previousView || responder === window
            {
                // Hand the responder to the webview rather than the bare
                // window: ownership is released exactly when web UI (dialogs,
                // editables, Escape handlers) needs the keyboard, and a
                // window-level first responder dead-ends key events that
                // WebKit would deliver to the DOM. But not synchronously —
                // a release is often followed within a beat by a claim: the
                // desired owner parks ineligible until its surface's first
                // layout lands (a spawning split pane), or a transient web
                // blocker flickers off again. Making the webview first
                // responder for that gap has WebKit re-emit focus on its
                // remembered DOM element, churn the frontend can misread as
                // user intent (composer restore, split-cell activation).
                // Defer one main-queue hop so an immediately following claim
                // cancels the handoff; a genuine release still reaches the
                // webview within the same event-loop turn.
                //
                // The guard accepts a responder already parked on the window
                // as well as one still on the released view: hiding an owning
                // surface parks the responder on the window (see setLayout)
                // rather than let AppKit promote a sibling, and a repeated
                // release — layout releases the owner, then the owner update
                // releases again with no previous pane — cancelled the
                // earlier pending handoff via the generation bump above, so
                // it must schedule its own or the responder dead-ends on the
                // window and the DOM never gets the keyboard back.
                let generation = webViewHandoffGeneration
                DispatchQueue.main.async { [weak self] in
                    guard let self,
                          generation == self.webViewHandoffGeneration,
                          self.keyboardOwnerPane == nil,
                          let window = self.window
                    else { return }
                    let responder = window.firstResponder
                    // The released view may since have left the hierarchy
                    // (pane close), which strands the responder on the window
                    // itself — exactly the dead-end this handoff exists to fix.
                    guard responder === previousView || responder === window else {
                        return
                    }
                    if let webView = self.appWebView {
                        window.makeFirstResponder(webView)
                    } else {
                        window.makeFirstResponder(nil)
                    }
                }
            }
            return true
        }

        pane.isFocused = true
        pane.acceptsKeyboardInput = true
        return restoreTerminalResponder(for: pane)
    }

    /// WebKit can announce window focus before the page gets pointer-down.
    /// A focus recovery or layout claim in that gap must not interrupt the
    /// web gesture. Keep the logical owner and recheck it after mouse-up.
    private func restoreTerminalResponder(for pane: NativeTerminalPane) -> Bool {
        guard let window else { return false }
        if webGesturePointerActive {
            deferKeyboardRestore(to: pane)
            return true
        }
        if window.firstResponder === pane.view {
            return true
        }
        return window.makeFirstResponder(pane.view)
    }

    private func findWebView(in root: NSView) -> NSView? {
        if root is WKWebView {
            return root
        }
        for child in root.subviews {
            if let result = findWebView(in: child) {
                return result
            }
        }
        return nil
    }

    /// Consumed-shortcut key codes arm a one-shot swallow of a matching keyUp.
    /// When the window loses key status mid-chord (the global show/hide
    /// shortcut, app deactivation with ⌘ held) those keyUps are delivered to
    /// another app or nowhere, so the armed entries would otherwise wait to
    /// swallow an unrelated future release. The keyDown-side invariant in
    /// routeKeyEvent already heals same-window staleness; this clears the rest
    /// the moment the keyUps stop being ours to see.
    private func windowDidResignKey(_ resigned: NSWindow?) {
        guard let resigned, resigned === window else { return }
        consumedAppShortcutKeyCodes.removeAll()
        for pane in panes.values {
            pane.consumedShortcutKeyCodes.removeAll()
        }
    }

    private func systemDidWake() {
        nativeTerminalSystemSleepChanged(0)
        requestInterfaceRecovery()
    }

    private func systemWillSleep() {
        nativeTerminalSystemSleepChanged(1)
        resetInterruptedInputState()
        interfaceHealthCheckPending = false
        interfaceHealthCheckInFlight = false
        webViewHealthProbeGeneration &+= 1
        webViewHealthRustGeneration = nil
        nativeTerminalDidCancelInterfaceHealthCheck()
    }

    private func applicationDidResignActive() {
        inactiveSince = ProcessInfo.processInfo.systemUptime
        resetInterruptedInputState()
        deferInterfaceHealthCheckIfNeeded()
    }

    private func applicationDidBecomeActive() {
        let now = ProcessInfo.processInfo.systemUptime
        // Ordinary app switching must not reset terminal scroll position. A
        // five-minute absence is long enough to plausibly include App Nap or
        // an OS-level suspension; shorter stalls are covered precisely by the
        // main-queue gap detector instead.
        if let inactiveSince, now - inactiveSince >= 5 * 60 {
            requestInterfaceRecovery()
        } else {
            scheduleInterfaceHealthCheckIfVisible()
        }
        self.inactiveSince = nil
    }

    private func lifecycleTimerDidFire() {
        let now = ProcessInfo.processInfo.systemUptime
        let schedulingGap = now - lastLifecycleTick
        lastLifecycleTick = now
        // A normal five-second main-queue timer should not miss three complete
        // intervals. A longer gap means the process was suspended or the main
        // actor was starved badly enough that its renderers merit validation.
        if schedulingGap >= 15 {
            requestInterfaceRecovery()
        }
    }

    private func memoryPressureDidChange(_ event: DispatchSource.MemoryPressureEvent) {
        if event.contains(.warning) || event.contains(.critical) {
            memoryPressureCritical = true
            resetInterruptedInputState()
            interfaceHealthCheckPending = true
            deferInterfaceHealthCheckIfNeeded()
            return
        }
        if event.contains(.normal) {
            memoryPressureCritical = false
            scheduleInterfaceHealthCheckIfVisible()
        }
    }

    private func requestInterfaceRecovery() {
        resetInterruptedInputState()
        interfaceHealthCheckPending = true
        scheduleInterfaceHealthCheckIfVisible()
    }

    /// AppKit may never deliver the release half of a key or pointer gesture
    /// when the process is suspended or the app deactivates mid-event. Retire
    /// only transient claims here; sticky DOM claims (an open menu) and logical
    /// keyboard ownership remain intact if the existing document proves healthy.
    private func resetInterruptedInputState() {
        consumedAppShortcutKeyCodes.removeAll()
        for pane in panes.values {
            pane.consumedShortcutKeyCodes.removeAll()
            pane.reportCommandModifier(active: false)
        }
        pointerCapturePane = nil
        webGesturePointerActive = false
        clearDeferredKeyboardRestore()
        webPointerClaim.retireGesture()
    }

    private func clearDeferredKeyboardRestore() {
        deferredKeyboardRestorePane = nil
        deferredKeyboardRestoreScheduled = false
        deferredKeyboardRestoreGeneration &+= 1
    }

    /// Record the owner of a shared press or an explicit focus request
    /// during a web gesture. Ordinary web chrome gets no automatic restore.
    private func deferKeyboardRestore(to pane: NativeTerminalPane) {
        guard pane.acceptsKeyboardInput else { return }
        deferredKeyboardRestorePane = pane
    }

    private func scheduleDeferredKeyboardRestore(for event: NSEvent, missedRelease: Bool) {
        // A new press retires a restore whose release never arrived. Applying
        // it on this click's mouse-up would pull focus back to the terminal
        // after the user had clicked web chrome. The press below records a
        // fresh restore when it is itself handed to WebKit.
        if isPointerDown(event) {
            clearDeferredKeyboardRestore()
            return
        }
        guard shouldRestoreDeferredTerminalKeyboard(
            restorePending: deferredKeyboardRestorePane != nil,
            isPointerDown: false,
            isPointerUp: isPointerUp(event),
            noButtonsPressed: missedRelease
        ) else { return }
        guard !deferredKeyboardRestoreScheduled else { return }
        deferredKeyboardRestoreScheduled = true
        let generation = deferredKeyboardRestoreGeneration
        DispatchQueue.main.async { [weak self] in
            guard let self, generation == self.deferredKeyboardRestoreGeneration else { return }
            self.deferredKeyboardRestoreScheduled = false
            self.performDeferredKeyboardRestore()
        }
    }

    /// Runs after the release has been delivered, so the page sees pointer-up
    /// before AppKit moves first responder. If the button mask still includes
    /// the button that just went up, leave the pane pending for the next event
    /// that shows it released.
    private func performDeferredKeyboardRestore() {
        guard let pane = deferredKeyboardRestorePane else { return }
        if NSEvent.pressedMouseButtons != 0 {
            return
        }
        deferredKeyboardRestorePane = nil
        guard keyboardOwnerPane === pane,
              pane.acceptsKeyboardInput,
              panes[pane.paneID] === pane,
              window?.firstResponder !== pane.view
        else { return }
        window?.makeFirstResponder(pane.view)
    }

    private func deferInterfaceHealthCheckIfNeeded(_ changedWindow: NSWindow? = nil) {
        if let changedWindow, changedWindow !== window {
            return
        }
        guard interfaceHealthCheckPending || interfaceHealthCheckInFlight ||
                webViewHealthRustGeneration != nil
        else { return }
        interfaceHealthCheckPending = true
        interfaceHealthCheckInFlight = false
        webViewHealthProbeGeneration &+= 1
        webViewHealthRustGeneration = nil
        nativeTerminalDidCancelInterfaceHealthCheck()
    }

    private func isEligibleForInterfaceHealthCheck(_ candidate: NSWindow) -> Bool {
        !memoryPressureCritical &&
            NSApp.isActive &&
            candidate === window &&
            candidate.isVisible &&
            !candidate.isMiniaturized
    }

    private func scheduleInterfaceHealthCheckIfVisible() {
        guard interfaceHealthCheckPending,
              !memoryPressureCritical,
              NSApp.isActive,
              let window,
              window.isVisible,
              !window.isMiniaturized
        else { return }
        interfaceHealthCheckPending = false
        interfaceHealthCheckInFlight = true
        webViewHealthProbeGeneration &+= 1
        let generation = webViewHealthProbeGeneration
        // Give WindowServer/WebKit a short grace period to reconnect after a
        // wake, process suspension, or display/GPU transition.
        // The actual watchdog below is deliberately much longer, so ordinary
        // resume scheduling or a busy frontend cannot trigger a reload.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
            guard let self,
                  generation == self.webViewHealthProbeGeneration
            else { return }
            guard NSApp.isActive,
                  let window = self.window,
                  window.isVisible,
                  !window.isMiniaturized,
                  !self.memoryPressureCritical
            else {
                self.interfaceHealthCheckPending = true
                self.interfaceHealthCheckInFlight = false
                return
            }
            self.startInterfaceHealthCheck(in: window, generation: generation)
        }
    }

    private func startInterfaceHealthCheck(in window: NSWindow, generation: UInt64) {
        // This event requires an acknowledgement from the current document, so
        // it catches a dead JavaScript event loop even when WebKit did not report
        // a WebContent process termination.
        let rustGeneration = nativeTerminalDidBeginInterfaceHealthCheck()
        webViewHealthRustGeneration = rustGeneration == 0 ? nil : rustGeneration
        webViewHealthSnapshotAttempt = 0
        takeInterfaceHealthSnapshot(
            in: window,
            generation: generation,
            rustGeneration: rustGeneration,
            attempt: 0
        )
    }

    private func takeInterfaceHealthSnapshot(
        in window: NSWindow,
        generation: UInt64,
        rustGeneration: UInt64,
        attempt: Int
    ) {
        guard generation == webViewHealthProbeGeneration,
              attempt == webViewHealthSnapshotAttempt
        else { return }
        guard isEligibleForInterfaceHealthCheck(window) else {
            deferInterfaceHealthCheckIfNeeded(window)
            return
        }
        // A JavaScript round-trip alone is insufficient for the observed failure:
        // WebKit's GPU process can die while WebContent remains responsive. A tiny
        // native snapshot exercises the compositor without allocating a full-window
        // image under the same memory pressure that caused the original failure.
        guard let webView = appWebView,
              webView.bounds.width > 0,
              webView.bounds.height > 0
        else {
            finishInterfaceHealthSnapshot(
                generation: generation,
                rustGeneration: rustGeneration,
                attempt: attempt,
                healthy: false
            )
            return
        }
        let configuration = WKSnapshotConfiguration()
        configuration.rect = CGRect(
            x: 0,
            y: 0,
            width: min(webView.bounds.width, 64),
            height: min(webView.bounds.height, 64)
        )
        webView.takeSnapshot(with: configuration) { [weak self] image, error in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    self?.finishInterfaceHealthSnapshot(
                        generation: generation,
                        rustGeneration: rustGeneration,
                        attempt: attempt,
                        healthy: image != nil && error == nil
                    )
                }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
            guard let self,
                  generation == self.webViewHealthProbeGeneration,
                  attempt == self.webViewHealthSnapshotAttempt
            else { return }
            self.finishInterfaceHealthSnapshot(
                generation: generation,
                rustGeneration: rustGeneration,
                attempt: attempt,
                healthy: false
            )
        }
    }

    private func finishInterfaceHealthSnapshot(
        generation: UInt64,
        rustGeneration: UInt64,
        attempt: Int,
        healthy: Bool
    ) {
        guard generation == webViewHealthProbeGeneration,
              attempt == webViewHealthSnapshotAttempt
        else { return }
        guard let window, isEligibleForInterfaceHealthCheck(window) else {
            deferInterfaceHealthCheckIfNeeded()
            return
        }
        if healthy {
            interfaceHealthCheckInFlight = false
            webViewHealthProbeGeneration &+= 1
            // Rust's event-loop watchdog owns the generation until its
            // acknowledgement window closes. Forget it just after that so a
            // much later app hide does not schedule a redundant recovery probe.
            DispatchQueue.main.asyncAfter(deadline: .now() + 8.25) { [weak self] in
                guard let self,
                      self.webViewHealthRustGeneration == rustGeneration
                else { return }
                self.webViewHealthRustGeneration = nil
            }
            return
        }
        if attempt == 0 {
            webViewHealthSnapshotAttempt = 1
            // A first failed/missing snapshot can be transient while WebKit's
            // GPU process reconnects. Retry once after a short foreground-only
            // delay before allowing the compositor half to claim a reload.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.65) { [weak self] in
                guard let self,
                      generation == self.webViewHealthProbeGeneration,
                      self.webViewHealthSnapshotAttempt == 1
                else { return }
                guard let window = self.window,
                      self.isEligibleForInterfaceHealthCheck(window)
                else {
                    self.deferInterfaceHealthCheckIfNeeded()
                    return
                }
                self.takeInterfaceHealthSnapshot(
                    in: window,
                    generation: generation,
                    rustGeneration: rustGeneration,
                    attempt: 1
                )
            }
            return
        }
        interfaceHealthCheckInFlight = false
        webViewHealthProbeGeneration &+= 1
        if rustGeneration != 0 {
            nativeTerminalDidDetectUnhealthyWebView(rustGeneration)
            DispatchQueue.main.asyncAfter(deadline: .now() + 8.25) { [weak self] in
                guard let self,
                      self.webViewHealthRustGeneration == rustGeneration
                else { return }
                self.webViewHealthRustGeneration = nil
            }
        }
    }

    private func installEventMonitor() {
        guard eventMonitor == nil else { return }
        if resignKeyObserver == nil {
            resignKeyObserver = NotificationCenter.default.addObserver(
                forName: NSWindow.didResignKeyNotification,
                object: nil,
                queue: .main
            ) { notification in
                // Delivered on the main queue; hop into the main actor for the
                // host's state. The window comparison happens inside, since the
                // host resolves its window lazily.
                let resigned = notification.object as? NSWindow
                MainActor.assumeIsolated {
                    NativeTerminalHost.shared.windowDidResignKey(resigned)
                }
            }
        }
        if becomeKeyObserver == nil {
            becomeKeyObserver = NotificationCenter.default.addObserver(
                forName: NSWindow.didBecomeKeyNotification,
                object: nil,
                queue: .main
            ) { _ in
                MainActor.assumeIsolated {
                    NativeTerminalHost.shared.scheduleInterfaceHealthCheckIfVisible()
                }
            }
        }
        if appBecameActiveObserver == nil {
            appBecameActiveObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didBecomeActiveNotification,
                object: nil,
                queue: .main
            ) { _ in
                MainActor.assumeIsolated {
                    NativeTerminalHost.shared.applicationDidBecomeActive()
                }
            }
        }
        if appResignedActiveObserver == nil {
            appResignedActiveObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didResignActiveNotification,
                object: nil,
                queue: .main
            ) { _ in
                MainActor.assumeIsolated {
                    NativeTerminalHost.shared.applicationDidResignActive()
                }
            }
        }
        if windowMiniaturizedObserver == nil {
            windowMiniaturizedObserver = NotificationCenter.default.addObserver(
                forName: NSWindow.didMiniaturizeNotification,
                object: nil,
                queue: .main
            ) { notification in
                let changedWindow = notification.object as? NSWindow
                MainActor.assumeIsolated {
                    NativeTerminalHost.shared.deferInterfaceHealthCheckIfNeeded(changedWindow)
                }
            }
        }
        if windowDeminiaturizedObserver == nil {
            windowDeminiaturizedObserver = NotificationCenter.default.addObserver(
                forName: NSWindow.didDeminiaturizeNotification,
                object: nil,
                queue: .main
            ) { notification in
                let changedWindow = notification.object as? NSWindow
                MainActor.assumeIsolated {
                    guard changedWindow === NativeTerminalHost.shared.window else { return }
                    NativeTerminalHost.shared.scheduleInterfaceHealthCheckIfVisible()
                }
            }
        }
        if screenParametersObserver == nil {
            screenParametersObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didChangeScreenParametersNotification,
                object: nil,
                queue: .main
            ) { _ in
                MainActor.assumeIsolated {
                    NativeTerminalHost.shared.requestInterfaceRecovery()
                }
            }
        }
        if workspaceWakeObserver == nil {
            workspaceWakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.didWakeNotification,
                object: nil,
                queue: .main
            ) { _ in
                MainActor.assumeIsolated {
                    NativeTerminalHost.shared.systemDidWake()
                }
            }
        }
        if workspaceWillSleepObserver == nil {
            workspaceWillSleepObserver = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.willSleepNotification,
                object: nil,
                queue: .main
            ) { _ in
                MainActor.assumeIsolated {
                    NativeTerminalHost.shared.systemWillSleep()
                }
            }
        }
        if memoryPressureSource == nil {
            let source = DispatchSource.makeMemoryPressureSource(
                eventMask: [.normal, .warning, .critical],
                queue: .main
            )
            source.setEventHandler { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, let event = self.memoryPressureSource?.data else { return }
                    self.memoryPressureDidChange(event)
                }
            }
            memoryPressureSource = source
            source.activate()
        }
        if lifecycleGapTimer == nil {
            lastLifecycleTick = ProcessInfo.processInfo.systemUptime
            let timer = DispatchSource.makeTimerSource(queue: .main)
            timer.schedule(deadline: .now() + 5, repeating: 5, leeway: .seconds(1))
            timer.setEventHandler { [weak self] in
                MainActor.assumeIsolated {
                    self?.lifecycleTimerDidFire()
                }
            }
            lifecycleGapTimer = timer
            timer.activate()
        }
        let mask: NSEvent.EventTypeMask = [
            .leftMouseDown,
            .leftMouseUp,
            .leftMouseDragged,
            .rightMouseDown,
            .rightMouseUp,
            .rightMouseDragged,
            .otherMouseDown,
            .otherMouseUp,
            .otherMouseDragged,
            .mouseMoved,
            .scrollWheel,
            .keyDown,
            .keyUp,
            .flagsChanged,
        ]
        eventMonitor = NSEvent.addLocalMonitorForEvents(matching: mask) {
            @MainActor [weak self] event in
            guard let self else { return event }
            return routeEvent(event)
        }
    }

    private func routeEvent(_ event: NSEvent) -> NSEvent? {
        switch event.type {
        case .keyDown:
            return routeKeyEvent(event)
        case .keyUp:
            return routeKeyUpEvent(event)
        case .flagsChanged:
            return routeFlagsChangedEvent(event)
        default:
            return routePointerEvent(event)
        }
    }

    private func keyboardPane(for event: NSEvent) -> NativeTerminalPane? {
        guard event.window === window,
              let pane = keyboardOwnerPane,
              panes[pane.paneID] === pane,
              !pane.view.isHidden,
              pane.acceptsKeyboardInput
        else {
            return nil
        }
        if window?.firstResponder !== pane.view {
            guard !webGesturePointerActive else { return nil }
            // The webview holding first responder is a signal, not a stray: a
            // click or programmatic focus() just landed in web content and
            // React's ownership revocation is still crossing the IPC bridge.
            // Yanking the responder back here would blur the web editable and
            // type this key into the terminal, so let the event flow to
            // WebKit instead. Re-asserting stays for the nil/window responder
            // states, which genuinely strand keyboard input.
            if let responder = window?.firstResponder as? NSView,
               isInWebView(responder)
            {
                return nil
            }
            if window?.makeFirstResponder(pane.view) != true {
                return nil
            }
        }
        return pane
    }

    private func isInWebView(_ view: NSView) -> Bool {
        var current: NSView? = view
        while let candidate = current {
            if candidate is WKWebView {
                return true
            }
            current = candidate.superview
        }
        return false
    }

    private func routeKeyEvent(_ event: NSEvent) -> NSEvent? {
        // A fresh (non-repeat) keyDown proves this key was physically released
        // since any earlier claim, so a lingering consumed-shortcut entry for
        // its key code belongs to a keyUp that never reached this window (the
        // window hid or lost key status mid-chord — e.g. the global show/hide
        // shortcut). Left in place it would swallow THIS press's own release,
        // which a kitty-keyboard-protocol TUI observes as a stuck key. The
        // claim paths below re-insert when they consume this press.
        if !event.isARepeat, event.window === window {
            consumedAppShortcutKeyCodes.remove(event.keyCode)
            for pane in panes.values {
                pane.consumedShortcutKeyCodes.remove(event.keyCode)
            }
        }
        let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if event.window === window,
           shouldClaimBrowserEscape(
               browserOverlayOpen: browserOverlayOpen,
               key: event.charactersIgnoringModifiers,
               control: modifiers.contains(.control),
               option: modifiers.contains(.option),
               command: modifiers.contains(.command)
           ),
           nativeTerminalDidRequestBrowserEscape() == 1
        {
            consumedAppShortcutKeyCodes.insert(event.keyCode)
            return nil
        }
        guard let pane = keyboardPane(for: event) else {
            if claimWebAppShortcut(event) {
                return nil
            }
            return event
        }
        let shortcutModifiers = modifiers.intersection([.shift, .control, .option, .command])
        let key = event.charactersIgnoringModifiers?.lowercased()
        if shortcutModifiers == .command, key == "f" {
            pane.consumedShortcutKeyCodes.insert(event.keyCode)
            pane.requestSearch()
            return nil
        }
        if shortcutModifiers == .command, key == "v" {
            pane.consumedShortcutKeyCodes.insert(event.keyCode)
            pane.requestPaste()
            return nil
        }
        if claimAppShortcut(event, for: pane) {
            return nil
        }
        if key == "\u{1b}",
           !modifiers.contains(.command),
           !modifiers.contains(.control),
           !modifiers.contains(.option)
        {
            pane.reportEscape()
        }
        if key != nil, !modifiers.contains(.command) {
            pane.reportUserInput()
        }
        return event
    }

    private func routeKeyUpEvent(_ event: NSEvent) -> NSEvent? {
        guard event.window === window else { return event }
        if consumedAppShortcutKeyCodes.remove(event.keyCode) != nil {
            return nil
        }
        if panes.values.contains(where: {
            $0.consumedShortcutKeyCodes.remove(event.keyCode) != nil
        }) {
            return nil
        }
        guard event.modifierFlags.contains(.command),
              let pane = keyboardPane(for: event)
        else {
            return event
        }
        // AppKit does not deliver Command-modified key-up events through the
        // ordinary responder chain. Match Ghostty's upstream AppKit host and
        // forward them exactly once.
        pane.view.keyUp(with: event)
        return nil
    }

    /// When no terminal can accept this event, claim recognized qmux shortcuts
    /// before AppKit dispatches them. Terminal teardown can replace its first
    /// responder while React's ownership update crosses the bridge, leaving
    /// nil, the window, the outer WKWebView, or a hidden terminal as responder.
    /// Checking one exact responder misses those states and strands shortcuts
    /// until the user clicks the webview. Unrecognized keys still continue
    /// through the ordinary responder chain, including text input and native
    /// Command-C/Command-Q behavior.
    private func claimWebAppShortcut(_ event: NSEvent) -> Bool {
        guard event.type == .keyDown,
              let window,
              event.window === window,
              let shortcutKey = appShortcutKey(for: event)
        else {
            return false
        }
        let responderState = webAppShortcutResponderState(in: window)
        if responderState == .humanBrowser,
           humanBrowserDefersEditableSensitiveShortcut(
               key: shortcutKey,
               shift: event.modifierFlags.contains(.shift),
               control: event.modifierFlags.contains(.control),
               option: event.modifierFlags.contains(.option),
               command: event.modifierFlags.contains(.command)
           )
        {
            return false
        }
        guard
              shouldClaimWebAppShortcut(
                  hasTerminalKeyboardOwner: keyboardOwnerPane != nil,
                  responderState: responderState,
                  // Only ⌘ chords are pulled out of a focused iframe; option
                  // and bare-control chords (word navigation, readline-style
                  // editing) stay with the framed page, mirroring how the DOM
                  // classifier defers those to editable targets.
                  iframeFallbackEligible: iframeShortcutFallbackActive
                      && event.modifierFlags.contains(.command)
              )
        else {
            return false
        }
        let handled = shortcutKey.withCString { key in
            nativeTerminalDidReceiveAppShortcut(
                key,
                event.modifierFlags.contains(.shift) ? 1 : 0,
                event.modifierFlags.contains(.control) ? 1 : 0,
                event.modifierFlags.contains(.option) ? 1 : 0,
                event.modifierFlags.contains(.command) ? 1 : 0,
                event.isARepeat ? 1 : 0
            ) == 1
        }
        if handled {
            consumedAppShortcutKeyCodes.insert(event.keyCode)
        }
        return handled
    }

    private func webAppShortcutResponderState(
        in window: NSWindow
    ) -> WebAppShortcutResponderState {
        guard let responder = window.firstResponder as? NSView else {
            return .outsideWebView
        }
        if let humanBrowserWebView,
           responder === humanBrowserWebView
               || responder.isDescendant(of: humanBrowserWebView)
        {
            return .humanBrowser
        }
        if responder is WKWebView {
            return .outerWebView
        }
        return isInWebView(responder) ? .webViewDescendant : .outsideWebView
    }

    private func routeFlagsChangedEvent(_ event: NSEvent) -> NSEvent? {
        guard let pane = keyboardPane(for: event) else {
            return event
        }
        pane.reportCommandModifier(active: event.modifierFlags.contains(.command))
        return event
    }

    /// Whether `pane` may offer a monitor-missed ⌘ chord to the qmux
    /// classifier from performKeyEquivalent despite not being first responder.
    /// It must be the explicit keyboard owner — AppKit walks every view for
    /// key equivalents, and only one pane's offer should count — and the
    /// actual responder must be unable to deliver the chord to the DOM: a
    /// chord typed into a healthy WebKit descendant (a web dialog, the
    /// composer) belongs to the DOM's own handlers and exclusions.
    func shouldOfferKeyEquivalentFallback(for pane: NativeTerminalPane) -> Bool {
        guard keyboardOwnerPane === pane, let window else { return false }
        let state = webAppShortcutResponderState(in: window)
        return state != .webViewDescendant && state != .humanBrowser
    }

    /// Asks Rust to classify the chord into an exact qmux command. Returns true
    /// (and consumes the chord) only when a semantic command was emitted;
    /// everything else stays in the native responder chain for Ghostty/AppKit.
    /// Called from two places that must agree: the local event monitor's
    /// keyDown routing, and QmuxTerminalView.performKeyEquivalent — the
    /// backstop for chords the monitor missed, which Ghostty's key-equivalent
    /// handler would otherwise swallow (see that override for the mechanism).
    func claimAppShortcut(_ event: NSEvent, for pane: NativeTerminalPane) -> Bool {
        let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let key = event.charactersIgnoringModifiers?.lowercased()
        let hasShortcutModifier = modifiers.contains(.command)
            || modifiers.contains(.control)
            || modifiers.contains(.option)
        let isNativeCommand = modifiers.contains(.command) && (key == "c" || key == "q")
        guard hasShortcutModifier, !isNativeCommand,
              let shortcutKey = appShortcutKey(for: event)
        else {
            return false
        }
        return pane.reportShortcut(key: shortcutKey, event: event)
    }

    private func appShortcutKey(for event: NSEvent) -> String? {
        // Match React's physical-code handling for Cmd-backtick. WebKit may
        // expose this key as Dead or a composed character after focus churn,
        // while the ANSI key code remains stable.
        if event.keyCode == 50 {
            return "`"
        }
        guard let key = event.charactersIgnoringModifiers?.lowercased() else {
            return nil
        }
        return webShortcutKey(for: key)
    }

    /// Translates AppKit key characters into the key names shared by the Rust
    /// and React shortcut classifiers. Returns nil for keys with no equivalent,
    /// which then stay in the native responder chain.
    private func webShortcutKey(for key: String) -> String? {
        switch key {
        case "\r": return "Enter"
        case "\t", "\u{19}": return "Tab"
        case "\u{1b}": return "Escape"
        case "\u{7f}": return "Backspace"
        case "\u{F700}": return "ArrowUp"
        case "\u{F701}": return "ArrowDown"
        case "\u{F702}": return "ArrowLeft"
        case "\u{F703}": return "ArrowRight"
        default:
            guard let scalar = key.unicodeScalars.first,
                  key.unicodeScalars.count == 1,
                  scalar.value >= 0x20,
                  // Function keys land in the Unicode private use area.
                  scalar.value < 0xF700
            else {
                return nil
            }
            return key
        }
    }

    private func routePointerEvent(_ event: NSEvent) -> NSEvent? {
        guard event.window === window else { return event }
        // The live button mask can be ahead of the events in AppKit's
        // queue. A drag is still part of the gesture even if its mouse-up
        // is already queued. Wait for the release or an unrelated event.
        let pressedButtons = NSEvent.pressedMouseButtons
        let missedRelease = pressedButtons == 0 && !isPointerContinuation(event)
        // A press handed to WebKit restores the terminal only after the button
        // is up. Doing it at the start lets the release reach the page before
        // the async restore runs, including when a claim short-circuits below.
        scheduleDeferredKeyboardRestore(for: event, missedRelease: missedRelease)
        // WKWebView owns the complete gesture while a web control claims pointer
        // routing (resize drags, open menus over the terminal, etc.). Returning
        // the event is essential: consuming it here would bypass DOM hit-testing
        // as soon as the cursor crossed a terminal surface.
        let claimedByWeb = webPointerClaim.routeToWeb(isPointerUp: isPointerUp(event))
        if webGesturePointerActive {
            if isPointerDown(event), pressedButtons == 1 << event.buttonNumber {
                // A fresh press with no other button held starts a new gesture;
                // route it normally instead of leaking the finished gesture's
                // routing into it.
                webGesturePointerActive = false
            } else if missedRelease {
                // No buttons are down and this is not the gesture's own release:
                // the release never reached this window (it landed in another
                // window or was consumed elsewhere). Drop the stale state so
                // hover motion and scrolling return to normal routing.
                webGesturePointerActive = false
            } else {
                if isPointerUp(event), pressedButtons == 0 {
                    webGesturePointerActive = false
                }
                return event
            }
        }
        // A split divider can already have a hover claim on mouse-down.
        // Still register the press below, and always process the end of a
        // gesture above, even when a sticky claim covers the whole drag.
        if claimedByWeb && !isPointerDown(event) { return event }
        guard let container else { return event }
        let pane: NativeTerminalPane?
        if isPointerContinuation(event), let pointerCapturePane {
            pane = pointerCapturePane
        } else {
            let point = container.convert(event.locationInWindow, from: nil)
            // Web controls floating over the terminal own their rectangle
            // outside an active terminal drag: returning the event keeps DOM
            // hit-testing (and the button's click) working, while a gesture
            // that started inside the terminal stays captured above.
            let overWebControl = webOverlayRegions.values.contains { $0.contains(point) }
            if claimedByWeb || overWebControl {
                if isPointerDown(event) {
                    webGesturePointerActive = true
                    // The scrubber overlaps a terminal frame. Remember the
                    // keyboard owner so mouse-up can return focus, but do not
                    // reassert it on this press: that cancels the drag.
                    if overWebControl, event.type == .leftMouseDown, let keyboardOwnerPane {
                        deferKeyboardRestore(to: keyboardOwnerPane)
                    }
                }
                return event
            }
            pane = panes.values.first {
                !$0.view.isHidden
                    && $0.acceptsPointerInput
                    && $0.view.frame.contains(point)
            }
        }
        guard let pane else {
            // The press belongs to web content (sidebar, transcript, chrome, a
            // blocked pane). Mark the gesture so its drags and release keep
            // going to WKWebView even where they cross a terminal surface.
            if isPointerDown(event) {
                webGesturePointerActive = true
            }
            return event
        }

        // Ghostty treats the middle button as an unconditional paste trigger.
        // Route it through qmux's approval flow instead, and consume the whole
        // gesture so Ghostty never sees a dangling press or release.
        if isMiddleMouseEvent(event) {
            if event.type == .otherMouseDown {
                if pane.acceptsKeyboardClaim {
                    setKeyboardOwner(pane)
                }
                pane.reportActivation()
                pane.requestPaste()
            }
            return nil
        }

        if isPointerDown(event) {
            pointerCapturePane = pane
            // Claiming the keyboard optimistically keeps the first keystroke
            // after a click out of WKWebView, but only where React could ever
            // agree: a hard-blocked pane (read-only research) gets pointer
            // events for scrolling/selection while its keyboard stays wherever
            // it was — otherwise this claim would persist with no corrective
            // layout and feed keystrokes into a pane the app promises is
            // read-only.
            if pane.acceptsKeyboardClaim {
                setKeyboardOwner(pane)
            }
        }
        forward(event, to: pane.view)
        if event.type == .scrollWheel {
            pane.reportPassiveActivation()
        }
        if isPointerUp(event) {
            pointerCapturePane = nil
        }
        if isPointerDown(event) {
            // Activate the pane that received the press even when WebKit
            // never sees it or its DOM geometry is mid-transition.
            pane.reportActivation()
            // Keep the native context menu exclusive.
            if event.type == .rightMouseDown { return nil }

            let shareLeftPress = event.type == .leftMouseDown &&
                shouldForwardTerminalLeftMouseDownToWeb(
                    clickCount: event.clickCount,
                    mouseCaptured: pane.view.isMouseCaptured
                )
            if shareLeftPress {
                // WebKit receives this press and may focus itself while handling
                // it. Restoring on the next turn pointer-cancels a scrubber drag
                // whose handle overlaps this pane. Mouse-up restores instead.
                deferKeyboardRestore(to: pane)
            } else {
                DispatchQueue.main.async { [weak self, weak pane] in
                    guard let self, let pane,
                          self.keyboardOwnerPane === pane,
                          pane.acceptsKeyboardInput,
                          self.panes[pane.paneID] === pane,
                          self.window?.firstResponder !== pane.view
                    else { return }
                    _ = self.restoreTerminalResponder(for: pane)
                }
            }
            return event.type == .leftMouseDown && !shareLeftPress ? nil : event
        }
        // The terminal container deliberately opts out of hit testing, so
        // WKWebView remains responsible for AppKit cursor selection even while
        // Ghostty renders beneath it. Give passive movement to both views:
        // Ghostty needs it for terminal mouse reporting, while WebKit needs it
        // to clear a resize cursor when the pointer leaves a web scrubber.
        if event.type == .mouseMoved {
            return event
        }
        return nil
    }

    private func forward(_ event: NSEvent, to view: TerminalView) {
        switch event.type {
        case .leftMouseDown: view.mouseDown(with: event)
        case .leftMouseUp: view.mouseUp(with: event)
        case .leftMouseDragged: view.mouseDragged(with: event)
        case .rightMouseDown: view.rightMouseDown(with: event)
        case .rightMouseUp: view.rightMouseUp(with: event)
        case .rightMouseDragged: view.rightMouseDragged(with: event)
        case .otherMouseDown: view.otherMouseDown(with: event)
        case .otherMouseUp: view.otherMouseUp(with: event)
        case .otherMouseDragged: view.otherMouseDragged(with: event)
        case .mouseMoved: view.mouseMoved(with: event)
        case .scrollWheel: view.scrollWheel(with: event)
        default: break
        }
    }

    private func isPointerDown(_ event: NSEvent) -> Bool {
        switch event.type {
        case .leftMouseDown, .rightMouseDown, .otherMouseDown: true
        default: false
        }
    }

    private func isPointerUp(_ event: NSEvent) -> Bool {
        switch event.type {
        case .leftMouseUp, .rightMouseUp, .otherMouseUp: true
        default: false
        }
    }

    private func isPointerContinuation(_ event: NSEvent) -> Bool {
        switch event.type {
        case .leftMouseDragged,
             .leftMouseUp,
             .rightMouseDragged,
             .rightMouseUp,
             .otherMouseDragged,
             .otherMouseUp:
            true
        default:
            false
        }
    }

    private func isMiddleMouseEvent(_ event: NSEvent) -> Bool {
        switch event.type {
        case .otherMouseDown, .otherMouseUp, .otherMouseDragged:
            event.buttonNumber == 2
        default:
            false
        }
    }
}
