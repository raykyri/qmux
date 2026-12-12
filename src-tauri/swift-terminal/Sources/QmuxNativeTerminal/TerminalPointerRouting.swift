/// Mouse-reporting apps such as Codex open links on release and cancel a
/// pending click on focus loss. WebKit can take focus on the very first
/// press. Pane activation already travels over the native event bridge.
/// For ordinary shells, keep sharing the first press with WebKit, but keep
/// word and line selection in Ghostty.
func shouldForwardTerminalLeftMouseDownToWeb(clickCount: Int, mouseCaptured: Bool) -> Bool {
    clickCount == 1 && !mouseCaptured
}

/// The deferred restore runs on the gesture's own release, and also on any
/// later event that proves the button never delivered its release.
func shouldRestoreDeferredTerminalKeyboard(
    restorePending: Bool,
    isPointerDown: Bool,
    isPointerUp: Bool,
    noButtonsPressed: Bool
) -> Bool {
    restorePending && !isPointerDown && (isPointerUp || noButtonsPressed)
}

/// C-ABI probe used by the Rust suite because Command Line Tools installations
/// can compile the Swift bridge but do not include XCTest.
@_cdecl("qmux_native_terminal_should_forward_left_mouse_down_to_web")
public func qmuxNativeTerminalShouldForwardLeftMouseDownToWeb(
    _ clickCount: Int32
) -> Int32 {
    shouldForwardTerminalLeftMouseDownToWeb(clickCount: Int(clickCount), mouseCaptured: false) ? 1 : 0
}
