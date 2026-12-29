// SPDX-License-Identifier: Apache-2.0
import Darwin
import Foundation
import CryptoKit

/// Tool lookup never invokes a wrapper, Java launcher or build script.
struct JVMTools {
    private let paths: [String:String]
    private let env: [String:String]
    var available: [String:String] { paths }

    init(environment: [String:String] = ProcessInfo.processInfo.environment) {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path
        let local = home + "/Library/Application Support/Impulse/Toolchains"
        let bins = (environment["PATH"] ?? "").split(separator: ":").map(String.init).filter { $0.hasPrefix("/") }
        var roots = [environment["JAVA_HOME"], local + "/jdk-21/Contents/Home",
                     local + "/jdk/Contents/Home", home + "/.sdkman/candidates/java/current",
                     "/opt/homebrew/opt/openjdk", "/usr/local/opt/openjdk"].compactMap { $0 }
        for folder in [home + "/Library/Java/JavaVirtualMachines", "/Library/Java/JavaVirtualMachines"] {
            roots += ((try? fm.contentsOfDirectory(atPath: folder)) ?? []).sorted {
                $0.localizedStandardCompare($1) == .orderedDescending
            }.map { folder + "/" + $0 + "/Contents/Home" }
        }
        func find(_ name: String, _ locations: [String]) -> String? {
            for folder in locations where folder.hasPrefix("/") {
                let path = folder + "/" + name
                if fm.isExecutableFile(atPath: path) && path != "/usr/bin/java" && path != "/usr/bin/javac" {
                    return path
                }
            }
            return nil
        }
        let javaBins = roots.map { $0 + "/bin" } + bins
        let gradles = ((try? fm.contentsOfDirectory(atPath: local)) ?? []).filter { $0.hasPrefix("gradle-") }
            .sorted { $0.localizedStandardCompare($1) == .orderedDescending }
        let common = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        var found = [String:String]()
        if let javac = find("javac", javaBins) {
            let bin = URL(fileURLWithPath: javac).resolvingSymlinksInPath().deletingLastPathComponent()
            found["javac"] = javac
            found["java"] = find("java", [bin.path])
        }
        let kotlinDirs = [environment["KOTLIN_HOME"], local + "/kotlinc", home + "/.sdkman/candidates/kotlin/current"]
            .compactMap { $0 }.map { $0 + "/bin" }
        let gradleDirs = [environment["GRADLE_HOME"], local + "/gradle", home + "/.sdkman/candidates/gradle/current"]
            .compactMap { $0 }.map { $0 + "/bin" } + gradles.map { local + "/" + $0 + "/bin" }
        let mavens = ((try? fm.contentsOfDirectory(atPath: local)) ?? []).filter { $0.hasPrefix("apache-maven-") }
            .sorted { $0.localizedStandardCompare($1) == .orderedDescending }
        let mavenDirs = [environment["MAVEN_HOME"], environment["M2_HOME"], local + "/maven",
                         home + "/.sdkman/candidates/maven/current"].compactMap { $0 }.map { $0 + "/bin" }
                         + mavens.map { local + "/" + $0 + "/bin" }
        found["kotlinc"] = find("kotlinc", kotlinDirs + bins + common)
        found["gradle"] = find("gradle", gradleDirs + bins + common)
        found["mvn"] = find("mvn", mavenDirs + bins + common)
        var clean = environment.filter { ["LANG","LC_ALL","HOME","TMPDIR","USER","LOGNAME","SHELL","GRADLE_USER_HOME",
                                          "ANDROID_HOME","ANDROID_SDK_ROOT","KONAN_DATA_DIR"].contains($0.key) }
        clean["PATH"] = (found.values.map { ($0 as NSString).deletingLastPathComponent } + common + bins).joined(separator: ":")
        if let java = found["java"] {
            clean["JAVA_HOME"] = URL(fileURLWithPath: java).deletingLastPathComponent().deletingLastPathComponent().path
        }
        clean["LANG"] = clean["LANG"] ?? "en_US.UTF-8"
        paths = found
        env = clean
    }
    func require(_ tool: String) throws -> String {
        guard let executable = paths[tool] else {
            throw IDEError("Impulse couldn’t find \(tool). Open JVM toolchains to check the installation.")
        }
        return executable
    }
    var environment: [String:String] { env }
    var kotlinRuntime: [String] {
        guard let tool = paths["kotlinc"] else { return [] }
        let lib = URL(fileURLWithPath: tool).resolvingSymlinksInPath()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("lib")
        return ["kotlin-stdlib", "kotlin-stdlib-jdk7", "kotlin-stdlib-jdk8", "kotlin-reflect", "kotlin-test"]
            .map { lib.appendingPathComponent($0 + ".jar").path }
            .filter { FileManager.default.fileExists(atPath: $0) }
    }
}

/// Successful syncs supply a private classpath for checked refactor previews.
/// A preview cannot name arbitrary compiler inputs or trigger Gradle scripts.
struct MavenSourceSet {
    let name, output, release: String
    let roots, classpath: [String]
}

final class JVMResolutions: @unchecked Sendable {
    struct Snapshot {
        let id, root, engine: String
        let paths: Set<String>
        let versions: [String:String]
        let classpath: String?
        let maven: [MavenSourceSet]
    }
    static let shared = JVMResolutions()
    static func version(_ text: String) -> String {
        Data(SHA256.hash(data: Data(text.utf8))).base64EncodedString()
    }
    private let lock = NSLock()
    private var snapshots: [Snapshot] = []
    func remember(_ snapshot: Snapshot) {
        lock.lock(); defer { lock.unlock() }
        snapshots.removeAll { $0.root == snapshot.root }
        snapshots.append(snapshot)
        if snapshots.count > 4 { snapshots.removeFirst() }
    }
    func lookup(_ id: String, root: String) -> Snapshot? {
        lock.lock(); defer { lock.unlock() }
        return snapshots.last(where: { $0.id == id && $0.root == root })
    }
}

/// One explicitly authorized project action. Every launch uses an argv vector.
/// Children run outside AppKit; switching workspaces cancels the active process.
// Request data is immutable. Only the run queue emits events. All control
// access to process, input and breakpoint state is synchronized by lock.
final class JVMJob: @unchecked Sendable {
    let id: String
    let root: String
    let action: String
    private let engine: String
    private let recording: JVMProfile?
    private let args: Payload
    private let probe: URL?
    private let tools: JVMTools
    private let lock = NSLock()
    private let writer = DispatchQueue(label: "dev.cradle.ide.jvm.input")
    private var stopped = false
    private var process: Process?
    private var input: FileHandle?
    private var debug = false
    private var points: String
    private var exceptionMode: String
    private let emit: (Payload) -> Void
    private var sent = 0
    private var outputBuffer = ""
    private var lastOutput = DispatchTime.now().uptimeNanoseconds
    private let fm = FileManager.default

