import Foundation
import Darwin

private func require(_ passed: @autoclosure () throws -> Bool, _ label: String) throws {
    if try !passed() { throw IDEError("Fixture failed • " + label) }
}

private func rejects(_ label: String, _ body: () throws -> Any) throws {
    do { _ = try body() } catch { return }
    throw IDEError("Fixture unexpectedly accepted " + label)
}

@main
struct Fixtures {
    static func main() {
        do { try run() }
        catch { fputs("\(error.localizedDescription)\n", stderr); exit(1) }
    }

    static func run() throws {
        let files = FileManager.default
        let sandbox = files.temporaryDirectory.appendingPathComponent("cradle-native-ide-tests-\(UUID().uuidString)", isDirectory: true)
        try files.createDirectory(at: sandbox, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? files.removeItem(at: sandbox) }
        try operations(sandbox)
        try watching(sandbox)
        let folder = sandbox.appendingPathComponent("Local Workspace", isDirectory: true)
        try files.createDirectory(at: folder, withIntermediateDirectories: false)
        let project = try Workspace(selection: folder)
        let tools = LocalTools(workspace: project, compiler: URL(fileURLWithPath: CommandLine.arguments[1]), products: sandbox.appendingPathComponent("build"))
        let path = "src/Quiet Hours.cradle"
        let text = "const twice = (x: number) -> number -> x * 2\nexport { twice }\ntest \"works\" { twice(2) == 4 }\n"
        let fresh: Payload = ["path": path, "text": text, "version": NSNull()]
        _ = try project.save(fresh)
        let read = try project.read(path)
        try require(try read.string("text") == text, "UTF-8 round trip")
        let group = try project.readBatch([path,"../private.md",".env","missing.java",path])["files"] as? [Payload] ?? []
        try require(group.count == 5 && group[0]["version"] as? String == read["version"] as? String &&
                    group[1...3].allSatisfy { $0["error"] != nil && $0["text"] == nil } &&
                    group[4]["text"] as? String == text, "Ordered, scoped batch with partial failures")
        try rejects("oversized batch") { try project.readBatch(Array(repeating:path, count:65)) }
        try rejects("empty batch") { try project.readBatch([]) }
        let large = String(repeating: "é", count: 550_000)
        _ = try project.save(["path":"oversize.txt","text":large,"version":NSNull()])
        let first = try project.readBatch([path,"oversize.txt",path])["files"] as? [Payload]
        let second = try project.readBatch(["oversize.txt",path])["files"] as? [Payload]
        try require(first?.count == 1 && second?.count == 1 && second?.first?["text"] as? String == large, "Batch byte limit")
        try files.removeItem(at:folder.appendingPathComponent("oversize.txt"))
        try rejects("create over existing") { try project.save(fresh) }
        try rejects("stale content version") { try project.save(["path": path, "text": "", "version": "expired"]) }
        try rejects("missing version") { try project.save(["path": path, "text": ""]) }
        try rejects("NUL data") { try project.save(["path": "bad.js", "text": "\0", "version": NSNull()]) }
        let updated = text + "// Revised · 🌌\n"
        let next = try project.save(["path": path, "text": updated, "version": read["version"]!])
        try rejects("stale after editor save") { try project.save(read) }
        try require(try project.read(path).string("text") == updated, "rejected save left bytes intact")
        let opened = try Workspace(selection: folder.appendingPathComponent(path))
        try require(opened.selected == "Quiet Hours.cradle", "Open Document selection")
        let secret = sandbox.appendingPathComponent("outside.json")
        try Data("untouched".utf8).write(to: secret)
        try files.createSymbolicLink(at: folder.appendingPathComponent("external.json"), withDestinationURL: secret)
        try files.createSymbolicLink(at: folder.appendingPathComponent("outside"), withDestinationURL: sandbox)
        try files.linkItem(at: secret, to: folder.appendingPathComponent("hard.json"))
        for name in ["../outside.json", "src/../../outside.json", secret.path, ".keys/foo.json", ".env", ".git/config",
                     "external.json", "outside/outside.json", "hard.json", "a\\b.json", "out/file.wasm", "image.png"] {
            try rejects("read " + name) { try project.read(name) }
            try rejects("write " + name) { try project.save(["path": name, "text": "bad", "version": NSNull()]) }
        }
        try require(try String(contentsOf: secret, encoding: .utf8) == "untouched", "outside bytes unchanged")
        let tree = try project.tree()
        try require((tree["files"] as? [Payload])?.count == 1, "tree excludes links and metadata • \(tree)")
        for entry in ["hard.json", "external.json", "outside"] { try files.removeItem(at: folder.appendingPathComponent(entry)) }
        for ext in ["md", "txt", "html", "js", "mjs", "ts", "css", "svg"] {
            let sample = "Check.<tag>" + ext
            let file = "web/file." + ext
            _ = try project.save(["path": file, "text": sample, "version": NSNull()])
            try require(try project.read(file).string("text") == sample, "raw text " + ext)
        }
        let manifest = #"{"projects":{"sample":"src/Quiet Hours.cradle"}}"#
        _ = try project.save(["path": "cradle.json", "text": manifest, "version": NSNull()])
        let hidden = folder.appendingPathComponent(".secrets")
        try files.createDirectory(at: hidden, withIntermediateDirectories: false)
        try text.write(to: hidden.appendingPathComponent("data.cradle"), atomically: true, encoding: .utf8)
        try rejects("hidden project") { try Workspace(selection: hidden) }
        try files.linkItem(at: hidden.appendingPathComponent("data.cradle"), to: folder.appendingPathComponent("link.cradle"))
        for (name, source) in [("hidden", ".secrets/data.cradle"), ("hard", "link.cradle")] {
            let file = name + ".cradle.json"
            let body = #"{"projects":{"module":"\#(source)"}}"#
            _ = try project.save(["path": file, "text": body, "version": NSNull()])
            try rejects("manifest references " + name) { try tools.execute("check", ["path": file]) }
        }
        for op in ["check", "test", "build"] {
            let result = try tools.execute(op, ["path": op == "check" ? path : "cradle.json"])
            try require(result["code"] as? Int32 == 0, "\(op) • \(result)")
            if op == "build" {
                let bytes = try Data(contentsOf: URL(fileURLWithPath: result.string("artifact")))
                try require(Array(bytes.prefix(4)) == [0, 97, 115, 109], "Wasm artifact")
            }
        }
        try rejects("unsupported command") { try tools.execute("shell", [:]) }
        try rejects("non-Cradle build") { try tools.execute("build", ["path": "web/file.js"]) }
        try rejects("Git outside repository") { try tools.execute("gitStatus", [:]) }
        print("Files • atomic nested creation, stale edits, symlinks, hard links, raw web text, Cradle check/test/build passed.")

        // This empty repository never has a remote, user configuration or
        // a containing project. Every staged change is synthetic test data.
        func fixtureGit(_ arguments: [String]) throws {
            let task = Process()
            task.executableURL = URL(fileURLWithPath: "/usr/bin/git")
            task.currentDirectoryURL = folder
            task.environment = ["HOME": sandbox.path, "PATH": "/usr/bin:/bin", "GIT_CONFIG_GLOBAL": "/dev/null",
                                "GIT_CONFIG_NOSYSTEM": "1", "GIT_ALLOW_PROTOCOL": "", "GIT_CEILING_DIRECTORIES": sandbox.path]
            task.arguments = arguments
            try task.run()
            task.waitUntilExit()
            try require(task.terminationStatus == 0, "fixture initialization")
        }
        try fixtureGit(["init", "-q", "-b", "test", "--template="])
        try fixtureGit(["config", "--local", "user.name", "Local Fixture"])
        try fixtureGit(["config", "--local", "user.email", "fixture@example.invalid"])
        let git = try tools.execute("gitStatus", [:])
        try require(git["branch"] as? String == "test", "initial branch")
        func success(_ op: String, _ extra: Payload = [:]) throws -> String {
            var args = extra
            args["path"] = path
            let result = try tools.execute(op, args)
            try require(result["code"] as? Int32 == 0, "\(op) • \(result)")
            return try result.string("stdout")
        }
        try require(try success("gitDiff").contains("twice"), "untracked content")
        _ = try success("stage")
        try require(try success("gitDiff", ["staged": true]).contains("twice"), "staged diff")
        _ = try success("unstage")
        try require(try project.read(path).string("text") == updated, "unstage keeps the file")
        _ = try success("stage")
        let initialIndex = try tools.execute("gitStatus", [:]).string("indexVersion")
        _ = try success("commit", ["message": "Initial fixture", "indexVersion": initialIndex])
        try require(try success("gitLog").contains("Initial fixture"), "local log")
        let firstChange = try project.save(["path": path, "version": next["version"]!, "text": text])
        try require(try success("gitDiff").contains("Revised"), "working diff")
        _ = try success("stage")
        let reviewed = try tools.execute("gitStatus", [:]).string("indexVersion")
        let revised = try project.save(["path": path, "version": firstChange["version"]!, "text": text + "// New content\n"])
        try require(try tools.execute("gitStatus", [:]).string("indexVersion") == reviewed, "worktree-only edit keeps review")
        try fixtureGit(["add", "--", path])
        try rejects("stale review, same staged path") {
            try success("commit", ["message": "Outdated fixture", "indexVersion": reviewed])
        }
        try require(try !success("gitLog").contains("Outdated fixture"), "stale review never committed")
        _ = try project.save(["path": path, "version": revised["version"]!, "text": text])
        _ = try success("unstage")
        try require(try project.read(path).string("text") == text, "index reset retains changes")
        try fixtureGit(["config", "--local", "filter.fixture.clean", "disabled"])
        try rejects("git filters") { try tools.execute("gitStatus", [:]) }
        print("Git • isolated local status, untracked/staged/worktree diff, stage, unstage, stale review, commit and log passed.")
    }

