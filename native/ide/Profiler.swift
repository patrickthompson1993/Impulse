// SPDX-License-Identifier: Apache-2.0
import Darwin
import Foundation
import AppKit
import UniformTypeIdentifiers

/// One recording belongs to one JVM launched by an existing trusted Run job.
/// There is no process picker, attach command or arbitrary file argument.
final class JVMProfile: @unchecked Sendable {
    let seconds: Int
    private let analyzer: URL
    private let lock = NSLock()
    private var child: Process?
    private var limited = false

    private init(seconds: Int, analyzer: URL) {
        self.seconds = seconds
        self.analyzer = analyzer
    }

    static func request(_ args: Payload, action: String, probe: URL?) throws -> JVMProfile? {
        guard let choice = args["profileSeconds"] else { return nil }
        guard action == "run", let seconds = choice as? Int, [3, 10, 30, 60].contains(seconds) else {
            throw IDEError("Choose a 3, 10, 30 or 60 second profile of a JVM run.")
        }
        guard let analyzer = probe?.deletingLastPathComponent().appendingPathComponent("ImpulseProfile.java"),
              let values = try? analyzer.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]),
              values.isRegularFile == true, values.isSymbolicLink != true else {
            throw IDEError("This build is missing the Flight Recorder reader. Rebuild Impulse with ImpulseProfile.java.")
        }
        return JVMProfile(seconds: seconds, analyzer: analyzer)
    }

    /// A bounded capture must also end a program with an unbounded main loop.
    /// Allow JFR to start and finalize its file, then limit only our own child.
    func watch(_ process: Process) {
        lock.lock()
        child = process
        lock.unlock()
        DispatchQueue.global().asyncAfter(deadline: .now() + .seconds(seconds + 1)) { [weak self] in
            guard let self else { return }
            self.lock.lock()
            defer { self.lock.unlock() }
            guard let running = self.child, running.isRunning else { return }
            self.limited = true
            let pid = running.processIdentifier
            let group = pid > 1 && getpgid(pid) == pid
            if group { kill(-pid, SIGTERM) } else { running.terminate() }
            DispatchQueue.global().asyncAfter(deadline: .now() + .seconds(2)) { [weak self] in
                guard let self else { return }
                self.lock.lock()
                defer { self.lock.unlock() }
                if let p = self.child, p.isRunning, p.processIdentifier == pid {
                    kill(group ? -pid : pid, SIGKILL)
                }
            }
        }
    }

    func finish() {
        lock.lock()
        child = nil
        lock.unlock()
    }

    // Whitelist events in a private settings file. The JDK's generic "profile"
    // preset also snapshots properties, environment variables and other processes.
    fileprivate static let settings = """
    <?xml version="1.0" encoding="UTF-8"?>
    <configuration version="2.0" label="Impulse" description="CPU and memory samples" provider="Impulse">
      <event name="jdk.ExecutionSample">
        <setting name="enabled">true</setting>
        <setting name="period">5 ms</setting>
      </event>
      <event name="jdk.NativeMethodSample">
        <setting name="enabled">true</setting>
        <setting name="period">5 ms</setting>
      </event>
      <event name="jdk.ObjectAllocationSample">
        <setting name="enabled">true</setting>
        <setting name="stackTrace">true</setting>
        <setting name="throttle">300/s</setting>
      </event>
      <event name="jdk.JavaMonitorEnter">
        <setting name="enabled">true</setting>
        <setting name="stackTrace">true</setting>
        <setting name="threshold">1 ms</setting>
      </event>
      <event name="jdk.JavaMonitorWait">
        <setting name="enabled">true</setting>
        <setting name="stackTrace">true</setting>
        <setting name="threshold">1 ms</setting>
      </event>
      <event name="jdk.ThreadPark">
        <setting name="enabled">true</setting>
        <setting name="stackTrace">true</setting>
        <setting name="threshold">1 ms</setting>
      </event>
      <event name="jdk.ThreadSleep">
        <setting name="enabled">true</setting>
        <setting name="stackTrace">true</setting>
        <setting name="threshold">1 ms</setting>
      </event>
      <event name="jdk.CPULoad">
        <setting name="enabled">true</setting>
        <setting name="period">200 ms</setting>
      </event>
      <event name="jdk.ResidentSetSize">
        <setting name="enabled">true</setting>
        <setting name="period">200 ms</setting>
      </event>
      <event name="jdk.GarbageCollection"><setting name="enabled">true</setting></event>
      <event name="jdk.GCHeapSummary"><setting name="enabled">true</setting></event>
    </configuration>
    """

    private func boundedFile(_ file: URL, max: Int) -> Bool {
        var info = stat()
        return lstat(file.path, &info) == 0 && info.st_mode & S_IFMT == S_IFREG
            && info.st_nlink == 1 && info.st_size > 0 && info.st_size <= max
    }

    func capture(entry: String, target: [String], cwd: URL,
                 execute: ([String], URL, Bool) throws -> Int32,
                 cancelled: () -> Bool, output: (String) -> Void, event: (Payload) -> Void) throws -> Int32 {
        let fm = FileManager.default
        let folder = fm.temporaryDirectory.appendingPathComponent("Impulse-JFR-\(UUID().uuidString)", isDirectory: true)
        guard !folder.path.contains(","), !folder.path.contains("\n") else {
            throw IDEError("Choose a temporary directory without commas or line breaks to run Flight Recorder.")
        }
        try fm.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: folder) }
        let recording = folder.appendingPathComponent("sample.jfr")
        let config = folder.appendingPathComponent("settings.jfc")
        let report = folder.appendingPathComponent("profile.json")
        try Data(Self.settings.utf8).write(to: config, options: .withoutOverwriting)
        let flags = [
            "-Xlog:jfr+startup=off",
            "-XX:FlightRecorderOptions=stackdepth=96,repository=\(folder.path)",
            "-XX:StartFlightRecording=name=Impulse,settings=\(config.path),filename=\(recording.path),dumponexit=true,duration=\(seconds)s,maxsize=64m"
        ]
        let start = DispatchTime.now().uptimeNanoseconds
        let status = try execute(flags + target, cwd, true)
        let wallMs = Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000
        if cancelled() { return 130 }
        guard boundedFile(recording, max: 96 * 1024 * 1024) else {
            throw IDEError("No readable recording was produced. Use a JDK with Flight Recorder and check the JVM output.")
        }
        lock.lock()
        let hitLimit = limited
        lock.unlock()
        if hitLimit { output("\nProfile window ended. Stopped the launched program.\n") }
        output("\nReading Flight Recorder samples…\n")
        let read = try execute(["--add-modules", "jdk.jfr", "-Xmx256m", "-cp", folder.path,
                                analyzer.path, recording.path, report.path], folder, false)
        if cancelled() { return 130 }
        guard read == 0, boundedFile(report, max: 4 * 1024 * 1024),
              let data = try? Data(contentsOf: report),
              var result = try? JSONSerialization.jsonObject(with: data) as? Payload,
              result["format"] as? String == "impulse.jfr.1" else {
            throw IDEError("Couldn’t summarize this recording. Use JDK 21 or newer and retry a shorter run.")
        }
        result["entry"] = entry
        result["wallMs"] = wallMs
        result["limitSeconds"] = seconds
        result["limited"] = hitLimit
        event(["event": "profile", "report": result])
        let samples = result["samples"] as? Int ?? 0
        let allocations = result["allocationEvents"] as? Int ?? 0
        let waits = (result["waits"] as? [[Any]])?.count ?? 0
        output("Captured \(samples) execution samples, \(allocations) allocation samples and \(waits) thread waits. Open Profiler to explore.\n")
        return hitLimit && [SIGTERM, SIGKILL, 128 + SIGTERM, 128 + SIGKILL].contains(status) ? 0 : status
    }
}