    init(_ args: Payload, activeRoot: String, tools: JVMTools = JVMTools(),
         probe: URL? = Bundle.main.url(forResource: "ImpulseProbe", withExtension: "java"),
         notify: @escaping (Payload) -> Void) throws {
        id = try args.string("id")
        root = try args.string("root")
        action = try args.string("action")
        engine = try args.string("engine")
        recording = try JVMProfile.request(args, action: action, probe: probe)
        guard UUID(uuidString: id) != nil, root.isEmpty || root == activeRoot,
              ["run","check","test","debug","build","gradle","maven","tasks","sync","verify"].contains(action),
              ["gradle","maven","javac","kotlinc"].contains(engine),
              action != "maven" || engine == "maven", action != "gradle" || engine == "gradle" else {
            throw IDEError("This JVM request no longer matches the open project.")
        }
        if args["attachPort"] != nil {
            guard action == "debug", !root.isEmpty, let port = args["attachPort"] as? Int,
                  (1...65535).contains(port), args["springProfile"] == nil else {
                throw IDEError("Open the local source folder and choose a JDWP port from 1 to 65535.")
            }
        }
        if args["springProfile"] != nil {
            guard engine == "gradle", ["run","debug"].contains(action), let task = args["task"] as? String,
                  task == "bootRun" || task.hasSuffix(":bootRun"),
                  let profile = args["springProfile"] as? String,
                  profile.range(of:#"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\z"#,options:.regularExpression) != nil else {
                throw IDEError("Choose one Spring profile for a Gradle bootRun launch.")
            }
        }
        self.args = args
        self.tools = tools
        self.probe = probe
        self.emit = notify
        self.points = try Self.pointCommand(args)
        self.exceptionMode = try Self.exceptionSetting(args["exceptions"] ?? "uncaught")
    }

    private static func exceptionSetting(_ choice: Any?) throws -> String {
        guard let mode = choice as? String, ["off","caught","uncaught","all"].contains(mode) else {
            throw IDEError("Choose caught, uncaught, all or no exceptions.")
        }
        return mode
    }

