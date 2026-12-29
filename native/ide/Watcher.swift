import CoreServices
import Foundation
import Darwin

/// One stream per open project. All callbacks, including stop and replacement,
/// run on Session's serial worker so an old project cannot notify its successor.
final class ProjectWatcher {
    private final class Target {
        weak var watcher: ProjectWatcher?
        init(_ watcher: ProjectWatcher) { self.watcher = watcher }
    }
    private let workspace: Workspace
    private let queue: DispatchQueue
    private let notify: (Payload) -> Void
    private var stream: FSEventStreamRef?
    private var pending = Set<String>()
    private var rescan = false
    private var scheduled: DispatchWorkItem?

    init(workspace: Workspace, queue: DispatchQueue, notify: @escaping (Payload) -> Void) {
        self.workspace = workspace
        self.queue = queue
        self.notify = notify
    }

    @discardableResult func start() -> Bool {
        guard stream == nil else { return true }
        let target = Target(self)
        var context = FSEventStreamContext(version: 0, info: Unmanaged.passUnretained(target).toOpaque(),
            retain: { pointer in
                if let pointer { _ = Unmanaged<Target>.fromOpaque(pointer).retain() }
                return pointer
            },
            release: { pointer in
                if let pointer { Unmanaged<Target>.fromOpaque(pointer).release() }
            }, copyDescription: nil)
        let flags = FSEventStreamCreateFlags(kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagWatchRoot)
        let created = withExtendedLifetime(target) {
            FSEventStreamCreate(nil, { _, pointer, count, paths, flags, _ in
                guard let pointer, let watcher = Unmanaged<Target>.fromOpaque(pointer).takeUnretainedValue().watcher else { return }
                watcher.receive(count, paths.assumingMemoryBound(to: UnsafePointer<CChar>.self), flags)
            }, &context, [workspace.root.path] as CFArray, FSEventStreamEventId(kFSEventStreamEventIdSinceNow), 0.12, flags)
        }
        guard let created else { return false }
        FSEventStreamSetDispatchQueue(created, queue)
        guard FSEventStreamStart(created) else {
            FSEventStreamInvalidate(created)
            FSEventStreamRelease(created)
            return false
        }
        stream = created
        return true
    }

    func stop() {
        scheduled?.cancel()
        scheduled = nil
        pending.removeAll()
        rescan = false
        guard let stream else { return }
        self.stream = nil
        FSEventStreamStop(stream)
        FSEventStreamInvalidate(stream)
        FSEventStreamRelease(stream)
    }

    deinit { stop() }

    private func receive(_ count: Int, _ names: UnsafePointer<UnsafePointer<CChar>>,
                         _ flags: UnsafePointer<FSEventStreamEventFlags>) {
        guard stream != nil else { return }
        guard (try? workspace.checkRoot()) != nil else {
            stop()
            notify(["root": workspace.root.path, "changes": [String](), "rescan": true])
            return
        }
        let prefix = workspace.root.path + "/"
        let invalidation = kFSEventStreamEventFlagMustScanSubDirs | kFSEventStreamEventFlagUserDropped
            | kFSEventStreamEventFlagKernelDropped | kFSEventStreamEventFlagRootChanged
        let topology = kFSEventStreamEventFlagItemCreated | kFSEventStreamEventFlagItemRemoved
            | kFSEventStreamEventFlagItemRenamed | kFSEventStreamEventFlagItemIsDir
        for i in 0..<count {
            let event = Int(flags[i])
            if event & invalidation != 0 { rescan = true }
            guard event & kFSEventStreamEventFlagItemIsSymlink == 0,
                  let absolute = String(validatingUTF8: names[i]), absolute.hasPrefix(prefix) else { continue }
            let relative = String(absolute.dropFirst(prefix.count))
            let folder = event & kFSEventStreamEventFlagItemIsDir != 0
            guard workspace.isVisibleEvent(relative, directory: folder) else { continue }
            guard pending.count < 512 else { rescan = true; break }
            pending.insert(relative)
            if event & topology != 0 { rescan = true }
        }
        guard !pending.isEmpty || rescan else { return }
        // A single trailing delivery per batch, also bounded during long builds.
        guard scheduled == nil else { return }
        let delivery = DispatchWorkItem { [weak self] in
            guard let self, self.stream != nil else { return }
            let batch: Payload = ["root": self.workspace.root.path, "changes": self.pending.sorted(), "rescan": self.rescan]
            self.scheduled = nil
            self.pending.removeAll()
            self.rescan = false
            self.notify(batch)
        }
        scheduled = delivery
        queue.asyncAfter(deadline: .now() + .milliseconds(125), execute: delivery)
    }
}

/// A bookmark is saved only after a successful native open. Restore will not
/// mount volumes, display dialogs or accept a replacement at the same path.
struct WorkspaceMemory {
    let defaults: UserDefaults
    private let key = "Impulse.previousWorkspace"

    func remember(_ url: URL) {
        var info = stat()
        guard lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR,
              let data = try? url.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil) else {
            forget()
            return
        }
        defaults.set(["bookmark": data, "identity": "\(info.st_dev)/\(info.st_ino)"], forKey: key)
    }

    func previous() -> URL? {
        var stale = false, info = stat()
        guard let record = defaults.dictionary(forKey: key), let data = record["bookmark"] as? Data,
              let url = try? URL(resolvingBookmarkData: data, options: [.withoutMounting, .withoutUI],
                                 relativeTo: nil, bookmarkDataIsStale: &stale),
              url.isFileURL, lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR,
              record["identity"] as? String == "\(info.st_dev)/\(info.st_ino)" else { return nil }
        return url
    }

    func forget() { defaults.removeObject(forKey: key) }
}
