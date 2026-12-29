// SPDX-License-Identifier: Apache-2.0
import Foundation
import Darwin

/// Local interactive shell. The app launches its own tiny child mode in a new
/// session. This avoids fork() from an already multithreaded WebKit process.
/// File descriptors, writes and output delivery are serialized on the main queue.
final class TerminalJob {
    static let childArgument = "--impulse-controlling-terminal"
    static let maxJobs = 6

    static func enterChild() -> Never {
        guard getpid() == getsid(0), isatty(STDIN_FILENO) == 1,
              ioctl(STDIN_FILENO, TIOCSCTTY, 0) == 0 || tcgetpgrp(STDIN_FILENO) == getpgrp() else {
            fputs("Impulse could not attach the controlling terminal.\r\n", stderr)
            _exit(125)
        }
        // Opening a project never sources interactive dotfiles. Users may
        // still start their normal shell explicitly with 'exec zsh -l'.
        let flags: [String] = ["zsh", "-f", "-i"]
        let args = flags.map { strdup($0) } + [nil]
        args.withUnsafeBufferPointer { ptr in
            _ = execv("/bin/zsh", ptr.baseAddress!)
        }
        _exit(127)
    }

    let id: String
    let root: String
    typealias Sink = (Payload, @escaping () -> Void) -> Void
    private let send: Sink
    private var child: pid_t = 0
    private var master: Int32 = -1
    private var reader: DispatchSourceRead?
    private var writer: DispatchSourceWrite?
    private var exitNotice: DispatchSourceProcess?
    private var waiting = false
    private var ended = false
    private var status: Int32?
    private var pending = Data()
    private var dims: winsize

    private static func size(_ args: Payload) throws -> winsize {
        guard let cols = args["cols"] as? Int, (10...500).contains(cols),
              let rows = args["rows"] as? Int, (2...250).contains(rows) else {
            throw IDEError("Choose a terminal size between 10×2 and 500×250.")
        }
        return winsize(ws_row: UInt16(rows), ws_col: UInt16(cols), ws_xpixel: 0, ws_ypixel: 0)
    }

    init(_ args: Payload, activeRoot: String, send: @escaping Sink) throws {
        guard let id = args["id"] as? String, UUID(uuidString: id) != nil,
              let root = args["root"] as? String, !root.isEmpty, root == activeRoot else {
            throw IDEError("Open a project folder on this Mac before starting a shell.")
        }
        self.id = id
        self.root = root
        self.send = send
        self.dims = try Self.size(args)
    }