/// A picker entry is a same-user Java process identified by creation time and
/// PID. Keep this full identity only in native memory. Never accept a PID or
/// target name from the web document. Revalidate it before each command.
struct ProfileTarget: Equatable, Sendable {
    let pid: Int32
    let name: String
    private let seconds: UInt64
    private let micros: UInt64

    private init(_ pid: Int32, _ name: String, _ details: proc_bsdinfo) {
        self.pid = pid
        self.name = name
        self.seconds = details.pbi_start_tvsec
        self.micros = details.pbi_start_tvusec
    }

    static func identify(pid: Int32, label: String) -> ProfileTarget? {
        guard pid > 1 else { return nil }
        var details = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &details, size) == size,
              details.pbi_uid == geteuid(), details.pbi_ruid == getuid() else { return nil }
        var path = [CChar](repeating: 0, count: 4096)
        guard proc_pidpath(pid, &path, UInt32(path.count)) > 0,
              String(cString: path).hasSuffix("/java") else { return nil }
        let last = label.split(separator: "/").last.map(String.init) ?? ""
        let name = String(last.prefix(160).filter { $0.isLetter || $0.isNumber || "_$.-".contains($0) })
        return ProfileTarget(pid, name.isEmpty ? "Java" : name, details)
    }
    var current: Bool { Self.identify(pid: pid, label: name) == self }
}

