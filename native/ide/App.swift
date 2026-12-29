import Cocoa
import WebKit
import UniformTypeIdentifiers

@main
struct Impulse {
    @MainActor static func main() {
        if CommandLine.arguments.dropFirst().first == TerminalJob.childArgument { TerminalJob.enterChild() }
        let app = NSApplication.shared
        let delegate = IDEApplication()
        app.delegate = delegate
        app.setActivationPolicy(delegate.testing ? .accessory : .regular)
        withExtendedLifetime(delegate) { app.run() }
    }
}

@MainActor
final class IDEApplication: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
    private static func option(_ name: String) -> String? {
        let args = CommandLine.arguments
        guard let index = args.firstIndex(of: name), args.indices.contains(index + 1) else { return nil }
        return args[index + 1]
    }
    // Support both Impulse path/to/file.cradle and --project <folder>. Stop
    // at unknown flags so an AppKit defaults value never becomes a filename.
    private static var launchPath: String? {
        if let path = option("--project") { return path }
        var args = CommandLine.arguments.dropFirst().makeIterator()
        while let arg = args.next() {
            switch arg {
            case "--check-window": continue
            case "--snapshot": _ = args.next()
            case "--": return args.next()
            default: return arg.hasPrefix("-") ? nil : arg
            }
        }
        return nil
    }
    private let snapshot = IDEApplication.option("--snapshot")
    let testing = CommandLine.arguments.contains("--check-window") || CommandLine.arguments.contains("--snapshot")
    private var window: NSWindow!
    private var view: WKWebView!
    private var bridge: Bridge!
    private var ready = false
    private var leaving = false
    private var querying = false
    private var pendingOpen: URL?
    private var deadline = Date.distantFuture

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let page = Bundle.main.url(forResource: "IDE", withExtension: "html") else {
            fail("The bundled editor is missing."); return
        }
        if CommandLine.arguments.contains("--snapshot"), snapshot == nil {
            fail("Supply an output PNG path for --snapshot."); return
        }
        if pendingOpen == nil, let path = Self.launchPath {
            // Use the same selection path as a document opened from Finder.
            application(NSApp, open: [URL(fileURLWithPath: path)])
        }
        bridge = Bridge(page, testing: testing)
        let config = WKWebViewConfiguration()
        if testing { config.websiteDataStore = .nonPersistent() }
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.preferences.isElementFullscreenEnabled = false
        config.mediaTypesRequiringUserActionForPlayback = .all
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: Bridge.name)
        config.userContentController.addUserScript(WKUserScript(source: Bridge.source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        installMenus()
        let available = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1440, height: 945)
        let size = testing ? NSSize(width: 1390, height: 878) : NSSize(
            width: max(860, min(1470, available.width - 64)), height: max(570, min(950, available.height - 90)))
        let frame = NSRect(origin: .zero, size: size)
        window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .resizable, .miniaturizable],
                          backing: .buffered, defer: false)
        window.title = "Impulse for Cradle"
        window.contentMinSize = NSSize(width: 860, height: 570)
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(calibratedWhite: 0.074, alpha: 1)
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.center()
        if !testing { window.setFrameAutosaveName("Impulse.Workspace") }
        bridge.window = window
        deadline = Date().addingTimeInterval(25)
        DispatchQueue.main.asyncAfter(deadline: .now() + 26) { [weak self] in
            guard let self, !self.ready else { return }
            self.fail("The editor did not finish loading within 25 seconds.")
        }

        // The page has its own restrictive CSP. Enforce the network boundary
        // independently, before WebKit is allowed to load even its first byte.
        let rules = "[" + ["http", "https", "ws", "wss", "ftp"].map { scheme in
            #"{"trigger":{"url-filter":"^\#(scheme)://"},"action":{"type":"block"}}"#
        }.joined(separator: ",") + "]"
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "ImpulseLocalOnly", encodedContentRuleList: rules) {
            [weak self] list, error in
            guard let self else { return }
            guard let list else { self.fail(error?.localizedDescription ?? "Cannot apply the offline policy."); return }
            config.userContentController.add(list)
            self.view = WKWebView(frame: frame, configuration: config)
            self.view.navigationDelegate = self
            self.view.uiDelegate = self
            self.view.allowsBackForwardNavigationGestures = false
            self.view.underPageBackgroundColor = self.window.backgroundColor
            self.window.contentView = self.view
            if self.testing { self.window.orderBack(nil) }
            else { self.window.makeKeyAndOrderFront(nil); NSApp.activate() }
            self.window.makeFirstResponder(self.view)
            if let url = self.pendingOpen {
                self.pendingOpen = nil
                self.bridge.open(url) { result in
                    if case .failure(let error) = result {
                        self.cannotOpen(url, error)
                    }
                    self.load()
                }
            } else if !self.testing {
                self.bridge.reopen { self.load() }
            } else { self.load() }
        }
    }

    private func load() {
        view.loadFileURL(bridge.page, allowingReadAccessTo: bridge.page)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        let allow = !ready && action.targetFrame?.isMainFrame == true && bridge.samePage(action.request.url)
        decisionHandler(allow ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard frame.isMainFrame, !testing else { completionHandler(false); return }
        let alert = NSAlert()
        alert.messageText = "Impulse for Cradle"
        alert.informativeText = message
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Continue")
        alert.beginSheetModal(for: window) { result in completionHandler(result == .alertSecondButtonReturn) }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard frame.isMainFrame, webView === view, webView.url?.standardizedFileURL == bridge.page.standardizedFileURL else {
            completionHandler(nil); return
        }
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.json]
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.beginSheetModal(for: window) { choice in
            completionHandler(choice == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { checkReady() }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { fail(error.localizedDescription) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        fail(error.localizedDescription)
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail("The editor process stopped. Reopen Impulse to continue.") }

    private func checkReady() {
        guard !ready else { return }
        let test = "Boolean(window.cradleWorkbench?.ready && document.querySelector('.ink') instanceof HTMLTextAreaElement)"
        view.evaluateJavaScript(test) { [weak self] value, error in
            guard let self else { return }
            if let error { self.fail(error.localizedDescription); return }
            if value as? Bool == true {
                self.ready = true
                if self.testing { self.checkBridge() }
                else if let url = self.pendingOpen { self.pendingOpen = nil; self.openDocument(url) }
                return
            }
            if Date() < self.deadline {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { self.checkReady() }
            } else {
                self.view.evaluateJavaScript("document.body?.innerText?.slice(0,260)") { text, _ in
                    self.fail("The editor did not start. " + (text as? String ?? ""))
                }
            }
        }
    }

    private func checkBridge() {
        let probe = #"""
        const state = await window.cradleIDE.request('workspace')
        if (!Array.isArray(state.files)) throw Error('Invalid workspace response')
        if (state.path) {
          const opened = await window.cradleIDE.request('read', {path: state.path})
          if (!opened.version) throw Error('File version missing')
        }
        let blocked = false
        try { await window.cradleIDE.request('unsupported') } catch { blocked = true }
        if (!blocked) throw Error('Unknown operations must fail')
        return 'ready • ' + state.files.length + ' local files • ' + document.title
        """#
        view.callAsyncJavaScript(probe, arguments: [:], in: nil, in: .page) { result in
            switch result {
            case .failure(let error): self.fail(error.localizedDescription)
            case .success(let summary):
                print("Impulse for Cradle • \(summary)")
                guard let path = self.snapshot else { exit(0) }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { self.capture(path) }
            }
        }
    }

    private func capture(_ path: String) {
        let config = WKSnapshotConfiguration()
        config.afterScreenUpdates = true
        config.snapshotWidth = NSNumber(value: Int(view.bounds.width))
        view.takeSnapshot(with: config) { image, error in
            guard let bytes = image?.tiffRepresentation, let bitmap = NSBitmapImageRep(data: bytes),
                  let png = bitmap.representation(using: .png, properties: [:]) else {
                self.fail(error?.localizedDescription ?? "Could not render the editor snapshot."); return
            }
            do {
                let url = URL(fileURLWithPath: path)
                guard url.pathExtension.lowercased() == "png" else { throw IDEError("Choose a .png snapshot file.") }
                try png.write(to: url, options: .atomic)
                print("Snapshot • \(bitmap.pixelsWide) × \(bitmap.pixelsHigh) • \(url.path)")
                exit(0)
            } catch { self.fail(error.localizedDescription) }
        }
    }

    @objc func menuCommand(_ sender: NSMenuItem) {
        guard ready, let op = sender.representedObject as? String else { NSSound.beep(); return }
        let isHistory = op == "undo" || op == "redo"
        let send = #"""
        if (historyAction && !document.activeElement?.matches('.ink')) return false
        const panel = document.querySelector('dialog[open]')
        if (panel) {
          // Keep application commands from changing the project behind a
          // blocking dialog. A cancel handler can veto closing during a commit.
          if (op === 'close') {
            if (panel.requestClose) panel.requestClose()
            else if (panel.dispatchEvent(new Event('cancel', {cancelable:true}))) panel.close()
          }
          return true
        }
        window.dispatchEvent(new CustomEvent('cradle-command', {detail: op}))
        return true
        """#
        view.callAsyncJavaScript(send, arguments: ["op": op, "historyAction": isHistory], in: nil, in: .page) { result in
            if isHistory, case .success(let handled) = result, handled as? Bool == false {
                NSApp.sendAction(Selector(op + ":"), to: nil, from: sender)
            }
        }
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        guard let url = urls.first(where: \.isFileURL) else { return }
        if ready { openDocument(url) } else { pendingOpen = url }
    }

    private func cannotOpen(_ url: URL, _ error: Error) {
        let title = "Cannot open \(url.lastPathComponent)"
        let details = error.localizedDescription + " Choose another file or folder from the File menu."
        if testing { fail("\(title). \(details)") }
        else { warning(title, details) }
    }

    private func openDocument(_ url: URL) {
        window.makeKeyAndOrderFront(nil)
        askBeforeLeaving { allowed in
            guard allowed else { return }
            self.bridge.open(url) { result in
                switch result {
                case .failure(let error): self.cannotOpen(url, error)
                case .success(let info):
                    self.view.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('cradle-open',{detail: info}))",
                        arguments: ["info": info], in: nil, in: .page)
                }
            }
        }
    }

    private func askBeforeLeaving(_ completion: @escaping (Bool) -> Void) {
        if !ready || leaving { completion(true); return }
        guard !querying, window.attachedSheet == nil else { completion(false); return }
        querying = true
        view.evaluateJavaScript("window.dispatchEvent(new Event('cradle-before-leave', {cancelable:true}))") { result, _ in
            if result as? Bool == true {
                self.querying = false
                completion(true)
                return
            }
            let alert = NSAlert()
            alert.messageText = "Discard unsaved changes?"
            alert.informativeText = "Cancel to save your work before leaving this project."
            alert.addButton(withTitle: "Cancel")
            alert.addButton(withTitle: "Discard Changes").hasDestructiveAction = true
            alert.beginSheetModal(for: self.window) { button in
                self.querying = false
                completion(button == .alertSecondButtonReturn)
            }
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if leaving { return true }
        NSApp.terminate(nil)
        return false
    }

    func applicationWillTerminate(_ notification: Notification) { bridge?.closeProcesses() }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if !ready || leaving { return .terminateNow }
        if querying || window.attachedSheet != nil { return .terminateCancel }
        askBeforeLeaving { yes in
            self.leaving = yes
            sender.reply(toApplicationShouldTerminate: yes)
        }
        return .terminateLater
    }

    private func warning(_ title: String, _ message: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }

    private func fail(_ reason: String) {
        fputs("Impulse • \(reason)\n", stderr)
        if !testing { warning("Impulse could not start", reason) }
        exit(1)
    }
}
