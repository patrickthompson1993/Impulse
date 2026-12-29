import Cocoa
import UniformTypeIdentifiers
import WebKit


/// Native capability for exactly one approved folder / name / destination.
/// A queued fetch checks the grant again before touching the network.
private final class RemoteGrant {
    let arguments: Payload
    let destination: String
    let automatic: Bool
    var timer: Timer?
    var fetching = false
    private let lock=NSLock()
    private var valid=true
    init(_ arguments:Payload, _ destination:String, _ automatic:Bool) {
        self.arguments=arguments
        self.destination=destination
        self.automatic=automatic
    }
    func revoke() {
        lock.lock(); valid=false; lock.unlock()
        timer?.invalidate()
        timer=nil
    }
    func check() throws {
        lock.lock(); defer { lock.unlock() }
        guard valid else { throw IDEError("The remote was disconnected.") }
    }
    deinit { timer?.invalidate() }
}

/// Workspaces and command processes are serialized outside AppKit. Switching
/// folders is ordered with queued saves. A failed open keeps the old folder.
private final class Session {
    private let worker = DispatchQueue(label: "dev.cradle.ide.session", qos: .userInitiated)
    private var workspace: Workspace?
    private var watcher: ProjectWatcher?
    private let memory: WorkspaceMemory?
    private let notify: (Payload) -> Void
    private let compiler = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/cradle")
    private let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("dev.cradle.local.IDE/builds", isDirectory: true)

    init(testing: Bool, notify: @escaping (Payload) -> Void) {
        memory = testing ? nil : WorkspaceMemory(defaults: .standard)
        self.notify = notify
    }

    private let network = DispatchQueue(label:"dev.cradle.ide.transport",qos:.utility)

    func transfer(_ op:String,_ args:Payload,_ grant:RemoteGrant,done:@escaping (Result<Payload,Error>)->Void) {
        worker.async {
            guard let project=self.workspace, let root=args["root"] as? String,root==project.root.path else {
                DispatchQueue.main.async {done(.failure(IDEError("The project changed.")))}
                return
            }
            self.network.async {
                let result=Result<Payload,Error>{
                    try grant.check()
                    try project.checkRoot()
                    return try LocalTools(workspace:project,compiler:self.compiler,products:self.cache).execute(op,args)
                }
                DispatchQueue.main.async {done(result)}
            }
        }
    }

    func submit(_ op: String, _ args: Payload = [:], selection: URL? = nil,
                done: @escaping (Result<Payload, Error>) -> Void) {
        worker.async {
            let answer = Result<Payload, Error> {
                if op == "forgetWorkspace" {
                    self.watcher?.stop()
                    self.watcher = nil
                    self.workspace = nil
                    self.memory?.forget()
                    return Workspace.empty
                }
                if let url = selection ?? (op == "reopen" ? self.memory?.previous() : nil) {
                    let new = try Workspace(selection: url)
                    let info = try new.tree()
                    let watcher = ProjectWatcher(workspace: new, queue: self.worker, notify: self.notify)
                    self.watcher?.stop()
                    self.watcher = watcher
                    self.workspace = new
                    self.memory?.remember(new.root)
                    if !watcher.start() { NSLog("Impulse cannot observe this folder. Refresh manually.") }
                    return info
                }
                if op == "reopen" { return Workspace.empty }
                if op == "workspace" { return try self.workspace?.tree() ?? Workspace.empty }
                guard let current = self.workspace else { throw IDEError("Open a local project first.") }
                if let root = args["root"] as? String, root != current.root.path {
                    throw IDEError("The project changed. Reopen it before continuing.")
                }
                switch op {
                case "verifyRoot": try current.checkRoot(); return [:]
                case "read": return try current.read(args.string("path"))
                case "readBatch": return try current.readBatch(args["paths"] as? [String] ?? [])
                case "save": return try current.save(args)
                case "stat": return try current.metadata(args.string("path"))
                case "mkdir": return try current.makeFolder(args.string("path"))
                case "move": return try current.move(args)
                case "trash": return try current.trash(args)
                case "restore": return try current.restore(args.string("token"))
                default:
                    return try LocalTools(workspace: current, compiler: self.compiler, products: self.cache).execute(op, args)
                }
            }
            DispatchQueue.main.async { done(answer) }
        }
    }
}