/// One user-initiated operation. Tool launches are direct, bounded and
/// isolated from the workspace. Stopping a task never signals the target.
final class ExternalProfile: @unchecked Sendable {
    private let lock = NSLock()
    private var stopped = false
    var cancelled: Bool { lock.withLock { stopped } }
    func cancel() { lock.withLock { stopped = true } }

    private let tools: JVMTools
    private let analyzer: URL?
    private let fm = FileManager.default
    let session: String

    init(session: String, tools: JVMTools = JVMTools(),
         analyzer: URL? = Bundle.main.url(forResource: "ImpulseProfile", withExtension: "java")) {
        self.session = session
        self.tools = tools
        self.analyzer = analyzer
    }

    private func check() throws {
        if cancelled { throw IDEError("Profiling canceled.") }
    }

    private func scratch<T>(_ action: (URL) throws -> T) throws -> T {
        // jcmd reinterprets spaces, percent substitutions and quotes in its
        // arguments. Generate every filename under a known-safe private path.
        let base = fm.temporaryDirectory
        let safe = base.path.unicodeScalars.allSatisfy {
            CharacterSet.alphanumerics.contains($0) || "/-._".unicodeScalars.contains($0)
        }
        let folder = (safe ? base : URL(fileURLWithPath: "/tmp"))
            .appendingPathComponent("Impulse-Profile-" + UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: folder) }
        return try action(folder)
    }

    private func tool(_ name: String) throws -> URL {
        let java = URL(fileURLWithPath: try tools.require("java")).resolvingSymlinksInPath()
        let url = java.deletingLastPathComponent().appendingPathComponent(name)
        guard fm.isExecutableFile(atPath: url.path) else {
            throw IDEError("This workflow needs the \(name) tool from a full JDK. Check JVM toolchains.")
        }
        return url
    }

    private func run(_ name: String, _ args: [String], folder: URL, timeout: Int, limit: Int = 128 * 1024,
                     interruptible: Bool = true) throws -> (Int32, Data) {
        if interruptible { try check() }
        let process = Process()
        process.executableURL = try tool(name)
        process.arguments = args
        process.currentDirectoryURL = folder
        process.environment = tools.environment
        process.standardInput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        let pipe = Pipe()
        process.standardOutput = pipe
        let reader = pipe.fileHandleForReading
        defer { try? reader.close() }
        do { try process.run() }
        catch { throw IDEError("The \(name) tool couldn’t start. Check JVM toolchains.") }
        let started = DispatchTime.now()
        let deadline = started + .seconds(timeout)
        let watchdog = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        watchdog.schedule(deadline: .now() + .milliseconds(250), repeating: .milliseconds(250))
        watchdog.setEventHandler { [weak self, weak process] in
            guard let process, process.isRunning else { return }
            if DispatchTime.now() >= deadline || (interruptible && self?.cancelled != false) {
                // This is a tool created above, never the external Java process.
                kill(process.processIdentifier, SIGKILL)
            }
        }
        watchdog.resume()
        defer { watchdog.cancel() }
        var data = Data()
        do {
            while let block = try reader.read(upToCount: 65536), !block.isEmpty {
                if data.count + block.count > limit { throw IDEError("The JVM tool output is too large to display safely.") }
                data.append(block)
            }
        } catch {
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
            process.waitUntilExit()
            throw error
        }
        process.waitUntilExit()
        if interruptible { try check() }
        guard DispatchTime.now() < deadline else {
            throw IDEError("The \(name) tool exceeded the \(timeout)-second time limit.")
        }
        return (process.terminationStatus, data)
    }

    // jps -l omits arguments and JVM flags. Resolve the class or jar basename
    // for display in the native sheet, never return a process list to JS.
    func discover(only fixture: Int32? = nil) throws -> [ProfileTarget] {
        try scratch { folder in
            _ = try tool("jcmd")
            let (code, data) = try run("jps", ["-l"], folder: folder, timeout: 8, limit: 512 * 1024)
            guard code == 0 else { throw IDEError("The JDK couldn’t list local Java processes.") }
            let lines = String(decoding: data, as: UTF8.self).split(whereSeparator: \.isNewline)
            return lines.compactMap { line -> ProfileTarget? in
                let parts = line.split(maxSplits: 1, whereSeparator: \.isWhitespace)
                guard parts.count == 2, let pid = Int32(parts[0]), fixture == nil || fixture == pid,
                      !parts[1].hasPrefix("jdk.jcmd/"), !parts[1].hasPrefix("sun.tools.jps."),
                      let label = parts[1].split(whereSeparator: \.isWhitespace).first else { return nil }
                return ProfileTarget.identify(pid: pid, label: String(label))
            }.sorted { $0.pid < $1.pid }
        }
    }

    private func command(_ target: ProfileTarget, _ args: [String], folder: URL,
                         cleanup: Bool = false, heap: Bool = false) throws -> String {
        if !cleanup { try check() }
        guard target.current else {
            throw IDEError("That Java process ended or changed. Choose a running JVM again.")
        }
        let (code, output) = try run("jcmd", [String(target.pid)] + args, folder: folder,
            timeout: cleanup ? 6 : heap ? 45 : 12, limit: heap ? 16 * 1024 * 1024 : 128 * 1024,
            interruptible: heap)
        guard code == 0 else {
            throw IDEError("The target JVM declined the request. Check its JDK version and attach permissions.")
        }
        return String(decoding: output, as: UTF8.self)
    }

    func attach(_ target: ProfileTarget, seconds: Int) throws -> Payload {
        guard [3, 10, 30, 60].contains(seconds) else { throw IDEError("Choose an available recording duration.") }
        return try scratch { folder in
            let recording = folder.appendingPathComponent("external.jfr")
            let config = folder.appendingPathComponent("settings.jfc")
            try Data(JVMProfile.settings.utf8).write(to: config, options: .withoutOverwriting)
            let name = "Impulse_" + UUID().uuidString.replacingOccurrences(of: "-", with: "")
            var active = true
            defer {
                if active && target.current {
                    _ = try? command(target, ["JFR.stop", "name=" + name], folder: folder, cleanup: true)
                }
            }
            let status = try command(target, ["JFR.start", "name=" + name, "settings=" + config.path,
                "duration=\(seconds)s", "maxsize=64m", "filename=" + recording.path, "dumponexit=true"], folder: folder)
            guard status.contains("Started recording") else {
                throw IDEError("Flight Recorder didn’t start. Check that the target supports JFR and can write to your temporary directory.")
            }
            let deadline = DispatchTime.now() + .seconds(seconds + 8)
            var previousSize: Int64 = -1
            var stable = 0
            while DispatchTime.now() < deadline {
                try check()
                Thread.sleep(forTimeInterval: 0.1)
                var info = stat()
                guard lstat(recording.path, &info) == 0 else {
                    if !target.current { break }
                    continue
                }
                guard info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1, info.st_size <= 96 * 1024 * 1024 else {
                    throw IDEError("The JFR file isn’t a supported recording.")
                }
                stable = info.st_size > 0 && previousSize == info.st_size ? stable + 1 : 0
                previousSize = info.st_size
                if stable >= 3 {
                    active = false
                    return try analyze(recording, folder: folder, entry: target.name, seconds: seconds)
                }
            }
            throw IDEError("The target JVM didn’t finish writing a recording. It may have exited early.")
        }
    }

    func openRecording(_ file: URL) throws -> Payload {
        try check()
        let sizeLimit = 96 * 1024 * 1024
        guard file.isFileURL, file.pathExtension.lowercased() == "jfr" else { throw IDEError("Choose a .jfr file.") }
        let fd = Darwin.open(file.path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW)
        guard fd >= 0 else { throw IDEError("The chosen JFR file isn’t readable. Select a local file.") }
        let source = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? source.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size > 0, info.st_size <= sizeLimit else {
            throw IDEError("Choose a local Flight Recorder file up to 96 MiB.")
        }
        return try scratch { folder in
            let recording = folder.appendingPathComponent("import.jfr")
            let output = Darwin.open(recording.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
            guard output >= 0 else { throw IDEError("Couldn’t prepare a private copy of this recording.") }
            let writer = FileHandle(fileDescriptor: output, closeOnDealloc: true)
            defer { try? writer.close() }
            var copied: Int64 = 0
            while let data = try source.read(upToCount: 128 * 1024), !data.isEmpty {
                try check()
                copied += Int64(data.count)
                guard copied <= info.st_size else { throw IDEError("Wait for the recording to finish, then try again.") }
                try writer.write(contentsOf: data)
            }
            guard copied == info.st_size else { throw IDEError("The JFR file changed during import.") }
            try writer.close()
            return try analyze(recording, folder: folder, entry: "Imported JFR", seconds: 0)
        }
    }

    private func analyze(_ recording: URL, folder: URL, entry: String, seconds: Int) throws -> Payload {
        guard let analyzer, fm.fileExists(atPath: analyzer.path) else {
            throw IDEError("This build is missing the Flight Recorder reader.")
        }
        let json = folder.appendingPathComponent("profile.json")
        var args = ["--add-modules", "jdk.jfr", "-Xmx256m", "-cp", folder.path, analyzer.path, recording.path, json.path]
        if seconds == 0 { args.append("--import") }
        let (code, _) = try run("java", args, folder: folder, timeout: 45)
        if code == 3 { throw IDEError("No supported execution, allocation, thread, CPU or memory events were recorded.") }
        var file = stat()
        guard code == 0, lstat(json.path, &file) == 0, file.st_mode & S_IFMT == S_IFREG, file.st_nlink == 1,
              file.st_size <= 4 * 1024 * 1024, let data = try? Data(contentsOf: json),
              var report = try? JSONSerialization.jsonObject(with: data) as? Payload,
              report["format"] as? String == "impulse.jfr.1" else {
            throw IDEError("Couldn’t read this recording. Use JDK 21 or newer and a complete JFR file covering up to one hour.")
        }
        report["entry"] = entry
        report["origin"] = seconds == 0 ? "file" : "attached"
        report["limited"] = false
        report["limitSeconds"] = seconds
        report["wallMs"] = report["spanMs"]
        return report
    }

    func histogram(_ target: ProfileTarget) throws -> Payload {
        try scratch { folder in
            let text = try command(target, ["GC.class_histogram", "-all"], folder: folder, heap: true)
            try check()
            return try Self.parseHistogram(text, entry: target.name)
        }
    }

    static func parseHistogram(_ text: String, entry: String) throws -> Payload {
        let invalid = IDEError("The JVM didn’t return a complete class histogram.")
        let suffix = try NSRegularExpression(pattern: #"[+./]0x[0-9a-fA-F]{8,16}(?=;|$)"#)
        var counters: [String:(Int, Int)] = [:]
        var total = 0, bytes = 0, complete = false
        let safe = 9_007_199_254_740_991
        for line in text.split(whereSeparator: \.isNewline) {
            let columns = line.split(maxSplits: 4, whereSeparator: \.isWhitespace)
            guard let tag = columns.first else { continue }
            if tag == "Total" {
                guard columns.count == 3, Int(columns[1]) == total, Int(columns[2]) == bytes else { throw invalid }
                complete = true
                break
            }
            guard columns.count >= 4, tag.last == ":", Int(tag.dropLast()) != nil else { continue }
            guard let count = Int(columns[1]), let size = Int(columns[2]), count > 0, size >= 0,
                  count <= safe - total, size <= safe - bytes else { throw invalid }
            var name = String(columns[3])
            if name.contains("0x") {
                name = suffix.stringByReplacingMatches(in: name, range: NSRange(name.startIndex..., in: name), withTemplate: "")
            }
            guard !name.isEmpty, name.utf8.count <= 2048 else { throw invalid }
            total += count
            bytes += size
            let (oldCount, oldSize) = counters[name] ?? (0, 0)
            counters[name] = (oldCount + count, oldSize + size)
        }
        guard complete, total > 0, !counters.isEmpty else { throw invalid }
        let ordered = counters.sorted { a, b in
            a.value.1 == b.value.1 ? a.key < b.key : a.value.1 > b.value.1
        }
        var classes: [[Any]] = []
        var remaining = 3 * 1024 * 1024
        for (name, counts) in ordered {
            let cost = name.utf8.count + 64
            guard remaining >= cost, classes.count < 16_000 else { break }
            remaining -= cost
            classes.append([name, counts.0, counts.1])
        }
        var payload: Payload = ["format": "impulse.heap.1", "entry": entry,
            "instances": total, "bytes": bytes, "classCount": ordered.count, "classes": classes]
        while try JSONSerialization.data(withJSONObject: payload).count > 4 * 1024 * 1024 {
            classes.removeLast(max(classes.count / 4, 1))
            payload["classes"] = classes
        }
        return payload
    }
}

/// External profiling is independent of a project's Run configuration.
/// Consent, PID selection and the file picker live outside the web document.
@MainActor final class ImpulseProfiler: NSObject {
    typealias Reply = (Any?, String?) -> Void
    private let worker = DispatchQueue(label: "dev.cradle.impulse.profiler", qos: .userInitiated)
    private var operation: ExternalProfile?
    private weak var sheet: NSWindow?
    private weak var submit: NSButton?

    func close() {
        operation?.cancel()
        operation = nil
        if let current = sheet { current.sheetParent?.endSheet(current, returnCode: .cancel) }
        sheet = nil
        submit = nil
    }

    private func complete(_ job: ExternalProfile, _ reply: @escaping Reply, _ result: Result<Payload, Error>) {
        guard operation === job, !job.cancelled else { reply(NSNull(), nil); return }
        operation = nil
        sheet = nil
        submit = nil
        switch result {
        case .success(let report): reply(report, nil)
        case .failure(let error): reply(nil, error.localizedDescription)
        }
    }

    private func run(_ job: ExternalProfile, _ reply: @escaping Reply, _ work: @escaping () throws -> Payload) {
        worker.async {
            let result = Result { try work() }
            DispatchQueue.main.async { self.complete(job, reply, result) }
        }
    }

    private func openRecording(_ job: ExternalProfile, window: NSWindow, reply: @escaping Reply) {
        let panel = NSOpenPanel()
        panel.title = "Open a Java Flight Recording"
        panel.message = "Choose a local .jfr file up to 96 MiB and one hour. Impulse reads a private copy using your JDK."
        panel.prompt = "Read recording"
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.resolvesAliases = false
        if let type = UTType(filenameExtension: "jfr") { panel.allowedContentTypes = [type] }
        sheet = panel
        panel.beginSheetModal(for: window) { response in
            guard self.operation === job else { reply(NSNull(), nil); return }
            self.sheet = nil
            guard response == .OK, let file = panel.url else {
                self.operation = nil
                reply(NSNull(), nil)
                return
            }
            self.run(job, reply) { try job.openRecording(file) }
        }
    }

    @objc private func selected(_ popup: NSPopUpButton) {
        submit?.isEnabled = popup.indexOfSelectedItem > 0
    }

    private func choose(_ job: ExternalProfile, candidates: [ProfileTarget], seconds: Int,
                        window: NSWindow, reply: @escaping Reply) {
        guard operation === job, !job.cancelled else { reply(NSNull(), nil); return }
        guard !candidates.isEmpty else {
            complete(job, reply, .failure(IDEError("No local Java processes found for your user. Start a JVM and try again.")))
            return
        }
        let heap = seconds == 0
        let alert = NSAlert()
        alert.alertStyle = heap ? .warning : .informational
        alert.messageText = heap ? "Inspect a running JVM’s heap?" : "Record a running JVM for \(seconds) seconds?"
        alert.informativeText = heap
            ? "Counting all objects can pause the selected application. The report includes unreachable objects, class names, counts and shallow bytes. Object contents stay in the JVM."
            : "Flight Recorder adds overhead to the selected application. Impulse reads execution, allocation, thread and memory events, then deletes its temporary file. The application keeps running."
        let menu = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 380, height: 28), pullsDown: false)
        menu.addItem(withTitle: "Choose a local Java process…")
        for target in candidates { menu.addItem(withTitle: "\(target.pid)    \(target.name)") }
        menu.target = self
        menu.action = #selector(selected(_:))
        menu.setAccessibilityLabel("Java process")
        alert.accessoryView = menu
        let confirm = alert.addButton(withTitle: heap ? "Count objects" : "Record")
        confirm.isEnabled = false
        submit = confirm
        alert.addButton(withTitle: "Cancel")
        sheet = alert.window
        alert.beginSheetModal(for: window) { response in
            guard self.operation === job else { reply(NSNull(), nil); return }
            self.sheet = nil
            self.submit = nil
            let index = menu.indexOfSelectedItem - 1
            guard response == .alertFirstButtonReturn, candidates.indices.contains(index) else {
                self.operation = nil
                reply(NSNull(), nil)
                return
            }
            let target = candidates[index]
            self.run(job, reply) {
                if heap { return try job.histogram(target) }
                return try job.attach(target, seconds: seconds)
            }
        }
    }

    func handle(_ args: Payload, window: NSWindow?, testing: Bool, reply: @escaping Reply) {
        guard let action = args["action"] as? String, ["open", "attach", "histogram", "cancel"].contains(action),
              let session = args["session"] as? String, !session.isEmpty, session.utf8.count <= 128,
              Set(args.keys).isSubset(of: action == "attach" ? ["action", "session", "seconds"] : ["action", "session"]) else {
            reply(nil, "Use the Profiler's local process or recording picker."); return
        }
        if action == "cancel" {
            if operation?.session == session { close() }
            reply(true, nil)
            return
        }
        guard !testing, let window, window.attachedSheet == nil else {
            reply(nil, "The profiler needs an available Impulse window for your selection."); return
        }
        guard operation == nil else { reply(nil, "Another profiler operation is already running."); return }
        let seconds = (args["seconds"] as? Int) ?? 0
        guard action != "attach" || [3, 10, 30, 60].contains(seconds) else {
            reply(nil, "Choose a 3, 10, 30 or 60 second recording."); return
        }
        let job = ExternalProfile(session: session)
        operation = job
        if action == "open" {
            openRecording(job, window: window, reply: reply)
            return
        }
        worker.async {
            do {
                let candidates = try job.discover()
                DispatchQueue.main.async {
                    self.choose(job, candidates: candidates, seconds: seconds, window: window, reply: reply)
                }
            } catch {
                DispatchQueue.main.async { self.complete(job, reply, .failure(error)) }
            }
        }
    }
}
