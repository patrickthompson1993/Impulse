// SPDX-License-Identifier: Apache-2.0
import Darwin
import Foundation

/// A private, long-lived compiler process for one editor window. Only the
/// successful Sync job supplies a classpath. A request may replace source
/// text, never add paths, choose a JVM, or run project build scripts.
final class JVMAnalysis: @unchecked Sendable {
    private let queue = DispatchQueue(label: "Impulse.JVMAnalysis", qos: .userInitiated)
    private let helper: URL?
    private let tools: JVMTools
    private let lock = NSLock()
    private var process: Process?
    private var epoch = 0
    private var worker: Worker? // accessed on queue only
    init(tools: JVMTools = JVMTools(),
         helper: URL? = Bundle.main.url(forResource: "ImpulseAnalysis", withExtension: "java")) {
        self.tools = tools
        self.helper = helper
    }
    private func track(_ proc: Process?, _ generation: Int) throws {
        lock.lock(); defer { lock.unlock() }
        if generation != epoch { throw IDEError("Live compiler session ended.") }
        process = proc
    }
    private func generation() -> Int {
        lock.lock(); defer { lock.unlock() }
        return epoch
    }
    func reset() {
        // Interrupt an expensive analysis immediately, then dispose the
        // private source mirror after any outstanding reads have returned.
        lock.lock()
        epoch &+= 1
        let previous = process
        process = nil
        if previous?.isRunning == true { previous?.terminate() }
        queue.async { self.worker = nil }
        lock.unlock()
    }

    func inspect(_ args: Payload, activeRoot: String, reply: @escaping (Payload?, String?) -> Void) throws {
        let root = try args.string("root"), action = try args.string("action")
        guard !root.isEmpty, root == activeRoot else { throw IDEError("The active JVM project has changed.") }
        if action == "close" { reset(); reply([:], nil); return }
        let base = try args.string("baseId"), path = try args.string("path")
        guard UUID(uuidString:base) != nil,
              ["analyze","complete","definition","preview"].contains(action),
              let changes = args["changes"] as? [String:String],
              let sequence = args["sequence"] as? Int, sequence >= 0,
              let cursor = args["cursor"] as? Int, (0...2_097_152).contains(cursor),
              action != "preview" || args["candidate"] is String,
              let helper else { throw IDEError("Live compiler request is incomplete.") }
        let candidate = args["candidate"] as? String ?? ""
        let ticket = generation()
        queue.async {
            do {
                guard ticket == self.generation(),
                      let sync = JVMResolutions.shared.lookup(base, root:root) else {
                    throw IDEError("Sync again to refresh the live compiler classpath.")
                }
                let allowed = sync.paths.filter { $0.hasSuffix(".java") || $0.hasSuffix(".kt") }
                guard allowed.contains(path), changes.keys.allSatisfy(allowed.contains),
                      allowed.count <= 4096, candidate.utf8.count <= 2_097_152,
                      changes.values.allSatisfy({ $0.utf8.count <= 2_097_152 }) else {
                    throw IDEError("Use synced Java or Kotlin files up to 2 MB each in a project with at most 4,096 sources.")
                }
                if sequence == 0 {
                    guard Set(changes.keys) == allowed else { throw IDEError("Send every synced Java and Kotlin source to start live analysis.") }
                    self.worker = nil
                } else if self.worker?.base != base || self.worker?.sequence != sequence || self.worker?.process?.isRunning != true {
                    reply(["seed":true], nil); return
                }
                var sizes = self.worker?.sizes ?? [:]
                for (key, text) in changes { sizes[key] = text.utf8.count }
                guard sizes.values.reduce(0,+) <= 16 * 1_048_576 else { throw IDEError("Open a smaller project for live analysis. The source limit is 16 MB.") }
                let instance = try self.worker ?? Worker(base:base)
                self.worker = instance
                if sequence == 0 {
                    try instance.start(helper, self.tools, sync, allowed.contains { $0.hasSuffix(".kt") }) {
                        try self.track($0, ticket)
                    }
                }
                var result = try instance.send(action, path, cursor, changes, candidate)
                guard self.generation() == ticket, JVMResolutions.shared.lookup(base, root:root) != nil else {
                    throw IDEError("This live compiler result belongs to an earlier sync.")
                }
                instance.sizes = sizes
                instance.sequence += 1
                result["sequence"] = instance.sequence
                reply(result, nil)
            } catch {
                self.worker = nil
                try? self.track(nil, ticket)
                reply(nil, error.localizedDescription)
            }
        }
    }

    private final class Worker {
        let base: String
        let folder: URL
        let input = Pipe(), output = Pipe()
        var process: Process?
        var sizes = [String:Int]()
        var sequence = 0