    private func spawn(_ slave: Int32) throws -> pid_t {
        var actions: posix_spawn_file_actions_t?
        var attr: posix_spawnattr_t?
        func check(_ error: Int32) throws {
            if error != 0 { throw IDEError("Could not start zsh. " + String(cString: strerror(error))) }
        }
        try check(posix_spawn_file_actions_init(&actions))
        defer { posix_spawn_file_actions_destroy(&actions) }
        try check(posix_spawnattr_init(&attr))
        defer { posix_spawnattr_destroy(&attr) }
        // chdir is part of the spawn operation, never a process-wide change.
        let directory = open(root, O_DIRECTORY | O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard directory >= 0 else { throw IDEError("This folder is no longer available.") }
        defer { close(directory) }
        if #available(macOS 26.0, *) {
            try check(posix_spawn_file_actions_addfchdir(&actions, directory))
        } else {
            try check(posix_spawn_file_actions_addfchdir_np(&actions, directory))
        }
        for target in [STDIN_FILENO, STDOUT_FILENO, STDERR_FILENO] {
            try check(posix_spawn_file_actions_adddup2(&actions, slave, target))
        }
        var signals = sigset_t()
        sigemptyset(&signals)
        try check(posix_spawnattr_setsigmask(&attr, &signals))
        sigfillset(&signals)
        try check(posix_spawnattr_setsigdefault(&attr, &signals))
        try check(posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT |
                                                     POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF)))
        guard let executable = Bundle.main.executableURL?.path else { throw IDEError("Missing terminal host.") }
        var env = JVMTools().environment
        let gh = NSHomeDirectory() + "/Library/Application Support/Impulse/Toolchains/gh/bin"
        if FileManager.default.isExecutableFile(atPath: gh + "/gh") {
            env["PATH"] = gh + ":" + (env["PATH"] ?? "/usr/bin:/bin")
        }
        if let tools = Bundle.main.sharedSupportURL?.deletingLastPathComponent().appendingPathComponent("Helpers"),
           FileManager.default.isExecutableFile(atPath: tools.appendingPathComponent("cradle").path) {
            env["PATH"] = tools.path + ":" + (env["PATH"] ?? "/usr/bin:/bin")
        }
        if let runtime = Bundle.main.url(forResource: "compiler", withExtension: "wasm") {
            env["CRADLE_RUNTIME"] = runtime.path
        }
        env["PWD"] = root
        env["TERM"] = "xterm-256color"
        env["TERM_PROGRAM"] = "Impulse"
        env["COLORTERM"] = "truecolor"
        env["LANG"] = "en_US.UTF-8"
        env["SHELL"] = "/bin/zsh"
        env["PROMPT"] = "%F{cyan}%1~%f %# "
        let argv = [executable, Self.childArgument].map { strdup($0) } + [nil]
        let envp = env.map { strdup("\($0.key)=\($0.value)") } + [nil]
        defer { for ptr in argv + envp { free(ptr) } }
        var pid: pid_t = 0
        let rc = argv.withUnsafeBufferPointer { a in
            envp.withUnsafeBufferPointer { e in
                posix_spawn(&pid, executable, &actions, &attr, a.baseAddress!, e.baseAddress!)
            }
        }
        try check(rc)
        return pid
    }

    func launch() throws {
        var slave: Int32 = -1
        guard openpty(&master, &slave, nil, nil, &dims) == 0 else { throw IDEError("No local terminal available.") }
        defer { close(slave) }
        do {
            guard fcntl(master, F_SETFL, O_NONBLOCK) == 0,
                  fcntl(master, F_SETFD, FD_CLOEXEC) == 0 else { throw IDEError("Could not prepare a terminal.") }
            child = try spawn(slave)
        } catch {
            close(master); master = -1; throw error
        }
        let stream = DispatchSource.makeReadSource(fileDescriptor: master, queue: .main)
        stream.setEventHandler { [weak self] in self?.readOutput() }
        reader = stream
        let process = DispatchSource.makeProcessSource(identifier: child, eventMask: .exit, queue: .main)
        process.setEventHandler { [self] in
            var result: Int32 = 0
            while waitpid(child, &result, 0) < 0 && errno == EINTR {}
            child = 0
            status = (result & 127) == 0 ? (result >> 8) & 255 : 128 + (result & 127)
            exitNotice?.cancel()
            exitNotice = nil
            readOutput()
        }
        exitNotice = process
        process.resume()
        stream.resume()
    }

    /// One output packet at a time. The renderer acknowledges receipt before
    /// we drain the next packet, so a runaway command cannot flood WebKit.
    private func readOutput() {
        guard master >= 0, !waiting, !ended else { return }
        var bytes = [UInt8](repeating: 0, count: 32768)
        let size = Darwin.read(master, &bytes, bytes.count)
        if size > 0 {
            waiting = true
            reader?.suspend()
            send(["event":"data", "id":id, "bytes":Data(bytes.prefix(size)).base64EncodedString()]) { [weak self] in
                guard let self, self.waiting else { return }
                self.waiting = false
                self.reader?.resume()
                if self.status != nil { self.readOutput() }
            }
        } else if let status {
            finish(Int(status))
        } else if size == 0 || (size < 0 && errno != EAGAIN && errno != EINTR) {
            // The slave can close just before the process exits.
            reader?.cancel()
            reader = nil
        }
    }

    func command(_ args: Payload) throws {
        guard !ended, master >= 0 else { throw IDEError("This terminal has exited.") }
        switch args["command"] as? String {
        case "close": cancel()
        case "resize":
            var next = try Self.size(args)
            guard ioctl(master, TIOCSWINSZ, &next) == 0 else { throw IDEError("Cannot resize this terminal.") }
            dims = next
        case "input":
            guard let text = args["text"] as? String, text.utf8.count <= 65536, pending.count < 262144 else {
                throw IDEError("Terminal input is too large. Send a smaller selection.")
            }
            pending.append(contentsOf: text.utf8)
            flush()
        default: throw IDEError("Unknown terminal operation.")
        }
    }

    private func flush() {
        guard master >= 0 else { return }
        while !pending.isEmpty {
            let size = pending.withUnsafeBytes { Darwin.write(master, $0.baseAddress, $0.count) }
            if size > 0 { pending.removeFirst(size); continue }
            if size < 0 && errno == EINTR { continue }
            if size < 0 && errno == EAGAIN {
                if writer == nil {
                    let handler = DispatchSource.makeWriteSource(fileDescriptor: master, queue: .main)
                    handler.setEventHandler { [weak self] in self?.flush() }
                    writer = handler
                    handler.resume()
                }
                return
            }
            pending.removeAll()
        }
        writer?.cancel()
        writer = nil
    }

    private func finish(_ code: Int) {
        guard !ended else { return }
        ended = true
        if waiting { waiting = false; reader?.resume() }
        reader?.cancel()
        reader = nil
        writer?.cancel()
        writer = nil
        if master >= 0 { close(master); master = -1 }
        pending.removeAll()
        send(["event":"end","id":id,"code":code]) {}
    }

    func cancel() {
        guard !ended else { return }
        if child > 0 {
            let group = tcgetpgrp(master)
            if group > 0 && getsid(group) == child { kill(-group, SIGHUP) }
            kill(child, SIGHUP)
            DispatchQueue.main.asyncAfter(deadline: .now()+0.6) { [weak self] in
                if let self, self.child > 0 { kill(self.child, SIGKILL) }
            }
        }
        finish(129)
    }
}
