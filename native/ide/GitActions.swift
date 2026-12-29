import Foundation
import Darwin

extension LocalTools {
    // The preview object binds to the concrete HEAD, staged objects, local
    // edits, operation and every ref involved. Rebuild it immediately before
    // applying. A changed input always needs a new review.
    private struct GitPlan {
        var title = "", detail = "", confirm = ""
        var argv: [String] = []
        var examined: [String] = []
        var identity = false, backup = ""
        var patch: Payload?
        var touchesFiles = false
    }

    private func validateGitSequencer(_ op: String) throws {
        let fm = FileManager.default
        for relative in ["rebase-merge/git-rebase-todo","sequencer/todo"] {
            let url = try repositoryMetadata().appendingPathComponent(relative)
            guard fm.fileExists(atPath:url.path) else { continue }
            var statbuf = stat()
            guard lstat(url.path,&statbuf) == 0, statbuf.st_mode & S_IFMT == S_IFREG,
                  statbuf.st_size < 4_000_000, statbuf.st_nlink == 1 else {
                throw IDEError("Complete this custom \(op) from your terminal.")
            }
            let text = try String(contentsOf:url,encoding:.utf8)
            for line in text.split(separator:"\n") {
                guard let cmd = line.split(whereSeparator:\.isWhitespace).first, !cmd.hasPrefix("#") else { continue }
                if !["pick","p","revert","drop","d","fixup","f","squash","s","reword","r","edit","e","break","b"].contains(cmd) {
                    throw IDEError("Finish this custom Git sequence in a trusted terminal.")
                }
            }
        }
    }