    private static func encode(_ value: String) -> String { Data(value.utf8).base64EncodedString() }
    private static func pointCommand(_ info: Payload) throws -> String {
        var data = ["breakpoints2"]
        guard info["points"] == nil || info["points"] is [Payload] else { throw IDEError("Check the breakpoint list.") }
        let points = info["points"] as? [Payload] ?? []
        guard points.count <= 1000 else { throw IDEError("Use up to 1,000 JVM breakpoints.") }
        for point in points where point["enabled"] as? Bool != false {
            let path = try point.string("path")
            _ = try Workspace.parts(path)
            let condition = point["condition"] as? String ?? ""
            let log = point["logMessage"] as? String ?? ""
            let hits = point["hitCount"] as? Int ?? 0
            guard let line = point["line"] as? Int, (1...10000000).contains(line), condition.utf8.count < 2048,
                  log.utf8.count < 2048, (0...1000000000).contains(hits),
                  point["hitCount"] == nil || point["hitCount"] is Int,
                  point["condition"] == nil || point["condition"] is String,
                  point["logMessage"] == nil || point["logMessage"] is String else {
                throw IDEError("Check the breakpoint line, condition, log message and hit count.")
            }
            data += [encode(path), String(line), encode(condition), encode(log), String(hits)]
        }
        return data.joined(separator: "\t") + "\n"
    }
    private func write(_ text: String, to handle: FileHandle) {
        writer.async {
            try? handle.write(contentsOf: Data(text.utf8))
        }
    }
    func command(_ info: Payload) throws {
        let op = try info.string("command")
        if op == "stop" { cancel(); return }
        lock.lock()
        defer { lock.unlock() }
        if op == "exceptions", action == "debug", !stopped {
            exceptionMode = try Self.exceptionSetting(info["mode"])
            if debug, let input { write("exceptions\t" + exceptionMode + "\n", to: input) }
            return
        }
        if op == "breakpoints" {
            points = try Self.pointCommand(info)
            if debug, let input { write(points, to: input) }
            return
        }
        guard !stopped, let input else { throw IDEError("Wait for the JVM program to start.") }
        if op == "input" {
            guard args["attachPort"] == nil else { throw IDEError("An attached JVM keeps its own program input.") }
            let text = try info.string("text")
            guard text.utf8.count <= 65536 else { throw IDEError("Send up to 64 KB of input at a time.") }
            write(debug ? "input\t" + Self.encode(text) + "\n" : text, to: input)
        } else if debug && op == "thread" {
            guard let pause = info["pause"] as? Int, (1...2000000000).contains(pause),
                  let thread = info["thread"] as? Int, (0...127).contains(thread) else {
                throw IDEError("Choose a thread from the current debugger pause.")
            }
            write("thread\t\(pause)\t\(thread)\n", to: input)
        } else if debug && op == "evaluate" {
            guard let request = info["request"] as? Int, (1...2000000000).contains(request),
                  let pause = info["pause"] as? Int, (1...2000000000).contains(pause),
                  let frame = info["frame"] as? Int, (0...47).contains(frame),
                  let expressions = info["expressions"] as? [String], (1...32).contains(expressions.count),
                  expressions.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.utf8.count < 2048 }) else {
                throw IDEError("Choose a paused stack frame and up to 32 read-only expressions below 2 KB each.")
            }
            let data = [op, String(request), String(pause), String(frame)] + expressions.map(Self.encode)
            write(data.joined(separator: "\t") + "\n", to: input)
        } else if debug && op == "runToCursor" {
            let path = try info.string("path")
            _ = try Workspace.parts(path)
            guard path.utf8.count <= 4096, path.hasSuffix(".java") || path.hasSuffix(".kt"),
                  let line = info["line"] as? Int, (1...10000000).contains(line) else {
                throw IDEError("Choose a Java or Kotlin source line.")
            }
            write("runToCursor\t" + Self.encode(path) + "\t" + String(line) + "\n", to: input)
        } else if debug && ["pause","resume","stepOver","stepInto","stepOut"].contains(op) {
            write(op + "\n", to: input)
        } else { throw IDEError("This process cannot accept that debugger action.") }
    }
    func cancel() {
        lock.lock()
        stopped = true
        let running = process
        if debug, let input { write("stop\n", to: input) }
        lock.unlock()
        guard let running, running.isRunning else { return }
        if args["attachPort"] != nil {
            // Give the probe time to dispose the JDI session and resume the
            // target. An attached JVM belongs to its owner, never this job.
            DispatchQueue.global().asyncAfter(deadline: .now()+1.5) {
                if running.isRunning { running.terminate() }
            }
            return
        }
        let pid = running.processIdentifier
        let group = pid > 1 && getpgid(pid) == pid
        if group { kill(-pid, SIGTERM) } else { running.terminate() }
        DispatchQueue.global().asyncAfter(deadline: .now()+1) {
            if running.isRunning { kill(group ? -pid : pid, SIGKILL) }
        }
    }
    private var cancelled: Bool {
        lock.lock(); defer { lock.unlock() }
        return stopped
    }
    private func event(_ detail: Payload) {
        var packet = detail
        packet["id"] = id
        emit(packet)
    }
    private func flush() {
        if !outputBuffer.isEmpty {
            event(["event":"output", "text": outputBuffer])
            outputBuffer = ""
            lastOutput = DispatchTime.now().uptimeNanoseconds
        }
    }
    private func output(_ str: String) {
        guard sent <= 8 * 1024 * 1024 else { return }
        sent += str.utf8.count
        outputBuffer += str
        if sent > 8 * 1024 * 1024 { outputBuffer += "\nOutput limit reached. Further output suppressed.\n" }
        if outputBuffer.utf8.count >= 32768 || DispatchTime.now().uptimeNanoseconds - lastOutput > 24000000 { flush() }
    }
    private func debugLine(_ row: Data) {
        if let info = (try? JSONSerialization.jsonObject(with: row)) as? Payload {
            if let name = info["event"] as? String, ["attached","paused","cursorRunning","cursorRejected","evaluated"].contains(name) {
                flush(); event(info); return
            }
            if let text = info["text"] as? String { output(text); return }
        }
        output(String(decoding: row, as: UTF8.self) + "\n")
    }
    private func execute(_ command: String, _ argv: [String], _ cwd: URL,
                         interactive: Bool = false, debugger: Bool = false, sampling: Bool = false,
                         capture: ((String) -> Void)? = nil) throws -> Int32 {
        if cancelled { return 130 }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: command)
        p.arguments = argv
        p.environment = tools.environment
        if let profile = args["springProfile"] as? String { p.environment?["SPRING_PROFILES_ACTIVE"] = profile }
        p.currentDirectoryURL = cwd
        let pipe = Pipe()
        let stdin = interactive ? Pipe() : nil
        p.standardOutput = pipe
        p.standardError = pipe
        if let stdin {
            p.standardInput = stdin
            _ = fcntl(stdin.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        } else { p.standardInput = FileHandle.nullDevice }
        flush()
        try p.run()
        lock.lock()
        process = p
        input = stdin?.fileHandleForWriting
        debug = debugger
        if debugger, let input {
            // Encode exception mode in the first line so even main's first
            // statement observes it. Subsequent breakpoint changes preserve it.
            let initial = points.replacingOccurrences(of:"breakpoints2", with:"breakpoints2\t@" + exceptionMode, options:.anchored)
            write(initial, to: input)
        }
        let aborted = stopped
        lock.unlock()
        if aborted { cancel() }
        if sampling { recording?.watch(p) }
        if interactive { event(["event":"ready"]) }
        defer {
            if sampling { recording?.finish() }
            lock.lock()
            process = nil; input = nil; debug = false
            lock.unlock()
            try? stdin?.fileHandleForWriting.close()
            try? pipe.fileHandleForReading.close()
        }
        var pending = Data()
        let fd = pipe.fileHandleForReading.fileDescriptor
        var bytes = [UInt8](repeating: 0, count: 32768)
        while true {
            var check = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            let ready = Darwin.poll(&check, 1, 40)
            if ready < 0 && errno == EINTR { continue }
            if ready <= 0 {
                flush()
                if ready < 0 || !p.isRunning { break }
                continue
            }
            let count = Darwin.read(fd, &bytes, bytes.count)
            if count < 0 && errno == EINTR { continue }
            if count <= 0 { break }
            pending.append(contentsOf: bytes.prefix(count))
            if debugger {
                while let i = pending.firstIndex(of: 10) {
                    debugLine(pending.prefix(upTo: i))
                    pending.removeSubrange(...i)
                }
                if pending.count > 32 * 1024 * 1024 { cancel(); throw IDEError("Debug frame is too large.") }
            } else {
                // Hold a split UTF-8 sequence until the next read.
                var end = pending.count
                for (i, c) in pending.suffix(4).reversed().enumerated() where c & 0xc0 != 0x80 {
                    let length = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1
                    if i+1 < length { end -= i+1 }
                    break
                }
                (capture ?? output)(String(decoding: pending.prefix(end), as: UTF8.self))
                pending.removeFirst(end)
            }
        }
        if !pending.isEmpty { (capture ?? output)(String(decoding: pending, as: UTF8.self)) }
        flush()
        p.waitUntilExit()
        return cancelled ? 130 : p.terminationStatus
    }
    /// Called on a background queue once. No build artifacts are placed in the
    /// project by direct compilation. Gradle retains its own normal build tree.
    func run() {
        var result: Int32 = 1
        var message = ""
        do { result = try build() }
        catch { message = error.localizedDescription }
        flush()
        let detached = cancelled && args["attachPort"] != nil
        event(["event":"end","code":detached ? 0 : Int(cancelled ? 130 : result),
               "message":detached ? "Disconnected from local debugger." : cancelled ? "Stopped." : message])
    }
    private func build() throws -> Int32 {
        let base = fm.temporaryDirectory.appendingPathComponent("Impulse-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: base, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: base) }
        let cwd = root.isEmpty ? base.appendingPathComponent("source") : URL(fileURLWithPath: root, isDirectory: true)
        if let port = args["attachPort"] as? Int {
            guard let probe, fm.fileExists(atPath: probe.path) else { throw IDEError("The bundled debugger is missing.") }
            let java = try tools.require("java")
            output("Connecting to 127.0.0.1:\(port)…\n")
            return try execute(java, ["--add-modules","jdk.jdi",probe.path,"--attach",String(port)],
                               base, interactive: true, debugger: true)
        }
        guard let paths = args["paths"] as? [String], (1...50_000).contains(paths.count),
              Set(paths).count == paths.count else { throw IDEError("Choose a JVM source root with up to 50,000 files.") }
        if action == "verify" { return try verify(paths, base) }
        let partial = args["partialIndex"] as? Bool == true
        if partial {
            let builds = ["settings.gradle", "settings.gradle.kts", "build.gradle", "build.gradle.kts"]
            let maven = engine == "maven"
            guard !root.isEmpty, maven || engine == "gradle", paths.allSatisfy({
                let file = ($0 as NSString).lastPathComponent
                return maven ? file == "pom.xml" : builds.contains(file)
            }) else {
                throw IDEError("Use Gradle or Maven to build a saved workspace with a partial index.")
            }
            output("Partial index. \(maven ? "Maven" : "Gradle") will use the complete saved build.\n")
        }
        let files = args["files"] as? [String:String] ?? [:]
        if root.isEmpty {
            guard files.count == paths.count else { throw IDEError("Source files changed. Retry the build.") }
            try fm.createDirectory(at: cwd, withIntermediateDirectories: false)
        } else if !files.isEmpty { throw IDEError("Local builds must use the saved project.") }
        let workspace = try Workspace(selection: cwd)
        let versions = args["versions"] as? [String:String]
        var size = 0
        for path in paths {
            if cancelled { return 130 }
            _ = try Workspace.parts(path)
            guard ["java","kt","kts","gradle"].contains((path as NSString).pathExtension.lowercased()) ||
                  (path as NSString).lastPathComponent == "pom.xml" else {
                throw IDEError("Unexpected JVM file type.")
            }
            if root.isEmpty {
                guard let source = files[path], source.utf8.count <= Workspace.maxBytes else {
                    throw IDEError("Missing or oversized JVM source.")
                }
                size += source.utf8.count
                guard size <= 32 * 1024 * 1024 else { throw IDEError("Open a smaller JVM project.") }
                let url = cwd.appendingPathComponent(path)
                try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                try Data(source.utf8).write(to: url, options: [.withoutOverwriting])
            } else {
                let current = try workspace.read(path)
                if action == "sync" && !partial {
                    guard let version = versions?[path], version == (current["version"] as? String) else {
                        throw IDEError("Source changed on disk. Refresh \(path) and sync again.")
                    }
                }
            }
        }
        try workspace.checkRoot()
        let java = try tools.require("java")
        if engine == "gradle" { return try gradle(cwd, base, paths) }
        if engine == "maven" { return try maven(cwd, base, paths) }
        guard ["check","build","test","debug","run","sync"].contains(action) else { throw IDEError("Select the Gradle build system.") }
        let out = base.appendingPathComponent("classes")
        try fm.createDirectory(at: out, withIntermediateDirectories: false)
        let sources = paths.filter { p in
            (p.hasSuffix(".java") || p.hasSuffix(".kt")) &&
                (action == "test" || action == "sync" || p.range(of: #"(?i)(^|/)(tests?)/|Tests?\.(java|kt)$"#,options: .regularExpression) == nil)
        }.map { cwd.appendingPathComponent($0).path }
        guard !sources.isEmpty else { throw IDEError("Add a Java or Kotlin source file.") }
        let kotlin = sources.contains { $0.hasSuffix(".kt") }
        let javaSources = sources.filter { $0.hasSuffix(".java") }
        let classpath = ([out.path] + (kotlin ? tools.kotlinRuntime : [])).joined(separator: ":")
        if kotlin {
            let kotlinc = try tools.require("kotlinc")
            guard !tools.kotlinRuntime.isEmpty else { throw IDEError("Install Kotlin with its standard library alongside bin/kotlinc.") }
            output("Compiling Kotlin…\n")
            let list = try compilerSources(sources, cwd, base, "kotlin")
            let status = try execute(kotlinc, ["-java-parameters","-d",out.path] + list, cwd)
            if status != 0 { return status }
        }
        if action == "sync" { return try indexSources(cwd,base,paths,classpath) }
        if !javaSources.isEmpty {
            output("Compiling Java…\n")
            let list = try compilerSources(javaSources, cwd, base, "java")
            let status = try execute(tools.require("javac"), ["-g","-encoding","UTF-8","-proc:none","-cp",classpath,"-d",out.path] + list, cwd)
            if status != 0 { return status }
        }
        if action == "check" || action == "build" { output("Compiled \(sources.count) files.\n"); return 0 }
        if action == "test" {
            guard let tests = args["tests"] as? [String], (1...512).contains(tests.count), tests.allSatisfy(valid) else {
                throw IDEError("Choose a test main or use Gradle for JUnit.")
            }
            var result: Int32 = 0
            for name in tests {
                if cancelled { return 130 }
                output("Testing \(name)…\n")
                let code = try execute(java, ["-ea","-cp",classpath,name], cwd)
                if cancelled { return 130 }
                if code != 0 { result = code }
                event(["event":"test","name":name,"passed":code == 0,"message":code == 0 ? "" : "Exited \(code). See JVM output."])
            }
            return result
        }
        return try launch(java, classpath, cwd, entry:args.string("entry"))
    }
    /// Both compilers accept response files. Bound the argument vector even
    /// with deep package paths and large environments. Only previously
    /// validated relative names enter this file. "./" keeps names beginning
    /// with a dash or @ from ever being interpreted as switches or includes.
    private func compilerSources(_ sources: [String], _ cwd: URL, _ base: URL, _ name: String) throws -> [String] {
        if sources.reduce(0, { $0 + $1.utf8.count + 1 }) <= 64 * 1024 { return sources }
        let prefix = cwd.path + "/"
        let lines = try sources.map { path -> String in
            guard path.hasPrefix(prefix) else { throw IDEError("Source moved outside this project.") }
            let relative = String(path.dropFirst(prefix.count))
            _ = try Workspace.parts(relative)
            let escaped = relative.replacingOccurrences(of: "\"", with: "\\\"")
            return "\"./\(escaped)\""
        }
        let file = base.appendingPathComponent("\(name)-sources.args")
        try Data((lines.joined(separator: "\n") + "\n").utf8).write(to: file, options: .withoutOverwriting)
        return ["@" + file.path]
    }
    private func valid(_ name: String) -> Bool {
        name.utf8.count <= 512 && name.range(of: #"^[\p{L}_$][\p{L}\p{N}_$]*(\.[\p{L}_$][\p{L}\p{N}_$]*)*\z"#, options: .regularExpression) != nil
    }
    private func launch(_ java: String, _ classpath: String, _ cwd: URL, entry: String) throws -> Int32 {
        let argv = args["args"] as? [String] ?? []
        guard valid(entry), argv.count <= 512, argv.allSatisfy({ !$0.contains("\0") }),
              argv.reduce(0, { $0 + $1.utf8.count }) <= 65536 else { throw IDEError("Check the main class and program arguments.") }
        let parameters = [classpath,entry] + argv
        if let recording {
            output("Recording \(entry) with Flight Recorder for up to \(recording.seconds) s…\n")
            return try recording.capture(entry: entry, target: ["-ea","-cp"] + parameters, cwd: cwd,
                                         execute: { argv, folder, sampling in
                try self.execute(java, argv, folder, interactive: sampling, sampling: sampling)
            }, cancelled: { self.cancelled }, output: output, event: event)
        }
        if action == "debug" {
            guard let probe, fm.fileExists(atPath: probe.path) else { throw IDEError("The bundled debugger is missing.") }
            output("Debugging \(entry)…\n")
            return try execute(java, ["--add-modules","jdk.jdi",probe.path] + parameters, cwd, interactive: true, debugger: true)
        }
        output("Running \(entry)…\n")
        return try execute(java, ["-ea","-cp"] + parameters, cwd, interactive: true)
    }
    private func verify(_ paths: [String], _ base: URL) throws -> Int32 {
        guard let sync = JVMResolutions.shared.lookup(try args.string("baseId"), root:root),
              sync.paths == Set(paths), sync.engine == engine, args["partialIndex"] as? Bool != true,
              let edits = args["edits"] as? [String:String], !edits.isEmpty,
              edits.keys.allSatisfy({ sync.paths.contains($0) && ($0.hasSuffix(".java") || $0.hasSuffix(".kt")) }) else {
            throw IDEError("Sync this project again before checking the refactor.")
        }
        let files = args["files"] as? [String:String] ?? [:]
        guard root.isEmpty ? files.count == paths.count : files.isEmpty else {
            throw IDEError("The source set changed. Sync again before renaming.")
        }
        let workspace = root.isEmpty ? nil : try Workspace(selection: URL(fileURLWithPath:root))
        // The compiler must see the proposed file name (public Java types,
        // Kotlin facade names). This applies only inside the private copy.
        var moved = [String:String]()
        if args["rename"] != nil {
            guard let pair = args["rename"] as? [String:String], let from = pair["from"], let to = pair["to"],
                  pair.count == 2, edits[from] != nil, let name = try Workspace.parts(to).last,
                  try Workspace.parts(from).dropLast() == Workspace.parts(to).dropLast(),
                  name.range(of:"^[a-zA-Z_][a-zA-Z_0-9]*\\.(java|kt)$", options:.regularExpression) != nil,
                  from.hasSuffix(".java") == to.hasSuffix(".java"),
                  !paths.contains(where: { $0.caseInsensitiveCompare(to) == .orderedSame }) else {
                throw IDEError("Choose an unused type and file name in the same folder.")
            }
            moved[from] = to
        }
        let candidate = base.appendingPathComponent("candidate")
        let classes = base.appendingPathComponent("classes")
        try fm.createDirectory(at: candidate, withIntermediateDirectories:false)
        try fm.createDirectory(at: classes, withIntermediateDirectories:false)
        var size = 0, sources = [String]()
        func read(_ path: String) throws -> String {
            if let workspace {
                let current = try workspace.read(path)
                guard let expected = sync.versions[path], current["version"] as? String == expected else {
                    throw IDEError("Source changed on disk. Refresh \(path) and sync again.")
                }
                return try current.string("text")
            }
            guard let source = files[path], source.utf8.count <= Workspace.maxBytes,
                  JVMResolutions.version(source) == sync.versions[path] else {
                throw IDEError("Source changed in the editor. Sync this project again.")
            }
            return source
        }
        for path in paths {
            if cancelled { return 130 }
            _ = try Workspace.parts(path)
            let original = try read(path)
            if !path.hasSuffix(".java") && !path.hasSuffix(".kt") { continue }
            let source = edits[path] ?? original
            size += source.utf8.count
            guard size <= 32 * 1024 * 1024, source.utf8.count <= Workspace.maxBytes else {
                throw IDEError("Open a smaller JVM project to check this refactor.")
            }
            let destination = candidate.appendingPathComponent(moved[path] ?? path)
            try fm.createDirectory(at:destination.deletingLastPathComponent(), withIntermediateDirectories:true)
            try Data(source.utf8).write(to:destination, options:.withoutOverwriting)
            sources.append(destination.path)
        }
        // Include test sources. Compile only this private copy, with annotation
        // processing disabled. Do not run tests, wrappers or project tasks here.
        func compile(_ files: [String], _ destination: String, _ cp: String,
                     release: String = "", index: String = "") throws -> Int32 {
            guard cp.utf8.count <= 128 * 1024 else { throw IDEError("The verification classpath is too long.") }
            if files.contains(where: { $0.hasSuffix(".kt") }) {
                let list = try compilerSources(files, candidate, base, "kotlin"+index)
                let code = try execute(tools.require("kotlinc"), ["-java-parameters","-classpath",cp,"-d",destination]+list, candidate)
                if code != 0 || cancelled { return cancelled ? 130 : code }
            }
            let java = files.filter { $0.hasSuffix(".java") }
            if !java.isEmpty {
                let list = try compilerSources(java, candidate, base, "java"+index)
                var flags = ["-encoding","UTF-8","-proc:none","-cp",cp,"-d",destination]
                if !release.isEmpty { flags += ["--release",release] }
                let code = try execute(tools.require("javac"), flags + list, candidate)
                if code != 0 || cancelled { return cancelled ? 130 : code }
            }
            return 0
        }
        output("Checking the refactor in a temporary copy…\n")
        let cp: String
        if !sync.maven.isEmpty {
            // Build the reactor in dependency order. A downstream test can
            // depend on its app and main libraries; production cannot depend
            // on the old bytecode or a test-only dependency.
            let sets = sync.maven
            let groups = try mavenGroups(sets, paths.map { moved[$0] ?? $0 })
            var outputs = [String:String]()
            for (i,set) in sets.enumerated() {
                let dir = classes.appendingPathComponent("set-\(i)")
                try fm.createDirectory(at:dir,withIntermediateDirectories:false)
                outputs[set.output] = dir.path
            }
            for (i,set) in sets.enumerated() where !groups[i].isEmpty {
                guard let destination = outputs[set.output] else { throw IDEError("Missing Maven output.") }
                let entries = set.classpath.map { outputs[$0] ?? $0 }
                let paths = groups[i].map { candidate.appendingPathComponent($0).path }
                output("Checking \(set.name)…\n")
                let status = try compile(paths, destination, entries.joined(separator:":"), release:set.release, index:String(i))
                if status != 0 || cancelled { return cancelled ? 130 : status }
            }
            cp = (sync.classpath ?? "").components(separatedBy:":").map { outputs[$0] ?? $0 }.joined(separator:":")
        } else {
            let kotlin = sources.contains { $0.hasSuffix(".kt") }
            let dependencies = sync.classpath.map { [$0] } ?? (kotlin ? tools.kotlinRuntime : [])
            cp = ([classes.path] + dependencies).joined(separator:":")
            let status = try compile(sources, classes.path, cp)
            if status != 0 || cancelled { return cancelled ? 130 : status }
        }
        let code = try indexSources(candidate, base, paths.map { moved[$0] ?? $0 }, cp)
        if code == 0 && workspace != nil {
            for path in paths {
                if cancelled { return 130 }
                _ = try read(path)
            }
        }
        return code
    }
    private func indexSources(_ cwd: URL, _ base: URL, _ paths: [String], _ classpath: String,
                              maven: [MavenSourceSet] = []) throws -> Int32 {
        let mixed = paths.contains { $0.hasSuffix(".kt") } && paths.contains { $0.hasSuffix(".java") }
        for kotlin in [false, true] {
            if cancelled { return 130 }
            let files = paths.filter { $0.hasSuffix(kotlin ? ".kt" : ".java") }
            if files.isEmpty { continue }
            let inputs = kotlin ? paths.filter { $0.hasSuffix(".kt") || $0.hasSuffix(".java") } : files
            let result = try resolveMethods(cwd,base,files,inputs,classpath,kotlin,mixed)
            if result != 0 { return result }
        }
        if action == "sync" {
            let versions = root.isEmpty ?
                (args["files"] as? [String:String] ?? [:]).mapValues(JVMResolutions.version) :
                (args["versions"] as? [String:String] ?? [:])
            JVMResolutions.shared.remember(.init(id:id, root:root, engine:engine, paths:Set(paths),
                versions:versions, classpath:engine == "gradle" || engine == "maven" ? classpath : nil, maven:maven))
        }
        return 0
    }
    private func resolveMethods(_ cwd: URL, _ base: URL, _ files: [String], _ inputs: [String],
                                _ classpath: String, _ kotlin: Bool, _ mixed: Bool) throws -> Int32 {
        let name = kotlin ? "Kotlin" : "Java"
        let compiler = kotlin ? "K2" : "javac"
        let resource = kotlin ? "ImpulseKotlin.java" : "ImpulseSymbols.java"
        guard let helper = probe?.deletingLastPathComponent().appendingPathComponent(resource),
              fm.fileExists(atPath: helper.path) else { throw IDEError("The \(name) symbol resolver is missing.") }
        let workspace = try Workspace(selection:cwd)
        let versions = action == "sync" ? (args["versions"] as? [String:String] ?? [:]) : [:]
        let input = base.appendingPathComponent(name+"-sources.txt"), outputFile = base.appendingPathComponent(name+"-symbols.json")
        func encode(_ value: String) -> String { Data(value.utf8).base64EncodedString() }
        var manifest = encode(classpath) + "\n"
        for path in inputs {
            if cancelled { return 130 }
            let file = try workspace.read(path)
            if let version = versions[path], version != (file["version"] as? String) {
                throw IDEError("Source changed on disk. Refresh \(path) and sync again.")
            }
            manifest += encode(path) + "\t" + encode(try file.string("text")) + "\n"
            if manifest.utf8.count > 48 * 1024 * 1024 { throw IDEError("Open a smaller \(name) source root.") }
        }
        try Data(manifest.utf8).write(to:input,options:.withoutOverwriting)
        var flags = ["--add-modules","jdk.compiler","-Xmx768m"]
        if kotlin {
            guard let jar = tools.kotlinRuntime.first else { throw IDEError("Install the Kotlin SDK to resolve Kotlin calls.") }
            let lib = URL(fileURLWithPath:jar).deletingLastPathComponent()
            guard fm.fileExists(atPath:lib.appendingPathComponent("kotlin-compiler.jar").path) else {
                throw IDEError("Install a complete Kotlin SDK with kotlin-compiler.jar.")
            }
            flags += ["-cp",lib.appendingPathComponent("*").path]
        }
        output("Resolving \(name) method calls with \(compiler)…\n")
        var parameters = [helper.path,input.path,outputFile.path] + (mixed ? ["mixed"] : [])
        if let selection = args["selection"] as? [String:Any], let path = selection["path"] as? String,
           let index = files.firstIndex(of:path) {
            guard let start = selection["start"] as? Int, let end = selection["end"] as? Int,
                  start >= 0, start < end, end <= 32_000_000, end - start <= 16_384 else {
                throw IDEError("Select one expression of at most 16,384 characters.")
            }
            parameters += ["selection", String(index), String(start), String(end)]
        }
        let status = try execute(tools.require("java"), flags + parameters, base)
        if kotlin && status != 0 && !cancelled {
            output("K2 resolution unavailable. Check Kotlin errors and SDK compatibility (tested with Kotlin 2.2.21). The editor index is still available.\n")
        }
        guard status == 0, !cancelled else { return cancelled ? 130 : status }
        let attrs = try outputFile.resourceValues(forKeys:[.isRegularFileKey,.isSymbolicLinkKey,.fileSizeKey])
        guard attrs.isRegularFile == true, attrs.isSymbolicLink != true, (attrs.fileSize ?? Int.max) <= 8 * 1024 * 1024,
              let metadata = try JSONSerialization.jsonObject(with:Data(contentsOf:outputFile)) as? [String:Any],
              let methods = metadata["methods"] as? [[Any]],
              let bodies = metadata["bodies"] as? [[Int]],
              let signatures = metadata["signatures"] as? [[Any]] else {
            throw IDEError("\(name) symbol results are too large or unreadable.")
        }
        output("Resolved \(methods.count) \(name) declarations across \(files.count) sources.\n")
        flush()
        var result: [String:Any] = ["event":"symbols","language":name,"files":files,"methods":methods,"signatures":signatures]
        result["bodies"] = bodies
        if let selection = metadata["selection"] as? [[Int]] { result["selection"] = selection }
        if let placement = metadata["placement"] as? [Int] { result["placement"] = placement }
        for key in ["constants","hierarchy","overrides","contracts"] {
            if let rows = metadata[key] as? [[Int]] { result[key] = rows }
        }
        if kotlin { result["movable"] = metadata["movable"] as? [Int] ?? [] }
        if mixed {
            guard let interop = metadata["interop"] as? [String:Any], interop["version"] as? Int == 1,
                  interop["foreign"] is [[Any]], !kotlin || interop["exports"] is [[Any]] else {
                throw IDEError("Mixed-source resolution was incomplete. Sync both Java and Kotlin together.")
            }
            result["interop"] = interop
        }
        event(result)
        return 0
    }
    /// Resolve source roots without guessing by folder name. Shared source roots
    /// would make the same file mean two different things to the compiler.
    private func mavenGroups(_ sets: [MavenSourceSet], _ paths: [String]) throws -> [[String]] {
        var owners = [String:Set<Int>]()
        for (index, set) in sets.enumerated() {
            for root in set.roots { owners[root,default:[]].insert(index) }
        }
        var groups = Array(repeating:[String](), count:sets.count)
        for path in paths where path.hasSuffix(".java") || path.hasSuffix(".kt") {
            var directory = "", matches = owners[""] ?? []
            for part in path.split(separator:"/").dropLast() {
                directory += (directory.isEmpty ? "" : "/") + part
                if let indices = owners[directory] { matches.formUnion(indices) }
            }
            guard matches.count == 1, let index = matches.first else {
                throw IDEError("Maven must own each source exactly once. Check the source roots for \(path).")
            }
            groups[index].append(path)
        }
        return groups
    }
    /// Ask the selected wrapper for its own installation. The event listener
    /// uses that installation's APIs and lives only for this invocation.
    private func prepareMaven(_ command: String, _ argv: [String], _ cwd: URL, _ base: URL) throws -> Int32 {
        guard let helper = probe?.deletingLastPathComponent().appendingPathComponent("ImpulseMaven.java"),
              fm.fileExists(atPath:helper.path) else { throw IDEError("The bundled Maven model reader is missing.") }
        var version = ""
        let code = try execute(command,argv + ["--version"],cwd,capture: { line in
            if version.utf8.count < 64 * 1024 { version += line }
        })
        guard code == 0, !cancelled else { output(version); return cancelled ? 130 : code }
        version = version.replacingOccurrences(of:#"\x1b\[[0-9;]*m"#,with:"",options:.regularExpression)
        guard let home = version.split(whereSeparator: \.isNewline).first(where:{ $0.hasPrefix("Maven home: /") }),
              version.contains("Apache Maven 3.") else {
            output(version)
            throw IDEError("Use Maven 3.9 or a compatible 3.x wrapper for import, run and debug.")
        }
        let lib = String(home.dropFirst("Maven home: ".count)) + "/lib"
        guard !lib.contains(":"), fm.fileExists(atPath:lib) else { throw IDEError("Check the Maven installation or wrapper.") }
        let extensionDir = base.appendingPathComponent("extension")
        let registration = extensionDir.appendingPathComponent("META-INF/plexus")
        try fm.createDirectory(at:registration,withIntermediateDirectories:true)
        let xml = """
        <component-set><components><component>
        <role>org.apache.maven.eventspy.EventSpy</role><role-hint>impulse</role-hint>
        <implementation>io.impulse.ide.ImpulseMaven</implementation>
        </component></components></component-set>
        """
        try Data(xml.utf8).write(to:registration.appendingPathComponent("components.xml"),options:.withoutOverwriting)
        return try execute(tools.require("javac"),["-proc:none","-encoding","UTF-8","--release","11",
            "-cp",lib + "/*","-d",extensionDir.path,helper.path], base)
    }
    private func resolveMaven(_ cwd: URL, _ base: URL, _ paths: [String]) throws -> Int32 {
        let destination = base.appendingPathComponent("model.json")
        func validPaths(_ paths: [String]) -> Bool {
            paths.count <= 16384 && paths.allSatisfy { $0.hasPrefix("/") && !$0.contains(":") && !$0.contains("\0") }
        }
        guard let attributes = try? destination.resourceValues(forKeys:[.isRegularFileKey,.isSymbolicLinkKey,.fileSizeKey]),
              attributes.isRegularFile == true, attributes.isSymbolicLink != true,
              (attributes.fileSize ?? Int.max) <= 16 * 1024 * 1024,
              let model = try JSONSerialization.jsonObject(with:Data(contentsOf:destination)) as? Payload,
              let entries = model["classpath"] as? [String], validPaths(entries),
              let modules = model["modules"] as? [Payload], (1...2048).contains(modules.count) else {
            throw IDEError("Maven did not return a usable JVM model. Check module packaging, active profiles and the selected wrapper.")
        }
        var sets = [MavenSourceSet](), visible = [Payload](), outputs = Set<String>()
        var launches = [(main: String, runtime:[String], roots:[String])]()
        for module in modules {
            guard let name = module["name"] as? String, let links = module["links"] as? [String],
                  let roots = module["roots"] as? [String], let tests = module["tests"] as? [String],
                  let main = module["entry"] as? String, let release = module["release"] as? String,
                  let output = module["output"] as? String, let testOutput = module["testOutput"] as? String,
                  let compile = module["compile"] as? [String], let test = module["test"] as? [String],
                  let runtime = module["runtime"] as? [String], validPaths(runtime), validPaths(compile), validPaths(test),
                  validPaths([output,testOutput]), outputs.insert(output).inserted, outputs.insert(testOutput).inserted,
                  release.isEmpty || release.range(of:#"^[0-9]{1,2}\z"#,options:.regularExpression) != nil else {
                throw IDEError("Check Maven module classpaths, release values and distinct main and test output directories.")
            }
            sets.append(.init(name:name+" · main", output:output, release:release, roots:roots, classpath:compile))
            sets.append(.init(name:name+" · tests", output:testOutput, release:release, roots:tests, classpath:test))
            visible.append(["name":name,"links":links,"roots":roots,"tests":tests])
            launches.append((main,runtime,roots))
        }
        let selected = args["entry"] as? String ?? ""
        let path = args["entryPath"] as? String ?? ""
        let configured = launches.filter { valid($0.main) && (selected.isEmpty || selected == $0.main) }
        var matches = launches.filter { item in
            !path.isEmpty && item.roots.contains { $0.isEmpty || path.hasPrefix($0 + "/") }
        }
        if matches.isEmpty { matches = configured }
        if matches.isEmpty && launches.count == 1 { matches = launches }
        let entry = selected.isEmpty && matches.count == 1 ? matches[0].main : selected
        let jars = entries.filter { $0.hasSuffix(".jar") }.map { ($0 as NSString).lastPathComponent }
        output("Resolved \(visible.count) Maven modules, \(entries.count) classpath entries and \(jars.count) JARs.\n")
        flush()
        event(["event":"model","modules":visible,"jars":jars,"entries":entries.count,"main":entry])
        if action == "sync" {
            if args["partialIndex"] as? Bool == true {
                output("Module sync complete. Open a smaller source root to resolve Java and Kotlin calls.\n")
                return 0
            }
            _ = try mavenGroups(sets, paths)
            return try indexSources(cwd,base,paths,entries.joined(separator:":"),maven:sets)
        }
        guard valid(entry), matches.count == 1, !matches[0].runtime.isEmpty else {
            throw IDEError("Select a main class in a Maven module or configure one mainClass in the POM.")
        }
        let cp = matches[0].runtime.joined(separator:":")
        guard cp.utf8.count <= 128 * 1024 else { throw IDEError("The Maven runtime classpath is too long.") }
        return try launch(tools.require("java"),cp,cwd,entry:entry)
    }
    private func maven(_ cwd: URL, _ base: URL, _ paths: [String]) throws -> Int32 {
        guard paths.contains("pom.xml") else {
            throw IDEError("Open the project folder containing the root pom.xml to run Maven.")
        }
        let goals = [("validate","Validate the project model"),("compile","Compile main sources"),
            ("test-compile","Compile application and test sources"),("test","Run unit tests"),
            ("package","Build distributable artifacts"),("verify","Check integration tests and packages")]
        let goal: String
        switch action {
        case "sync", "check": goal = "test-compile"
        case "run","debug": goal = "compile"
        case "build": goal = "package"
        case "test": goal = "test"
        case "tasks": goal = "validate"
        case "maven": goal = try args.string("task")
        default: throw IDEError("Choose a Maven lifecycle phase.")
        }
        guard goals.contains(where:{ $0.0 == goal }) else { throw IDEError("Choose a listed Maven lifecycle phase.") }
        let wrapper = cwd.appendingPathComponent("mvnw")
        var command: String, argv = ["--batch-mode","--no-transfer-progress","-Dstyle.color=never"]
        if args["wrapper"] as? Bool == true && fm.fileExists(atPath:wrapper.path) {
            let attrs = try wrapper.resourceValues(forKeys:[.isRegularFileKey,.isSymbolicLinkKey])
            guard attrs.isRegularFile == true && attrs.isSymbolicLink != true else {
                throw IDEError("Use a regular mvnw wrapper or disable it in the run configuration.")
            }
            command = "/bin/sh"
            argv.insert(wrapper.path,at:0)
        } else { command = try tools.require("mvn") }
        if args["offline"] as? Bool == true { argv.append("--offline") }
        let resolve = ["sync","run","debug"].contains(action)
        output("Maven · \(goal)\n")
        if resolve {
            let status = try prepareMaven(command,argv,cwd,base)
            if status != 0 || cancelled { return cancelled ? 130 : status }
            argv += ["-Dmaven.ext.class.path=" + base.appendingPathComponent("extension").path,
                     "-Dimpulse.model=" + base.appendingPathComponent("model.json").path]
        }
        let filter = args["filter"] as? String ?? ""
        if action == "test" && !filter.isEmpty {
            guard filter.utf8.count <= 512,
                  filter.range(of:#"^[\p{L}\p{N}_$*][\p{L}\p{N}_$.*?#,+-]*\z"#,options:.regularExpression) != nil else {
                throw IDEError("Use a Surefire pattern such as AppTest or AppTest#greet.")
            }
            argv += ["-Dtest="+filter,"-Dsurefire.failIfNoSpecifiedTests=false"]
        }
        let start = Date()
        let status = try execute(command,argv + [goal],cwd)
        if cancelled { return 130 }
        if ["test","package","verify"].contains(goal) {
            let results = JVMReports.collect(cwd,since:start,maven:true)
            for test in results { event(test) }
            if action == "test" && results.isEmpty {
                output("No fresh Surefire results. Check the test filter or custom report location.\n")
                if status == 0 && !filter.isEmpty { return 1 }
            }
        }
        if status != 0 { return status }
        if resolve { return try resolveMaven(cwd,base,paths) }
        if action == "tasks" {
            event(["event":"goals","tasks":goals.map { ["name":$0.0,"detail":$0.1,"section":"Lifecycle"] }])
        }
        return 0
    }
    /// Resolve the actual Gradle file collection including subproject outputs and
    /// resources. Keep dependency paths private to the local process.
    private func resolveGradle(_ command: String, _ argv: [String], _ cwd: URL,
                               _ base: URL, _ task: String, _ paths: [String]) throws -> Int32 {
        guard let script = probe?.deletingLastPathComponent().appendingPathComponent("ImpulseModel.gradle"),
              fm.fileExists(atPath: script.path) else { throw IDEError("The Gradle model reader is missing.") }
        let destination = base.appendingPathComponent("model.json")
        var options = argv + ["--no-configuration-cache","--init-script",script.path,
                              "-Dimpulse.model=" + destination.path]
        let debugging = action == "debug" || recording != nil
        if debugging { options.append("-Dimpulse.debugTask=" + task) }
        output(debugging ? "Resolving Gradle launch · \(task)…\n" : "Syncing Gradle sources and classpaths…\n")
        let status = try execute(command, options + [":impulseResolveWorkspace"], cwd)
        guard status == 0, !cancelled else { return cancelled ? 130 : status }
        guard let attributes = try? destination.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
              attributes.isRegularFile == true, attributes.isSymbolicLink != true,
              (attributes.fileSize ?? Int.max) <= 4 * 1024 * 1024,
              let model = try JSONSerialization.jsonObject(with: Data(contentsOf: destination)) as? Payload,
              let entries = model["classpath"] as? [String], let modules = model["modules"] as? [Payload],
              let entry = model["entry"] as? String, entries.count <= 16384, modules.count <= 2048,
              entries.allSatisfy({ $0.hasPrefix("/") && !$0.contains(":") && !$0.contains("\0") }),
              modules.allSatisfy({ $0["name"] is String && $0["links"] is [String] && $0["roots"] is [String] }) else {
            throw IDEError("Gradle did not return a usable project model. Check the wrapper and Java plugin.")
        }
        guard !entries.isEmpty else { throw IDEError("No JVM outputs found. Check the source sets or JavaExec classpath.") }
        let classpath = entries.joined(separator: ":")
        let jars = entries.filter { $0.hasSuffix(".jar") }.map { ($0 as NSString).lastPathComponent }
        output("Resolved \(modules.count) modules, \(entries.count) classpath entries and \(jars.count) JARs.\n")
        flush()
        event(["event":"model", "modules":modules, "jars":jars, "entries":entries.count, "main":entry])
        if !debugging {
            if args["partialIndex"] as? Bool == true {
                output("Module sync complete. Open a smaller source root to resolve Java and Kotlin calls.\n")
                return 0
            }
            return try indexSources(cwd,base,paths,classpath)
        }
        guard valid(entry) else { throw IDEError("Configure mainClass on Gradle task \(task) or select a Direct entry point.") }
        guard classpath.utf8.count <= 128 * 1024 else { throw IDEError("This runtime classpath is too long for the debugger.") }
        return try launch(tools.require("java"), classpath, cwd, entry:entry)
    }
    private func gradle(_ cwd: URL, _ base: URL, _ paths: [String]) throws -> Int32 {
        let task = try args.string("task")
        let filter = args["filter"] as? String ?? ""
        guard task.utf8.count <= 255, !task.contains(".."),
              task.range(of: #"^:?[\p{L}\p{N}_][\p{L}\p{N}_-]*(?::[\p{L}\p{N}_][\p{L}\p{N}_-]*)*\z"#, options: .regularExpression) != nil,
              filter.utf8.count <= 512, !filter.hasPrefix("-"), !filter.hasPrefix("@"),
              filter.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw IDEError("Use a task name like :app:test and a valid test filter.")
        }
        let wrapper = cwd.appendingPathComponent("gradlew")
        var command: String
        var argv = ["--console=plain","--no-daemon"]
        if args["wrapper"] as? Bool == true && fm.fileExists(atPath: wrapper.path) {
            let attrs = try wrapper.resourceValues(forKeys: [.isSymbolicLinkKey, .isRegularFileKey])
            guard attrs.isSymbolicLink != true && attrs.isRegularFile == true else {
                throw IDEError("Use a regular project wrapper or disable it in the run configuration.")
            }
            command = "/bin/sh"
            argv.insert(wrapper.path, at: 0)
        } else { command = try tools.require("gradle") }
        if args["offline"] as? Bool == true { argv.append("--offline") }
        if action == "debug" || action == "sync" || recording != nil {
            return try resolveGradle(command, argv, cwd, base, task, paths)
        }
        argv.append(task)
        if action == "tasks" { argv.append("--all") }
        if action == "test" && !filter.isEmpty { argv += ["--tests",filter] }
        output("Gradle · \(task)\n")
        let start = Date()
        let status = try execute(command, argv, cwd, interactive: action == "run" || action == "gradle")
        if !cancelled && (action == "test" || action == "build") {
            let results = JVMReports.collect(cwd, since: start)
            for test in results { event(test) }
            if action == "test" && results.isEmpty {
                output("No new JUnit XML results. See the Gradle task output for cached or custom tests.\n")
            }
        }
        return status
    }
}

private final class JVMReports: NSObject, XMLParserDelegate {
    var tests = [Payload]()
    private var test: Payload?
    private var failed = false
    private var skipped = false
    private var message = ""
    private var inFailure = false
    private var failureBody = ""
    private var remaining = 0
    static func collect(_ root: URL, since: Date, maven: Bool = false) -> [Payload] {
        let keys: Set<URLResourceKey> = [.isDirectoryKey,.isSymbolicLinkKey,.isRegularFileKey,.fileSizeKey,.contentModificationDateKey]
        let reader = JVMReports()
        guard let iter = FileManager.default.enumerator(at: root, includingPropertiesForKeys: Array(keys),
                    options: [.skipsHiddenFiles,.skipsPackageDescendants]) else { return [] }
        var scanned = 0, budget = 32 * 1024 * 1024
        for case let url as URL in iter {
            if reader.tests.count >= 5000 || scanned >= 50000 || budget <= 0 { break }
            scanned += 1
            guard let v = try? url.resourceValues(forKeys: keys), v.isSymbolicLink != true else { iter.skipDescendants(); continue }
            if v.isDirectory == true {
                let parent = url.deletingLastPathComponent().lastPathComponent
                if ["node_modules","src","vendor","out",maven ? "build" : "target"].contains(url.lastPathComponent) ||
                    (parent == "build" && url.lastPathComponent != "test-results") ||
                    (parent == "target" && !["surefire-reports","failsafe-reports"].contains(url.lastPathComponent)) {
                    iter.skipDescendants()
                }
                continue
            }
            let report = maven ? (url.path.contains("/target/surefire-reports/") || url.path.contains("/target/failsafe-reports/"))
                               : url.path.contains("/build/test-results/")
            guard v.isRegularFile == true, report, url.pathExtension == "xml",
                  url.lastPathComponent.hasPrefix("TEST-"), let date = v.contentModificationDate, date >= since,
                  let size = v.fileSize, size <= min(8 * 1024 * 1024,budget) else { continue }
            budget -= size
            guard let data = try? Data(contentsOf: url), let text = String(data: data, encoding: .utf8),
                  !text.contains("\0"), !text.contains("<!DOCTYPE"), !text.contains("<!ENTITY") else { continue }
            let parser = XMLParser(data: data)
            parser.shouldResolveExternalEntities = false
            parser.externalEntityResolvingPolicy = .never
            parser.delegate = reader
            reader.test = nil
            let initial = reader.tests.count
            if !parser.parse() { reader.tests.removeSubrange(initial...) }
        }
        return reader.tests
    }
    func parser(_ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?,
                qualifiedName qName: String?, attributes attributeDict: [String:String]) {
        if elementName == "testcase" {
            let name = [attributeDict["classname"],attributeDict["name"]].compactMap { $0 }.joined(separator: ".")
            test = ["event":"test","name":String(name.prefix(512))]
            failed = false; skipped = false; message = ""
            inFailure = false; failureBody = ""; remaining = 8192
        } else if elementName == "failure" || elementName == "error" {
            failed = true
            inFailure = true
            message = String((attributeDict["message"] ?? "Test failed").prefix(2048))
        } else if elementName == "skipped" { skipped = true }
    }
    // Ignore system-out and system-err. Keep the first part of a failure
    // (including source frames) even when a runner emits it as CDATA.
    private func appendDetail(_ text: String) {
        guard test != nil, inFailure, remaining > 0 else { return }
        let bytes = text.utf8.prefix(remaining)
        failureBody += String(decoding: bytes, as: UTF8.self)
        remaining -= bytes.count
    }
    func parser(_ parser: XMLParser, foundCharacters string: String) { appendDetail(string) }
    func parser(_ parser: XMLParser, foundCDATA CDATABlock: Data) {
        if inFailure && remaining > 0 {
            appendDetail(String(decoding: CDATABlock.prefix(remaining), as: UTF8.self))
        }
    }
    func parser(_ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?, qualifiedName qName: String?) {
        if elementName == "failure" || elementName == "error" { inFailure = false }
        if elementName == "testcase", var result = test, tests.count < 5000 {
            result["passed"] = !failed
            result["skipped"] = skipped
            let detail = failureBody.trimmingCharacters(in: .whitespacesAndNewlines)
            result["message"] = detail.isEmpty ? message : detail.hasPrefix(message) ? detail : message + "\n" + detail
            tests.append(result)
            test = nil
        }
    }
}
