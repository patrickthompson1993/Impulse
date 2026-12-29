import Foundation
import Darwin
import CryptoKit

/// Run on the bridge's serial worker, never the AppKit thread. URLs and flags
/// come only from the native host. In particular, no shell or project command
/// strings are interpreted. File descriptors avoid full-pipe deadlocks.
struct LocalTools {
    let workspace: Workspace
    let compiler: URL
    let products: URL

    struct Output {
        var code: Int32
        let stdout: String
        let stderr: String
        var payload: Payload { ["code": code, "stdout": stdout, "stderr": stderr] }
        func checked() throws -> String {
            if code != 0 {
                let message = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                throw IDEError(message.isEmpty ? "Operation finished with code \(code)." : message)
            }
            return stdout
        }
    }

    func launch(_ executable: URL, _ arguments: [String], environment: [String: String] = [:], input: Data? = nil) throws -> Output {
        try workspace.checkRoot()
        let files = FileManager.default
        let spool = files.temporaryDirectory.appendingPathComponent("cradle-ide-\(UUID().uuidString)", isDirectory: true)
        try files.createDirectory(at: spool, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? files.removeItem(at: spool) }
        func stream(_ name: String) throws -> FileHandle {
            let path = spool.appendingPathComponent(name)
            guard files.createFile(atPath: path.path, contents: Data(), attributes: [.posixPermissions: 0o600]) else {
                throw IDEError("Cannot create local capture file.")
            }
            return try FileHandle(forUpdating: path)
        }
        let out = try stream("output"), err = try stream("error")
        defer { try? out.close(); try? err.close() }
        let task = Process()
        task.executableURL = executable
        task.arguments = arguments
        task.currentDirectoryURL = workspace.root
        let stdin = try input.map { data -> FileHandle in
            let file = try stream("input")
            try file.write(contentsOf: data)
            try file.seek(toOffset: 0)
            return file
        }
        defer { try? stdin?.close() }
        task.standardInput = stdin ?? FileHandle.nullDevice
        task.standardOutput = out
        task.standardError = err
        task.environment = [
            "PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": NSHomeDirectory(), "TMPDIR": spool.path,
            "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0", "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_ATTR_NOSYSTEM": "1", "GIT_NO_LAZY_FETCH": "1",
            "GIT_LITERAL_PATHSPECS": "1", "GIT_ALLOW_PROTOCOL": "", "GIT_CEILING_DIRECTORIES": workspace.root.deletingLastPathComponent().path
        ].merging(environment) { _, override in override }
        let finished = DispatchSemaphore(value: 0)
        task.terminationHandler = { _ in finished.signal() }
        try task.run()
        if finished.wait(timeout: .now() + 60) == .timedOut {
            if task.isRunning { task.terminate() }
            if finished.wait(timeout: .now() + 1) == .timedOut, task.isRunning {
                kill(task.processIdentifier, SIGKILL)
                task.waitUntilExit()
            }
            throw IDEError("The local operation exceeded 60 seconds and was stopped.")
        }
        func text(_ file: FileHandle) throws -> String {
            try file.seek(toOffset: 0)
            let max = 4 * 1024 * 1024
            let bytes = try file.read(upToCount: max + 1) ?? Data()
            guard bytes.count <= max else { throw IDEError("Output exceeded 4 MB. Choose a smaller project or file.") }
            return String(decoding: bytes, as: UTF8.self)
        }
        return try Output(code: task.terminationStatus, stdout: text(out), stderr: text(err))
    }

