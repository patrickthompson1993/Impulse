import Foundation
import CryptoKit
import Darwin
import UniformTypeIdentifiers

typealias Payload = [String: Any]

struct IDEError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
    static func system(_ operation: String, _ number: Int32 = errno) -> IDEError {
        IDEError("\(operation) • \(String(cString: strerror(number)))")
    }
}

extension Dictionary where Key == String, Value == Any {
    func string(_ key: String) throws -> String {
        guard let value = self[key] as? String else { throw IDEError("Missing \(key).") }
        return value
    }
}

/// A folder selected with AppKit is the only read/write capability. Hold its
/// directory descriptor for the session. Traverse each component with openat
/// so a link substituted after enumeration cannot redirect a later save.
final class Workspace {
    static let extensions = Set(["cradle", "json", "md", "txt", "html", "css", "js", "mjs", "ts", "svg", "java", "kt", "kts", "gradle", "xml", "toml", "properties", "groovy", "cjs", "jsx", "tsx", "yaml", "yml", "sql", "http", "rest", "rs", "swift", "py", "rb", "sh", "ps1"])
    static let empty: Payload = ["name": "", "root": "", "path": "", "files": [], "folders": [], "truncated": false]
    static let maxBytes = 4 * 1024 * 1024
    private static let ignored = Set(["node_modules", "target", "deriveddata", "__pycache__", "vendor", "build", "out", "local.properties", "gradle.properties"])
    private static let dirFlags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
    let root: URL
    private(set) var selected: String
    private let descriptor: Int32
    private var undo = [String: Recycled]()

