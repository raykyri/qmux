// Executes the fixture using WKWebView and the actual Rust file-server responses.
// App-specific navigation/IPC enforcement belongs in the Wry integration tests;
// this runner deliberately does not reproduce those policies in Swift.
import AppKit
import WebKit

let application = NSApplication.shared
application.setActivationPolicy(.prohibited)
final class ArtifactFixture: NSObject, WKNavigationDelegate {
    var view: WKWebView!
    var views: [String: WKWebView] = [:]
    var urls: [String]
    var passed = 0
    var polls = 0
    init(_ urls: [String]) {
        self.urls = urls
        super.init()
    }
    func next() {
        if urls.isEmpty { print("PASS \(passed) artifact cases"); exit(0) }
        polls = 0
        let url = URL(string: urls.removeFirst())!
        let origin = "\(url.scheme!)://\(url.host!):\(url.port!)"
        if let existing = views[origin] {
            view = existing
        } else {
            let configuration = WKWebViewConfiguration()
            // Match Wry incognito(true): each origin-bound child owns a separate
            // store, because Domain=localhost cookies can span sibling hosts.
            configuration.websiteDataStore = .nonPersistent()
            view = WKWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 600), configuration: configuration)
            view.navigationDelegate = self
            views[origin] = view
        }
        print("Testing \(url)")
        view.load(URLRequest(url: url))
    }
    func poll() {
        polls += 1
        if polls > 150 { print("FAIL fixture timed out"); exit(1) }
        let isReport = view.url?.query?.contains("qmux-native-report=1") == true
        let expression = isReport
            ? "({done: document.querySelectorAll('#findingList article').length > 0, errors: [], findings: document.querySelectorAll('#findingList article').length})"
            : "window.fixture"
        view.evaluateJavaScript(expression) { value, error in
            if let result = value as? [String: Any], result["done"] as? Bool == true {
                guard let errors = result["errors"] as? [String], errors.isEmpty else {
                    print("FAIL \(result)"); exit(1)
                }
                if isReport { print("Report findings: \(result["findings"] ?? "unknown")") }
                self.passed += 1
                self.next()
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { self.poll() }
            }
        }
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { poll() }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        print("FAIL navigation: \(error)"); exit(1)
    }
}
let fixture = ArtifactFixture(Array(CommandLine.arguments.dropFirst()))
fixture.next()
DispatchQueue.main.asyncAfter(deadline: .now() + 70) { print("FAIL global timeout"); exit(1) }
application.run()