@MainActor
final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
    typealias Reply = (Any?, String?) -> Void
    static let name = "cradleLocal"
    static let source = #"""
    (() => {
      const channel = window.webkit.messageHandlers.cradleLocal
      const request = async (op, args = {}) => {
        try { return await channel.postMessage({op, args}) }
        catch (e) { throw new Error(e?.message || String(e)) }
      }
      Object.defineProperty(window, 'cradleIDE', {value: Object.freeze({request})})
    })()
    """#

    let page: URL
    weak var window: NSWindow?
    private var activeRoot = ""
    private let serviceTools = ImpulseServices()
    private let profilerTools = ImpulseProfiler()
    private var trustedRoot: String?
    private var relay: RelaySession?
    private var jvmJob: JVMJob?
    private let jvmAnalysis = JVMAnalysis()
    private var terminals = [String:TerminalJob]()
    private var selecting = 0
    private var sessionNumber = 0
    private lazy var session = Session(testing: testing) { [weak self] info in
        DispatchQueue.main.async { [weak self] in
            guard let self, self.activeRoot == info["root"] as? String,
                  let view = self.window?.contentView as? WKWebView, self.samePage(view.url) else { return }
            view.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('cradle-change', {detail: info}))",
                                     arguments: ["info": info], in: nil, in: .page, completionHandler: nil)
        }
    }
    private let testing: Bool
    private var picking = false

    init(_ page: URL, testing: Bool) {
        self.page = page
        self.testing = testing
    }

    func samePage(_ url: URL?) -> Bool {
        guard let url, url.isFileURL else { return false }
        return url.standardizedFileURL.path == page.standardizedFileURL.path
    }

    private func didSelect(_ info: Payload) {
        closeProcesses()
        activeRoot = info["root"] as? String ?? ""
        if !activeRoot.isEmpty {
            let root = activeRoot
            let store = testing ? NSTemporaryDirectory() + "impulse-window-" + UUID().uuidString : nil
            relay = RelaySession(root,folder:store) { [weak self] update in
                DispatchQueue.main.async {
                    if self?.activeRoot == root { self?.dispatchEvent("impulse-relay",update) }
                }
            }
            if !testing { relay?.resumeIfConnected() }
        }
        window?.subtitle = info["name"] as? String ?? ""
    }

    func reopen(done: @escaping () -> Void) {
        session.submit("reopen") { [weak self] result in
            if case let .success(info) = result { self?.didSelect(info) }
            done()
        }
    }

    func open(_ url: URL, done: @escaping (Result<Payload, Error>) -> Void) {
        session.submit("open", selection: url) { [weak self] result in
            if case let .success(info) = result {
                self?.didSelect(info)
                if self?.testing == false { NSDocumentController.shared.noteNewRecentDocumentURL(url) }
            }
            done(result)
        }
    }

    private func answer(_ reply: @escaping Reply) -> (Result<Payload, Error>) -> Void {
        { result in
            switch result {
            case .success(let payload): reply(payload, nil)
            case .failure(let error): reply(nil, error.localizedDescription)
            }
        }
    }

    private func pick(_ folder: Bool, _ reply: @escaping Reply) {
        guard let window, !picking, !testing else { reply(nil, "A picker is unavailable right now."); return }
        picking = true
        let panel = NSOpenPanel()
        panel.title = folder ? "Open Project" : "Open Source File"
        panel.canChooseDirectories = folder
        panel.canChooseFiles = !folder
        panel.canCreateDirectories = folder
        panel.resolvesAliases = false
        panel.allowsMultipleSelection = false
        if !folder { panel.allowedContentTypes = Workspace.extensions.compactMap { UTType(filenameExtension: $0) } }
        panel.beginSheetModal(for: window) { response in
            self.picking = false
            guard response == .OK, let url = panel.url else { reply(NSNull(), nil); return }
            self.open(url, done: self.answer(reply))
        }
    }

    private func exportFile(_ args: Payload, _ reply: @escaping Reply) throws {
        let name = try args.string("name")
        let ext = (name as NSString).pathExtension.lowercased()
        let allowed = Workspace.extensions.union(["zip", "wasm"])
        guard try Workspace.parts(name, textOnly: false).count == 1, allowed.contains(ext) else {
            throw IDEError("Choose a source file, ZIP or Wasm filename.")
        }
        let text = try args.string("base64")
        guard text.utf8.count <= 64 * 1024 * 1024, let data = Data(base64Encoded: text) else {
            throw IDEError("The export must contain valid base64 data up to 48 MB.")
        }
        guard let window, !picking, !testing else { reply(nil, "A picker is unavailable right now."); return }
        picking = true
        let panel = NSSavePanel()
        panel.title = "Export from Impulse"
        panel.nameFieldStringValue = name
        panel.canCreateDirectories = true
        panel.isExtensionHidden = false
        if let type = UTType(filenameExtension: ext) { panel.allowedContentTypes = [type] }
        panel.beginSheetModal(for: window) { response in
            self.picking = false
            guard response == .OK, let url = panel.url else { reply(NSNull(), nil); return }
            guard url.isFileURL, url.pathExtension.lowercased() == ext else {
                reply(nil, "Keep the .\(ext) extension to export this file."); return
            }
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    var info = stat()
                    if lstat(url.path, &info) == 0, (info.st_mode & S_IFMT) != S_IFREG || info.st_nlink != 1 {
                        throw IDEError("Choose an ordinary file rather than a link.")
                    }
                    try data.write(to: url, options: .atomic)
                    DispatchQueue.main.async { reply(["path": url.path], nil) }
                } catch {
                    DispatchQueue.main.async { reply(nil, error.localizedDescription) }
                }
            }
        }
    }

    private var remoteAccess=[String:RemoteGrant]()

    private func autoFetch(_ stamp:String) {
        guard let access=remoteAccess[stamp], access.automatic, !access.fetching,
              access.arguments["root"] as? String==activeRoot else {return}
        access.fetching=true
        session.transfer("gitFetch",access.arguments,access) { [weak self] response in
            access.fetching=false
            guard let self,self.remoteAccess[stamp] === access else {return}
            var info:Payload
            switch response {
            case .success(let result): info=result
            case .failure(let error):
                // A failing destination must be reviewed before polling again.
                self.remoteAccess.removeValue(forKey:stamp)?.revoke()
                info=["error":error.localizedDescription,"name":access.arguments["name"] as? String ?? ""]
            }
            info["root"]=self.activeRoot
            self.dispatchEvent("impulse-fetch",info)
        }
    }

    private func remoteAction(_ op:String,_ args:Payload,_ reply:@escaping Reply) {
        guard !activeRoot.isEmpty, args["root"] as? String==activeRoot else {reply(nil,"Open a local project first.");return}
        if op=="gitRemoteList" {
            session.submit(op,args) { result in
                switch result {
                case .failure(let error):reply(nil,error.localizedDescription)
                case .success(var output):
                    let items=output["items"] as? [Payload] ?? []
                    if self.activeRoot == args["root"] as? String {
                        let valid=Set(items.compactMap{$0["stamp"] as? String})
                        for stamp in Array(self.remoteAccess.keys) where !valid.contains(stamp) {
                            self.remoteAccess.removeValue(forKey:stamp)?.revoke()
                        }
                    }
                    output["items"]=items.map { item -> Payload in
                        var data=item
                        let auth=self.remoteAccess[data["stamp"] as? String ?? ""]
                        data["trusted"]=auth != nil
                        data["automatic"]=auth?.automatic ?? false
                        return data
                    }
                    reply(output,nil)
                }
            }
            return
        }
        if op=="gitRemotePlan" || op=="gitRemoteEdit" {
            session.submit(op,args) { result in
                if case .success=result, op=="gitRemoteEdit",args["action"] as? String=="remove",let stamp=args["stamp"] as? String {
                    self.remoteAccess.removeValue(forKey:stamp)?.revoke()
                }
                self.answer(reply)(result)
            }
            return
        }
        guard let stamp=args["stamp"] as? String, let name=args["name"] as? String else {
            reply(nil,"Choose a destination first.");return
        }
        if op=="gitRemoteRevoke" {
            remoteAccess.removeValue(forKey:stamp)?.revoke()
            reply(["name":name],nil)
            return
        }
        if op=="gitRemoteTrust" {
            let number=sessionNumber, root=activeRoot
            session.submit("gitRemoteList",args) { result in
                do {
                    let output=try result.get()
                    let items=output["items"] as? [Payload] ?? []
                    guard self.sessionNumber==number, self.activeRoot==root, let window=self.window,
                          window.attachedSheet==nil,self.selecting==0,
                          (output["warning"] as? String ?? "").isEmpty,
                          let item=items.first(where:{$0["stamp"] as? String==stamp && $0["name"] as? String==name}),
                          let address=item["address"] as? String else {
                        throw IDEError("Refresh the list, check the remote and finish any other dialogs.")
                    }
                    let prompt=NSAlert()
                    prompt.messageText="Connect to \(name)?"
                    prompt.informativeText="Allow Git transfers and, on github.com, pull request access while this project stays open. Automatic fetch checks every five minutes. It never merges or pushes changes.\n\nProject\n\(root)\n\nDestination\n\(address)"
                    prompt.addButton(withTitle:"Cancel")
                    prompt.addButton(withTitle:"Connect and Auto-Fetch")
                    prompt.addButton(withTitle:"Connect Manually")
                    self.selecting+=1
                    prompt.beginSheetModal(for:window) { decision in
                        self.selecting-=1
                        guard decision == .alertSecondButtonReturn || decision == .alertThirdButtonReturn,
                              self.sessionNumber==number,self.activeRoot==root else {reply(nil,"Connection canceled.");return}
                        let automatic=decision == .alertSecondButtonReturn
                        let grant=RemoteGrant(["name":name,"stamp":stamp,"root":root],address,automatic)
                        self.remoteAccess.updateValue(grant,forKey:stamp)?.revoke()
                        if automatic {
                            grant.timer=Timer.scheduledTimer(withTimeInterval:300,repeats:true) { [weak bridge = self] _ in
                                Task { @MainActor in bridge?.autoFetch(stamp) }
                            }
                            self.autoFetch(stamp)
                        }
                        reply(["name":name,"automatic":automatic,"trusted":true],nil)
                    }
                } catch {reply(nil,error.localizedDescription)}
            }
            return
        }
        guard let grant=remoteAccess[stamp],grant.arguments["name"] as? String==name else {
            reply(nil,"Connect to this destination before using it.");return
        }
        func perform() {
            self.session.transfer(op,args,grant,done:self.answer(reply))
        }
        guard ["gitPush","githubReview","githubCreate"].contains(op) else {perform();return}
        guard let window, window.attachedSheet==nil,selecting==0 else {reply(nil,"Finish the current dialog first.");return}
        let prompt=NSAlert()
        func field(_ k:String)->String {
            String((args[k] as? String ?? "").components(separatedBy:.controlCharacters).joined(separator:" ").prefix(280))
        }
        var detail=""
        switch op {
        case "gitPush":
            prompt.messageText="Push the reviewed commits?"
            detail=field("source")+" → "+field("destination")
            if args["force"] as? Bool==true {detail+="\nForce with lease is enabled."}
        case "githubCreate":
            prompt.messageText="Create this pull request on GitHub?"
            detail=field("head")+" → "+field("base")+"\n"+field("title")
        default:
            prompt.messageText="Submit this GitHub review?"
            detail="#"+String(args["number"] as? Int ?? 0)+" • "+field("event")+"\n"+field("sha")
        }
        prompt.informativeText=grant.destination+"\n\n"+detail
        prompt.addButton(withTitle:"Cancel")
        prompt.addButton(withTitle:op=="gitPush" ? "Push" : "Submit")
        selecting+=1
        prompt.beginSheetModal(for:window) { decision in
            self.selecting-=1
            guard decision == .alertSecondButtonReturn, self.remoteAccess[stamp]===grant else {
                reply(nil,"Canceled.");return
            }
            perform()
        }
    }

    func closeProcesses() {
        serviceTools.close()
        profilerTools.close()
        for grant in remoteAccess.values {grant.revoke()}
        remoteAccess.removeAll()
        relay?.close()
        relay = nil
        let jobs = Array(terminals.values)
        terminals.removeAll()
        for terminal in jobs { terminal.cancel() }
        jvmJob?.cancel()
        jvmJob = nil
        jvmAnalysis.reset()
        trustedRoot = nil
        sessionNumber += 1
    }
    private func dispatchEvent(_ name: String, _ info: Payload) {
        guard let view = window?.contentView as? WKWebView, samePage(view.url) else { return }
        view.callAsyncJavaScript("window.dispatchEvent(new CustomEvent(name, {detail: info}))",
                                 arguments: ["name":name,"info":info], in: nil, in: .page, completionHandler: nil)
    }

    // Read-only indexing never crosses this boundary. An explicit launch is
    // required even after trust has been granted for this open folder.
    private func authorize(_ root: String, title: String, reply: @escaping Reply, _ launch: @escaping () throws -> Void) {
        guard let window, window.attachedSheet == nil, selecting == 0 else {
            reply(nil, "Finish the current dialog first."); return
        }
        let number = sessionNumber
        func perform() {
            guard self.sessionNumber == number, root.isEmpty || root == self.activeRoot else {
                reply(nil, "This project is no longer open."); return
            }
            do { try launch(); reply(true, nil) }
            catch { reply(nil, error.localizedDescription) }
        }
        func checked() {
            if root.isEmpty { perform(); return }
            self.session.submit("verifyRoot", ["root":root]) { result in
                switch result {
                case .failure(let error): reply(nil, error.localizedDescription)
                case .success: perform()
                }
            }
        }
        if !root.isEmpty && root == trustedRoot { checked(); return }
        let prompt = NSAlert()
        prompt.messageText = title
        let whereText = root.isEmpty ? "This run uses a temporary copy of the open source files." :
            "This allows future build, debug and shell actions while this folder stays open.\n\n\(root)"
        prompt.informativeText = "Programs, project build scripts and wrappers run with your Mac account’s permissions. Only proceed with code you trust.\n\n" + whereText
        prompt.alertStyle = .warning
        prompt.addButton(withTitle: "Cancel")
        prompt.addButton(withTitle: root.isEmpty ? "Run Once" : "Trust and Continue")
        selecting += 1
        prompt.beginSheetModal(for: window) { result in
            self.selecting -= 1
            guard result == .alertSecondButtonReturn, self.sessionNumber == number else {
                reply(nil, "Launch canceled."); return
            }
            if !root.isEmpty { self.trustedRoot = root }
            checked()
        }
    }

    private func startTerminal(_ args: Payload, _ reply: @escaping Reply) throws {
        let job = try TerminalJob(args, activeRoot: activeRoot) { [weak self] detail, done in
            guard let self, let id = detail["id"] as? String, self.terminals[id] != nil else { done(); return }
            if detail["event"] as? String == "end" { self.terminals.removeValue(forKey: id) }
            guard let view = self.window?.contentView as? WKWebView, self.samePage(view.url) else { done(); return }
            view.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('impulse-shell', {detail: info}))",
                                     arguments: ["info":detail], in: nil, in: .page) { _ in done() }
        }
        authorize(job.root, title: "Open a shell in this folder?", reply: reply) {
            guard self.terminals.count < TerminalJob.maxJobs, self.terminals[job.id] == nil else {
                throw IDEError("Close an existing shell before opening another.")
            }
            try job.launch()
            self.terminals[job.id] = job
        }
    }

    private func relayAction(_ args: Payload, _ reply: @escaping Reply) {
        guard let service = relay, let action = args["action"] as? String,
              args["root"] as? String == activeRoot, service.root == activeRoot else {
            reply(nil,"Open a local workspace for Impulse Relay."); return
        }
        let respond: RelaySession.Completion = { result in
            guard self.relay === service else { reply(nil,"The Relay workspace changed."); return }
            self.answer(reply)(result)
        }
        guard ["connect","export","worktrees","record","start","disconnect"].contains(action) else {
            guard action != "preview" else { reply(nil,"Use Connect to select source files."); return }
            service.submit(args,done:respond)
            return
        }
        guard let window, window.attachedSheet == nil, !picking, !testing else {
            reply(nil,"Finish the current dialog to continue."); return
        }
        func confirm(_ title: String, _ detail: String, _ label: String, paths: [String] = [], then: @escaping () -> Void) {
            guard self.relay === service, window.attachedSheet == nil else {
                reply(nil,"The Relay workspace changed."); return
            }
            let alert = NSAlert()
            alert.messageText = title
            alert.informativeText = detail
            if !paths.isEmpty {
                let list = NSScrollView(frame:NSRect(x:0,y:0,width:440,height:166))
                let text = NSTextView(frame:list.bounds)
                text.font = NSFont.monospacedSystemFont(ofSize:12,weight:.regular)
                text.isEditable = false
                text.isVerticallyResizable = true
                text.autoresizingMask = [.width]
                text.string = paths.joined(separator:"\n")
                list.hasVerticalScroller = true
                list.documentView = text
                list.borderType = .bezelBorder
                alert.accessoryView = list
            }
            alert.addButton(withTitle:"Cancel")
            alert.addButton(withTitle:label)
            alert.beginSheetModal(for:window) { choice in
                guard choice == .alertSecondButtonReturn, self.relay === service else {
                    reply(NSNull(),nil); return
                }
                then()
            }
        }
        if action == "start" {
            confirm("Start a local Relay server?",
                    "Local clients with the access token can read every selected file, test result and available checkpoint. Unsaved buffers stay private. Closing this project stops the server.",
                    "Start on This Mac") { service.submit(args,done:respond) }
            return
        }
        if action == "disconnect" {
            let name = args["id"] as? String ?? "this project"
            confirm("Disconnect \(name)?",
                    "Relay will stop sharing, rotate access and start a new history for the remaining projects. Previous snapshots will stay on disk but become inaccessible in the current history.",
                    "Disconnect") { service.submit(args,done:respond) }
            return
        }
        func approve(_ folder: String) {
            if action == "record" {
                confirm("Record edits from this copy?",
                        "Only paths in the base checkpoint will enter local history and become readable to connected clients.\n\n\(folder)",
                        "Record Copy") { service.submit(args,folder:folder,done:respond) }
                return
            }
            var ask = args
            ask["action"] = "preview"
            service.submit(ask,folder:folder) { result in
                guard case .success(let preview) = result, let paths = preview["paths"] as? [String],
                      let id = preview["id"] as? String else { respond(result); return }
                guard !paths.isEmpty else { reply(nil,"Select at least one source file."); return }
                var request = args
                request["paths"] = paths
                confirm("Connect \(id) to Impulse Relay?",
                        "\(folder)\n\nSave history and share these \(paths.count) files with authorized local clients. Check that none contain secrets. New paths require another review.",
                        "Connect Files",paths:paths) { service.submit(request,folder:folder,done:respond) }
            }
        }
        if action == "connect", args["current"] as? Bool == true { approve(activeRoot); return }
        picking = true
        if action == "export" || action == "worktrees" {
            let panel = NSSavePanel()
            let parallel = action == "worktrees"
            panel.title = parallel ? "Create Git worktrees for agents" : "Export a new Relay workspace"
            panel.prompt = parallel ? "Create" : "Export"
            panel.nameFieldStringValue = parallel ? "Relay Worktrees" : "Relay Copy"
            panel.canCreateDirectories = true
            panel.beginSheetModal(for:window) { result in
                self.picking = false
                guard result == .OK,let url = panel.url,self.relay === service else {
                    reply(NSNull(),nil); return
                }
                service.submit(args,folder:url.path,done:respond)
            }
            return
        }
        let picker = NSOpenPanel()
        picker.title = action == "connect" ? "Select a connected project root" : "Select the edited copy"
        picker.canChooseDirectories = true
        picker.canChooseFiles = false
        picker.allowsMultipleSelection = false
        picker.resolvesAliases = false
        picker.beginSheetModal(for:window) { result in
            self.picking = false
            guard result == .OK,let url = picker.url,self.relay === service else {
                reply(NSNull(),nil); return
            }
            DispatchQueue.main.async { approve(url.path) }
        }
    }

    private func startJVM(_ args: Payload, _ reply: @escaping Reply) throws {
        let run = try JVMJob(args, activeRoot: activeRoot) { [weak self] detail in
            DispatchQueue.main.async { [weak self] in
                guard let self, let job = self.jvmJob, job.id == detail["id"] as? String else { return }
                if detail["event"] as? String == "end" { self.jvmJob = nil }
                self.dispatchEvent("impulse-jvm", detail)
            }
        }
        authorize(run.root, title: "Run JVM tools for this project?", reply: reply) {
            guard self.jvmJob == nil else { throw IDEError("Stop the current JVM program first.") }
            self.jvmJob = run
            DispatchQueue.global(qos: .userInitiated).async { run.run() }
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler reply: @escaping @MainActor (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, samePage(message.frameInfo.request.url), message.name == Self.name,
              let request = message.body as? Payload, let op = request["op"] as? String,
              let args = request["args"] as? Payload else {
            reply(nil, "Only the bundled Cradle page can request local operations.")
            return
        }
        switch op {
        case "openFolder", "openFile": pick(op == "openFolder", reply)
        case "relay": relayAction(args,reply)
        case "jvmTools": reply(JVMTools().available, nil)
        case "jvmInspect":
            let sessionID = sessionNumber
            guard !activeRoot.isEmpty, activeRoot == trustedRoot else {
                reply(nil, "Sync a trusted JVM project to enable live analysis.")
                return
            }
            do {
                try jvmAnalysis.inspect(args, activeRoot: activeRoot) { [weak self] response,error in
                    DispatchQueue.main.async {
                        guard self?.sessionNumber == sessionID else {
                            reply(nil, "The active project changed.")
                            return
                        }
                        reply(response,error)
                    }
                }
            } catch { reply(nil, error.localizedDescription) }
        case "profile":
            profilerTools.handle(args, window: window, testing: testing, reply: reply)
        case "services":
            serviceTools.handle(args, activeRoot: activeRoot, trusted: trustedRoot == activeRoot,
                                window: window, testing: testing, reply: reply)
        case "shellStart":
            do { try startTerminal(args, reply) }
            catch { reply(nil, error.localizedDescription) }
        case "shellCommand":
            guard let job = terminals[args["id"] as? String ?? ""], job.root == activeRoot else {
                reply(nil, "This shell is no longer running."); return
            }
            do { try job.command(args); reply(true, nil) }
            catch { reply(nil, error.localizedDescription) }
        case "jvmStart":
            do { try startJVM(args, reply) }
            catch { reply(nil, error.localizedDescription) }
        case "jvmCommand":
            guard let job = jvmJob, job.id == args["id"] as? String else {
                reply(nil, "The JVM process is no longer running."); return
            }
            do { try job.command(args); reply(true, nil) }
            catch { reply(nil, error.localizedDescription) }
        case "appearance":
            switch args["mode"] as? String {
            case "system": window?.appearance = nil
            case "light": window?.appearance = NSAppearance(named: .aqua)
            case "dark": window?.appearance = NSAppearance(named: .darkAqua)
            default: reply(nil, "Unknown appearance."); return
            }
            reply(true, nil)
        case "shortcuts":
            guard let menu = NSApp.mainMenu as? WorkbenchMenu,
                  let overrides = args["overrides"] as? [String: String], overrides.count <= 512,
                  overrides.allSatisfy({ $0.key.utf8.count <= 128 && $0.value.utf8.count <= 128 }),
                  let recording = args["recording"] as? Bool else {
                reply(nil, "Invalid shortcut preferences.")
                return
            }
            menu.configureShortcuts(overrides, recording: recording)
            reply(true, nil)
        case "forgetWorkspace":
            session.submit(op) { [weak self] result in
                if case let .success(info) = result { self?.didSelect(info) }
                switch result {
                case .success(let info): reply(info, nil)
                case .failure(let error): reply(nil, error.localizedDescription)
                }
            }
        case "export":
            do { try exportFile(args, reply) }
            catch { reply(nil, error.localizedDescription) }
        case "gitRemoteList","gitRemotePlan","gitRemoteEdit","gitRemoteTrust","gitRemoteRevoke",
             "gitFetch","gitPushPlan","gitPush","githubList","githubDetail","githubFiles",
             "githubDiscussion","githubCreate","githubReview":
            remoteAction(op,args,reply)
        case "gitSwitch", "gitResolve", "gitApply":
            guard jvmJob == nil, terminals.isEmpty else {
                reply(nil, "Stop JVM tasks and close shells before changing the working tree or history.")
                return
            }
            serviceTools.close()
            profilerTools.close()
            jvmAnalysis.reset()
            trustedRoot = nil
            sessionNumber += 1
            session.submit(op, args, done: answer(reply))
        case "gitOverview", "gitHistory", "gitPlan", "gitReview", "gitHunks", "gitApplyHunk", "gitConflict",
             "gitBranches", "gitCompare", "gitInspect", "gitBlame",
             "workspace", "read", "readBatch", "save", "stat", "mkdir", "move", "trash", "restore",
             "check", "test", "build", "gitStatus", "gitDiff", "gitLog", "stage", "unstage", "commit":
            session.submit(op, args, done: answer(reply))
        default: reply(nil, "Unknown Impulse operation.")
        }
    }
}