    func gitAction(_ op: String, _ args: Payload) throws -> Payload {
        let action = try args.string("action"), snapshot = try status()
        let active = try currentGitOperation()
        let head = try startPoint()
        let branch = try git(["symbolic-ref","--quiet","--short","HEAD"]).stdout.trimmingCharacters(in:.whitespacesAndNewlines)
        let name = args["name"] as? String ?? "", msg = (args["message"] as? String ?? "").trimmingCharacters(in:.whitespacesAndNewlines)
        let target = args["id"] as? String ?? ""
        let include = args["include"] as? Bool ?? false
        let full = snapshot.changes, clean = full.isEmpty
        let staged = full.filter { ![" ","?"].contains($0.index) }
        guard msg.utf8.count <= 16384, !msg.contains("\0") else { throw IDEError("Use a message of at most 16 KB.") }
        if active == "bisect" && !["good","bad","skip","endBisect"].contains(action) {
            throw IDEError("Finish or reset the current bisect first.")
        }
        if !active.isEmpty && !["continue","abort","skip","good","bad","endBisect"].contains(action) {
            throw IDEError("Finish or abort the current \(active) first.")
        }
        var plan = GitPlan()
        plan.examined = [workspace.root.path,action,branch,head,active,try indexVersion(snapshot.branch)]
        func requireClean() throws {
            guard clean else { throw IDEError("Save and commit or stash all changes, including untracked files, before continuing.") }
        }
        func needBranch() throws {
            guard !branch.isEmpty else { throw IDEError("Switch to a local branch first.") }
        }
        func protectFiles() throws {
            plan.touchesFiles = true
            // Do not pass unsupported entries to an operation that could lose
            // unstaged edits. Include the content fingerprint, not just XY.
            for c in full {
                guard c.supported else {
                    throw IDEError("This action includes files outside the editor. Review them with Git in the terminal.")
                }
                plan.examined += [c.path,c.originalPath,c.index,c.worktree]
                if c.worktree != "D" && !(c.index == "D" && c.worktree == " ") {
                    let v = try workspace.read(c.path).string("version")
                    plan.examined.append(v)
                }
            }
        }
        func refID(_ ref: String) throws -> String {
            let value = try gitLine(["show-ref","--verify","--hash",ref])
            guard Self.objectID(value) else { throw IDEError("Choose an existing ref.") }
            plan.examined += [ref,value]
            return value
        }
        func targetCommit() throws -> String {
            let id = try checkedCommit(target)
            if let ref = args["ref"] as? String, !ref.isEmpty {
                guard ["refs/heads/","refs/tags/","refs/remotes/","refs/impulse/"].contains(where:ref.hasPrefix),
                      ref.utf8.count <= 1024, !ref.contains("\0"),
                      try git(["check-ref-format",ref]).code == 0,
                      try gitLine(["rev-parse","--verify",ref+"^{commit}"]) == id else {
                    throw IDEError("That branch or tag moved. Refresh the repository.")
                }
                plan.examined.append(ref)
            }
            return id
        }
        func absent(_ ref: String) throws {
            guard try git(["show-ref","--verify","--quiet",ref]).code == 1 else {
                throw IDEError("This name is already in use.")
            }
        }
        switch action {
        case "tag":
            let ref = try gitRef(name,branch:false)
            try absent(ref)
            let id = try targetCommit()
            plan.title = "Create tag "+name
            plan.detail = msg.isEmpty ? "Add a lightweight tag to \(id.prefix(12))." : "Add an annotated tag to \(id.prefix(12))."
            plan.identity = !msg.isEmpty
            plan.argv = ["tag","--no-sign"] + (msg.isEmpty ? [] : ["-a","-m",msg]) + ["--",name,id]
        case "deleteTag":
            let ref = try gitRef(name,branch:false)
            let oid = try refID(ref)
            guard oid == target else { throw IDEError("The selected tag changed.") }
            plan.title = "Delete local tag "+name
            plan.detail = "The tag currently points to \(oid.prefix(12)). Remote tags stay in place."
            plan.confirm = name
            plan.argv = ["update-ref","-d",ref,oid]
        case "rename","deleteBranch":
            let old = try args.string("old"), ref = try gitRef(old)
            let oid = try refID(ref)
            guard oid == target else { throw IDEError("The selected branch moved.") }
            if action == "rename" {
                try absent(gitRef(name))
                plan.title = "Rename \(old) to \(name)"
                plan.detail = "Keep all local commits and the branch’s tracking configuration."
                plan.argv = ["branch","-m","--",old,name]
            } else {
                guard old != branch else { throw IDEError("Switch away from the branch before deleting it.") }
                guard try git(["merge-base","--is-ancestor",oid,head]).code == 0 else {
                    throw IDEError("This branch has unmerged commits. Compare or merge it first.")
                }
                plan.title = "Delete local branch "+old
                plan.detail = "All commits from \(old) are reachable from the current HEAD. The remote branch stays in place."
                plan.confirm = old
                plan.argv = ["branch","-d","--",old]
            }
        case "switch":
            try requireClean()
            let ref = try gitRef(name)
            let id = try targetCommit()
            guard name != branch, try refID(ref) == id else { throw IDEError("Select another local branch and review its current tip.") }
            plan.title = "Switch to "+name
            plan.detail = "Update the index and working files to "+String(id.prefix(12))+"."
            plan.argv = ["switch","--no-guess","--no-overwrite-ignore","--",name]
            plan.patch = try patch(head,id)
            plan.touchesFiles = true
        case "branch","track":
            try requireClean()
            try absent(gitRef(name))
            let id = try targetCommit()
            let ref = args["ref"] as? String ?? ""
            let tracking = action == "track"
            guard !tracking || ref.hasPrefix("refs/remotes/") else { throw IDEError("Choose a remote branch to track.") }
            plan.title = "Create and switch to "+name
            plan.detail = tracking ? "Track \(ref.dropFirst(13)) starting at \(id.prefix(12))." : "Start at \(id.prefix(12))."
            plan.argv = ["switch","--no-overwrite-ignore",tracking ? "--track=direct":"--no-track","-c",name,tracking ? ref:id]
            plan.touchesFiles = true
            plan.patch = try patch(head,id)
        case "merge","fastForward","rebase","pick","revert","soft","mixed","hard":
            try requireClean()
            try needBranch()
            let id = try targetCommit()
            let short = String(id.prefix(12))
            plan.touchesFiles = !["soft","mixed"].contains(action)
            plan.patch = try patch(["pick","revert"].contains(action) ? nil:head,id)
            plan.identity = true
            plan.backup = head
            switch action {
            case "merge","fastForward":
                plan.title = action == "merge" ? "Merge into "+branch:"Fast-forward "+branch
                plan.detail = "Integrate \(short). Inspect the difference between tips below. Resolve any conflicts before continuing."
                plan.argv = ["merge","--no-edit","--no-overwrite-ignore","--no-autostash",action == "merge" ? "--ff":"--ff-only",id]
            case "rebase":
                plan.title = "Rebase \(branch) onto \(short)"
                let merges = try gitLine(["rev-list","--count","--merges",id+".."+head])
                guard merges == "0" else { throw IDEError("This range includes merges. Use Merge, or choose a rebase strategy in the terminal.") }
                plan.detail = "Replay local commits on this base. Their IDs can change. Review the difference between tips below."
                plan.argv = ["rebase","--no-autostash","--no-update-refs","--no-rebase-merges","--no-autosquash",id]
            case "pick","revert":
                plan.title = (action == "pick" ? "Cherry-pick ":"Revert ")+short
                plan.detail = action == "pick" ? "Apply the original change to \(branch) as a new commit." :
                    "Apply the inverse of the original change below to \(branch) as a new commit."
                let parents = try gitLine(["rev-list","-1","--parents",id])
                guard parents.split(separator:" ").count <= 2 else { throw IDEError("Choose a mainline parent for a merge commit in the terminal.") }
                plan.argv = [action == "pick" ? "cherry-pick":"revert","--no-edit",id]
            default:
                plan.title = "Reset \(branch) to \(short)"
                plan.detail = action == "soft" ? "Keep the current index and files. The changes remain staged." :
                    action == "mixed" ? "Keep the current files as unstaged changes." :
                    "Replace the clean index and working files. Stop if a local file would be overwritten."
                plan.confirm = branch
                plan.identity = false
                // Starting clean, --keep has the desired result of --hard,
                // while giving Git a chance to refuse overwrites.
                plan.argv = ["reset",action == "hard" ? "--keep":"--"+action,id]
            }
        case "amend":
            try needBranch()
            guard staged.allSatisfy(\.supported), !msg.isEmpty || !staged.isEmpty else {
                throw IDEError("Enter a new message or stage changes supported by this editor.")
            }
            plan.title = "Amend the last commit"
            plan.detail = "Replace \(head.prefix(12)) with a new commit including all staged changes. This rewrites history."
            plan.identity = true
            plan.backup = head
            plan.argv = ["commit","--amend","--no-gpg-sign"] + (msg.isEmpty ? ["--no-edit"]:["-m",msg])
            plan.patch = try git(["diff","--cached","--no-ext-diff","--no-textconv","--no-color","--"]).payload
        case "stash":
            guard full.contains(where:{include || $0.index != "?"}) else { throw IDEError("Choose changes to stash first.") }
            try protectFiles()
            plan.title = "Stash changes on "+(branch.isEmpty ? "detached HEAD" : branch)
            plan.detail = "Save tracked edits locally"+(include ? ", including untracked files.":" and leave untracked files in place.")
            plan.argv = ["stash","push"] + (include ? ["--include-untracked"]:[]) + (msg.isEmpty ? []:["-m",msg])
            plan.identity = true
            plan.patch = try git(["diff","--no-ext-diff","--no-textconv","--no-color",head,"--"]).payload
        case "applyStash","popStash","dropStash":
            let list = try stashList()
            guard let index = args["index"] as? Int, list.indices.contains(index), try list[index].string("id") == target else {
                throw IDEError("The stash list changed. Select the entry again.")
            }
            let ref = "stash@{\(index)}"
            let drop = action == "dropStash", pop = action == "popStash"
            if !drop { try requireClean() }
            plan.title = (drop ? "Drop ":pop ? "Pop ":"Apply ")+ref
            plan.detail = drop ? "Remove this stash from the list." : pop ?
                "Apply these files and remove the stash after a successful application." : "Keep this stash after applying the changes."
            if drop { plan.confirm = ref }
            plan.touchesFiles = !drop
            plan.backup = (drop || pop) ? target : ""
            plan.examined += [target,ref]
            plan.patch = try patch(target+"^1",target)
            plan.argv = ["stash",drop ? "drop":pop ? "pop":"apply"] + (include && !drop ? ["--index"]:[]) + [ref]
        case "continue", "abort",
             "skip" where active != "bisect":
            guard ["rebase","merge","cherry-pick","revert","am"].contains(active),
                  action != "skip" || active != "merge" else { throw IDEError("This operation is unavailable.") }
            try validateGitSequencer(active)
            try protectFiles()
            if action == "continue" && full.contains(where:{["DD","AA"].contains($0.index+$0.worktree) || $0.index == "U" || $0.worktree == "U"}) {
                throw IDEError("Resolve and stage each conflict before continuing.")
            }
            plan.title = action.capitalized+" "+active
            plan.detail = action == "continue" ? "Use the staged resolutions to continue." :
                "Discard the current in-progress edits and "+(action == "abort" ? "return to the original state.":"move to the next commit.")
            if action != "continue" { plan.confirm = action }
            plan.argv = [active,"--"+action]
            plan.identity = action == "continue"
        case "bisect":
            try requireClean()
            try needBranch()
            let good = try targetCommit()
            guard head != good, try git(["merge-base","--is-ancestor",good,head]).code == 0 else {
                throw IDEError("Choose a known good ancestor of the current, failing revision.")
            }
            plan.title = "Start bisect"
            plan.detail = "Treat \(head.prefix(12)) as bad and \(good.prefix(12)) as good. Test each revision and mark it good, bad or skipped."
            plan.argv = ["bisect","start",head,good,"--"]
            plan.touchesFiles = true
        case "good","bad","skip","endBisect":
            guard active == "bisect" else { throw IDEError("Start a bisect first.") }
            try requireClean()
            plan.title = action == "endBisect" ? "Finish bisect" : "Mark \(head.prefix(12)) "+action
            plan.detail = action == "endBisect" ? "Return to the original branch." : "Update the search and check out the next candidate if needed."
            plan.argv = ["bisect",action == "endBisect" ? "reset":action]
            plan.touchesFiles = true
        default: throw IDEError("Choose an available Git action.")
        }
        if let patch = plan.patch {
            guard (patch["code"] as? NSNumber)?.intValue == 0 else { throw IDEError("Could not read this patch.") }
            plan.examined.append(patch["stdout"] as? String ?? "")
        }
        let seal = Self.gitDigest(plan.examined+plan.argv+[plan.confirm,plan.backup])
        if op == "gitPlan" {
            var output: Payload = ["seal":seal,"title":plan.title,"detail":plan.detail,"commands":[plan.argv],
                                   "confirm":plan.confirm,"files":plan.touchesFiles,"backup":plan.backup]
            output["patch"] = plan.patch
            return output
        }
        guard try args.string("seal") == seal else { throw IDEError("The project changed after preview. Review the action again.") }
        guard plan.confirm.isEmpty || args["confirmation"] as? String == plan.confirm else {
            throw IDEError("Type the requested name to confirm.")
        }
        let env = try plan.identity ? commitIdentity() : [:]
        var recovery = ""
        if !plan.backup.isEmpty {
            recovery = "refs/impulse/recovery/" + UUID().uuidString.lowercased()
            _ = try git(["update-ref","--create-reflog",recovery,plan.backup,String(repeating:"0",count:plan.backup.count)]).checked()
        }
        var result = try git(plan.argv,identity:env).payload
        result["recovery"] = recovery
        result["files"] = plan.touchesFiles
        return result
    }
}
