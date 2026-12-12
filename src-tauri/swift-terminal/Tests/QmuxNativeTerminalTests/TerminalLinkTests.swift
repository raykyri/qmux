import AppKit
import Testing
@testable import QmuxNativeTerminal

@MainActor
struct TerminalLinkTests {
    @Test
    func plainClickStaysNativeWhileTUIReportsMouseEvents() throws {
        _ = NSApplication.shared
        let rect = NSRect(x: 0, y: 0, width: 640, height: 320)
        let window = NSWindow(contentRect: rect, styleMask: .borderless, backing: .buffered, defer: false)
        let pane = NativeTerminalPane(paneID: "link-test", workingDirectory: nil, themeName: "dark")
        let view = pane.view
        view.frame = rect
        window.contentView = view
        view.controller = pane.controller
        view.layoutSubtreeIfNeeded()

        // Enable focus reports, all-motion tracking and SGR mouse encoding.
        pane.terminalSession.receive("\u{1B}[?1004h\u{1B}[?1003h\u{1B}[?1006hhttps://example.com")
        _ = pane.terminalSession.waitForPendingOutput()
        try #require(view.isMouseCaptured)
        func event(_ type: NSEvent.EventType) -> NSEvent {
            NSEvent.mouseEvent(
                with: type, location: NSPoint(x: 55, y: rect.height - 16),
                modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber,
                context: nil, eventNumber: 1, clickCount: 1, pressure: 1
            )!
        }
        let down = event(.leftMouseDown)
        view.mouseDown(with: down)
        #expect(!shouldForwardTerminalLeftMouseDownToWeb(
            clickCount: down.clickCount, mouseCaptured: view.isMouseCaptured
        ))
        view.mouseUp(with: event(.leftMouseUp))

        // Returning to the shell restores ordinary web activation.
        pane.terminalSession.receive("\u{1B}[?1006l\u{1B}[?1003l\u{1B}[?1004l")
        _ = pane.terminalSession.waitForPendingOutput()
        #expect(shouldForwardTerminalLeftMouseDownToWeb(
            clickCount: 1, mouseCaptured: view.isMouseCaptured
        ))
    }
}
