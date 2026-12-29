// SPDX-License-Identifier: Apache-2.0
import Foundation
import Darwin

@main struct RelayFixtures {
    static func main() async throws {
        let fm = FileManager.default
        let temp = fm.temporaryDirectory.appendingPathComponent("Relay fixture " + UUID().uuidString)
        try fm.createDirectory(at:temp,withIntermediateDirectories:true)
        defer { try? fm.removeItem(at:temp) }
        let root = temp.appendingPathComponent("Service")
        try fm.createDirectory(at:root,withIntermediateDirectories:false)
        let file = root.appendingPathComponent("Service.cradle")
        let service = RelaySession(root.path,folder:temp.path+"/private",
            script:CommandLine.arguments[1],node:CommandLine.arguments[2]) { _ in }
        defer { service.close() }
        func perform(_ action: String, _ args: Payload = [:], folder: String? = nil) async throws -> Payload {
            var request = args
            request["action"] = action
            return try await withCheckedThrowingContinuation { continuation in
                service.submit(request,folder:folder) { continuation.resume(with:$0) }
            }
        }
        let text = "const speed = () -> number -> 12\nexport { speed }\ntest \"fast\" { speed() == 12 }\n"
        try text.write(to:file,atomically:true,encoding:.utf8)
        let selected: Payload = ["id":"motion","paths":["Service.cradle"]]
        let preview = try await perform("preview",selected,folder:root.path)
        precondition(preview["paths"] as? [String] == ["Service.cradle"])
        let info = try await perform("connect",selected,folder:root.path)
        precondition((info["checks"] as? [Payload])?.first?["passed"] as? Int == 1)
        _ = try await perform("checkpoint",["name":"first"])
        let s = try await perform("start")
        guard let url = s["url"] as? String, url.hasPrefix("http://127.0.0.1:"), let pid = s["pid"] as? Int32 else {
            throw IDEError("Missing loopback endpoint.")
        }
        let view = try await perform("view")
        precondition((view["server"] as? Payload)?["url"] as? String == url)
        let edited = text.replacingOccurrences(of:"-> 12",with:"-> 15")
        try edited.write(to:file,atomically:true,encoding:.utf8)
        var caught = false
        for _ in 0..<40 {
            try await Task.sleep(nanoseconds:100_000_000)
            let current = try await perform("source",["revision":"live","id":"motion","path":"Service.cradle"])
            if current["source"] as? String == edited { caught = true; break }
        }
        precondition(caught)
        let compare = try await perform("compare",["from":"first","to":"live"])
        precondition((compare["testChanges"] as? [Payload])?.first?["after"] as? Bool == false)
        let copy = temp.path + "/restored"
        _ = try await perform("export",["revision":"first","git":true],folder:copy)
        let saved = try String(contentsOfFile:copy + "/motion/Service.cradle",encoding:.utf8)
        precondition(saved == text && fm.fileExists(atPath:copy + "/.git/HEAD"))
        let parallel = temp.path + "/parallel"
        let result = try await perform("worktrees",["revision":"first","agents":["audio","motion"]],folder:parallel)
        precondition((result["worktrees"] as? [Payload])?.map { $0["branch"] as? String } == ["agent/audio","agent/motion"])
        let fork = try String(contentsOfFile:parallel + "/audio/motion/Service.cradle",encoding:.utf8)
        precondition(fork == text && fm.fileExists(atPath:parallel + "/motion/.git"))
        for (agent,n) in [("audio",14),("motion",11)] {
            try text.replacingOccurrences(of:"-> 12",with:"-> \(n)")
                .write(toFile:parallel + "/\(agent)/motion/Service.cradle",atomically:true,encoding:.utf8)
            _ = try await perform("record",["revision":"first","name":agent],folder:parallel+"/"+agent)
        }
        let issue = try await perform("merge",["left":"audio","right":"motion","name":"joined"])
        precondition(issue["created"] as? Bool == false)
        let decision: Payload = ["project":"motion","path":"Service.cradle","regions":["const speed = () -> number -> 12\n"]]
        var review = issue
        review["files"] = [decision]
        let joined = try await perform("resolve",["name":"joined","review":review])
        precondition(joined["created"] as? Bool == true && (joined["checks"] as? [Payload])?.first?["passed"] as? Int == 1)
        let winner = try await perform("source",["revision":"joined","id":"motion","path":"Service.cradle"])
        precondition(winner["source"] as? String == text)
        let stopped = try await perform("stop")
        precondition(stopped["url"] == nil && stopped["following"] as? Bool == true)
        for _ in 0..<30 where kill(pid,0) == 0 { try await Task.sleep(nanoseconds:100_000_000) }
        precondition(kill(pid,0) != 0)
        do { _ = try await perform("connect",selected); fatalError("An unselected root was accepted") }
        catch { precondition(error.localizedDescription.contains("Choose")) }
        do { _ = try await perform("exec"); fatalError("Unknown action was accepted") }
        catch { precondition(error.localizedDescription.contains("Unknown")) }
        _ = try await perform("disconnect",["id":"motion"])
        let end = try await perform("view")
        precondition((end["selected"] as? [Payload])?.isEmpty == true)
        print("PASS • Mac Relay selection, compiler, saved edit, named comparison, Git export, worktree conflict resolution, server lifetime and disconnect")
    }
}