    init(selection: URL) throws {
        guard selection.isFileURL else { throw IDEError("Choose a local project.") }
        let values = try selection.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey, .isRegularFileKey])
        guard values.isSymbolicLink != true, values.isDirectory == true || values.isRegularFile == true else {
            throw IDEError("Choose a real folder or text file. Symbolic links are skipped.")
        }
        let folder = values.isDirectory == true
        // FSEvents and bookmarks report physical paths. Foundation can
        // shorten /private/var to /var even after resolving symlinks.
        let directory = folder ? selection : selection.deletingLastPathComponent()
        var chosen = stat()
        guard lstat(directory.path, &chosen) == 0, chosen.st_mode & S_IFMT == S_IFDIR,
              chosen.st_flags & UInt32(UF_HIDDEN) == 0 else {
            throw IDEError("Choose a visible local folder. Links and hidden folders are unavailable.")
        }
        guard let physical = realpath(directory.path, nil) else { throw IDEError.system("Cannot resolve the project folder") }
        defer { free(physical) }
        root = URL(fileURLWithPath: String(cString: physical), isDirectory: true)
        selected = folder ? "" : selection.lastPathComponent
        guard root.path != "/", !root.lastPathComponent.hasPrefix(".") else {
            throw IDEError("Choose a visible project folder inside this volume.")
        }
        descriptor = open(root.path, Self.dirFlags)
        guard descriptor >= 0 else { throw IDEError.system("Cannot open this project") }
        var opened = stat()
        guard fstat(descriptor, &opened) == 0, opened.st_ino == chosen.st_ino, opened.st_dev == chosen.st_dev else {
            throw IDEError("The selected project moved. Choose it again.")
        }
        if !folder { _ = try read(selected) }
    }

    deinit { if descriptor >= 0 { close(descriptor) } }

    func checkRoot() throws {
        var actual = stat(), original = stat()
        guard fstat(descriptor, &original) == 0,
              lstat(root.path, &actual) == 0, original.st_dev == actual.st_dev,
              original.st_ino == actual.st_ino, actual.st_flags & UInt32(UF_HIDDEN) == 0 else {
            throw IDEError("This folder moved or changed. Choose it again to continue.")
        }
    }

    /// Bound enumerations in case a home folder rather than a project was chosen.
    func tree() throws -> Payload {
        try checkRoot()
        let keys: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey, .isRegularFileKey, .isPackageKey]
        guard let iterator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: Array(keys),
                 options: [.skipsHiddenFiles, .skipsPackageDescendants]) else {
            throw IDEError("The project folder could not be read.")
        }
        var entries = [(path: String, size: Int, diskStamp: String)]()
        var folders = [String]()
        var visited = 0, truncated = false
        for case let url as URL in iterator {
            visited += 1
            if visited > 200_000 { truncated = true; break }
            guard let properties = try? url.resourceValues(forKeys: keys), properties.isSymbolicLink != true else { continue }
            let relative = url.pathComponents.suffix(iterator.level).joined(separator: "/")
            if properties.isDirectory == true {
                if properties.isPackage == true || (try? Self.parts(relative, textOnly: false)) == nil {
                    iterator.skipDescendants()
                } else if folders.count < 50_000 { folders.append(relative) }
                else { truncated = true; break }
                continue
            }
            var metadata = stat()
            guard properties.isRegularFile == true,
                  Self.extensions.contains(url.pathExtension.lowercased()),
                  lstat(url.path, &metadata) == 0, metadata.st_nlink == 1,
                  metadata.st_size <= Self.maxBytes else { continue }
            if (try? Self.parts(relative)) != nil {
                guard entries.count < 50_000 else { truncated = true; break }
                entries.append((relative, Int(metadata.st_size), Self.diskStamp(metadata)))
            }
        }
        if !selected.isEmpty, !entries.contains(where: { $0.path == selected }) {
            if let result = try? read(selected) {
                if entries.count == 50_000 { entries.removeLast(); truncated = true }
                entries.append((selected, (result["text"] as? String)?.utf8.count ?? 0, result["diskStamp"] as? String ?? ""))
            } else { selected = "" }
        }
        let files = entries.sorted { $0.path.localizedStandardCompare($1.path) == .orderedAscending }
            .map { ["path": $0.path, "size": $0.size, "diskStamp": $0.diskStamp] as Payload }
        return ["name": root.lastPathComponent, "root": root.path, "path": selected, "files": files,
                "folders": folders.sorted { $0.localizedStandardCompare($1) == .orderedAscending }, "truncated": truncated]
    }

    private static func allowedName(_ name: String) -> Bool {
        guard !name.isEmpty, !name.hasPrefix("."), name.utf8.count <= 255,
              !ignored.contains(name.lowercased()) else { return false }
        if !name.contains(".") { return true }
        let ext = (name as NSString).pathExtension.lowercased()
        if ext.isEmpty || extensions.contains(ext) { return true }
        let type = UTType(filenameExtension: ext, conformingTo: .directory)
        return type?.conforms(to: .package) != true && type?.conforms(to: .bundle) != true
    }

    static func parts(_ path: String, textOnly: Bool = true) throws -> [String] {
        let names = path.components(separatedBy: "/")
        guard !path.isEmpty, path.utf8.count <= 1024, names.count <= 48,
              !path.contains("\\"), !path.contains(":"), path.rangeOfCharacter(from: .controlCharacters) == nil,
              names.allSatisfy(allowedName) else {
            throw IDEError("Use a relative path inside this project. Hidden paths, packages and links are unavailable.")
        }
        if textOnly && !extensions.contains((path as NSString).pathExtension.lowercased()) {
            throw IDEError("Choose a Cradle, JSON, Markdown, web source or plain text file.")
        }
        return names
    }

    private func parent<T>(_ path: String, create: Bool = false, textOnly: Bool = true,
                           _ body: (Int32, String) throws -> T) throws -> T {
        let components = try Self.parts(path, textOnly: textOnly)
        try checkRoot()
        var dir = fcntl(descriptor, F_DUPFD_CLOEXEC, 0)
        guard dir >= 0 else { throw IDEError.system("Cannot access this project") }
        defer { close(dir) }
        for component in components.dropLast() {
            var next = openat(dir, component, Self.dirFlags)
            if next < 0 && errno == ENOENT && create {
                guard mkdirat(dir, component, 0o755) == 0 || errno == EEXIST else {
                    throw IDEError.system("Could not create \(component)")
                }
                next = openat(dir, component, Self.dirFlags)
            }
            guard next >= 0 else { throw IDEError.system("Cannot use \(component)") }
            var metadata = stat()
            guard fstat(next, &metadata) == 0, metadata.st_flags & UInt32(UF_HIDDEN) == 0 else {
                close(next)
                throw IDEError("Choose a visible project subfolder.")
            }
            close(dir)
            dir = next
        }
        return try body(dir, components.last!)
    }

    private struct Revision {
        let text: String
        let version: String
        let diskStamp: String
        let mode: mode_t
    }

    /// Quick rescan hint only. Save, sync, rename and refactor always use the
    /// source revision from the descriptor-relative read.
    private static func diskStamp(_ info: stat) -> String {
        let m = info.st_mtimespec, c = info.st_ctimespec
        return "\(info.st_dev):\(info.st_ino):\(info.st_size):\(m.tv_sec).\(m.tv_nsec):\(c.tv_sec).\(c.tv_nsec)"
    }

    private func stamp(_ path: String, _ bytes: Data) -> String {
        var digest = SHA256()
        digest.update(data: Data((root.path + "\0" + path + "\0").utf8))
        digest.update(data: bytes)
        return Data(digest.finalize()).base64EncodedString()
    }

    private func revision(_ dir: Int32, _ name: String, _ path: String) throws -> Revision? {
        let fd = openat(dir, name, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
        if fd < 0 && errno == ENOENT { return nil }
        guard fd >= 0 else { throw IDEError.system("Cannot read \(name)") }
        defer { close(fd) }
        var metadata = stat()
        guard fstat(fd, &metadata) == 0, (metadata.st_mode & S_IFMT) == S_IFREG, metadata.st_nlink == 1,
              metadata.st_flags & UInt32(UF_HIDDEN) == 0 else {
            throw IDEError("Only ordinary unlinked text files can be edited.")
        }
        guard metadata.st_size <= Self.maxBytes else { throw IDEError("Choose a text file up to 4 MB.") }
        let input = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
        let bytes = try input.read(upToCount: Self.maxBytes + 1) ?? Data()
        guard bytes.count <= Self.maxBytes, !bytes.contains(0), let text = String(data: bytes, encoding: .utf8) else {
            throw IDEError("This file must be UTF-8 text up to 4 MB.")
        }
        var after = stat()
        guard fstat(fd, &after) == 0, Self.diskStamp(after) == Self.diskStamp(metadata) else {
            throw IDEError("The file changed while it was being read. Refresh and retry.")
        }
        return Revision(text: text, version: stamp(path, bytes), diskStamp: Self.diskStamp(after), mode: metadata.st_mode & 0o777)
    }

    func read(_ path: String) throws -> Payload {
        try parent(path) { dir, name in
            guard let current = try revision(dir, name, path) else { throw IDEError("File no longer exists. Refresh the project.") }
            return ["path": path, "text": current.text, "version": current.version, "diskStamp": current.diskStamp, "size": current.text.utf8.count]
        }
    }

    /// Fewer WebKit round trips while indexing. Each path still goes through
    /// the same scoped, descriptor-relative read and revision as an editor tab.
    /// Return a prefix when the batch is full. A single larger document can
    /// always make progress, subject to the normal per-file size limit.
    func readBatch(_ paths: [String]) throws -> Payload {
        guard (1...64).contains(paths.count) else { throw IDEError("Read between 1 and 64 files at a time.") }
        var files = [Payload]()
        var bytes = 0
        for path in paths {
            do {
                let result = try read(path)
                let size = try result.string("text").utf8.count
                if !files.isEmpty && bytes + size > 1_048_576 { break }
                files.append(result)
                bytes += size
                if bytes >= 1_048_576 { break }
            } catch {
                files.append(["path":path, "error":error.localizedDescription])
            }
        }
        return ["files":files]
    }

    /// A filesystem notification is only a hint. Check every visible path
    /// component through the original descriptor before exposing a filename.
    func isVisibleEvent(_ path: String, directory: Bool) -> Bool {
        (try? parent(path, textOnly: !directory) { dir, name in
            var info = stat()
            if fstatat(dir, name, &info, AT_SYMLINK_NOFOLLOW) != 0 { return errno == ENOENT }
            guard info.st_flags & UInt32(UF_HIDDEN) == 0 else { return false }
            if directory { return info.st_mode & S_IFMT == S_IFDIR }
            return info.st_mode & S_IFMT == S_IFREG && info.st_nlink == 1 && info.st_size <= Self.maxBytes
        }) ?? false
    }

    /// The bundled CLI also checks paths. Apply the editor's stricter checks
    /// on hidden files and hard links to every module it would open by name.
    func validateSources(_ path: String) throws {
        let entry = try read(path)
        if path.hasSuffix(".cradle") { return }
        struct Manifest: Decodable { let projects: [String: String] }
        let bytes = Data(try entry.string("text").utf8)
        // Leave malformed manifests and count errors to the CLI's diagnostics.
        guard bytes.count <= 64 * 1024,
              let manifest = try? JSONDecoder().decode(Manifest.self, from: bytes),
              (1...64).contains(manifest.projects.count) else { return }
        let parent = try Self.parts(path).dropLast()
        for source in manifest.projects.values where source.hasSuffix(".cradle") {
            let file = (Array(parent) + [source]).joined(separator: "/")
            _ = try read(file)
        }
    }

    /// Null versions only create new files. A client must have read the
    /// currently stored bytes before an existing file can be replaced.
    func save(_ args: Payload) throws -> Payload {
        let path = try args.string("path"), text = try args.string("text")
        guard args["version"] is NSNull || args["version"] is String else {
            throw IDEError("Read this file before saving. Use null to create a new file.")
        }
        let expected = args["version"] as? String
        let bytes = Data(text.utf8)
        guard bytes.count <= Self.maxBytes, !bytes.contains(0) else { throw IDEError("Save UTF-8 text up to 4 MB.") }
        return try parent(path, create: expected == nil) { dir, name in
            let old = try revision(dir, name, path)
            let changed = IDEError("This file changed on disk. Reopen it or save your edits to a new file.")
            guard old?.version == expected else { throw changed }
            let version = stamp(path, bytes)
            var result: Payload = ["path": path, "version": version, "size": bytes.count]
            if version == expected {
                result["diskStamp"] = old?.diskStamp
                return result
            }

            let temporary = ".cradle-\(UUID().uuidString).tmp"
            let fd = openat(dir, temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
            guard fd >= 0 else { throw IDEError.system("Cannot prepare this file") }
            defer { close(fd); unlinkat(dir, temporary, 0) }
            let output = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
            try output.write(contentsOf: bytes)
            if let old, fchmod(fd, old.mode) != 0 { throw IDEError.system("Cannot preserve file permissions") }
            try output.synchronize()
            try checkRoot()
            guard try revision(dir, name, path)?.version == expected else { throw changed }
            let resultCode = old == nil
                ? renameatx_np(dir, temporary, dir, name, UInt32(RENAME_EXCL))
                : renameat(dir, temporary, dir, name)
            guard resultCode == 0 else { throw IDEError.system("Cannot save \(name)") }
            var after = stat()
            if fstat(fd, &after) == 0 { result["diskStamp"] = Self.diskStamp(after) }
            return result
        }
    }
}

// MARK: - Explicit file operations

extension Workspace {
    private struct Item {
        let folder: Bool
        let version: String
        let device: dev_t
        let inode: ino_t

        func sameFile(as metadata: stat) -> Bool {
            metadata.st_dev == device && metadata.st_ino == inode
        }
    }

    private struct Recycled {
        let path: String
        let location: URL
        let item: Item
    }

    private struct Budget {
        var entries = 10_000
        var bytes = 64 * 1024 * 1024
    }

    /// Read only through the directory descriptors. Never move or trash a
    /// container with links, hidden entries or data absent from the editor.
    /// A directory revision includes each descendant's name, type and bytes.
    private func inspect(_ dir: Int32, _ name: String, _ path: String, _ budget: inout Budget, to: String?) throws -> Item {
        budget.entries -= 1
        guard budget.entries >= 0 else { throw IDEError("Manage folders with over 10,000 entries in Finder.") }
        _ = try Self.parts(path, textOnly: false)
        if let to { _ = try Self.parts(to, textOnly: false) }
        var info = stat()
        guard fstatat(dir, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else { throw IDEError.system("Cannot inspect \(path)") }
        guard info.st_flags & UInt32(UF_HIDDEN) == 0 else { throw IDEError("This folder contains hidden items. Use Finder.") }
        switch info.st_mode & S_IFMT {
        case S_IFREG:
            _ = try Self.parts(path)
            budget.bytes -= Int(info.st_size)
            guard budget.bytes >= 0 else { throw IDEError("Manage folders over 64 MB in Finder.") }
            guard let current = try revision(dir, name, path) else { throw IDEError("Refresh the project and try again.") }
            return Item(folder: false, version: current.version, device: info.st_dev, inode: info.st_ino)
        case S_IFDIR:
            let fd = openat(dir, name, Self.dirFlags)
            guard fd >= 0 else { throw IDEError.system("Cannot enter \(path)") }
            guard let listing = fdopendir(fd) else {
                let error = IDEError.system("Cannot list \(path)")
                close(fd)
                throw error
            }
            defer { closedir(listing) }
            var names = [String]()
            while true {
                errno = 0
                guard let entry = readdir(listing) else {
                    guard errno == 0 else { throw IDEError.system("Cannot list \(path)") }
                    break
                }
                let count = Int(entry.pointee.d_namlen)
                let child = withUnsafeBytes(of: entry.pointee.d_name) { String(bytes: $0.prefix(count), encoding: .utf8) }
                guard let child else { throw IDEError("Manage folders with non-UTF-8 names in Finder.") }
                if child == "." || child == ".." { continue }
                guard names.count < budget.entries else { throw IDEError("Manage large folders in Finder.") }
                names.append(child)
            }
            var bytes = Data("folder\0".utf8)
            for child in names.sorted() {
                let content = try inspect(fd, child, path + "/" + child, &budget, to: to.map { $0 + "/" + child })
                bytes.append(contentsOf: (child + "\0" + (content.folder ? "d" : "f") + content.version + "\0").utf8)
            }
            var after = stat()
            guard fstat(fd, &after) == 0, after.st_ino == info.st_ino, after.st_dev == info.st_dev,
                  after.st_mtimespec.tv_sec == info.st_mtimespec.tv_sec, after.st_mtimespec.tv_nsec == info.st_mtimespec.tv_nsec else {
                throw IDEError("This folder changed while it was being checked. Refresh the project.")
            }
            return Item(folder: true, version: stamp(path, bytes), device: info.st_dev, inode: info.st_ino)
        default: throw IDEError("Links and special files cannot be moved or trashed. Use Finder.")
        }
    }

    private func item(_ dir: Int32, _ name: String, _ path: String, matching version: String? = nil, to: String? = nil) throws -> Item {
        var budget = Budget()
        let result = try inspect(dir, name, path, &budget, to: to)
        if let version, result.version != version { throw IDEError("This item changed. Refresh and review it again.") }
        return result
    }

    func metadata(_ path: String) throws -> Payload {
        try parent(path, textOnly: false) { dir, name in
            let current = try item(dir, name, path)
            return ["path": path, "kind": current.folder ? "folder" : "file", "version": current.version]
        }
    }

    func makeFolder(_ path: String) throws -> Payload {
        try parent(path, create: true, textOnly: false) { dir, name in
            guard mkdirat(dir, name, 0o755) == 0 else { throw IDEError.system("Cannot create \(path)") }
        }
        return try tree()
    }

    /// Recheck the source by name immediately before the operation and use an
    /// exclusive rename. A new destination is never replaced, even in a race.
    private func relocate(_ source: Int32, _ name: String, _ current: Item, to path: String) throws {
        try parent(path, textOnly: !current.folder) { target, final in
            var metadata = stat()
            guard fstatat(source, name, &metadata, AT_SYMLINK_NOFOLLOW) == 0, current.sameFile(as: metadata) else {
                throw IDEError("This item moved. Refresh and try again.")
            }
            guard renameatx_np(source, name, target, final, UInt32(RENAME_EXCL)) == 0 else {
                throw IDEError.system("Cannot move to \(path)")
            }
        }
    }

    func move(_ args: Payload) throws -> Payload {
        let path = try args.string("path"), to = try args.string("to"), version = try args.string("version")
        guard path != to, !to.hasPrefix(path + "/") else { throw IDEError("Choose a different destination outside this item.") }
        try parent(path, textOnly: false) { dir, name in
            let current = try item(dir, name, path, matching: version, to: to)
            try relocate(dir, name, current, to: to)
        }
        if selected == path || selected.hasPrefix(path + "/") {
            selected = to + selected.dropFirst(path.count)
        }
        return try tree()
    }

    private static func systemTrash(_ url: URL) throws -> URL {
        var location: NSURL?
        try FileManager.default.trashItem(at: url, resultingItemURL: &location)
        guard let location else { throw IDEError("Moved to Trash. Use Finder to put it back.") }
        return location as URL
    }

    func trash(_ args: Payload, using recycle: (URL) throws -> URL = Workspace.systemTrash) throws -> Payload {
        let path = try args.string("path"), version = try args.string("version")
        let token = UUID().uuidString
        try parent(path, textOnly: false) { dir, name in
            let current = try item(dir, name, path, matching: version)
            try checkRoot()
            let url = root.appendingPathComponent(path, isDirectory: current.folder)
            var metadata = stat()
            guard lstat(url.path, &metadata) == 0, current.sameFile(as: metadata) else {
                throw IDEError("This item moved. Refresh and try again.")
            }
            let location = try recycle(url)
            undo[token] = Recycled(path: path, location: location, item: current)
        }
        var updated = try tree()
        updated["undoToken"] = token
        return updated
    }

    /// Never accept an absolute restore path or overwrite a replacement.
    /// Tokens are local to this open workspace and are consumed only on success.
    func restore(_ token: String) throws -> Payload {
        guard let record = undo[token] else { throw IDEError("This undo expired. Use Put Back in Finder’s Trash.") }
        try checkRoot()
        let dir = open(record.location.deletingLastPathComponent().path, Self.dirFlags)
        guard dir >= 0 else { throw IDEError("Cannot open Trash. Use Put Back in Finder.") }
        defer { close(dir) }
        let name = record.location.lastPathComponent
        let current = try item(dir, name, record.path, matching: record.item.version)
        guard current.inode == record.item.inode, current.device == record.item.device, current.folder == record.item.folder else {
            throw IDEError("The item in Trash changed. Review it in Finder.")
        }
        try relocate(dir, name, current, to: record.path)
        undo[token] = nil
        return try tree()
    }
}