    static func operations(_ sandbox: URL) throws {
        let files = FileManager.default
        let root = sandbox.appendingPathComponent("Operations", isDirectory: true)
        try files.createDirectory(at: root, withIntermediateDirectories: false)
        let project = try Workspace(selection: root)
        let created = try project.makeFolder("one/two")
        try require(created["folders"] as? [String] == ["one", "one/two"], "new nested folders")
        for name in ["one", "one/two", ".keys", "one/.git", "../escape", "node_modules/demo", "New.app"] {
            try rejects("invalid folder " + name) { try project.makeFolder(name) }
        }
        let path = "one/two/demo.cradle"
        let original = try project.save(["path": path, "text": "draft", "version": NSNull()])
        let opened = try Workspace(selection: root.appendingPathComponent(path))
        let file = try project.metadata(path), folder = try project.metadata("one")
        try require(try file.string("version") == original.string("version") && file.string("kind") == "file", "file stat")
        try require(try folder.string("kind") == "folder", "folder stat")
        let revised = try project.save(["path": path, "text": "revision", "version": file["version"]!])
        try rejects("stale directory move") { try project.move(folder.merging(["to":"other"]) { _, v in v }) }
        try rejects("stale file move") { try project.move(file.merging(["to":"elsewhere.cradle"]) { _, v in v }) }

        // Use a private stand-in for Finder's Trash so tests never touch it.
        let recycled = sandbox.appendingPathComponent("Recycled", isDirectory: true)
        try files.createDirectory(at: recycled, withIntermediateDirectories: false)
        var calls = 0
        func recycle(_ source: URL) throws -> URL {
            calls += 1
            let destination = recycled.appendingPathComponent("item-\(calls)")
            try files.moveItem(at: source, to: destination)
            return destination
        }
        try rejects("stale file trash") { try project.trash(file, using: recycle) }
        try rejects("stale directory trash") { try project.trash(folder, using: recycle) }
        try require(calls == 0, "stale requests never reached Trash")
        let rootLink = root.appendingPathComponent("escape")
        try files.createSymbolicLink(at: rootLink, withDestinationURL: sandbox)
        let inside = root.appendingPathComponent("one/link")
        try files.createSymbolicLink(at: inside, withDestinationURL: sandbox)
        try rejects("directory with symlink") { try project.metadata("one") }
        try rejects("symlink as source") { try project.metadata("escape") }
        try rejects("mkdir outside project") { try project.makeFolder("escape/out") }
        try files.removeItem(at: inside)
        let hidden = root.appendingPathComponent("one/.env")
        try Data("fixture".utf8).write(to: hidden)
        try rejects("directory with hidden content") { try project.metadata("one") }
        try files.removeItem(at: hidden)
        let blocked = root.appendingPathComponent("one/asset.dat")
        try Data([0]).write(to: blocked)
        try rejects("directory with unsupported content") { try project.metadata("one") }
        try files.removeItem(at: blocked)
        _ = try project.save(["path": "existing.txt", "text": "keep", "version": NSNull()])
        for target in ["../escape.txt", "escape/out.txt", "existing.txt", ".hidden.txt", "unsafe.dat", "missing/file.txt"] {
            try rejects("invalid move " + target) {
                try project.move(["path": path, "to": target, "version": revised["version"]!])
            }
        }
        try require(try project.read("existing.txt").string("text") == "keep", "move never overwrites")
        let info = try opened.move(["path":"demo.cradle", "to":"pinned.cradle",
                                    "version":opened.read("demo.cradle").string("version")])
        try require(try info.string("path") == "pinned.cradle", "move updates open document")
        let one = try project.metadata("one")
        try rejects("move to descendant") { try project.move(["path":"one", "to":"one/two/nested", "version":one["version"]!]) }
        let deep = Array(repeating: "sub", count: 46).joined(separator: "/")
        _ = try project.makeFolder(deep)
        try rejects("move hides deeply nested child") {
            try project.move(["path":"one", "to":deep + "/new", "version":one["version"]!])
        }
        let moved = try project.move(["path":"one", "to":"drafts", "version":one["version"]!])
        try require((moved["folders"] as? [String])?.filter { $0.hasPrefix("drafts") } == ["drafts", "drafts/two"], "folder move and listing")
        let trashed = try project.trash(project.metadata("drafts"), using: recycle)
        let token = try trashed.string("undoToken")
        try require((trashed["folders"] as? [String])?.contains("drafts") == false, "folder no longer visible")
        try rejects("restore by arbitrary path") { try project.restore(root.path) }
        try rejects("restore in a new session") { try Workspace(selection: root).restore(token) }
        _ = try project.makeFolder("drafts")
        try rejects("restore overwriting a new folder") { try project.restore(token) }
        _ = try project.move(["path":"drafts", "to":"replacement", "version":project.metadata("drafts").string("version")])
        let archived = recycled.appendingPathComponent("item-1/two/pinned.cradle")
        try Data("changed".utf8).write(to: archived)
        try rejects("changed after trash") { try project.restore(token) }
        try Data("revision".utf8).write(to: archived)
        _ = try project.restore(token)
        try rejects("reuse undo token") { try project.restore(token) }
        let restored = "drafts/two/pinned.cradle"
        try require(try project.read(restored).string("text") == "revision", "restored tree")
        let deletedFile = try project.trash(project.metadata(restored), using: recycle)
        _ = try project.restore(deletedFile.string("undoToken"))
        try require(try project.read(restored).string("text") == "revision", "restored file")
        print("Folder operations • nested creation, exclusive moves, stale subtree guards, safe Trash and scoped restore passed.")
    }