    private func compile(_ op: String, _ args: Payload) throws -> Payload {
        let path = try args.string("path")
        guard path.hasSuffix(".cradle") || (path as NSString).lastPathComponent == "cradle.json" || path.hasSuffix(".cradle.json") else {
            throw IDEError("Choose a .cradle source or cradle.json to \(op).")
        }
        try workspace.validateSources(path)
        var options = [op, workspace.root.appendingPathComponent(path).path, "--json"]
        var artifact: URL?
        if op == "build" {
            let folder = products.appendingPathComponent(UUID().uuidString, isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let name = ((path as NSString).lastPathComponent as NSString).deletingPathExtension + ".wasm"
            artifact = folder.appendingPathComponent(name)
            options += ["--emit", "wasm", "-o", artifact!.path]
        }
        let runtime = compiler.deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Resources/compiler.wasm")
        let environment = FileManager.default.fileExists(atPath: runtime.path) ? ["CRADLE_RUNTIME":runtime.path] : [:]
        let result = try launch(compiler, options, environment: environment)
        var response = result.payload
        if let file = artifact, result.code == 0, FileManager.default.fileExists(atPath: file.path) {
            response["artifact"] = file.path
        }
        return response
    }

    private static let gitURL = URL(fileURLWithPath: "/usr/bin/git")
    func git(_ arguments: [String], identity: [String: String] = [:], input: Data? = nil) throws -> Output {
        try launch(Self.gitURL, [
            "--no-pager", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
            "-c", "core.untrackedCache=false", "-c", "commit.gpgSign=false",
            "-c", "diff.autoRefreshIndex=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false",
            "-c", "submodule.recurse=false", "-c", "protocol.allow=never", "-c", "log.showSignature=false",
            "-c", "tag.gpgSign=false", "-c", "merge.verifySignatures=false",
            "-c", "merge.autoStash=false", "-c", "rebase.autoStash=false",
            "-c", "rerere.enabled=false", "-c", "rebase.updateRefs=false", "-c", "rebase.autoSquash=false"
        ] + arguments, environment: ["GIT_EDITOR": "/usr/bin/true", "GIT_SEQUENCE_EDITOR": "/usr/bin/true"]
            .merging(identity) { _, rhs in rhs }, input: input)
    }

    // A linked checkout points at <main>/.git/worktrees/<name>. Accept
    // Git's two-way link only. Never follow an arbitrary gitdir pointer.
    func repositoryMetadata() throws -> URL {
        let marker = workspace.root.appendingPathComponent(".git",isDirectory:false)
        let failure = IDEError("Open a local Git root or a linked worktree with matching Git metadata.")
        var info = stat()
        guard lstat(marker.path,&info) == 0 else { throw failure }
        if info.st_mode & S_IFMT == S_IFDIR { return marker }
        func singleLine(_ file: URL) throws -> String {
            let fd = open(file.path,O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
            guard fd >= 0 else { throw failure }
            defer { close(fd) }
            var st = stat()
            guard fstat(fd,&st) == 0, st.st_mode & S_IFMT == S_IFREG,
                  st.st_uid == getuid(), st.st_nlink == 1, st.st_size > 0, st.st_size <= 4096,
                  let data = try FileHandle(fileDescriptor:fd,closeOnDealloc:false).read(upToCount:4097),
                  data.count == st.st_size, var text = String(data:data,encoding:.utf8) else { throw failure }
            if text.hasSuffix("\n") { text.removeLast() }
            guard !text.isEmpty, !text.unicodeScalars.contains(where:CharacterSet.controlCharacters.contains) else { throw failure }
            return text
        }
        guard info.st_mode & S_IFMT == S_IFREG else { throw failure }
        let line = try singleLine(marker)
        guard line.hasPrefix("gitdir: /") else { throw failure }
        let path = String(line.dropFirst("gitdir: ".count))
        guard let physical = realpath(path,nil) else { throw failure }
        defer { free(physical) }
        let dir = URL(fileURLWithPath:path,isDirectory:true)
        let group = dir.deletingLastPathComponent()
        let common = group.deletingLastPathComponent()
        guard String(cString:physical) == path, group.lastPathComponent == "worktrees",
              common.lastPathComponent == ".git" else { throw failure }
        for folder in [dir,group,common] {
            guard lstat(folder.path,&info) == 0, info.st_mode & S_IFMT == S_IFDIR,
                  info.st_uid == getuid() else { throw failure }
        }
        guard try singleLine(dir.appendingPathComponent("gitdir")) == marker.path,
              try singleLine(dir.appendingPathComponent("commondir")) == "../.." else { throw failure }
        return dir
    }

    func checkRepository() throws {
        let gitDir = try repositoryMetadata()
        let common = gitDir.lastPathComponent == ".git" ? gitDir :
            gitDir.deletingLastPathComponent().deletingLastPathComponent()
        var info = stat()
        guard lstat(common.appendingPathComponent("commondir").path,&info) != 0, errno == ENOENT else {
            throw IDEError("Unexpected Git common directory redirection.")
        }
        for folder in (gitDir == common ? [common] : [gitDir,common]) {
            for file in ["config", "config.worktree", "index", "objects", "refs", "HEAD", "packed-refs", "info"] {
                let local = folder.appendingPathComponent(file).path
                if lstat(local, &info) == 0, (info.st_mode & S_IFMT) == S_IFLNK {
                    throw IDEError("A linked Git metadata path is unsupported.")
                }
            }
        }
        let names = try git(["config", "--local", "--no-includes", "--name-only", "--null", "--list"]).checked()
        for key in names.lowercased().split(separator: "\0") {
            if (key.hasPrefix("merge.") && key.hasSuffix(".driver")) ||
                (key.hasPrefix("diff.") && (key.hasSuffix(".command") || key.hasSuffix(".textconv"))) ||
                key.hasPrefix("filter.") || key.hasPrefix("include.") || key.hasPrefix("includeif.") ||
                ["core.worktree", "core.attributesfile", "core.alternaterefscommand", "extensions.worktreeconfig"].contains(String(key)) {
                throw IDEError("This repository uses external Git configuration or filters. Use your regular Git client here.")
            }
        }
    }

    struct Change {
        let path: String, index: String, worktree: String, originalPath: String
        var supported: Bool {
            (try? Workspace.parts(path)) != nil && (originalPath.isEmpty || (try? Workspace.parts(originalPath)) != nil)
        }
        var payload: Payload {
            ["path": path, "index": index, "worktree": worktree, "originalPath": originalPath]
        }
    }

    func status() throws -> (branch: String, changes: [Change]) {
        let raw = try git(["status", "--porcelain=v1", "--branch", "--untracked-files=all", "--ignore-submodules=dirty", "-z"]).checked()
        var items = raw.split(separator: "\0").map(String.init).makeIterator()
        let header = String((items.next() ?? "").dropFirst(3))
        let branch = (header.components(separatedBy: "...").first ?? header)
            .replacingOccurrences(of: "No commits yet on ", with: "")
        var changes: [Change] = []
        while let row = items.next() {
            let mark = Array(row.prefix(2))
            guard mark.count == 2, row.count > 3 else { continue }
            let old = mark.contains("R") || mark.contains("C") ? (items.next() ?? "") : ""
            changes.append(Change(path: String(row.dropFirst(3)), index: String(mark[0]), worktree: String(mark[1]), originalPath: old))
        }
        return (branch, changes)
    }

    /// Fingerprint the parent commit and staged blob identities. An external
    /// git add can change the reviewed content while leaving every XY mark
    /// intact. Worktree-only edits need not invalidate the review.
    func indexVersion(_ branch: String) throws -> String {
        let head = try git(["rev-parse", "--verify", "--quiet", "HEAD"])
        if head.code != 1 { _ = try head.checked() } // 1 on a new branch
        let staged = try git(["diff", "--cached", "--raw", "-z", "--no-abbrev", "--no-color", "--no-renames",
                              "--no-ext-diff", "--no-textconv", "--ignore-submodules=none"]).checked()
        let version = [workspace.root.path, branch, head.stdout, staged].joined(separator: "\0")
        return Data(SHA256.hash(data: Data(version.utf8))).base64EncodedString()
    }

    // Read only the two user identity settings for commits. Do not inherit
    // global aliases, filters, hooks, pagers or signing commands.
    func commitIdentity() throws -> [String: String] {
        var identity: [String: String] = [:]
        for key in ["name", "email"] {
            let local = try git(["config", "--local", "--no-includes", "--get", "user." + key])
            let value = try (local.code == 0 ? local : git(["config", "--global", "--no-includes", "--get", "user." + key],
                      identity: ["GIT_CONFIG_GLOBAL": NSHomeDirectory() + "/.gitconfig"]))
                .stdout.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.isEmpty, value.rangeOfCharacter(from: .controlCharacters) == nil else {
                throw IDEError("Set Git user.\(key) locally or in ~/.gitconfig before committing.")
            }
            identity["GIT_AUTHOR_" + key.uppercased()] = value
            identity["GIT_COMMITTER_" + key.uppercased()] = value
        }
        return identity
    }

    func localHeads() throws -> [[String: String]] {
        let listing = try git(["for-each-ref", "--sort=-committerdate",
                               "--format=%(refname:strip=2)%09%(objectname)%09%(subject)", "refs/heads/"]).checked()
        return listing.split(separator: "\n").compactMap { line in
            let cols = line.split(separator: "\t", maxSplits: 2, omittingEmptySubsequences: false)
            guard cols.count == 3 else { return nil }
            return ["name": String(cols[0]), "id": String(cols[1]), "title": String(cols[2])]
        }
    }

    func startPoint() throws -> String {
        let head = try git(["rev-parse", "--verify", "--quiet", "HEAD"])
        if head.code == 1 { throw IDEError("Make a first commit to use local branches.") }
        return try head.checked().trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func branch(_ op: String, _ args: Payload) throws -> Payload {
        let current = try startPoint()
        let heads = try localHeads()
        let snapshot = try status()
        let clean = snapshot.changes.isEmpty
        if op == "gitBranches" {
            return ["head": current, "branch": snapshot.branch, "heads": heads, "clean": clean]
        }
        guard try args.string("head") == current, try args.string("branch") == snapshot.branch else {
            throw IDEError("The starting branch changed. Close the review and open it again.")
        }
        let name = try args.string("name")
        guard !name.isEmpty, name.utf8.count <= 240, !name.contains("\0"),
              !name.hasPrefix("-"), !name.hasPrefix(":"), !name.contains("@{"),
              !["HEAD", "FETCH_HEAD", "ORIG_HEAD", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REBASE_HEAD", "@"].contains(name),
              try git(["check-ref-format", "--branch", name]).code == 0 else {
            throw IDEError("Use a valid local branch name such as feature/velocity.")
        }
        let target = heads.first { $0["name"] == name }
        let create = (args["create"] as? Bool == true) && op == "gitSwitch"
        if create {
            guard target == nil else { throw IDEError("That local branch already exists.") }
        } else {
            guard let id = target?["id"], try args.string("id") == id else {
                throw IDEError("The target branch changed. Refresh the comparison before continuing.")
            }
            if op == "gitCompare" { return try patch(current, id) }
            guard heads.contains(where: { $0["name"] == snapshot.branch }) else {
                throw IDEError("Create a branch for this detached commit before switching.")
            }
        }
        let metadata = try repositoryMetadata()
        for file in ["index.lock", "MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-apply", "rebase-merge", "sequencer"] {
            if FileManager.default.fileExists(atPath: metadata.appendingPathComponent(file).path) {
                throw IDEError("Finish the current Git operation before switching branches.")
            }
        }
        guard clean, try git(["status", "--porcelain=v1", "--ignore-submodules=none", "--untracked-files=all", "-z"]).checked().isEmpty else {
            throw IDEError("Commit your changes or move them aside before switching branches.")
        }
        // Never overwrite an ignored file, infer a remote, force a checkout or carry a conflict.
        let change = ["switch", "--no-guess", "--no-overwrite-ignore", "--no-recurse-submodules"]
        return try git(change + (create ? ["--create", name, current] : [name])).payload
    }

    func patch(_ from: String?, _ to: String) throws -> Payload {
        let immutable = ["--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-renames"]
        var diff = ["diff"] + immutable
        if let from = from {
            diff += [from, to]
        } else {
            diff = ["show", "--format=", "--first-parent", "--diff-merges=first-parent"] + immutable + [to]
        }
        // The same file boundary applies to committed history and to the tree.
        let raw = try git(diff + ["--name-only", "-z", "--"]).checked()
        let all = raw.split(separator: "\0").map(String.init)
        let files = all.filter { (try? Workspace.parts($0)) != nil }
        guard files.count <= 1024, files.reduce(0, { $0 + $1.utf8.count }) < 100_000 else {
            throw IDEError("This patch covers too many files. Inspect it with your Git client.")
        }
        var answer: Payload = ["code": 0, "stdout": "", "stderr": ""]
        if !files.isEmpty { answer = try git(diff + ["--"] + files).payload }
        answer["files"] = files.count
        answer["hidden"] = all.count - files.count
        return answer
    }

    private func inspectCommit(_ args: Payload) throws -> Payload {
        let id = try args.string("id")
        guard [40, 64].contains(id.utf8.count), id.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              try git(["merge-base", "--is-ancestor", id, "HEAD"]).code == 0 else {
            throw IDEError("That commit is no longer in the current branch.")
        }
        var answer = try patch(nil, id)
        answer["title"] = try git(["show", "--no-patch", "--format=%s", id, "--"]).checked().trimmingCharacters(in: .newlines)
        return answer
    }

    private func lineAuthors(_ args: Payload) throws -> Payload {
        let path = try args.string("path")
        _ = try workspace.read(path)
        let raw = try git(["blame", "--line-porcelain", "--no-textconv", "HEAD", "--", path]).checked()
        var lines = [Payload]()
        var id = "", author = "", title = "", time: Int64 = 0
        for line in raw.split(separator: "\n", omittingEmptySubsequences: false) {
            if line.hasPrefix("\t") {
                lines.append(["id": id, "author": author, "title": title, "time": time, "source": String(line.dropFirst())])
            } else if line.hasPrefix("author ") {
                author = String(line.dropFirst(7))
            } else if line.hasPrefix("author-time ") {
                time = Int64(line.dropFirst(12)) ?? 0
            } else if line.hasPrefix("summary ") {
                title = String(line.dropFirst(8))
            } else if let word = line.split(separator: " ").first, [40, 64].contains(word.count), word.allSatisfy(\.isHexDigit) {
                id = String(word)
            }
        }
        return ["lines": lines]
    }

    func execute(_ op: String, _ args: Payload) throws -> Payload {
        switch op {
        case "check", "test", "build": return try compile(op, args)
        case "githubList", "githubDetail", "githubFiles", "githubDiscussion", "githubCreate", "githubReview":
            return try github(op,args)
        case "gitRemoteList", "gitRemotePlan", "gitRemoteEdit": return try remoteSettings(op,args)
        case "gitFetch", "gitPushPlan", "gitPush": return try remoteOperation(op,args)
        case "gitOverview", "gitPlan", "gitApply", "gitConflict", "gitResolve", "gitHunks",
             "gitApplyHunk", "gitHistory", "gitReview":
            return try repository(op, args)
        case "gitBranches", "gitSwitch", "gitCompare", "gitInspect", "gitBlame",
             "gitStatus", "gitLog", "gitDiff", "stage", "unstage", "commit": try checkRepository()
        default: throw IDEError("Unsupported local operation.")
        }
        if ["gitBranches", "gitSwitch", "gitCompare"].contains(op) { return try branch(op, args) }
        if op == "gitInspect" { return try inspectCommit(args) }
        if op == "gitBlame" { return try lineAuthors(args) }
        if op == "gitLog" {
            return try git(["log", "-40", "--date=short", "--pretty=format:%H%x09%ad%x09%an%x09%s", "--no-color"]).payload
        }
        let snapshot = try status()
        let visible = snapshot.changes.filter(\.supported)
        if op == "gitStatus" {
            return ["branch": snapshot.branch, "files": visible.map(\.payload), "hidden": snapshot.changes.count - visible.count,
                    "indexVersion": try indexVersion(snapshot.branch)]
        }
        if op == "commit" {
            let message = try args.string("message").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !message.isEmpty, !message.contains("\0"), message.utf8.count <= 16384 else {
                throw IDEError("Enter a commit message up to 16 KB.")
            }
            let staged = snapshot.changes.filter { ![" ", "?"].contains($0.index) }
            guard !staged.isEmpty else { throw IDEError("Stage at least one change first.") }
            guard staged.allSatisfy(\.supported) else {
                throw IDEError("Other staged changes are outside this editor. Review them in your Git client first.")
            }
            let identity = try commitIdentity()
            if args["indexVersion"] != nil {
                let reviewed = try args.string("indexVersion")
                guard try indexVersion(snapshot.branch) == reviewed else {
                    throw IDEError("Staged files changed since this review. Review them again before committing.")
                }
            }
            return try git(["commit", "--no-gpg-sign", "--message", message], identity: identity).payload
        }
        let path = try args.string("path")
        _ = try Workspace.parts(path)
        guard let change = visible.first(where: { $0.path == path }) else {
            throw IDEError("This change is no longer available. Refresh source control.")
        }
        let paths = change.originalPath.isEmpty ? [path] : [path, change.originalPath]
        if op == "unstage" {
            // The pathspec form only edits the index, including on an unborn branch.
            return try git(["reset", "-q", "--"] + paths).payload
        }
        if change.worktree != "D", change.index != "D" || change.worktree != " " {
            _ = try workspace.read(path)
        }
        if op == "stage" {
            return try git(["add", "--", path]).payload
        }
        let staged = args["staged"] as? Bool ?? false
        let diff = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"]
        if change.index == "?", !staged {
            var result = try git(diff + ["--no-index", "--", "/dev/null", path])
            if result.code == 1 { result.code = 0 }
            return result.payload
        }
        return try git(diff + (staged ? ["--cached"] : []) + ["--"] + paths).payload
    }
}
