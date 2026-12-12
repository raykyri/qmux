import XCTest
@testable import QmuxNativeTerminal

final class TerminalPointerRoutingTests: XCTestCase {
    func testOnlyUncapturedFirstClickReachesWebKit() {
        for count in 1...4 {
            XCTAssertEqual(
                shouldForwardTerminalLeftMouseDownToWeb(clickCount: count, mouseCaptured: false),
                count == 1
            )
            XCTAssertFalse(
                shouldForwardTerminalLeftMouseDownToWeb(clickCount: count, mouseCaptured: true)
            )
        }
    }

    func testDeferredKeyboardRestoreWaitsForTheRelease() {
        XCTAssertFalse(shouldRestoreDeferredTerminalKeyboard(
            restorePending: true,
            isPointerDown: true,
            isPointerUp: false,
            noButtonsPressed: false
        ))
        XCTAssertFalse(shouldRestoreDeferredTerminalKeyboard(
            restorePending: false,
            isPointerDown: false,
            isPointerUp: true,
            noButtonsPressed: true
        ))
        XCTAssertTrue(shouldRestoreDeferredTerminalKeyboard(
            restorePending: true,
            isPointerDown: false,
            isPointerUp: true,
            noButtonsPressed: false
        ))
        XCTAssertTrue(shouldRestoreDeferredTerminalKeyboard(
            restorePending: true,
            isPointerDown: false,
            isPointerUp: false,
            noButtonsPressed: true
        ))
        XCTAssertFalse(shouldRestoreDeferredTerminalKeyboard(
            restorePending: true,
            isPointerDown: false,
            isPointerUp: false,
            noButtonsPressed: false
        ))
    }
}
