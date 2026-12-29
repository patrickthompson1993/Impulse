// SPDX-License-Identifier: Apache-2.0
import Foundation
import CryptoKit

/// One private, content-addressed history per workspace. No project executable,
/// shell, npm script or module search path participates in the transport.
final class RelaySession {
    typealias Completion = (Result<Payload,Error>) -> Void
    let root: String
    let directory: String
    private let script: String
    private let node: String?
    private let queue = DispatchQueue(label:"dev.cradle.impulse.relay", qos:.userInitiated)
    private var monitor: Process?
    private var input: Pipe?
    private var endpoint = Payload()
    private var ended = false
    private let notify: (Payload) -> Void

    init(_ root: String, folder: String? = nil, script: String? = nil,
         node: String? = nil, notify: @escaping (Payload) -> Void) {
        self.root = root
        let key = SHA256.hash(data: Data(root.utf8)).map { String(format:"%02x",$0) }.joined()
        let fm = FileManager.default
        let support = fm.urls(for:.applicationSupportDirectory, in:.userDomainMask)[0].path
        directory = folder ?? support + "/Impulse/Relay/" + key
        self.script = script ?? (Bundle.main.resourceURL?.path ?? "") + "/Relay/relay.mjs"
        let nvm = fm.homeDirectoryForCurrentUser.path + "/.nvm/versions/node"
        let installations = ((try? fm.contentsOfDirectory(atPath:nvm)) ?? [])
            .sorted { $0.localizedStandardCompare($1) == .orderedDescending }
            .map { nvm + "/" + $0 + "/bin/node" }
        let candidates = ["/opt/homebrew/bin/node","/usr/local/bin/node",support + "/Impulse/Toolchains/node/bin/node"] + installations
        self.node = node ?? candidates.first { fm.isExecutableFile(atPath:$0) }
        self.notify = notify
    }

    private func command(_ arguments: [String], stream: Bool = false) throws -> (Process, Pipe) {
        guard !ended else { throw IDEError("That Relay session has closed.") }
        guard let node else { throw IDEError("Install Node.js 22.14 or later to use Impulse Relay on this Mac.") }
        guard FileManager.default.isReadableFile(atPath:script) else {
            throw IDEError("Rebuild Impulse to restore the Relay tools.")
        }
        let process = Process(), output = Pipe()
        process.executableURL = URL(fileURLWithPath:node)
        process.currentDirectoryURL = URL(fileURLWithPath:"/")
        process.environment = ["PATH":"/usr/bin:/bin:/usr/sbin:/sbin", "LC_ALL":"en_US.UTF-8"]
        process.arguments = ["--disable-warning=ExperimentalWarning", script,"--store",directory] + arguments
        process.standardOutput = output
        process.standardError = stream ? FileHandle.nullDevice : output.fileHandleForWriting
        process.standardInput = FileHandle.nullDevice
        return (process,output)
    }

    private func call(_ args: [String], git: Bool = false, review: Data? = nil) throws -> Payload {
        let (task,pipe) = try command((git ? ["--git"] : []) + ["--"] + args)
        // Keep source text out of command lines and temporary files. The resolve
        // command consumes stdin completely before emitting a single JSON reply.
        let channel = review == nil ? nil : Pipe()
        if let channel {
            guard fcntl(channel.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) != -1 else {
                throw IDEError("Could not open a private input stream for this review.")
            }
            task.standardInput = channel
        }
        try task.run()
        let timer = DispatchWorkItem { if task.isRunning { task.terminate() } }
        DispatchQueue.global().asyncAfter(deadline:.now()+35, execute:timer)
        defer { timer.cancel() }
        if let channel, let review {
            let writer = channel.fileHandleForWriting
            do {
                try writer.write(contentsOf:review)
                try writer.close()
            } catch {
                try? writer.close()
                if task.isRunning { task.terminate() }
                throw IDEError("The review could not be sent. Check the Relay tools and try again.")
            }
        }
        let file = pipe.fileHandleForReading
        var data = Data()
        while true {
            let part = file.availableData
            if part.isEmpty { break }
            guard data.count + part.count <= 32 * 1024 * 1024 else {
                task.terminate()
                throw IDEError("That response is too large for the inspector. Select fewer files.")
            }
            data.append(part)
        }
        task.waitUntilExit()
        if (task.terminationStatus == 0 || task.terminationStatus == 2),
           let result = try? JSONSerialization.jsonObject(with:data) as? Payload {
            return result
        }
        let detail = String(decoding:data.prefix(800),as:UTF8.self).trimmingCharacters(in:.whitespacesAndNewlines)
        if detail.hasPrefix("Relay • ") { throw IDEError(detail) }
        throw IDEError("Relay could not finish. Check your selection, disk space and Node.js version (22.14 or later).")
    }

    private func stop() {
        let service = monitor
        monitor = nil
        try? input?.fileHandleForWriting.close()
        input = nil
        endpoint = [:]
        if let service {
            DispatchQueue.global().asyncAfter(deadline:.now()+2) {
                if service.isRunning { service.terminate() }
            }
        }
    }

