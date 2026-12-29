import Foundation

extension LocalTools {
    // Reconstruct patches from a fresh diff. A page can select one hunk by
    // number and digest, never submit a patch that names another file.
    func hunkAction(_ op: String, _ args: Payload) throws -> Payload {
        let path = try args.string("path")
        _ = try Workspace.parts(path)
        _ = try workspace.read(path)
        let staged = args["staged"] as? Bool ?? false
        let change = try status().changes.first { $0.path == path }
        guard let change, change.originalPath.isEmpty, (staged ? change.index : change.worktree) == "M",
              change.index != "U", change.worktree != "U" else {
            throw IDEError("Select a modified, tracked file. Stage additions, deletions and renames as whole files.")
        }
        let diff = try git(["diff","--no-color","--no-ext-diff","--no-textconv","--no-renames","--full-index",
                            "--src-prefix=a/","--dst-prefix=b/","--unified=3","--inter-hunk-context=0",
                            "--output-indicator-new=+","--output-indicator-old=-","--output-indicator-context= "]
                          + (staged ? ["--cached"] : []) + ["--",path]).checked()
        // Split on bytes so Swift's CRLF grapheme does not absorb a line feed.
        var header = Data(), groups = [Data]()
        for line in Data(diff.utf8).split(separator:UInt8(10),omittingEmptySubsequences:true) {
            if line.starts(with:"@@ ".utf8) { groups.append(Data()) }
            if groups.isEmpty { header.append(contentsOf:line); header.append(10) }
            else { groups[groups.count-1].append(contentsOf:line); groups[groups.count-1].append(10) }
        }
        guard !groups.isEmpty, !diff.contains("\u{fffd}"), !header.starts(with:"Binary files".utf8),
              !String(decoding:header,as:UTF8.self).contains("\nold mode ") else {
            throw IDEError("This patch cannot be separated into text changes. Stage the file as a whole.")
        }
        let seal = Self.gitDigest([workspace.root.path,path,String(staged),diff])
        if op == "gitHunks" { return ["seal":seal,"hunks":groups.map{String(decoding:$0,as:UTF8.self)}] }
        guard try args.string("seal") == seal, let n = args["index"] as? Int, groups.indices.contains(n) else {
            throw IDEError("This patch changed. Refresh and select the change again.")
        }
        let options = ["apply","--cached","--whitespace=nowarn"] + (staged ? ["--reverse"] : [])
        return try git(options,input:header+groups[n]).payload
    }

    // Unmerged index stages are immutable blob IDs. The disk version is a
    // separate check, so another editor's changes win the race over a stale tab.
    func resolveAction(_ op: String, _ args: Payload) throws -> Payload {
        let path = try args.string("path")
        _ = try Workspace.parts(path)
        let raw = try git(["ls-files","-u","-z","--",path]).checked()
        var versions: Payload = ["base":NSNull(),"ours":NSNull(),"theirs":NSNull()]
        var stages = Set<String>()
        for record in raw.split(separator:"\0") {
            let parts = record.split(separator:"\t",maxSplits:1)
            guard parts.count == 2, parts[1] == path else { throw IDEError("Choose one file at a time.") }
            let meta = parts[0].split(separator:" ").map(String.init)
            guard meta.count == 3, ["100644","100755"].contains(meta[0]), Self.objectID(meta[1]),
                  let field = ["1":"base","2":"ours","3":"theirs"][meta[2]] else {
                throw IDEError("Resolve non-text entries in the terminal.")
            }
            let blob = try git(["cat-file","blob",meta[1]]).checked()
            guard !blob.contains("\0"), !blob.contains("\u{fffd}") else { throw IDEError("Only UTF-8 text can be merged here.") }
            versions[field] = blob
            stages.insert(field)
        }
        guard !stages.isEmpty else { throw IDEError("This file has no unresolved stages. Refresh the repository.") }
        let file = try workspace.read(path)
        let version = try file.string("version")
        let opName = try currentGitOperation()
        let seal = Self.gitDigest([workspace.root.path,try startPoint(),opName,path,raw,version])
        if op == "gitConflict" {
            versions["path"] = path
            versions["operation"] = opName
            versions["seal"] = seal
            versions["disk"] = file["text"]
            return versions
        }
        guard try args.string("seal") == seal else { throw IDEError("The conflict changed on disk or in the index. Reopen the merge editor.") }
        let text = try args.string("text")
        guard text.range(of:"(?m)^(<{7,}|>{7,}|={7,}|\\|{7,})( |\\r?$)",options:.regularExpression) == nil else {
            throw IDEError("Resolve the remaining conflict markers before staging the result.")
        }
        let result = try workspace.save(["path":path,"text":text,"version":version])
        guard try git(["ls-files","-u","-z","--",path]).checked() == raw,
              try workspace.read(path).string("version") == result.string("version") else {
            throw IDEError("The result was saved. Review the new index state before staging.")
        }
        _ = try git(["add","--",path]).checked()
        return result
    }
}
