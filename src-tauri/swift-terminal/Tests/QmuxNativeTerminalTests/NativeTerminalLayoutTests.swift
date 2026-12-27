import AppKit
import Foundation
import GhosttyTerminal
import WebKit
import XCTest
@testable import QmuxNativeTerminal

@MainActor
final class NativeTerminalLayoutTests: XCTestCase {
    func testApprovedPasteKeepsHostPayloadAndBracketedPaste() async throws {
        for bracketed in [false, true] {
            try await Self.withPane { paneID, _ in
                let session = try XCTUnwrap(TerminalSessionRegistry.shared.session(for: paneID))
                session.receive(bracketed ? "\u{1B}[?2004h" : "\u{1B}[?2004l")
                await Task.detached { session.waitForPendingOutput() }.value
                let payload = "qmux-approved 🔹\nsecond line"
                let expected = bracketed ? "\u{1B}[200~" + payload + "\u{1B}[201~" : payload
                XCTAssertTrue(NativeTerminalHost.shared.pasteApprovedText(id: paneID, text: payload))
                let deadline = ProcessInfo.processInfo.systemUptime + 2
                var pasted = ""
                repeat {
                    try await Task.sleep(for: .milliseconds(10))
                    pasted = String(decoding: NativeTerminalCallbackRecorder.shared.writes.flatMap { $0 }, as: UTF8.self)
                        .replacingOccurrences(of: "\r", with: "\n")
                } while pasted != expected && ProcessInfo.processInfo.systemUptime < deadline
                XCTAssertEqual(pasted, expected)
            }
        }
    }

    private func waitForWrites(
        matching predicate: (String) -> Bool,
        timeout: TimeInterval = 2
    ) async throws -> String {
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        var output = ""
        repeat {
            try await Task.sleep(for: .milliseconds(10))
            output = String(
                decoding: NativeTerminalCallbackRecorder.shared.writes.flatMap { $0 },
                as: UTF8.self
            )
            if predicate(output) {
                return output
            }
        } while ProcessInfo.processInfo.systemUptime < deadline
        return output
    }

    private func parseOSC5522Packets(_ raw: String) -> [(metadata: String, payload: String)] {
        let prefix = "\u{1B}]5522;"
        let terminator = "\u{1B}\\"
        var packets: [(String, String)] = []
        var searchStart = raw.startIndex
        while let start = raw.range(of: prefix, range: searchStart..<raw.endIndex),
              let end = raw.range(of: terminator, range: start.upperBound..<raw.endIndex)
        {
            let body = raw[start.upperBound..<end.lowerBound]
            if let semi = body.firstIndex(of: ";") {
                packets.append((
                    String(body[..<semi]),
                    String(body[body.index(after: semi)...])
                ))
            } else {
                packets.append((String(body), ""))
            }
            searchStart = end.upperBound
        }
        return packets
    }

    private func extractOSC5522Password(from packets: [(metadata: String, payload: String)]) -> String? {
        for packet in packets {
            for field in packet.metadata.split(separator: ":") {
                if field.hasPrefix("pw=") {
                    return String(field.dropFirst(3))
                }
            }
        }
        return nil
    }

    private func decodeOSC5522Data(
        from packets: [(metadata: String, payload: String)],
        mimeBase64: String? = nil
    ) -> Data {
        var decoded = Data()
        for packet in packets where packet.metadata.contains("status=DATA") {
            if let mimeBase64, !packet.metadata.contains("mime=\(mimeBase64)") {
                continue
            }
            if !packet.payload.isEmpty, let chunk = Data(base64Encoded: packet.payload) {
                decoded.append(chunk)
            }
        }
        return decoded
    }

    func testMode5522TextPasteCompletesTwoStepHandshake() async throws {
        try await Self.withPane { paneID, _ in
            let session = try XCTUnwrap(TerminalSessionRegistry.shared.session(for: paneID))
            session.receive("\u{1B}[?2004h\u{1B}[?5522h")
            await Task.detached { session.waitForPendingOutput() }.value

            let payload = "qmux-approved 🔹\nsecond line"
            XCTAssertTrue(NativeTerminalHost.shared.pasteApprovedText(id: paneID, text: payload))

            let listingRaw = try await waitForWrites { $0.contains("status=DONE") }
            let listingPackets = parseOSC5522Packets(listingRaw)
            let password = try XCTUnwrap(extractOSC5522Password(from: listingPackets))
            let listedMimes = String(
                decoding: decodeOSC5522Data(from: listingPackets, mimeBase64: "Lg=="),
                as: UTF8.self
            ).trimmingCharacters(in: .whitespacesAndNewlines)
            XCTAssertEqual(listedMimes, "text/plain")

            NativeTerminalCallbackRecorder.shared.reset()
            session.receive("\u{1B}]5522;type=read:pw=\(password):name=UGFzdGUgZXZlbnQ=;dGV4dC9wbGFpbg==\u{1B}\\")
            await Task.detached { session.waitForPendingOutput() }.value

            let replyRaw = try await waitForWrites { $0.contains("status=DONE") }
            let replyPackets = parseOSC5522Packets(replyRaw)
            let decodedText = String(decoding: decodeOSC5522Data(from: replyPackets), as: UTF8.self)
            XCTAssertEqual(decodedText, payload)

            // The one-shot grant must be consumed after the follow-up read completes.
            NativeTerminalCallbackRecorder.shared.reset()
            session.receive("\u{1B}]5522;type=read:pw=\(password);dGV4dC9wbGFpbg==\u{1B}\\")
            await Task.detached { session.waitForPendingOutput() }.value
            let secondRaw = try await waitForWrites { $0.contains("status=DONE") || $0.contains("status=EPERM") }
            let secondDecoded = decodeOSC5522Data(from: parseOSC5522Packets(secondRaw))
            XCTAssertTrue(secondDecoded.isEmpty)
        }
    }

    func testMode5522ImageOnlyPasteDeliversPNGBytes() async throws {
        try await Self.withPane { paneID, _ in
            let session = try XCTUnwrap(TerminalSessionRegistry.shared.session(for: paneID))
            session.receive("\u{1B}[?5522h")
            await Task.detached { session.waitForPendingOutput() }.value

            let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x01, 0x02, 0x03, 0x04])
            let payload = TerminalApprovedPastePayload(text: nil, imagePNG: pngBytes)
            XCTAssertTrue(NativeTerminalHost.shared.pasteApproved(id: paneID, payload: payload))

            let listingRaw = try await waitForWrites { $0.contains("status=DONE") }
            let listingPackets = parseOSC5522Packets(listingRaw)
            let password = try XCTUnwrap(extractOSC5522Password(from: listingPackets))
            let listedMimes = String(
                decoding: decodeOSC5522Data(from: listingPackets, mimeBase64: "Lg=="),
                as: UTF8.self
            ).trimmingCharacters(in: .whitespacesAndNewlines)
            XCTAssertEqual(listedMimes, "image/png")