    // Capture is local by default. Only an explicit Start opens loopback HTTP.
    private func follow(http: Bool) throws {
        if let monitor, monitor.isRunning, (endpoint["url"] != nil) == http { return }
        stop()
        let (task,output) = try command(http ? ["serve","--parent"] : ["follow"],stream:true)
        let lifetime = Pipe()
        task.standardInput = lifetime
        try task.run()
        let file = output.fileHandleForReading
        let timer = DispatchWorkItem { if task.isRunning { task.terminate() } }
        DispatchQueue.global().asyncAfter(deadline:.now()+20,execute:timer)
        defer { timer.cancel() }
        var buffer = Data()
        while buffer.firstIndex(of:10) == nil && buffer.count < 8192 {
            let bytes = file.availableData
            if bytes.isEmpty { break }
            buffer.append(bytes)
        }
        guard let split = buffer.firstIndex(of:10),
              let ready = try? JSONSerialization.jsonObject(with:buffer[..<split]) as? Payload,
              (http ? ready["url"] != nil : ready["following"] as? Bool == true) else {
            task.terminate()
            throw IDEError("Relay could not start. Check the local Node.js installation.")
        }
        monitor = task
        input = lifetime
        endpoint = ready
        let remainder = Data(buffer[buffer.index(after:split)...])
        DispatchQueue.global(qos:.utility).async { [weak self] in
            var pending = remainder
            while task.isRunning {
                while let i = pending.firstIndex(of:10) {
                    if let update = try? JSONSerialization.jsonObject(with:pending[..<i]) as? Payload {
                        self?.received(task,update)
                    }
                    pending.removeSubrange(...i)
                }
                let chunk = file.availableData
                if chunk.isEmpty { break }
                pending.append(chunk)
            }
            self?.received(task,["event":"stopped"])
        }
    }

    private func received(_ task: Process, _ update: Payload) {
        queue.async {
            guard self.monitor === task else { return }
            if update["event"] as? String == "stopped" { self.stop() }
            self.notify(update.merging(["root":self.root]) { _,b in b })
        }
    }
    func resumeIfConnected() {
        queue.async {
            guard FileManager.default.fileExists(atPath:self.directory + "/history.sqlite"),
                  let view = try? self.call(["view"]),
                  let items = view["selected"] as? [Payload], !items.isEmpty else { return }
            try? self.follow(http:false)
        }
    }
    func close() {
        queue.async { self.ended = true; self.stop() }
    }

    /// Folder arguments are supplied by AppKit, never received as a path
    /// from an MCP client or JavaScript. Only already approved files are read.
    func submit(_ args: Payload, folder: String? = nil, done: @escaping Completion) {
        queue.async {
            let result = Result<Payload,Error> {
                let action = try args.string("action")
                func required(_ names: String...) throws -> [String] {
                    try names.map {
                        let name = try args.string($0)
                        guard !name.isEmpty && name.utf8.count <= 2048 && !name.contains("\0") else {
                            throw IDEError("Check the \($0) field.")
                        }
                        return name
                    }
                }
                switch action {
                case "view":
                    var view = try self.call(["view"])
                    view["server"] = self.endpoint
                    view["config"] = ["command":self.node ?? "node","args":[self.script,"--store",self.directory,"mcp"]] as Payload
                    return view
                case "preview","connect":
                    guard let folder, let paths = args["paths"] as? [String], paths.count <= 1024,
                          paths.allSatisfy({ !$0.contains("\0") && $0.utf8.count <= 2048 }),
                          paths.reduce(0, { $0+$1.utf8.count }) <= 100_000 else {
                        throw IDEError("Choose at most 1,024 source files.")
                    }
                    let result = try self.call([action] + required("id") + [folder] + paths)
                    if action == "connect" { try self.follow(http:self.endpoint["url"] != nil) }
                    return result
                case "stop":
                    self.stop()
                    try self.follow(http:false)
                    return self.endpoint
                case "start":
                    let result = try self.call(["status"])
                    guard let list = result["projects"] as? [Payload], !list.isEmpty else {
                        throw IDEError("Connect a project first.")
                    }
                    try self.follow(http:action=="start")
                    return self.endpoint
                case "disconnect":
                    self.stop()
                    let r = try self.call([action] + required("id"))
                    if let projects = r["projects"] as? [Payload], !projects.isEmpty { try self.follow(http:false) }
                    return r
                case "link","unlink": return try self.call([action] + required("from","to"))
                case "current": return try self.call(["status","live"])
                case "outgoing": return try self.call([action,self.root] + required("base","head"))
                case "compare": return try self.call([action] + required("from","to"))
                case "source": return try self.call([action] + required("revision","id","path"))
                case "impact": return try self.call([action] + required("id"))
                case "check": return try self.call([action])
                case "checkpoint": return try self.call([action] + required("name"))
                case "import": return try self.call([action] + required("id","ref","name"))
                case "merge": return try self.call([action] + required("left","right","name"))
                case "resolve":
                    guard let review = args["review"] as? Payload,
                          let data = try? JSONSerialization.data(withJSONObject:review),
                          data.count <= 32 * 1024 * 1024 else {
                        throw IDEError("Choose a resolution for every conflict. Keep the review under 32 MiB.")
                    }
                    return try self.call([action] + required("name"),review:data)
                case "record","export","worktrees":
                    guard let folder else { throw IDEError("Pick a folder in Impulse.") }
                    if action == "worktrees" {
                        guard let agents = args["agents"] as? [String], (2...10).contains(agents.count),
                              agents.allSatisfy({ $0.range(of: "^[A-Za-z][A-Za-z0-9_-]{0,47}$",options:.regularExpression) != nil }) else {
                            throw IDEError("Use 2 to 10 short agent names starting with a letter.")
                        }
                        return try self.call([action] + required("revision") + [folder] + agents)
                    }
                    if action == "record" { return try self.call([action] + required("revision") + [folder] + required("name")) }
                    return try self.call([action] + required("revision") + [folder],git:args["git"] as? Bool==true)
                default: throw IDEError("Unknown Relay action.")
                }
            }
            DispatchQueue.main.async { done(result) }
        }
    }
}
