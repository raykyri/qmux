import AppKit
import WebKit

final class Results: NSObject, WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let output = String(describing: message.body)
        print(output)
        exit(output.hasPrefix("ERROR") ? 1 : 0)
    }
}

let scenario = CommandLine.arguments[2]
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let config = WKWebViewConfiguration()
let arguments = try JSONEncoder().encode(scenario)
config.userContentController.addUserScript(WKUserScript(
    source: "window.name = " + String(decoding: arguments, as: UTF8.self),
    injectionTime: .atDocumentStart, forMainFrameOnly: true))
config.websiteDataStore = .nonPersistent()
config.userContentController.add(Results(), name: "result")
let rect = NSRect(x: 0, y: 0, width: 1160, height: 740)
let web = WKWebView(frame: rect, configuration: config)
let window = NSWindow(contentRect: rect, styleMask: [.titled], backing: .buffered, defer: false)
window.title = "qmux transcript benchmark"
window.contentView = web
window.orderBack(nil)
let url = URL(fileURLWithPath: CommandLine.arguments[1])
web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
DispatchQueue.main.asyncAfter(deadline: .now() + 60) {
    print("ERROR WebKit benchmark timed out: \(scenario)")
    exit(1)
}
app.run()