            NativeTerminalCallbackRecorder.shared.reset()
            session.receive("\u{1B}]5522;type=read:pw=\(password):name=UGFzdGUgZXZlbnQ=;aW1hZ2UvcG5n\u{1B}\\")
            await Task.detached { session.waitForPendingOutput() }.value

            let replyRaw = try await waitForWrites { $0.contains("status=DONE") }
            let replyPackets = parseOSC5522Packets(replyRaw)
            let decodedPNG = decodeOSC5522Data(from: replyPackets)
            XCTAssertEqual(decodedPNG, pngBytes)
        }
    }

    func testMode5522UnsolicitedReadDeniedWithoutConsumingPendingGrant() async throws {
        try await Self.withPane { paneID, _ in
            let session = try XCTUnwrap(TerminalSessionRegistry.shared.session(for: paneID))
            session.receive("\u{1B}[?5522h")
            await Task.detached { session.waitForPendingOutput() }.value

            let secret = "qmux-otp-protected-paste"
            XCTAssertTrue(NativeTerminalHost.shared.pasteApprovedText(id: paneID, text: secret))

            let listingRaw = try await waitForWrites { $0.contains("status=DONE") }
            let password = try XCTUnwrap(extractOSC5522Password(from: parseOSC5522Packets(listingRaw)))

            // An unsolicited OSC 5522 read without the one-time password must be denied
            // with EPERM and must not disclose or consume the pending paste grant.
            NativeTerminalCallbackRecorder.shared.reset()
            session.receive("\u{1B}]5522;type=read;dGV4dC9wbGFpbg==\u{1B}\\")
            await Task.detached { session.waitForPendingOutput() }.value

            let deniedRaw = try await waitForWrites { $0.contains("status=EPERM") }
            XCTAssertTrue(deniedRaw.contains("status=EPERM"))
            XCTAssertTrue(decodeOSC5522Data(from: parseOSC5522Packets(deniedRaw)).isEmpty)

            // The legitimate OTP-authenticated follow-up read must still succeed.
            NativeTerminalCallbackRecorder.shared.reset()
            session.receive("\u{1B}]5522;type=read:pw=\(password):name=UGFzdGUgZXZlbnQ=;dGV4dC9wbGFpbg==\u{1B}\\")
            await Task.detached { session.waitForPendingOutput() }.value

            let replyRaw = try await waitForWrites { $0.contains("status=DONE") }
            let decodedText = String(decoding: decodeOSC5522Data(from: parseOSC5522Packets(replyRaw)), as: UTF8.self)
            XCTAssertEqual(decodedText, secret)
        }
    }

    func testReadPasteboardPNGHandlesDirectPNGTIFFAndIgnoresFinderFileIcons() throws {
        let pasteboard = NSPasteboard(name: .init("qmux.test.\(UUID().uuidString)"))
        defer { pasteboard.releaseGlobally() }

        let samplePNG = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        pasteboard.clearContents()
        pasteboard.setData(samplePNG, forType: .png)
        XCTAssertEqual(NativeTerminalPane.readPasteboardPNG(from: pasteboard), samplePNG)

        let rep = try XCTUnwrap(NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: 2,
            pixelsHigh: 2,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ))
        let tiffData = try XCTUnwrap(rep.tiffRepresentation)

        // Plain image TIFF converts to valid PNG bytes.
        pasteboard.clearContents()
        pasteboard.setData(tiffData, forType: .tiff)
        let converted = try XCTUnwrap(NativeTerminalPane.readPasteboardPNG(from: pasteboard))
        XCTAssertTrue(converted.starts(with: [0x89, 0x50, 0x4E, 0x47]))

        // TIFF paired with a Finder file URL is treated as a file icon, not an image paste.
        pasteboard.clearContents()
        pasteboard.setData(tiffData, forType: .tiff)
        pasteboard.setString(URL(fileURLWithPath: "/tmp/example.txt").absoluteString, forType: .fileURL)
        XCTAssertNil(NativeTerminalPane.readPasteboardPNG(from: pasteboard))
    }

    func testSubmitUsesKittyKeyPressAndRelease() async throws {
        try await Self.withPane { paneID, _ in
            let session = try XCTUnwrap(TerminalSessionRegistry.shared.session(for: paneID))
            // Disambiguation, event types, and reporting for every key.
            session.receive("\u{1B}[>11u")
            await Task.detached { session.waitForPendingOutput() }.value
            XCTAssertTrue(NativeTerminalHost.shared.submit(id: paneID))
            let deadline = ProcessInfo.processInfo.systemUptime + 2
            var keys = ""
            repeat {
                try await Task.sleep(for: .milliseconds(10))
                keys = String(decoding: NativeTerminalCallbackRecorder.shared.writes.flatMap { $0 }, as: UTF8.self)
            } while !keys.contains(":3u") && ProcessInfo.processInfo.systemUptime < deadline
            XCTAssertEqual(keys, "\u{1B}[13u\u{1B}[13;1:3u")
        }
    }

    func testQueuedLiveQueriesEventuallyReachHostInput() async throws {
        try await Self.withPane { paneID, _ in
            let query = Array("\u{1B}[6n".utf8)
            let accepted = paneID.withCString { id in
                query.withUnsafeBufferPointer { bytes in
                    qmuxNativeTerminalReceive(id, bytes.baseAddress, bytes.count)
                }
            }
            XCTAssertEqual(accepted, 1)
            // Parsing queues the reply onto Ghostty's separate IO thread.
            let deadline = ProcessInfo.processInfo.systemUptime + 2
            while NativeTerminalCallbackRecorder.shared.writes.isEmpty,
                  ProcessInfo.processInfo.systemUptime < deadline {
                try await Task.sleep(for: .milliseconds(10))
            }
            let replies = NativeTerminalCallbackRecorder.shared.writes
            XCTAssertTrue(String(decoding: replies.flatMap { $0 }, as: UTF8.self).contains("R"))
        }
    }

    func testRemovedPaneRejectsOutputWhileSessionReferenceSurvives() async throws {
        try await Self.withPane { paneID, _ in
            let session = try XCTUnwrap(TerminalSessionRegistry.shared.session(for: paneID))
            NativeTerminalHost.shared.removePane(id: paneID)
            XCTAssertFalse(TerminalOutputContext.receive(
                Data("stale output".utf8), session: session, paneID: paneID
            ))
            XCTAssertNil(session.readViewportText())
            XCTAssertEqual(TerminalAnnotationContentRegistry.shared.generation(for: paneID), 0)
        }
    }

    func testPaneRemovalDrainsActiveOutputWithMoreActionsThanTheMailboxHolds() async throws {
        try await Self.withPane { paneID, _ in
            let session = try XCTUnwrap(TerminalSessionRegistry.shared.session(for: paneID))
            let started = DispatchSemaphore(value: 0)
            let output = (0..<512).map { "\u{1B}]2;title-\($0)\u{07}" }.joined()
            let accepted = session.receive(Data(output.utf8), beforeWrite: { started.signal() }, afterWrite: {})
            XCTAssertTrue(accepted)
            XCTAssertEqual(started.wait(timeout: .now() + 5), .success)
            NativeTerminalHost.shared.removePane(id: paneID)
            XCTAssertNil(session.readViewportText())
        }
    }

    func testNativeScrollbarEventsKeepAnnotationViewportInSync() async throws {
        try await Self.withPane { paneID, _ in
            let session = try XCTUnwrap(TerminalSessionRegistry.shared.session(for: paneID))
            XCTAssertTrue(NativeTerminalHost.shared.setAnnotationMonitoring(id: paneID, enabled: true))
            let output = (0..<120).map { "row-\($0)" }.joined(separator: "\r\n")
            XCTAssertTrue(TerminalOutputContext.receive(
                Data(output.utf8), session: session, paneID: paneID
            ))
            await Task.detached { session.waitForPendingOutput() }.value
            await Self.waitForPtyResizeFlush()
            func snapshot() throws -> TerminalAnnotationViewportSnapshot {
                let json = try XCTUnwrap(NativeTerminalCallbackRecorder.shared.annotationViewports.last)
                return try JSONDecoder().decode(TerminalAnnotationViewportSnapshot.self, from: Data(json.utf8))
            }
            let bottom = try snapshot()
            XCTAssertTrue(bottom.scrollbarIsInitialized)
            XCTAssertGreaterThan(bottom.scrollbar.totalRows, bottom.scrollbar.visibleRows)
            XCTAssertGreaterThan(bottom.scrollbar.offsetRows, 0)
            XCTAssertEqual(bottom.contentGeneration % 2, 0)
            XCTAssertTrue(NativeTerminalHost.shared.performAction(id: paneID, action: "scroll_to_top"))
            await Self.waitForPtyResizeFlush()
            let top = try snapshot()
            XCTAssertEqual(top.scrollbar.offsetRows, 0)
            XCTAssertEqual(top.scrollbar.totalRows, bottom.scrollbar.totalRows)
            XCTAssertGreaterThan(top.viewportRevision, bottom.viewportRevision)
        }
    }

    func testClearScreenChordIsOnlyBareCommandK() throws {
        func event(
            _ modifiers: NSEvent.ModifierFlags,
            characters: String = "k"
        ) throws -> NSEvent {
            try XCTUnwrap(
                NSEvent.keyEvent(
                    with: .keyDown,
                    location: .zero,
                    modifierFlags: modifiers,
                    timestamp: 1,
                    windowNumber: 0,
                    context: nil,
                    characters: characters,
                    charactersIgnoringModifiers: characters,
                    isARepeat: false,
                    keyCode: 40
                )
            )
        }

        XCTAssertTrue(QmuxTerminalView.isClearScreenChord(try event(.command)))
        XCTAssertTrue(
            QmuxTerminalView.isClearScreenChord(try event(.command, characters: "K"))
        )
        XCTAssertFalse(
            QmuxTerminalView.isClearScreenChord(try event([.command, .shift], characters: "K"))
        )
        XCTAssertFalse(
            QmuxTerminalView.isClearScreenChord(try event(.command, characters: "j"))
        )
    }

    func testStaleSettingsCannotReplaceNewerTheme() async throws {
        do {
            let pane = NativeTerminalPane(
                paneID: "native-settings-revision-test-pane",
                workingDirectory: nil,
                themeName: QmuxTerminalTheme.defaultName
            )
            var newer = Self.settings
            newer.revision = 2
            newer.themeName = "Cursor Dark"
            XCTAssertTrue(pane.applySettings(newer))
            XCTAssertNil(pane.controller.lastConfigurationIssue)

            var stale = Self.settings
            stale.revision = 1
            XCTAssertTrue(pane.applySettings(stale))

            XCTAssertEqual(
                pane.controller.theme,
                QmuxTerminalTheme.theme(named: "Cursor Dark")
            )
        }
    }

    func testUnchangedTabRevealDoesNotEmitResizeOrMoveViewport() async throws {
        do {
            try await Self.withPane { paneID, frame in
                let session = try XCTUnwrap(
                    TerminalSessionRegistry.shared.session(for: paneID)
                )
                session.receive(
                    (0..<120)
                        .map { String(format: "line-%03d", $0) }
                        .joined(separator: "\r\n")
                )
                await Task.detached { session.waitForPendingOutput() }.value
                XCTAssertTrue(
                    NativeTerminalHost.shared.performAction(
                        id: paneID,
                        action: "scroll_to_top"
                    )
                )
                await Self.waitForPtyResizeFlush()
                let viewportBefore = try XCTUnwrap(session.readViewportText())
                XCTAssertTrue(viewportBefore.contains("line-000"))

                NativeTerminalCallbackRecorder.shared.reset()
                XCTAssertTrue(
                    Self.setLayout(paneID: paneID, frame: frame, visible: false)
                )
                XCTAssertTrue(
                    Self.setLayout(paneID: paneID, frame: frame, visible: true)
                )
                await Self.waitForPtyResizeFlush()

                XCTAssertTrue(NativeTerminalCallbackRecorder.shared.resizes.isEmpty)
                XCTAssertEqual(session.readViewportText(), viewportBefore)
            }
        }
    }

    func testSplitResizePreservesScrolledViewport() async throws {
        do {
            try await Self.withPane { paneID, frame in
                let session = try XCTUnwrap(TerminalSessionRegistry.shared.session(for: paneID))
                session.receive((0..<120).map { String(format: "line-%03d", $0) }.joined(separator: "\r\n"))
                await Self.waitForPtyResizeFlush()
                XCTAssertTrue(NativeTerminalHost.shared.performAction(id: paneID, action: "scroll_to_top"))
                await Self.waitForPtyResizeFlush()
                let before = try XCTUnwrap(session.readViewportText())
                XCTAssertTrue(before.hasPrefix("line-000"), before)
                let smaller = CGRect(x: frame.minX, y: frame.minY, width: frame.width, height: frame.height / 2)
                XCTAssertTrue(Self.setLayout(paneID: paneID, frame: smaller, visible: true))
                await Self.waitForPtyResizeFlush()
                XCTAssertTrue(try XCTUnwrap(session.readViewportText()).hasPrefix("line-000"))
            }
        }
    }

    func testSplitResizeKeepsShortShellOutputVisible() async throws {
        do {
            try await Self.withPane { paneID, frame in
                let session = try XCTUnwrap(TerminalSessionRegistry.shared.session(for: paneID))
                session.receive("first line\r\nsecond line\r\nprompt> ")
                let smaller = CGRect(x: frame.minX, y: frame.minY, width: frame.width, height: frame.height / 2)
                XCTAssertTrue(Self.setLayout(paneID: paneID, frame: smaller, visible: true))
                await Self.waitForPtyResizeFlush()
                let text = try XCTUnwrap(session.readViewportText())
                XCTAssertTrue(text.contains("first line"), text)
                XCTAssertTrue(text.contains("prompt>"), text)
            }
        }
    }

    func testViewGridNotificationDoesNotResizePty() async {
        let pane = NativeTerminalPane(
            paneID: "view-grid-notification-test",
            workingDirectory: nil,
            themeName: QmuxTerminalTheme.defaultName
        )
        NativeTerminalCallbackRecorder.shared.reset()
        pane.terminalDidResize(columns: 40, rows: 12)
        await Self.waitForPtyResizeFlush()
        XCTAssertTrue(NativeTerminalCallbackRecorder.shared.resizes.isEmpty)
    }

    func testSplitResizeTrimsBlankRowsBelowSavedCursor() async throws {
        for saveCursor in ["\u{1b}7", "\u{1b}[?1049h\u{1b}[?1049l"] {
            try await Self.withPane { paneID, frame in
                let session = try XCTUnwrap(TerminalSessionRegistry.shared.session(for: paneID))
                // A full-screen program can leave a saved cursor at the bottom
                // after returning to the shell. Subsequent output may be short.
                session.receive("\u{1b}[999;1H" + saveCursor + "\u{1b}[H"
                    + "first line\r\nsecond line\r\nprompt> ")
                await Task.detached { session.waitForPendingOutput() }.value

                let smaller = CGRect(
                    x: frame.minX, y: frame.minY,
                    width: frame.width, height: frame.height / 2
                )
                XCTAssertTrue(Self.setLayout(paneID: paneID, frame: smaller, visible: true))
                await Self.waitForPtyResizeFlush()
                // zsh redraws its prompt at the cursor after SIGWINCH. If the
                // resize pushed that cursor into history, this creates a gap.
                session.receive("\r\u{1b}[Jprompt> ")
                await Task.detached { session.waitForPendingOutput() }.value
                let text = try XCTUnwrap(session.readViewportText())
                XCTAssertEqual(text.trimmingCharacters(in: .whitespacesAndNewlines),
                    "first line\nsecond line\nprompt>")

                // A saved position in a removed blank row must still restore
                // safely, clamped to the bottom of the smaller screen.
                session.receive("\u{1b}8saved")
                await Task.detached { session.waitForPendingOutput() }.value
                let restored = try XCTUnwrap(session.readViewportText())
                XCTAssertEqual(restored.components(separatedBy: "\n").last, "saved")
            }
        }
    }

    func testPrimaryScreenPagerRepaintAfterResize() async throws {
        try await Self.withPane { paneID, frame in
            let session = try XCTUnwrap(TerminalSessionRegistry.shared.session(for: paneID))
            session.receive((0..<80).map { "old-\($0)" }.joined(separator: "\r\n"))
            NativeTerminalCallbackRecorder.shared.reset()
            let smaller = CGRect(
                x: frame.minX, y: frame.minY,
                width: frame.width / 2, height: frame.height / 2
            )
            XCTAssertTrue(Self.setLayout(paneID: paneID, frame: smaller, visible: true))
            // Repaint as soon as the PTY is notified, just as less -X does on
            // SIGWINCH. Polling has a deadline, not a guessed IO resize delay.
            let deadline = ContinuousClock.now + .seconds(2)
            while NativeTerminalCallbackRecorder.shared.resizes.isEmpty,
                  ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(1))
            }
            let resize = try XCTUnwrap(NativeTerminalCallbackRecorder.shared.resizes.last)
            let repaint = "\u{1b}[H\u{1b}[2J" + (0..<Int(resize.rows)).map {
                "new-\($0) " + String(repeating: "x", count: max(0, Int(resize.columns) - 10))
            }.joined(separator: "\r\n")
            session.receive(repaint)
            await Self.waitForPtyResizeFlush()
            let settled = try XCTUnwrap(session.readViewportText())
            XCTAssertTrue(settled.hasPrefix("new-0"), settled)
            XCTAssertTrue(settled.contains("new-\(resize.rows - 1)"), settled)
        }
    }

    func testRealFrameChangeStillEmitsResize() async throws {
        do {
            try await Self.withPane { paneID, frame in
                NativeTerminalCallbackRecorder.shared.reset()
                let widerFrame = CGRect(
                    x: frame.minX,
                    y: frame.minY,
                    width: frame.width + 180,
                    height: frame.height
                )

                XCTAssertTrue(
                    Self.setLayout(paneID: paneID, frame: frame, visible: false)
                )
                XCTAssertTrue(
                    Self.setLayout(
                        paneID: paneID,
                        frame: widerFrame,
                        visible: true
                    )
                )
                await Self.waitForPtyResizeFlush()

                let resizes = NativeTerminalCallbackRecorder.shared.resizes
                XCTAssertEqual(resizes.count, 1)
                let resize = try XCTUnwrap(resizes.first)
                XCTAssertGreaterThan(resize.columns, 0)
                XCTAssertGreaterThan(resize.rows, 0)
            }
        }
    }

    func testRapidFrameChangesCoalesceToOnePtyResize() async throws {
        do {
            try await Self.withPane { paneID, frame in
                NativeTerminalCallbackRecorder.shared.reset()
                let mid = CGRect(
                    x: frame.minX,
                    y: frame.minY,
                    width: frame.width,
                    height: frame.height + 80
                )
                let tall = CGRect(
                    x: frame.minX,
                    y: frame.minY,
                    width: frame.width,
                    height: frame.height + 200
                )
                XCTAssertTrue(Self.setLayout(paneID: paneID, frame: mid, visible: true))
                XCTAssertTrue(Self.setLayout(paneID: paneID, frame: tall, visible: true))
                XCTAssertTrue(
                    NativeTerminalCallbackRecorder.shared.resizes.isEmpty,
                    "TIOCSWINSZ must wait until after Ghostty's present"
                )
                await Self.waitForPtyResizeFlush()
                let resizes = NativeTerminalCallbackRecorder.shared.resizes
                XCTAssertEqual(resizes.count, 1)
                XCTAssertGreaterThan(try XCTUnwrap(resizes.first).rows, 0)
            }
        }
    }

    func testRemovedPaneDoesNotFlushPtyResize() async throws {
        do {
            try await Self.withPane { paneID, frame in
                NativeTerminalCallbackRecorder.shared.reset()
                let taller = CGRect(
                    x: frame.minX,
                    y: frame.minY,
                    width: frame.width,
                    height: frame.height + 160
                )
                XCTAssertTrue(Self.setLayout(paneID: paneID, frame: taller, visible: true))
                NativeTerminalHost.shared.removePane(id: paneID)
                await Self.waitForPtyResizeFlush()
                XCTAssertTrue(NativeTerminalCallbackRecorder.shared.resizes.isEmpty)
            }
        }
    }

    func testClosingFocusedArtifactLetsTerminalClaimCancelWebFocus() async throws {
        let app = WKWebView(frame: CGRect(x: 0, y: 0, width: 1200, height: 800))
        try await Self.withPane(appWebView: app) { paneID, frame in
            let host = NativeTerminalHost.shared
            let window = try XCTUnwrap(app.window)
            let root = try XCTUnwrap(app.superview)
            let terminal = try XCTUnwrap(Self.terminalView(in: root))
            let artifact = WKWebView(frame: frame)
            root.addSubview(artifact)
            XCTAssertTrue(host.prepareForWebViewReload())
            defer { _ = host.prepareForWebViewReload() }

            // Clicking inside the preview gives its child WebKit view the responder.
            XCTAssertTrue(host.applyBrowserSurface(artifact, rect: frame, visible: true, retire: false))
            XCTAssertTrue(window.makeFirstResponder(artifact))
            XCTAssertTrue(host.applyBrowserSurface(artifact, rect: .zero, visible: false, retire: false))
            XCTAssertTrue(window.firstResponder === window)
            XCTAssertTrue(host.setDesiredKeyboardOwner(id: paneID, revision: 1))
            XCTAssertTrue(host.applyBrowserSurface(artifact, rect: .zero, visible: false, retire: true))
            await Task.yield()
            XCTAssertTrue(window.firstResponder === terminal)

            // A web-only destination still needs a responder if no claim arrives.
            XCTAssertTrue(host.setDesiredKeyboardOwner(id: nil, revision: 2))
            root.addSubview(artifact)
            XCTAssertTrue(host.applyBrowserSurface(artifact, rect: frame, visible: true, retire: false))
            XCTAssertTrue(window.makeFirstResponder(artifact))
            XCTAssertTrue(host.applyBrowserSurface(artifact, rect: .zero, visible: false, retire: true))
            await withCheckedContinuation { continuation in
                DispatchQueue.main.async { continuation.resume() }
            }
            XCTAssertTrue(window.firstResponder === app)
        }
    }

    func testDividerPressKeepsWebResponderUntilMouseUp() async throws {
        final class DividerWindow: NSWindow {
            var lastEventType: NSEvent.EventType?
            override func sendEvent(_ event: NSEvent) {
                lastEventType = event.type
                super.sendEvent(event)
            }
        }
        let app = WKWebView(frame: CGRect(x: 0, y: 0, width: 1200, height: 800))
        let window = DividerWindow(contentRect: app.frame, styleMask: .borderless, backing: .buffered, defer: false)
        try await Self.withPane(appWebView: app, window: window) { paneID, frame in
            let host = NativeTerminalHost.shared
            let root = try XCTUnwrap(app.superview)
            let terminal = try XCTUnwrap(Self.terminalView(in: root))
            XCTAssertTrue(host.prepareForWebViewReload())
            defer { _ = host.prepareForWebViewReload() }
            let divider = CGRect(x: frame.maxX - 4, y: frame.minY, width: 8, height: frame.height)
            XCTAssertTrue(host.setWebOverlayRegion(id: "divider", frame: divider))
            @MainActor func send(_ type: NSEvent.EventType, x: CGFloat) throws {
                let event = try XCTUnwrap(NSEvent.mouseEvent(
                    with: type, location: NSPoint(x: x, y: root.bounds.height - divider.midY),
                    modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                    windowNumber: window.windowNumber, context: nil, eventNumber: 1,
                    clickCount: 1, pressure: 1
                ))
                NSApplication.shared.sendEvent(event)
                XCTAssertEqual(window.lastEventType, type, "Native terminal consumed \(type)")
            }
            func drainRestores() async {
                await withCheckedContinuation { continuation in
                    DispatchQueue.main.async { continuation.resume() }
                }
            }

            XCTAssertTrue(host.setDesiredKeyboardOwner(id: paneID, revision: 1))
            // The right pane registers a rectangle. A split can also have a
            // sticky hover claim by the time its mouse-down arrives.
            for claim in [TerminalWebPointerClaim.released, .overlay] {
                XCTAssertTrue(host.setWebPointerRoutingClaim(claim))
                XCTAssertTrue(window.firstResponder === terminal)
                try send(.leftMouseDown, x: divider.midX - 1)
                XCTAssertTrue(window.makeFirstResponder(app))
                // The window-focus callback can race the DOM pointer-down
                // and request terminal focus before React blocks keyboard input.
                XCTAssertTrue(host.focusPane(id: paneID))
                XCTAssertTrue(window.firstResponder === app, "Focus interrupted \(claim) drag")
                // Synthetic drags have a zero live button mask, as can a
                // quick flick whose release is already queued by AppKit.
                try send(.leftMouseDragged, x: frame.midX)
                await drainRestores()
                XCTAssertTrue(window.firstResponder === app, "Early restore during \(claim) drag")
                try send(.leftMouseUp, x: frame.midX)
                await drainRestores()
                XCTAssertTrue(window.firstResponder === terminal, "Lost focus after \(claim) drag")
            }

            // A web editor or the geometry blocker may have revoked ownership
            // while dragging. The queued restore must respect that decision.
            try send(.leftMouseDown, x: divider.midX)
            XCTAssertTrue(window.makeFirstResponder(app))
            XCTAssertTrue(host.setDesiredKeyboardOwner(id: nil, revision: 2))
            try send(.leftMouseUp, x: frame.midX)
            await drainRestores()
            XCTAssertTrue(window.firstResponder === app)
            XCTAssertTrue(host.setDesiredKeyboardOwner(id: paneID, revision: 3))
            XCTAssertTrue(window.firstResponder === terminal)
        }
    }

    func testKeyboardFocusReturnsAfterGeometryDragBlockerClears() async throws {
        do {
            let paneID = "native-resize-focus-test-pane"
            let frame = CGRect(x: 24, y: 18, width: 720, height: 360)
            NativeTerminalHost.shared.shutdown()
            NativeTerminalCallbackRecorder.shared.reset()
            Self.layoutRevisionCounter = 0
            let root = NSView(frame: CGRect(x: 0, y: 0, width: 1200, height: 800))
            let window = NSWindow(
                contentRect: root.bounds,
                styleMask: [.borderless],
                backing: .buffered,
                defer: false
            )
            // Swift owns this fixture; close must not also release it through AppKit.
            window.isReleasedWhenClosed = false
            window.contentView = root
            defer {
                NativeTerminalHost.shared.shutdown()
                NativeTerminalCallbackRecorder.shared.reset()
                window.close()
                withExtendedLifetime(root) {}
            }

            XCTAssertTrue(NativeTerminalHost.shared.attach(to: root))
            NativeTerminalHost.shared.seedSettings(Self.settings)
            XCTAssertTrue(
                NativeTerminalHost.shared.createPane(
                    id: paneID,
                    workingDirectory: nil
                )
            )
            XCTAssertTrue(Self.setLayout(paneID: paneID, frame: frame, visible: true))
            let terminalView = try XCTUnwrap(Self.terminalView(in: root))

            // A split drag enters the shared input-blocked state, releasing
            // the native owner while WebKit handles the gesture. Clearing the
            // blocker must make the same active pane first responder again.
            XCTAssertTrue(
                NativeTerminalHost.shared.setDesiredKeyboardOwner(
                    id: paneID,
                    revision: 1
                )
            )
            XCTAssertTrue(window.firstResponder === terminalView)
            XCTAssertTrue(
                NativeTerminalHost.shared.setDesiredKeyboardOwner(
                    id: nil,
                    revision: 2
                )
            )
            XCTAssertTrue(
                NativeTerminalHost.shared.setLayout(
                    id: paneID,
                    frame: frame,
                    visible: true,
                    acceptsPointerInput: false,
                    acceptsKeyboardClaim: false,
                    deferGeometry: true,
                    revision: Self.nextLayoutRevision()
                )
            )
            XCTAssertTrue(Self.setLayout(paneID: paneID, frame: frame, visible: true))
            XCTAssertTrue(
                NativeTerminalHost.shared.setDesiredKeyboardOwner(
                    id: paneID,
                    revision: 3
                )
            )
            XCTAssertTrue(window.firstResponder === terminalView)
        }
    }

    func testStaleLayoutRevisionDoesNotOverwriteNewerFrame() async throws {
        do {
            try await Self.withPane { paneID, frame in
                let wider = CGRect(
                    x: frame.minX,
                    y: frame.minY,
                    width: frame.width + 200,
                    height: frame.height
                )
                let newerRevision = Self.nextLayoutRevision()
                let olderRevision = newerRevision - 1
                XCTAssertTrue(
                    NativeTerminalHost.shared.setLayout(
                        id: paneID,
                        frame: wider,
                        visible: true,
                        acceptsPointerInput: true,
                        acceptsKeyboardClaim: true,
                        deferGeometry: false,
                        revision: newerRevision
                    )
                )
                await Self.waitForPtyResizeFlush()
                NativeTerminalCallbackRecorder.shared.reset()
                // An older revision carrying the previous, smaller frame must
                // be ignored even though it arrives later on the main actor.
                XCTAssertTrue(
                    NativeTerminalHost.shared.setLayout(
                        id: paneID,
                        frame: frame,
                        visible: true,
                        acceptsPointerInput: true,
                        acceptsKeyboardClaim: true,
                        deferGeometry: false,
                        revision: olderRevision
                    )
                )
                await Self.waitForPtyResizeFlush()
                XCTAssertTrue(NativeTerminalCallbackRecorder.shared.resizes.isEmpty)

                // Re-applying the wider frame under a fresh revision must also
                // be a no-op: the stale path did not shrink the surface.
                NativeTerminalCallbackRecorder.shared.reset()
                XCTAssertTrue(
                    NativeTerminalHost.shared.setLayout(
                        id: paneID,
                        frame: wider,
                        visible: true,
                        acceptsPointerInput: true,
                        acceptsKeyboardClaim: true,
                        deferGeometry: false,
                        revision: Self.nextLayoutRevision()
                    )
                )
                await Self.waitForPtyResizeFlush()
                XCTAssertTrue(NativeTerminalCallbackRecorder.shared.resizes.isEmpty)
            }
        }
    }

    func testWebViewReloadClearsOldDocumentLayoutRevisions() async throws {
        do {
            try await Self.withPane { paneID, frame in
                let wider = CGRect(
                    x: frame.minX,
                    y: frame.minY,
                    width: frame.width + 180,
                    height: frame.height
                )
                XCTAssertTrue(
                    NativeTerminalHost.shared.setLayout(
                        id: paneID,
                        frame: frame,
                        visible: true,
                        acceptsPointerInput: true,
                        acceptsKeyboardClaim: true,
                        deferGeometry: false,
                        revision: 50_000
                    )
                )
                XCTAssertTrue(NativeTerminalHost.shared.prepareForWebViewReload())

                NativeTerminalCallbackRecorder.shared.reset()
                XCTAssertTrue(
                    NativeTerminalHost.shared.setLayout(
                        id: paneID,
                        frame: wider,
                        visible: true,
                        acceptsPointerInput: true,
                        acceptsKeyboardClaim: true,
                        deferGeometry: false,
                        revision: 1
                    )
                )
                await Self.waitForPtyResizeFlush()
                XCTAssertEqual(NativeTerminalCallbackRecorder.shared.resizes.count, 1)
            }
        }
    }

    @MainActor
    private static func waitForPtyResizeFlush() async {
        // Ghostty coalesces IO resizes on its own timer, independently of the
        // AppKit main queue. Include that work when settling layout tests.
        try? await Task.sleep(for: .milliseconds(100))
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            DispatchQueue.main.async {
                DispatchQueue.main.async {
                    DispatchQueue.main.async {
                        continuation.resume()
                    }
                }
            }
        }
    }

    @MainActor
    func testChromeBackstopStaysBelowStageBackstopAndLeavesSidebarUncovered() async throws {
        let color = CGColor(srgbRed: 0.1, green: 0.1, blue: 0.1, alpha: 1)
        let stage = CGRect(x: 300, y: 40, width: 800, height: 700)
        // Either backstop can be created first: the stage backstop appears with
        // the first terminal stage, the chrome backstop with the first theme sync.
        for chromeFirst in [true, false] {
            try await Self.withPane { _, _ in
                let host = NativeTerminalHost.shared
                if chromeFirst {
                    XCTAssertTrue(host.setChromeBackstop(sidebarWidth: 268, color: color))
                    XCTAssertTrue(host.setStageBackstop(frame: stage))
                } else {
                    XCTAssertTrue(host.setStageBackstop(frame: stage))
                    XCTAssertTrue(host.setChromeBackstop(sidebarWidth: 268, color: color))
                }
                let subviews = try XCTUnwrap(host.container?.subviews)
                let chrome = try XCTUnwrap(subviews.first)
                XCTAssertEqual(chrome.frame, CGRect(x: 268, y: 0, width: 932, height: 800))
                XCTAssertEqual(chrome.layer?.backgroundColor, color)
                XCTAssertEqual(subviews.dropFirst().first?.frame, stage)

                XCTAssertTrue(host.setChromeBackstop(sidebarWidth: 0, color: color))
                XCTAssertEqual(chrome.frame, CGRect(x: 0, y: 0, width: 1200, height: 800))
                XCTAssertEqual(host.container?.subviews.first, chrome)
            }
        }
    }

    func testChromeBackstopFrameClampsSidebarToContainer() {
        let bounds = CGRect(x: 0, y: 0, width: 400, height: 300)
        XCTAssertEqual(
            NativeTerminalHost.chromeBackstopFrame(sidebarWidth: 900, bounds: bounds),
            CGRect(x: 400, y: 0, width: 0, height: 300)
        )
        XCTAssertEqual(
            NativeTerminalHost.chromeBackstopFrame(sidebarWidth: -20, bounds: bounds),
            bounds
        )
    }

    private static func withPane(
        appWebView: WKWebView? = nil,
        window: NSWindow? = nil,
        _ body: (_ paneID: String, _ frame: CGRect) async throws -> Void
    ) async rethrows {
        let paneID = "native-layout-test-pane"
        let frame = CGRect(x: 24, y: 18, width: 720, height: 360)
        NativeTerminalHost.shared.shutdown()
        NativeTerminalCallbackRecorder.shared.reset()
        layoutRevisionCounter = 0
        let root = NSView(frame: CGRect(x: 0, y: 0, width: 1200, height: 800))
        let window = window ?? NSWindow(contentRect: root.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = root
        if let appWebView { root.addSubview(appWebView) }
        XCTAssertTrue(NativeTerminalHost.shared.attach(to: root))
        NativeTerminalHost.shared.seedSettings(Self.settings)
        XCTAssertTrue(
            NativeTerminalHost.shared.createPane(
                id: paneID,
                workingDirectory: nil
            )
        )
        XCTAssertTrue(Self.setLayout(paneID: paneID, frame: frame, visible: true))
        XCTAssertTrue(NativeTerminalHost.shared.paneIsReadyForReplay(id: paneID))
        await waitForPtyResizeFlush()
        NativeTerminalCallbackRecorder.shared.reset()
        defer {
            NativeTerminalHost.shared.shutdown()
            NativeTerminalCallbackRecorder.shared.reset()
            window.close()
            withExtendedLifetime((root, window)) {}
        }
        try await body(paneID, frame)
    }

    @MainActor
    private static var layoutRevisionCounter: UInt64 = 0

    @MainActor
    private static func nextLayoutRevision() -> UInt64 {
        layoutRevisionCounter += 1
        return layoutRevisionCounter
    }

    @MainActor
    private static func setLayout(
        paneID: String,
        frame: CGRect,
        visible: Bool
    ) -> Bool {
        NativeTerminalHost.shared.setLayout(
            id: paneID,
            frame: frame,
            visible: visible,
            acceptsPointerInput: visible,
            acceptsKeyboardClaim: true,
            deferGeometry: false,
            revision: nextLayoutRevision()
        )
    }

    @MainActor
    private static func terminalView(in root: NSView) -> QmuxTerminalView? {
        if let terminal = root as? QmuxTerminalView {
            return terminal
        }
        for child in root.subviews {
            if let terminal = terminalView(in: child) {
                return terminal
            }
        }
        return nil
    }

    // Production host + delegate + Ghostty surfaces, with only Rust callbacks recorded.
    func testHiddenPaneCommitsForEitherSettingsOrder() async throws {
        for settingsFirst in [true, false] {
            try await Self.withHiddenPane { paneID, root, _, settings in
                let frame = CGRect(x: 24, y: 18, width: 720, height: 360)
                if settingsFirst {
                    XCTAssertTrue(NativeTerminalHost.shared.updateSettings(id: paneID, settings: settings))
                }
                XCTAssertTrue(Self.setLayout(paneID: paneID, frame: frame, visible: false))
                if !settingsFirst {
                    XCTAssertFalse(NativeTerminalHost.shared.paneIsReadyForReplay(id: paneID))
                    // Startup seed caches settings; it does not initialize an existing pane.
                    NativeTerminalHost.shared.seedSettings(settings)
                    XCTAssertFalse(NativeTerminalHost.shared.paneIsReadyForReplay(id: paneID))
                    XCTAssertTrue(NativeTerminalHost.shared.updateSettings(id: paneID, settings: settings))
                }
                await Self.waitForPtyResizeFlush()
                let view = try XCTUnwrap(Self.terminalView(in: root))
                XCTAssertTrue(view.isHidden)
                XCTAssertTrue(view.isSurfaceLive)
                XCTAssertTrue(NativeTerminalHost.shared.paneIsReadyForReplay(id: paneID))
                XCTAssertEqual(NativeTerminalCallbackRecorder.shared.geometryCommits, [paneID])
                // Initial hidden commitment must not refit/reset scrollback on reveal.
                let session = try XCTUnwrap(TerminalSessionRegistry.shared.session(for: paneID))
                session.receive((0..<120).map { "hidden-row-\($0)" }.joined(separator: "\r\n"))
                let drained = await Task.detached { session.waitForPendingOutput() }.value
                XCTAssertTrue(drained)
                XCTAssertTrue(NativeTerminalHost.shared.performAction(id: paneID, action: "scroll_to_top"))
                await Self.waitForPtyResizeFlush()
                let before = try XCTUnwrap(session.readViewportText())
                XCTAssertTrue(before.contains("hidden-row-0"))
                NativeTerminalCallbackRecorder.shared.reset()
                XCTAssertTrue(Self.setLayout(paneID: paneID, frame: frame, visible: true))
                await Self.waitForPtyResizeFlush()
                XCTAssertTrue(NativeTerminalCallbackRecorder.shared.geometryCommits.isEmpty)
                XCTAssertTrue(NativeTerminalCallbackRecorder.shared.resizes.isEmpty)
                XCTAssertEqual(session.readViewportText(), before)
            }
        }
    }

    func testHiddenPaneLateSurfaceHonorsDeferredLatestLayout() async throws {
        try await Self.withHiddenPane { paneID, root, _, settings in
            let first = CGRect(x: 0, y: 0, width: 400, height: 200)
            let latest = CGRect(x: 0, y: 0, width: 800, height: 400)
            XCTAssertTrue(Self.setLayout(paneID: paneID, frame: first, visible: false))
            let revision = Self.nextLayoutRevision()
            XCTAssertTrue(NativeTerminalHost.shared.setLayout(
                id: paneID, frame: latest, visible: false, acceptsPointerInput: false,
                acceptsKeyboardClaim: false, deferGeometry: true, revision: revision
            ))
            XCTAssertTrue(NativeTerminalHost.shared.updateSettings(id: paneID, settings: settings))
            await Self.waitForPtyResizeFlush()
            let view = try XCTUnwrap(Self.terminalView(in: root))
            XCTAssertTrue(view.isSurfaceLive)
            XCTAssertEqual(view.frame, first)
            XCTAssertFalse(NativeTerminalHost.shared.paneIsReadyForReplay(id: paneID))
            XCTAssertTrue(NativeTerminalCallbackRecorder.shared.geometryCommits.isEmpty)
            // A stale non-deferred invoke must not release the deferred latest frame.
            XCTAssertTrue(NativeTerminalHost.shared.setLayout(
                id: paneID, frame: first, visible: false, acceptsPointerInput: false,
                acceptsKeyboardClaim: false, deferGeometry: false, revision: revision - 1
            ))
            XCTAssertFalse(NativeTerminalHost.shared.paneIsReadyForReplay(id: paneID))
            XCTAssertTrue(Self.setLayout(paneID: paneID, frame: latest, visible: false))
            await Self.waitForPtyResizeFlush()
            XCTAssertEqual(view.frame, latest)
            XCTAssertTrue(NativeTerminalHost.shared.paneIsReadyForReplay(id: paneID))
            XCTAssertEqual(NativeTerminalCallbackRecorder.shared.geometryCommits, [paneID])
        }
    }

    func testHiddenPaneLateSurfaceWaitsForWindowResizeFlush() async throws {
        try await Self.withHiddenPane { paneID, root, _, settings in
            let first = CGRect(x: 0, y: 0, width: 400, height: 200)
            let latest = CGRect(x: 0, y: 0, width: 800, height: 400)
            XCTAssertTrue(Self.setLayout(paneID: paneID, frame: first, visible: false))
            let container = try XCTUnwrap(NativeTerminalHost.shared.container)
            container.onLiveResizeChange?(true)
            XCTAssertTrue(Self.setLayout(paneID: paneID, frame: latest, visible: false))
            XCTAssertTrue(NativeTerminalHost.shared.updateSettings(id: paneID, settings: settings))
            await Self.waitForPtyResizeFlush()
            XCTAssertFalse(NativeTerminalHost.shared.paneIsReadyForReplay(id: paneID))
            XCTAssertTrue(NativeTerminalCallbackRecorder.shared.geometryCommits.isEmpty)
            container.onLiveResizeChange?(false)
            await Self.waitForPtyResizeFlush()
            XCTAssertEqual(try XCTUnwrap(Self.terminalView(in: root)).frame, latest)
            XCTAssertTrue(NativeTerminalHost.shared.paneIsReadyForReplay(id: paneID))
            XCTAssertEqual(NativeTerminalCallbackRecorder.shared.geometryCommits, [paneID])
        }
    }

    func testHiddenPaneCommitsAfterLateWindowAttachment() async throws {
        await Self.withHiddenPane(windowed: false) { paneID, root, window, settings in
            XCTAssertTrue(Self.setLayout(paneID: paneID, frame: CGRect(x: 0, y: 0, width: 720, height: 360), visible: false))
            XCTAssertTrue(NativeTerminalHost.shared.updateSettings(id: paneID, settings: settings))
            XCTAssertFalse(NativeTerminalHost.shared.paneIsReadyForReplay(id: paneID))
            window.contentView = root
            await Self.waitForPtyResizeFlush()
            XCTAssertTrue(NativeTerminalHost.shared.paneIsReadyForReplay(id: paneID))
            XCTAssertEqual(NativeTerminalCallbackRecorder.shared.geometryCommits, [paneID])
        }
    }

    func testHiddenPaneRemovedBeforeSurfaceReconciliationCannotCommitReplacement() async throws {
        await Self.withHiddenPane { paneID, _, _, settings in
            XCTAssertTrue(Self.setLayout(paneID: paneID, frame: CGRect(x: 0, y: 0, width: 720, height: 360), visible: false))
            XCTAssertTrue(NativeTerminalHost.shared.updateSettings(id: paneID, settings: settings))
            NativeTerminalHost.shared.removePane(id: paneID)
            NativeTerminalCallbackRecorder.shared.reset()
            XCTAssertTrue(NativeTerminalHost.shared.createPane(id: paneID, workingDirectory: nil))
            await Self.waitForPtyResizeFlush()
            XCTAssertFalse(NativeTerminalHost.shared.paneIsReadyForReplay(id: paneID))
            XCTAssertTrue(NativeTerminalCallbackRecorder.shared.geometryCommits.isEmpty)
        }
    }

    private static var hiddenSettingsRevision: UInt64 = 1_000_000

    private static func withHiddenPane(
        windowed: Bool = true,
        _ body: (String, NSView, NSWindow, TerminalPaneSettings) async throws -> Void
    ) async rethrows {
        NativeTerminalHost.shared.shutdown()
        NativeTerminalCallbackRecorder.shared.reset()
        layoutRevisionCounter = 0
        let root = NSView(frame: CGRect(x: 0, y: 0, width: 1200, height: 800))
        let window = NSWindow(contentRect: root.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        if windowed { window.contentView = root }
        XCTAssertTrue(NativeTerminalHost.shared.attach(to: root))
        let paneID = "hidden-geometry-test"
        XCTAssertTrue(NativeTerminalHost.shared.createPane(id: paneID, workingDirectory: nil))
        // shutdown preserves the process-wide settings cache. Withhold the real
        // controller so every case starts at the late-surface boundary even
        // after other tests warmed that cache. Use a newer settings snapshot to
        // reassign it through production updateSettings, not a fake lifecycle.
        terminalView(in: root)?.controller = nil
        hiddenSettingsRevision += 1
        var delayedSettings = Self.settings
        delayedSettings.revision = hiddenSettingsRevision
        defer {
            NativeTerminalHost.shared.shutdown()
            NativeTerminalCallbackRecorder.shared.reset()
            window.close()
            withExtendedLifetime((root, window)) {}
        }
        try await body(paneID, root, window, delayedSettings)
    }

    private static let settings = TerminalPaneSettings(
        revision: 1,
        fontSize: 13,
        fontFamily: "Menlo",
        letterSpacing: 0,
        lineHeight: 1.2,
        cursorBlink: false,
        cursorStyle: "block",
        scrollbackRows: 10_000,
        scrollOnUserInput: true,
        scrollSensitivity: 1,
        copyOnSelect: false,
        selectionClearOnCopy: false,
        themeName: QmuxTerminalTheme.defaultName
    )
}
