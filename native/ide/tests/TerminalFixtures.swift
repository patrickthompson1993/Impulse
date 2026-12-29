// SPDX-License-Identifier: Apache-2.0
import Foundation
import Darwin

@main struct TerminalFixtures {
    static func main() throws {
        if CommandLine.arguments.dropFirst().first == TerminalJob.childArgument { TerminalJob.enterChild() }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: folder) }
        let args: Payload = ["id":UUID().uuidString,"root":folder.path,"cols":92,"rows":28]
        var received = Data(), code: Int?
        var job: TerminalJob!
        func output() -> String { String(decoding: received, as: UTF8.self) }
        func expect(_ label: String, _ check: () -> Bool) throws {
            let deadline = Date().addingTimeInterval(6)
            while !check() && Date() < deadline {
                RunLoop.current.run(until: Date().addingTimeInterval(0.01))
            }
            if !check() { throw IDEError("Failed \(label) in \(output().suffix(450).debugDescription)") }
        }
        func reject(_ label: String, _ call: () throws -> Void) throws {
            do { try call() } catch { return }
            throw IDEError("Expected refusal of \(label)")
        }
        func send(_ text: String) throws { try job.command(["command":"input","text":text]) }
        try reject("mismatched root") { _ = try TerminalJob(args, activeRoot:"/") { _,_ in } }
        try reject("oversized PTY") {
            var bad = args
            bad["rows"] = 999999
            _ = try TerminalJob(bad, activeRoot:folder.path) { _,_ in }
        }
        job = try TerminalJob(args, activeRoot:folder.path) { message, ack in
            if let data = message["bytes"] as? String { received.append(Data(base64Encoded:data)!) }
            if let end = message["code"] as? Int { code = end }
            DispatchQueue.main.async { ack() }
        }
        try job.launch()
        defer { job.cancel() }
        try expect("first prompt") { output().contains("%") || output().contains("#") }
        try send("printf '\\n%s%s\\n' 'résumé' '✓'; test -t 0 && test -t 1 && stty size; pwd\r")
        try expect("tty and cwd") { output().contains("résumé✓") && output().contains("28 92") && output().contains(folder.lastPathComponent) }
        try job.command(["command":"resize","rows":14,"cols":104])
        try send("stty size\r")
        try expect("resize") { output().contains("14 104") }
        try reject("oversized input") { try send(String(repeating:"界",count:24000)) }
        try send("printf '%s%s\\n' 'foreground' 'ready'; /bin/cat\r")
        try expect("foreground process") { output().contains("foregroundready") }
        try send("echo-test\r")
        try expect("terminal echo plus cat") { output().components(separatedBy:"echo-test").count > 2 }
        try send("\u{03}")
        try send("printf '%s%s\\n' 'after' 'interrupt'; exit 17\r")
        try expect("interrupt and exit") { code == 17 && output().contains("afterinterrupt") }
        try reject("closed input") { try send("ignored") }
        print("Terminal PASS • folder, tty, UTF-8, resize, input bounds, child interrupt and exit code")
    }
}