    static func watching(_ sandbox: URL) throws {
        let files = FileManager.default
        let root = sandbox.appendingPathComponent("Watching", isDirectory: true)
        try files.createDirectory(at: root, withIntermediateDirectories: false)
        let project = try Workspace(selection: root)
        let suite = "dev.cradle.impulse.tests.\(UUID().uuidString)"
        guard let defaults = UserDefaults(suiteName: suite) else { throw IDEError("Cannot create isolated defaults.") }
        defer { defaults.removePersistentDomain(forName: suite) }
        let memory = WorkspaceMemory(defaults: defaults)
        memory.remember(project.root)
        try require(memory.previous()?.path == project.root.path, "last project bookmark")
        memory.forget()
        try require(memory.previous() == nil, "starter forgets previous project")
        let link = root.appendingPathComponent("link")
        try files.createSymbolicLink(at: link, withDestinationURL: sandbox)
        for path in [".secret.txt", ".git/index.txt", "link/out.txt", "node_modules/hidden.js", "binary.jpg", "../out.txt"] {
            try require(!project.isVisibleEvent(path, directory: false), "hidden change " + path)
        }
        let queue = DispatchQueue(label: "dev.cradle.impulse.tests.events")
        let got = DispatchSemaphore(value: 0)
        var results = [Payload]()
        let watcher = ProjectWatcher(workspace: project, queue: queue) { batch in
            results.append(batch)
            if (batch["changes"] as? [String] ?? []).contains("live/test.cradle") { got.signal() }
        }
        try require(queue.sync { watcher.start() }, "start FSEvents")
        defer { queue.sync { watcher.stop() } }
        try Data("outside".utf8).write(to: sandbox.appendingPathComponent("out.txt"))
        try Data("private".utf8).write(to: root.appendingPathComponent(".secret.txt"))
        try Data().write(to: root.appendingPathComponent("binary.jpg"))
        _ = try project.save(["path":"live/test.cradle", "text":"sample", "version":NSNull()])
        try require(got.wait(timeout: .now() + 5) == .success, "editor save notification")
        try Data("external".utf8).write(to: root.appendingPathComponent("live/test.cradle"))
        try require(got.wait(timeout: .now() + 5) == .success, "external change notification")
        let batches = queue.sync { watcher.stop(); return results }
        try require(batches.contains { $0["rescan"] as? Bool == true }, "structural rescan")
        for batch in batches {
            try require(try batch.string("root") == project.root.path, "event root")
            let paths = batch["changes"] as? [String] ?? []
            try require(paths.allSatisfy { ["live", "live/test.cradle"].contains($0) }, "unrelated event \(paths)")
        }
        try Data("after stop".utf8).write(to: root.appendingPathComponent("live/test.cradle"))
        try require(got.wait(timeout: .now() + 0.45) == .timedOut, "watcher stops on forget")
        print("Watching • scoped FSEvents, external writes, hidden paths, stop and isolated bookmark/forget passed.")
    }
}
