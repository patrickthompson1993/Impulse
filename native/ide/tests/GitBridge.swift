import Foundation

/// Exercise the same workspace and Git boundary used by WebKit. Test-only.
@main struct GitBridge {
    static func main() throws {
        let root = URL(fileURLWithPath:CommandLine.arguments[1],isDirectory:true)
        let ws = try Workspace(selection:root)
        let tools = LocalTools(workspace:ws,compiler:root,products:root)
        let message = try JSONSerialization.jsonObject(with:FileHandle.standardInput.readDataToEndOfFile()) as! Payload
        let op = try message.string("op")
        let args = message["args"] as? Payload ?? [:]
        var reply: Payload = [:]
        do {
            if let active = args["root"] as? String, ws.root.path != active { throw IDEError("Project changed.") }
            switch op {
            case "workspace": reply = try ws.tree()
            case "stat": reply = try ws.metadata(args.string("path"))
            case "read": reply = try ws.read(args.string("path"))
            case "save": reply = try ws.save(args)
            case _ where op.hasPrefix("github"):
                guard CommandLine.arguments.count == 3 else { throw IDEError("This test needs a GitHub fixture.") }
                reply = try tools.github(op,args,fixture:URL(fileURLWithPath:CommandLine.arguments[2]))
            default: reply = try tools.execute(op,args)
            }
        } catch { reply = ["failure":error.localizedDescription] }
        let data = try JSONSerialization.data(withJSONObject:reply,options:[.sortedKeys])
        FileHandle.standardOutput.write(data)
    }
}