        init(base: String) throws {
            self.base = base
            folder = FileManager.default.temporaryDirectory.appendingPathComponent("Impulse-analysis-" + UUID().uuidString)
            try FileManager.default.createDirectory(at:folder, withIntermediateDirectories:false, attributes:[.posixPermissions:0o700])
        }
        deinit {
            try? input.fileHandleForWriting.close()
            if let process, process.isRunning { process.terminate(); process.waitUntilExit() }
            try? FileManager.default.removeItem(at:folder)
        }
        private func failure() -> IDEError {
            let log = folder.appendingPathComponent("diagnostics.log")
            let detail = (try? FileHandle(forReadingFrom:log)).flatMap { handle -> String? in
                defer { try? handle.close() }
                guard let data = try? handle.read(upToCount:1024) else { return nil }
                return String(decoding:data, as:UTF8.self).trimmingCharacters(in:.whitespacesAndNewlines)
            } ?? ""
            return IDEError("Live compiler stopped. Check the installed JDK and Kotlin SDK." + (detail.isEmpty ? "" : "\n" + detail))
        }
        private func timeout(_ process: Process) -> DispatchWorkItem {
            let stop = DispatchWorkItem { if process.isRunning { process.terminate() } }
            DispatchQueue.global().asyncAfter(deadline:.now() + 50, execute:stop)
            return stop
        }
        func start(_ helper: URL, _ tools: JVMTools, _ sync: JVMResolutions.Snapshot, _ kotlin: Bool,
                   track: (Process) throws -> Void) throws {
            let fm = FileManager.default
            let bin = folder.appendingPathComponent("tools")
            try fm.createDirectory(at:bin, withIntermediateDirectories:false)
            var compilerPath = [bin.path]
            let outputs = Set(sync.maven.map(\.output))
            var dependencies = (sync.classpath ?? "").split(separator:":").map(String.init).filter {
                $0.hasPrefix("/") && !outputs.contains($0) && (sync.root.isEmpty ||
                    !$0.hasPrefix(sync.root + "/") || $0.hasSuffix(".jar"))
            }
            if kotlin { dependencies += tools.kotlinRuntime }
            try dependencies.joined(separator:":").write(to:folder.appendingPathComponent("classpath.txt"), atomically:false, encoding:.utf8)
            let log = folder.appendingPathComponent("diagnostics.log")
            fm.createFile(atPath:log.path, contents:nil)
            let errors = try FileHandle(forWritingTo:log)
            defer { try? errors.close() }
            func launch(_ tool:String, _ arguments:[String], _ service:Bool) throws -> Process {
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath:try tools.require(tool))
                proc.arguments = arguments
                proc.environment = tools.environment
                proc.currentDirectoryURL = folder
                proc.standardError = errors
                if service {
                    proc.standardInput = input
                    proc.standardOutput = output
                    _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
                } else {
                    proc.standardInput = FileHandle.nullDevice
                    proc.standardOutput = errors
                }
                try proc.run()
                process = proc
                try track(proc)
                return proc
            }
            if kotlin {
                guard let jar = tools.kotlinRuntime.first else { throw IDEError("Install a Kotlin SDK for live Kotlin analysis.") }
                let lib = URL(fileURLWithPath:jar).deletingLastPathComponent().appendingPathComponent("*").path
                let source = helper.deletingLastPathComponent().appendingPathComponent("ImpulseKotlin.java")
                let compiler = try launch("javac",["-proc:none","-encoding","UTF-8","-cp",lib,"-d",bin.path,source.path], false)
                let guardTime = timeout(compiler)
                compiler.waitUntilExit()
                guardTime.cancel()
                guard compiler.terminationStatus == 0 else { throw failure() }
                compilerPath.append(lib)
            }
            _ = try launch("java", ["--add-modules","jdk.compiler","-Xmx768m","-Dfile.encoding=UTF-8",
                                    "-cp",compilerPath.joined(separator:":"),helper.path,folder.path], true)
        }
        func send(_ action:String, _ path:String, _ cursor:Int, _ changes:[String:String], _ candidate:String) throws -> Payload {
            guard let process, process.isRunning else { throw failure() }
            let guardTime = timeout(process)
            defer { guardTime.cancel() }
            func encode(_ value:String) -> String { Data(value.utf8).base64EncodedString() }
            var message = "\(action)\t\(encode(path))\t\(cursor)\t\(changes.count)\t\(encode(candidate))\n"
            for (name, text) in changes { message += "\(encode(name))\t\(encode(text))\n" }
            try input.fileHandleForWriting.write(contentsOf:Data(message.utf8))
            var buffer = Data()
            while true {
                let chunk = output.fileHandleForReading.availableData
                guard !chunk.isEmpty else { throw failure() }
                buffer.append(chunk)
                guard buffer.count <= 4_194_304 else { throw IDEError("Live compiler response was too large.") }
                if chunk.last == 10 { break }
            }
            guard let result = try JSONSerialization.jsonObject(with:buffer) as? Payload else { throw failure() }
            if let error = result["error"] as? String { throw IDEError(error) }
            return result
        }
    }
}
