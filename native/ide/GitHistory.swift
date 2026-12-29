import Foundation
import CryptoKit
import Darwin

// Every project action uses argv with literal paths. No user-entered option,
// alias, revision expression, patch or shell command goes to Git.
extension LocalTools {
    static func gitDigest(_ strings: [String]) -> String {
        var digest = SHA256()
        for string in strings {
            digest.update(data: Data(string.utf8))
            digest.update(data: Data([0]))
        }
        return Data(digest.finalize()).base64EncodedString()
    }

    static func objectID(_ id: String) -> Bool {
        (id.utf8.count == 40 || id.utf8.count == 64) && id.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    func gitLine(_ args: [String]) throws -> String {
        try git(args).checked().trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func gitRef(_ name: String, branch: Bool = true) throws -> String {
        let ref = (branch ? "refs/heads/" : "refs/tags/") + name
        guard !name.isEmpty, !name.hasPrefix("-"), !name.hasPrefix("@"), !name.contains("\0"),
              name.utf8.count < 256, name != "HEAD",
              try git(["check-ref-format", ref]).code == 0 else {
            throw IDEError("Enter a valid \(branch ? "branch" : "tag") name, such as \(branch ? "feature/catalog" : "v1.0").")
        }
        return ref
    }

    // Resolve a full ID only. UI entries are copied from the object graph.
    func checkedCommit(_ raw: String) throws -> String {
        guard Self.objectID(raw), try gitLine(["cat-file", "-t", raw]) == "commit" else {
            throw IDEError("Select an existing commit and refresh the history.")
        }
        return raw
    }

    func currentGitOperation() throws -> String {
        let metadata = try repositoryMetadata()
        for (marker, op) in [("rebase-merge","rebase"),("rebase-apply","rebase"),
                             ("MERGE_HEAD","merge"),("CHERRY_PICK_HEAD","cherry-pick"),
                             ("REVERT_HEAD","revert"),("BISECT_START","bisect")] {
            var meta = stat()
            let path = metadata.appendingPathComponent(marker)
            if lstat(path.path, &meta) == 0 {
                guard meta.st_mode & S_IFMT != S_IFLNK else { throw IDEError("Linked Git state is unsupported.") }
                if op == "rebase" && marker == "rebase-apply" && FileManager.default.fileExists(atPath:path.appendingPathComponent("applying").path) {
                    return "am"
                }
                return op
            }
        }
        return ""
    }

    func gitTable(_ args: [String], _ keys: [String]) throws -> [Payload] {
        let raw = try git(args).checked()
        return raw.split(separator:"\n").compactMap { line in
            let fields = line.split(separator:"\0",maxSplits:keys.count-1,omittingEmptySubsequences:false)
            guard fields.count == keys.count else { return nil }
            return Dictionary(uniqueKeysWithValues:zip(keys,fields.map(String.init)))
        }
    }

    func history(_ args: Payload) throws -> Payload {
        let mode = args["scope"] as? String ?? "all"
        let skip = args["offset"] as? Int ?? 0
        let query = (args["query"] as? String ?? "").trimmingCharacters(in:.whitespacesAndNewlines)
        let author = args["author"] as? String ?? ""
        let path = args["path"] as? String ?? ""
        guard (0...1_000_000).contains(skip), query.utf8.count < 300, author.utf8.count < 150,
              !(query+author).contains("\0") else { throw IDEError("Shorten the history filter.") }
        var options = ["log","--no-color","--no-show-signature","--decorate=short","--date=short",
                       "--pretty=format:%H%x00%P%x00%ad%x00%an%x00%D%x00%s","-101","--skip=\(skip)","--fixed-strings","--regexp-ignore-case"]
        if !query.isEmpty { options.append("--grep="+query) }
        if !author.isEmpty { options.append("--author="+author) }
        switch mode {
        case "all": options += ["--topo-order","--all"]
        case "head": options += ["--topo-order","HEAD"]
        case "reflog":
            options = options.map { $0.hasPrefix("--pretty=") ? "--pretty=format:%H%x00%P%x00%ad%x00%an%x00%gD%x00%gs" : $0 }
            options += ["--walk-reflogs","HEAD"]
        case "commit": options += [try checkedCommit(args.string("id"))]
        default: throw IDEError("Choose a history scope.")
        }
        if !path.isEmpty {
            _ = try Workspace.parts(path)
            if mode != "reflog" { options.append("--follow") }
        }
        options.append("--")
        if !path.isEmpty { options.append(path) }
        let items = try gitTable(options, ["id","parents","date","author","refs","title"])
        return ["items":Array(items.prefix(100)), "more":items.count > 100]
    }

    func stashList() throws -> [Payload] {
        try gitTable(["stash","list","--date=short","--format=%H%x00%ad%x00%gs"], ["id","date","title"])
    }

    func repositoryOverview() throws -> Payload {
        let snapshot = try status()
        let head = try git(["rev-parse","--quiet","--verify","HEAD"])
        if head.code != 1 { _ = try head.checked() }
        let id = head.stdout.trimmingCharacters(in:.whitespacesAndNewlines)
        let current = try git(["symbolic-ref","-q","--short","HEAD"]).stdout.trimmingCharacters(in:.whitespacesAndNewlines)
        let labels = try gitTable(["for-each-ref","--sort=-creatordate",
            "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(subject)",
            "refs/heads/","refs/tags/","refs/remotes/","refs/impulse/"],["name","id","type","peeled","upstream","tracking","title"])
        let issues = snapshot.changes.filter { $0.index == "U" || $0.worktree == "U" || ["AA","DD"].contains($0.index+$0.worktree) }
        let worktrees = try git(["worktree","list","--porcelain","-z"]).checked().components(separatedBy:"\0\0").compactMap { block -> Payload? in
            let lines = block.split(separator:"\0")
            guard let first = lines.first, first.hasPrefix("worktree ") else { return nil }
            let folder = URL(fileURLWithPath:String(first.dropFirst(9)))
            var info: Payload = ["folder":folder.lastPathComponent,"here":folder.standardizedFileURL == workspace.root.standardizedFileURL]
            for line in lines.dropFirst() {
                if line.hasPrefix("branch refs/heads/") { info["branch"] = String(line.dropFirst("branch refs/heads/".count)) }
                if line.hasPrefix("HEAD ") { info["id"] = String(line.dropFirst(5)) }
                if line.hasPrefix("locked") { info["locked"] = true }
                if line.hasPrefix("prunable") { info["prunable"] = true }
            }
            return info
        }
        let hasModules = FileManager.default.fileExists(atPath:workspace.root.appendingPathComponent(".gitmodules").path)
        let modules = try (hasModules ? git(["ls-files","--stage","-z"]).checked() : "").split(separator:"\0").compactMap { row -> Payload? in
            guard row.hasPrefix("160000 "),let tab = row.firstIndex(of:"\t") else { return nil }
            let path = String(row[row.index(after:tab)...])
            guard (try? Workspace.parts(path,textOnly:false)) != nil else { return nil }
            return ["path":path,"id":String(row.dropFirst(7).prefix(while:{$0 != " "}))]
        }
        let exposed = snapshot.changes.filter(\.supported)
        return ["repository":true,"branch":current,"head":id,"operation":try currentGitOperation(),
                "refs":labels,"stashes":try stashList(),"files":exposed.map(\.payload),
                "conflicts":issues.filter(\.supported).map(\.path),"hiddenConflicts":issues.filter{!$0.supported}.count,
                "hidden":snapshot.changes.count-exposed.count,"dirty":!snapshot.changes.isEmpty,
                "worktrees":worktrees,"modules":modules]
    }

    func repository(_ op: String, _ args: Payload) throws -> Payload {
        try workspace.checkRoot()
        var info = stat()
        if lstat(workspace.root.appendingPathComponent(".git").path,&info) != 0, errno == ENOENT {
            if op == "gitOverview" { return ["repository":false] }
            if ["gitPlan","gitApply"].contains(op), args["action"] as? String == "init" {
                let argsList = ["init","--quiet","--template=","--initial-branch=main","."]
                let seal = Self.gitDigest([workspace.root.path]+argsList)
                if op == "gitPlan" {
                    return ["seal":seal,"title":"Initialize a Git repository","detail":"Create an empty .git directory on branch main. No files are staged.","commands":[argsList],"confirm":""]
                }
                guard try args.string("seal") == seal else { throw IDEError("Review the project again.") }
                return try git(argsList).payload
            }
        }
        try checkRepository()
        switch op {
        case "gitOverview": return try repositoryOverview()
        case "gitHistory": return try history(args)
        case "gitHunks", "gitApplyHunk": return try hunkAction(op, args)
        case "gitConflict", "gitResolve": return try resolveAction(op, args)
        case "gitReview":
            let target = try checkedCommit(args.string("id"))
            if let from = args["from"] as? String { return try patch(checkedCommit(from),target) }
            return try patch(nil,target)
        case "gitPlan","gitApply": return try gitAction(op,args)
        default: throw IDEError("Unsupported Git operation.")
        }
    }
}
