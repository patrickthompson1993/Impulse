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
    <configuration version="2.0" label="Impulse" description="CPU, memory, thread waits and slow I/O" provider="Impulse">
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
      <event name="jdk.FileRead">
        <setting name="enabled">true</setting>
        <setting name="stackTrace">true</setting>
        <setting name="threshold">1 ms</setting>
      </event>
      <event name="jdk.FileWrite">
        <setting name="enabled">true</setting>
        <setting name="stackTrace">true</setting>
        <setting name="threshold">1 ms</setting>
      </event>
      <event name="jdk.SocketRead">
        <setting name="enabled">true</setting>
        <setting name="stackTrace">true</setting>
        <setting name="threshold">1 ms</setting>
      </event>
      <event name="jdk.SocketWrite">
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
        try execute(tool(name), name: name, args: args, folder: folder, timeout: timeout, limit: limit,
                    environment: tools.environment, interruptible: interruptible)
    }

    private func execute(_ executable: URL, name: String, args: [String], folder: URL, timeout: Int,
                         limit: Int, environment: [String: String], interruptible: Bool = true) throws -> (Int32, Data) {
        if interruptible { try check() }
        let process = Process()
        process.executableURL = executable
        process.arguments = args
        process.currentDirectoryURL = folder
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        let pipe = Pipe()
        process.standardOutput = pipe
        let reader = pipe.fileHandleForReading
        defer { try? reader.close() }
        do { try process.run() }
        catch { throw IDEError("The \(name) tool couldn’t start. Check the installation and toolchain.") }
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
                if data.count + block.count > limit { throw IDEError("The \(name) tool output is too large to display safely.") }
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

    private func privateCopy(_ file: URL, ext: String, megabytes: Int,
                             analyze: (URL, URL) throws -> Payload) throws -> Payload {
        try check()
        let sizeLimit = megabytes * 1024 * 1024
        guard file.isFileURL, file.pathExtension.lowercased() == ext else { throw IDEError("Choose a .\(ext) file.") }
        let fd = Darwin.open(file.path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW)
        guard fd >= 0 else { throw IDEError("The chosen file isn’t readable. Select a local file.") }
        let source = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? source.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size > 0, info.st_size <= sizeLimit else {
            throw IDEError("Choose a local .\(ext) file up to \(megabytes) MiB.")
        }
        return try scratch { folder in
            let recording = folder.appendingPathComponent("import." + ext)
            let output = Darwin.open(recording.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
            guard output >= 0 else { throw IDEError("Couldn’t prepare a private copy of this file.") }
            let writer = FileHandle(fileDescriptor: output, closeOnDealloc: true)
            defer { try? writer.close() }
            var copied: Int64 = 0
            while let data = try source.read(upToCount: 128 * 1024), !data.isEmpty {
                try check()
                copied += Int64(data.count)
                guard copied <= info.st_size else { throw IDEError("Wait for the file to finish writing, then try again.") }
                try writer.write(contentsOf: data)
            }
            var after = stat()
            guard copied == info.st_size, fstat(fd, &after) == 0, after.st_size == info.st_size,
                  after.st_mtimespec.tv_sec == info.st_mtimespec.tv_sec,
                  after.st_mtimespec.tv_nsec == info.st_mtimespec.tv_nsec else {
                throw IDEError("The file changed during import. Wait for it to finish writing.")
            }
            try writer.close()
            return try analyze(recording, folder)
        }
    }

    func openRecording(_ file: URL) throws -> Payload {
        try privateCopy(file, ext: "jfr", megabytes: 96) { recording, folder in
            try analyze(recording, folder: folder, entry: "Imported JFR", seconds: 0)
        }
    }

    func openHeap(_ file: URL) throws -> Payload {
        guard let heap = analyzer?.deletingLastPathComponent().appendingPathComponent("ImpulseHeap.java"),
              fm.fileExists(atPath: heap.path) else { throw IDEError("This build is missing the heap dump reader.") }
        return try privateCopy(file, ext: "hprof", megabytes: 256) { recording, folder in
            let json = folder.appendingPathComponent("heap.json")
            let args = ["-Xmx640m", "-cp", folder.path, heap.path, recording.path, json.path]
            let (code, _) = try run("java", args, folder: folder, timeout: 60)
            if code == 3 {
                throw IDEError("This heap exceeds the analysis budget. Try a smaller dump with up to 1.5 million objects and 8 million references.")
            }
            var file = stat()
            guard code == 0, lstat(json.path, &file) == 0, file.st_mode & S_IFMT == S_IFREG, file.st_nlink == 1,
                  file.st_size <= 4 * 1024 * 1024, let data = try? Data(contentsOf: json),
                  let report = try? JSONSerialization.jsonObject(with: data) as? Payload,
                  report["format"] as? String == "impulse.hprof.1" else {
                throw IDEError("Couldn’t read this heap dump. Use JDK 21 or newer and a complete, uncompressed HPROF 1.0.1 or 1.0.2 file.")
            }
            return report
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

/// The only caller-controlled data is an in-memory checked project snapshot,
/// a scalar export name and typed values. There is no compiler, path, option
/// or command parameter in the bridge protocol.
struct NativeProfileRequest {
    let entry: String
    let files: [String: String]
    let arguments: [NSNumber]

    private static func identifier(_ part: String, project: Bool = false) -> Bool {
        func letter(_ b: UInt8) -> Bool { (65...90).contains(b) || (97...122).contains(b) }
        guard !part.isEmpty, part.utf8.count <= (project ? 48 : 160),
              let first = part.utf8.first, letter(first) || !project && first == 95 else { return false }
        return part.utf8.allSatisfy { letter($0) || (48...57).contains($0) || $0 == 95 }
    }

    static func cName(_ name: String, exported: Bool) -> String? {
        let parts = name.components(separatedBy: ".")
        guard let last = parts.last, identifier(last) else { return nil }
        let prefix = exported ? "cradle_" : "cr_private_"
        if parts.count == 1 { return prefix + last }
        guard parts.count == 2, identifier(parts[0], project: true) else { return nil }
        return prefix + "q\(parts[0].utf8.count)_\(parts[0])_\(last)"
    }

    init(_ args: Payload) throws {
        guard let name = args["entry"] as? String, name.utf8.count <= 209,
              Self.cName(name, exported: true) != nil,
              let sources = args["files"] as? [String: String], (1...64).contains(sources.count),
              sources.count == 1 && sources[""] != nil || sources.keys.allSatisfy({ Self.identifier($0, project: true) }),
              sources.values.reduce(0, { $0 + $1.utf8.count }) <= 1_048_576 else {
            throw IDEError("Choose a scalar export from a checked workspace up to 1 MiB.")
        }
        guard let numbers = args["arguments"] as? [NSNumber], numbers.count <= 64,
              numbers.allSatisfy({ $0.doubleValue.isFinite }) else {
            throw IDEError("Native profiling accepts up to 64 finite numbers or booleans.")
        }
        files = sources
        entry = name
        arguments = numbers
    }

    fileprivate func writeSources(_ folder: URL) throws -> String {
        var manifest: [String: String] = [:]
        for (index, file) in files.sorted(by: { $0.key < $1.key }).enumerated() {
            let path = "unit\(index).cradle"
            try Data(file.value.utf8).write(to: folder.appendingPathComponent(path))
            manifest[file.key] = path
        }
        if let single = manifest[""] { return single }
        try JSONSerialization.data(withJSONObject: ["projects": manifest])
            .write(to: folder.appendingPathComponent("cradle.json"))
        return "cradle.json"
    }

    fileprivate func writeAdapter(_ folder: URL, definitions: [Payload], source: String) throws {
        let scalar = ["bool": "bool", "f64": "double"]
        guard let def = definitions.first(where: { $0["name"] as? String == entry }),
              let kind = def["kind"] as? String, ["pub", "tool"].contains(kind),
              let params = def["inputs"] as? [[String]], params.count == arguments.count,
              let type = def["type"] as? String, let result = scalar[type],
              let effects = def["effects"] as? [String],
              effects.allSatisfy({ $0 == "simulation" || $0.hasPrefix("host math ") }),
              def["parallel"] as? Bool != true,
              let symbol = Self.cName(entry, exported: true) else {
            throw IDEError("Use an exported numeric or boolean function with matching inputs and no shared state or parallel effects.")
        }
        var types: [String] = []
        for (index, param) in params.enumerated() {
            guard param.count == 2, let c = scalar[param[1]],
                  (CFGetTypeID(arguments[index]) == CFBooleanGetTypeID()) == (c == "bool") else {
                throw IDEError("Native argument \(index + 1) must match its declared numeric or boolean type.")
            }
            types.append(c)
        }
        let signature = types.isEmpty ? "void" : types.enumerated().map { "\($0.element) a\($0.offset)" }.joined(separator: ", ")
        let declaration = "\(result) \(symbol)(\(signature));"
        guard source.split(separator: "\n").contains(Substring(declaration)) else {
            throw IDEError("The compiler could not confirm this function’s native calling convention.")
        }
        // Interpolations are limited to compiler-verified ASCII identifiers,
        // fixed C types and indices generated above. Inputs stay in a separate
        // binary file, never on the command line or in the recording.
        let values = types.indices.map { "p[\($0)]" }.joined(separator: ", ")
        let adapter = """
        enum { arity = \(types.count) };
        extern \(declaration)
        static inline double invoke(const double* p) { return \(symbol)(\(values)); }
        """
        try Data(adapter.utf8).write(to: folder.appendingPathComponent("profile-entry.h"))
        let bytes = arguments.map(\.doubleValue).withUnsafeBytes { Data($0) }
        try bytes.write(to: folder.appendingPathComponent("inputs.bin"))
    }
}

/// Match only compiler-issued symbols. A missing or optimized-away line
/// becomes a declaration-level sample. Unknown PCs remain in the denominator.
private struct NativeProfileMap {
    private var names: [String: String] = [:]
    private var lines: [Int: (String, Int)] = [:]

    init(definitions: [Payload], source: String) {
        for def in definitions {
            guard let name = def["name"] as? String, let kind = def["kind"] as? String,
                  let symbol = NativeProfileRequest.cName(name, exported: kind == "tool" || kind == "pub") else { continue }
            names[symbol] = name
        }
        var owner: String?
        for (offset, line) in source.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
            if line == "}" { owner = nil; continue }
            if !line.hasPrefix(" "), line.hasSuffix(") {"), let left = line.firstIndex(of: "("),
               let last = line[..<left].split(separator: " ").last {
                owner = names[String(last)]
                continue
            }
            guard let owner, line.hasPrefix(" ") else { continue }
            let words = line.split(separator: " ", maxSplits: 3)
            guard words.count == 4, words[0] == "double" || words[0] == "bool", words[1].first == "r",
                  let slot = Int(words[1].dropFirst()), slot >= 0, words[2] == "=" else { continue }
            lines[offset + 1] = (owner, slot)
        }
    }

    private struct Site: Hashable {
        var path: [String] = []
        var slots: [Int] = []
    }

    func aggregate(stacks: [[UInt64]], ticks: [Int], addresses: [UInt64], symbols: String) -> Payload {
        var locations: [UInt64: Site] = [:]
        var harness = Set<UInt64>()
        let groups = symbols.components(separatedBy: "|\n")
        // atos -i prints innermost frames first. Only accept complete,
        // delimiter-separated groups to avoid shifting attribution on error.
        if groups.count == addresses.count + 1, groups.last == "" {
            for (index, address) in addresses.enumerated() {
                var site = Site()
                for line in groups[index].split(separator: "\n").reversed() {
                    guard let first = line.split(separator: " ", maxSplits: 1).first else { continue }
                    if ["main", "run", "measure", "sample", "invoke", "now", "cpu", "tick"].contains(String(first)) {
                        harness.insert(address)
                    }
                    guard let name = names[String(first)] else { continue }
                    var slot = -1
                    if let start = line.range(of: "(methods.c:"), line.last == ")",
                       let number = Int(line[start.upperBound...].dropLast()), let source = lines[number],
                       source.0 == name { slot = source.1 }
                    site.path.append(name)
                    site.slots.append(slot)
                }
                if !site.path.isEmpty { locations[address] = site }
            }
        }
        var points: [Site: [Int]] = [:]
        // A point stores only its relative time and its work-table row.
        // Negative rows distinguish the runner, libraries and unresolved PCs.
        var rows = [Int](repeating: -2, count: stacks.count)
        var runner = 0, unknown = 0, system = 0
        var stacked = 0, inlined = 0, partial = 0, frameBudget = 10_000
        // Each physical stack starts with the interrupted instruction. Never
        // connect callers across an unresolved gap. Retain the leaf even
        // when a bounded path must omit its callers.
        let groupsByStack = Dictionary(grouping: stacks.indices, by: { stacks[$0] })
        let ordered = groupsByStack.sorted {
            $0.value.count == $1.value.count ? $0.key.lexicographicallyPrecedes($1.key) : $0.value.count > $1.value.count
        }
        for (stack, ids) in ordered {
            let frequency = ids.count
            guard let leaf = stack.first, leaf != 0 else { system += frequency; continue }
            guard let first = locations[leaf] else {
                let known = harness.contains(leaf)
                if known { runner += frequency } else { unknown += frequency }
                for id in ids { rows[id] = known ? -1 : -3 }
                continue
            }
            var chain = [first]
            var complete = false
            for address in stack.dropFirst() {
                guard let caller = locations[address] else {
                    complete = harness.contains(address)
                    break
                }
                chain.append(caller)
            }
            var site = Site()
            for frame in chain.reversed() {
                site.path.append(contentsOf: frame.path)
                site.slots.append(contentsOf: frame.slots)
            }
            if site.path.count > 128 || site.path.count > frameBudget && points[site] == nil {
                site.path = Array(site.path.suffix(1))
                site.slots = Array(site.slots.suffix(1))
                complete = false
            } else {
                if chain.count > 1 { stacked += frequency }
                if chain.contains(where: { $0.path.count > 1 }) { inlined += frequency }
                if points[site] == nil { frameBudget -= site.path.count }
            }
            points[site, default: []].append(contentsOf: ids)
            if !complete { partial += frequency }
        }
        let work: [Payload] = points.sorted {
            if $0.value.count != $1.value.count { return $0.value.count > $1.value.count }
            if $0.key.path != $1.key.path { return $0.key.path.lexicographicallyPrecedes($1.key.path) }
            return $0.key.slots.lexicographicallyPrecedes($1.key.slots)
        }.enumerated().map { row, point in
            for id in point.value { rows[id] = row }
            return ["path": point.key.path, "slots": point.key.slots, "count": point.value.count]
        }
        let marks = ticks.indices.map { [ticks[$0], rows[$0]] }
        return ["samples": stacks.count, "systemSamples": system, "runnerSamples": runner,
                "unknownSamples": unknown, "stackSamples": stacked, "inlineSamples": inlined,
                "partialStacks": partial, "work": work, "sampleMarks": marks]
    }
}

extension ExternalProfile {
    func recordNative(_ request: NativeProfileRequest, compiler: URL) throws -> Payload {
        try check()
        let clang = URL(fileURLWithPath: "/usr/bin/clang")
        let atos = URL(fileURLWithPath: "/usr/bin/atos")
        guard let harness = analyzer?.deletingLastPathComponent().appendingPathComponent("ImpulseNative.c"),
              let info = try? harness.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]),
              info.isRegularFile == true, info.isSymbolicLink != true, fm.isExecutableFile(atPath: compiler.path) else {
            throw IDEError("This build needs the bundled Cradle compiler and native profiler.")
        }
        return try scratch { folder in
            let sourceFile = try request.writeSources(folder)
            try fm.copyItem(at: harness, to: folder.appendingPathComponent("ImpulseNative.c"))
            let environment = ["HOME": folder.path, "TMPDIR": folder.path + "/", "PATH": "/usr/bin:/bin", "LC_ALL": "C"]
            func url(_ name: String) -> URL { folder.appendingPathComponent(name) }
            @discardableResult func invoke(_ tool: URL, _ stage: String, _ args: [String],
                                           timeout: Int = 30, limit: Int = 128 * 1024) throws -> Data {
                let (code, output) = try execute(tool, name: stage, args: args, folder: folder,
                                                 timeout: timeout, limit: limit, environment: environment)
                guard code == 0 else {
                    if tool == url("benchmark") && code == 3 {
                        throw IDEError("The native function returned a non-finite value. Check its inputs before profiling.")
                    }
                    if tool == url("trial") && code == 4 {
                        throw IDEError("The native and diagnostic results differ. No samples were attributed.")
                    }
                    if tool == compiler && stage == "Cradle check" {
                        throw IDEError("The bundled compiler could not check this snapshot. Fix any errors and try again.")
                    }
                    if stage == "Cradle C export" {
                        throw IDEError("This workspace cannot emit a native scalar library. Try the compiler worker for structured data.")
                    }
                    throw IDEError("\(stage) failed. Check the Apple Command Line Tools and the current Cradle program.")
                }
                return output
            }
            func json(_ data: Data) throws -> Payload {
                guard let object = (try? JSONSerialization.jsonObject(with: data)) as? Payload else {
                    throw IDEError("The native profiler returned an incomplete result.")
                }
                return object
            }
            let map = try json(invoke(compiler, "Cradle check", ["map", sourceFile, "--json"], limit: 16 * 1024 * 1024))
            guard let definitions = map["definitions"] as? [Payload], let revision = map["revision"] as? String else {
                throw IDEError("This compiler cannot provide a checked source map.")
            }
            let common = ["build", sourceFile, "--lanes", "1", "--json"]
            let generated = try json(invoke(compiler, "Cradle C export", common + ["--emit", "c", "-o", "methods.c"]))
            guard generated["revision"] as? String == revision,
                  let size = try url("methods.c").resourceValues(forKeys: [.fileSizeKey]).fileSize,
                  size <= 32 * 1024 * 1024 else {
                throw IDEError("The native source is too large or differs from the checked snapshot.")
            }
            let source = try String(contentsOf: url("methods.c"), encoding: .utf8)
            try request.writeAdapter(folder, definitions: definitions, source: source)
            let flags = ["-std=c11", "-O3", "-ffp-contract=off"]
            try invoke(clang, "Clang profiling harness", flags + ["-c", "ImpulseNative.c", "-o", "meter.o"])
            let begin = DispatchTime.now().uptimeNanoseconds
            let release = try json(invoke(compiler, "Cradle object build",
                                          common + ["--emit", "object", "--cc", clang.path, "-o", "release.o"]))
            guard release["revision"] as? String == revision else {
                throw IDEError("The native binary does not match the checked snapshot.")
            }
            try invoke(clang, "Clang release link", ["meter.o", "release.o", "-o", "benchmark"])
            let compileMs = Double(DispatchTime.now().uptimeNanoseconds - begin) / 1e6
            let result = try json(invoke(url("benchmark"), "Native measurement", [], timeout: 15))
            guard let iterations = result["iterations"] as? Int, (1...8_388_608).contains(iterations),
                  let rss = result["peakRSS"] as? Int, rss >= 0,
                  let bytes = try url("benchmark").resourceValues(forKeys: [.fileSizeKey]).fileSize,
                  let batches = result["batches"] as? [[UInt64]], (1...160).contains(batches.count),
                  batches.allSatisfy({ $0.count == 2 && $0[0] > 0 }) else {
                throw IDEError("The native run did not produce a complete timing series.")
            }
            // Rerun only for sampling. This keeps debug info and signal
            // overhead out of the measured release executable entirely.
            let diagnostic = flags + ["-fno-omit-frame-pointer", "-mno-omit-leaf-frame-pointer", "-g"]
            try invoke(clang, "Clang diagnostic harness", diagnostic + ["-DIMPULSE_RECORD", "-c", "ImpulseNative.c", "-o", "trace.o"])
            try invoke(clang, "Clang symbols", diagnostic + ["-fno-math-errno", "-fno-trapping-math", "-fPIC",
                                                             "-c", "methods.c", "-o", "methods.o"])
            try invoke(clang, "Clang diagnostic link", ["trace.o", "methods.o", "-o", "trial"])
            let sampled = try json(invoke(url("trial"), "Native sampling", ["sample"], timeout: 15, limit: 2 * 1024 * 1024))
            guard let stacks = sampled["stacks"] as? [[UInt64]], stacks.count <= 2048,
                  let ticks = sampled["ticks"] as? [Int], ticks.count == stacks.count,
                  let span = sampled["span"] as? Int, (1...15_000_000_000).contains(span),
                  ticks.allSatisfy({ (0...span).contains($0) }), zip(ticks, ticks.dropFirst()).allSatisfy({ $0 <= $1 }),
                  stacks.allSatisfy({ (1...32).contains($0.count) }) else {
                throw IDEError("The native profiler returned an invalid sample series.")
            }
            var symbols = ""
            // Resolve every interrupted instruction first, then its callers.
            var unique = Set(stacks.compactMap(\.first)).subtracting([0])
            for stack in stacks where unique.count < 8192 {
                for address in stack where address != 0 && unique.count < 8192 { unique.insert(address) }
            }
            let addresses = unique.sorted()
            if !addresses.isEmpty {
                let file = addresses.map { "0x" + String($0, radix: 16) + "\n" }.joined()
                try Data(file.utf8).write(to: url("offsets"))
                let output = try invoke(atos, "Apple symbol lookup",
                                        ["-o", "trial", "-i", "-d", "|", "--offset", "-f", "offsets"], limit: 8 * 1024 * 1024)
                symbols = String(decoding: output, as: UTF8.self)
            }
            try check()
            var report = NativeProfileMap(definitions: definitions, source: source)
                .aggregate(stacks: stacks, ticks: ticks, addresses: addresses, symbols: symbols)
            report["sampleSpanNs"] = span
            let denominator = Double(iterations) * 1e6
            report["format"] = "impulse.cradle.1"
            report["route"] = "native"
            report["entry"] = request.entry
            report["revision"] = revision
            report["series"] = batches.map { Double($0[0]) / denominator }
            report["cpuSeries"] = batches.map { Double($0[1]) / denominator }
            report["compileMs"] = compileMs
            report["iterations"] = iterations
            report["peakRSS"] = rss
            report["moduleBytes"] = bytes
            guard try JSONSerialization.data(withJSONObject: report).count <= 2 * 1024 * 1024 else {
                throw IDEError("This recording has too many distinct native sites. Profile a smaller export.")
            }
            return report
        }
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

    private func openRecording(_ job: ExternalProfile, heap: Bool, window: NSWindow, reply: @escaping Reply) {
        let panel = NSOpenPanel()
        panel.title = heap ? "Analyze a Java heap dump" : "Open a Java Flight Recording"
        panel.message = heap
            ? "Choose a local, uncompressed .hprof file up to 256 MiB. Heap dumps may contain secrets. Impulse analyzes a private copy with your JDK and keeps only class names, graph links and measurements in its report."
            : "Choose a local .jfr file up to 96 MiB and one hour. Impulse reads a private copy using your JDK."
        panel.prompt = heap ? "Analyze heap" : "Read recording"
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.resolvesAliases = false
        if let type = UTType(filenameExtension: heap ? "hprof" : "jfr") { panel.allowedContentTypes = [type] }
        sheet = panel
        panel.beginSheetModal(for: window) { response in
            guard self.operation === job else { reply(NSNull(), nil); return }
            self.sheet = nil
            guard response == .OK, let file = panel.url else {
                self.operation = nil
                reply(NSNull(), nil)
                return
            }
            self.run(job, reply) { try heap ? job.openHeap(file) : job.openRecording(file) }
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
            : "Recording adds overhead. File and socket events may include paths and addresses in raw JFR data, including concurrent recordings. Impulse excludes those fields from its report and deletes its temporary file. The application keeps running."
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

    private func native(_ job: ExternalProfile, request: NativeProfileRequest, window: NSWindow, reply: @escaping Reply) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Build and profile \(request.entry) locally?"
        let count = request.files.count
        alert.informativeText = "The bundled Cradle compiler and Apple Clang will build a temporary copy of \(count) source file\(count == 1 ? "" : "s"), including unsaved edits. Two executables run with your account’s permissions. Run only trusted code."
        alert.addButton(withTitle: "Build and profile")
        alert.addButton(withTitle: "Cancel")
        sheet = alert.window
        alert.beginSheetModal(for: window) { response in
            guard self.operation === job else { reply(NSNull(), nil); return }
            self.sheet = nil
            guard response == .alertFirstButtonReturn else {
                self.operation = nil
                reply(NSNull(), nil)
                return
            }
            let compiler = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/cradle")
            self.run(job, reply) { try job.recordNative(request, compiler: compiler) }
        }
    }

    func handle(_ args: Payload, window: NSWindow?, testing: Bool, reply: @escaping Reply) {
        let action = args["action"] as? String ?? ""
        let keys: Set<String> = action == "native" ? ["action", "session", "entry", "files", "arguments"]
            : action == "attach" ? ["action", "session", "seconds"] : ["action", "session"]
        guard ["open", "heap", "attach", "histogram", "native", "cancel"].contains(action),
              let session = args["session"] as? String, !session.isEmpty, session.utf8.count <= 128,
              Set(args.keys).isSubset(of: keys) else {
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
        if action == "native" {
            do { native(job, request: try NativeProfileRequest(args), window: window, reply: reply) }
            catch { complete(job, reply, .failure(error)) }
            return
        }
        if action == "open" || action == "heap" {
            openRecording(job, heap: action == "heap", window: window, reply: reply)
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
