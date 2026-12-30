// Owl Camera for Mac: a window around the local app, plus Keychain storage.
import AppKit
import Security
import WebKit

final class App: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply {
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1440, height: 900),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    let server = Process(), toServer = Pipe(), fromServer = Pipe()
    var web: WKWebView!
    var origin = ""
    #if SELFTEST
    let service = "Owl Camera test" // never touch the real saved login
    #else
    let service = "Owl Camera"
    #endif

    func applicationDidFinishLaunching(_ note: Notification) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.isElementFullscreenEnabled = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "owl")
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        window.title = "Owl Camera"
        window.minSize = NSSize(width: 1120, height: 680)
        window.contentView = web
        window.center()
        window.setFrameAutosaveName("Main")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        startServer()
    }

    func startServer() {
        let paths = [Bundle.main.object(forInfoDictionaryKey: "OwlNodePath") as? String,
                     "/opt/homebrew/bin/node", "/usr/local/bin/node"].compactMap { $0 }
        guard let node = paths.first(where: { FileManager.default.isExecutableFile(atPath: $0) }),
              let script = Bundle.main.resourceURL?.appendingPathComponent("server.mjs") else {
            return fail("Owl Camera needs Node.js. Install it from nodejs.org, then open the app again.")
        }
        server.executableURL = URL(fileURLWithPath: node)
        server.arguments = [script.path]
        var env = ProcessInfo.processInfo.environment
        env["OWL_APP"] = "1"
        env["PORT"] = "0" // any free port
        server.environment = env
        server.standardInput = toServer // closes with the app, which stops the server
        server.standardOutput = fromServer
        server.terminationHandler = { [weak self] _ in DispatchQueue.main.async { self?.fail("The video service stopped. Open the app again.") } }
        fromServer.fileHandleForReading.readabilityHandler = { [weak self] h in
            let text = String(decoding: h.availableData, as: UTF8.self)
            guard let r = text.range(of: #"http://localhost:\d+"#, options: .regularExpression) else { return }
            h.readabilityHandler = nil
            DispatchQueue.main.async {
                self?.origin = String(text[r])
                self?.web.load(URLRequest(url: URL(string: String(text[r]) + "/")!))
            }
        }
        do { try server.run() } catch { fail("The video service could not start: \(error.localizedDescription)") }
    }

    func fail(_ text: String) {
        let a = NSAlert()
        a.messageText = "Owl Camera"
        a.informativeText = text
        a.runModal()
        NSApp.terminate(nil)
    }

    // Only the app's own page may be shown.
    func webView(_ w: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.request.url?.absoluteString == origin + "/" ? .allow : .cancel)
    }

    func webView(_ w: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void) {
        let a = NSAlert()
        a.messageText = message
        a.addButton(withTitle: "OK")
        a.addButton(withTitle: "Cancel")
        a.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage, replyHandler reply: @escaping @MainActor (Any?, String?) -> Void) {
        let from = m.frameInfo.securityOrigin
        guard m.frameInfo.isMainFrame, "\(from.protocol)://\(from.host):\(from.port)" == origin,
              let body = m.body as? [String: Any], let action = body["action"] as? String else { return reply(nil, "Not allowed") }
        let query: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: service]
        switch action {
        case "load":
            var item: CFTypeRef?
            let find = query.merging([kSecReturnData: true, kSecMatchLimit: kSecMatchLimitOne]) { a, _ in a }
            guard SecItemCopyMatching(find as CFDictionary, &item) == errSecSuccess, let d = item as? Data,
                  let saved = try? JSONSerialization.jsonObject(with: d) else { return reply(NSNull(), nil) }
            reply(saved, nil)
        case "save":
            SecItemDelete(query as CFDictionary)
            let saved = ["address", "user", "pass"].reduce(into: [String: String]()) { $0[$1] = body[$1] as? String ?? "" }
            if let d = try? JSONSerialization.data(withJSONObject: saved) {
                SecItemAdd(query.merging([kSecAttrAccount: "recorder", kSecValueData: d]) { a, _ in a } as CFDictionary, nil)
            }
            reply(NSNull(), nil)
        case "forget":
            SecItemDelete(query as CFDictionary)
            reply(NSNull(), nil)
        default: reply(nil, "Unknown")
        }
    }

    #if SELFTEST
    // Test builds only: run a script in the page, then save its result and a picture.
    func webView(_ w: WKWebView, didFinish navigation: WKNavigation!) {
        let env = ProcessInfo.processInfo.environment
        guard let js = try? String(contentsOfFile: env["OWL_TEST_SCRIPT"] ?? "", encoding: .utf8), let out = env["OWL_TEST_OUT"] else { return }
        w.callAsyncJavaScript(js, arguments: [:], in: nil, in: .page) { result in
            try? "\(result)".write(toFile: out + ".txt", atomically: true, encoding: .utf8)
            w.takeSnapshot(with: nil) { image, _ in
                if let t = image?.tiffRepresentation, let b = NSBitmapImageRep(data: t) {
                    try? b.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: out + ".png"))
                }
                NSApp.terminate(nil)
            }
        }
    }
    #endif

    func applicationShouldTerminateAfterLastWindowClosed(_ a: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ n: Notification) {
        server.terminationHandler = nil
        if server.isRunning { server.terminate() }
    }
}

func menu() -> NSMenu {
    let bar = NSMenu()
    func add(_ title: String, _ items: [(String, Selector, String)]) {
        let m = NSMenu(title: title), i = NSMenuItem()
        for (name, action, key) in items { m.addItem(withTitle: name, action: action, keyEquivalent: key) }
        i.submenu = m
        bar.addItem(i)
    }
    add("Owl Camera", [("Hide Owl Camera", #selector(NSApplication.hide(_:)), "h"), ("Quit Owl Camera", #selector(NSApplication.terminate(_:)), "q")])
    add("Edit", [("Cut", #selector(NSText.cut(_:)), "x"), ("Copy", #selector(NSText.copy(_:)), "c"), ("Paste", #selector(NSText.paste(_:)), "v"), ("Select All", #selector(NSText.selectAll(_:)), "a")])
    add("Window", [("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"), ("Close", #selector(NSWindow.performClose(_:)), "w")])
    return bar
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.mainMenu = menu()
app.run()
