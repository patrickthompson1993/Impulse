// SPDX-License-Identifier: Apache-2.0
import Foundation

struct JVMRun {
    var code = -99
    var output = ""
    var stops = [Payload]()
    var results = [Payload]()
}

@main
enum JVMFixtures {
    static let fm = FileManager.default
    static let cwd = URL(fileURLWithPath: fm.currentDirectoryPath)
    static let probe = cwd.appendingPathComponent("native/ide/ImpulseProbe.java")
    static func sample(_ name: String) throws -> [String:String] {
        let dir = cwd.appendingPathComponent("examples/IDE/JVM/" + name)
        var source = [String:String]()
        for path in try fm.subpathsOfDirectory(atPath:dir.path) where
          ["java","kt","gradle","kts"].contains((path as NSString).pathExtension) && !path.hasPrefix(".") && !path.hasPrefix("build/") {
            source[path] = try String(contentsOf: dir.appendingPathComponent(path), encoding:.utf8)
        }
        return source
    }
    static func run(_ files: [String:String], _ overrides: Payload = [:], root: String = "",
                    onEvent: ((JVMJob, Payload, Int) throws -> Void)? = nil) throws -> JVMRun {
        var spec: Payload = ["id":UUID().uuidString,"root":root,"action":"run","engine":"javac","paths":files.keys.sorted(),
                             "args":["8.5"],"entry":"relay.Main","offline":true,"wrapper":false]
        if root.isEmpty { spec["files"] = files }
        spec.merge(overrides) { _, next in next }
        var result = JVMRun()
        weak var current: JVMJob?
        let instance = try JVMJob(spec, activeRoot:root, probe:probe) { info in
            let kind = info["event"] as? String
            precondition(info["id"] as? String == spec["id"] as? String)
            if kind == "output" { result.output += info["text"] as? String ?? "" }
            if kind == "paused" { result.stops.append(info) }
            if kind == "test" { result.results.append(info) }
            if kind == "end" {
                result.code = info["code"] as? Int ?? -98
                result.output += info["message"] as? String ?? ""
            }
            if let job = current { try! onEvent?(job, info, result.stops.count) }
        }
        current = instance
        instance.run()
        return result
    }

    static func expect(_ run: JVMRun,_ success: Bool,_ label: String, _ condition: Bool = true) throws {
        guard (run.code == 0) == success && condition else {
            throw IDEError("\(label) failed, exit \(run.code)\n\(run.output.suffix(1800))\n")
        }
        print("✓ \(label)")
    }
    static func debug(_ files:[String:String], kotlin:Bool) throws {
        let file = kotlin ? "src/relay/Relay.kt" : "src/relay/Momentum.java"
        let points: [Payload] = [["path":file,"line":kotlin ? 8 : 7,"condition":"speed >= 12"]]
        let settings: Payload = ["engine":kotlin ? "kotlinc":"javac","action":"debug","args":[],"points":points,
                                 "entry":kotlin ? "relay.MainKt":"relay.Main"]
        let session = try run(files, settings) { job, info, n in
            if info["event"] as? String == "paused" {
                if n == 2 { try job.command(["command":"breakpoints","points":[]]) }
                try job.command(["command":n == 1 ? "stepOver" : n == 2 ? "stepOut" : "resume"])
            }
        }
        let first = (session.stops.first?["frames"] as? [Payload])?.first
        let locals = first?["locals"] as? [Payload] ?? []
        let last = (session.stops.last?["frames"] as? [Payload])?.first
        let checked = locals.contains { $0["name"] as? String == "speed" && $0["value"] as? String == "12.0" }
        try expect(session,true,(kotlin ? "Kotlin":"Java") + " JDI breakpoint, variables, step over/out and resume",
                   session.stops.count == 3 && checked && (last?["method"] as? String ?? "").contains(".main"))
    }
    static func main() throws {
        let java = try sample("Java")
        let direct = try run(java)
        try expect(direct,true,"Java program arguments",direct.output.contains("8.08"))
        let test = try run(java, ["action":"test","tests":["relay.MomentumTest"]])
        try expect(test,true,"Java test entry",test.results.first?["passed"] as? Bool == true)
        let negative = try run(["FailTest.java":"class FailTest { public static void main(String[] args) { assert false; } }"],
                               ["action":"test","tests":["FailTest"]])
        try expect(negative,false,"Failed assertions",negative.results.first?["passed"] as? Bool == false)
        let compile = try run(["Broken.java":"class Broken { int number = missing; }"],["action":"check"])
        try expect(compile,false,"Java diagnostics",compile.output.contains("Broken.java:1: error"))
        let console = try run(["In.java":"class In { public static void main(String[] args) throws Exception { System.out.println(new java.util.Scanner(System.in).nextLine()); } }"],["entry":"In"]) { job,event,_ in
            if event["event"] as? String == "ready" { try job.command(["command":"input","text":"Orb 🌎\n"]) }
        }
        try expect(console,true,"UTF-8 program input",console.output.contains("Orb 🌎"))
        let stopped = try run(["Long.java":"class Long { public static void main(String[] args) throws Exception { Thread.sleep(9000); } }"],["entry":"Long"]) { job,event,_ in
            if event["event"] as? String == "ready" { job.cancel() }
        }
        try expect(stopped,false,"Stop running JVM",stopped.code == 130)
        try expect(run(["../Bad.java":"class Bad {}"]),false,"Reject paths outside the root")
        try expect(run(java,["entry":"-version"]),false,"Reject launcher flags")
        try expect(run(java,["engine":"gradle","task":"--init-script"]),false,"Reject build flags")
        try debug(java,kotlin:false)
        if !CommandLine.arguments.contains("--java-only") {
            let kotlin = try sample("Kotlin")
            let kt = try run(kotlin,["engine":"kotlinc","action":"test","tests":["relay.RelayTestKt"]])
            try expect(kt,true,"Kotlin test entry",kt.output.contains("Both collision"))
            try debug(kotlin,kotlin:true)
            let gradle = try sample("Gradle")
            let temporary = fm.temporaryDirectory.appendingPathComponent("Impulse Test \(UUID().uuidString)")
            try fm.createDirectory(at: temporary,withIntermediateDirectories:false)
            defer { try? fm.removeItem(at: temporary) }
            for (file,text) in gradle {
                let u = temporary.appendingPathComponent(file)
                try fm.createDirectory(at:u.deletingLastPathComponent(),withIntermediateDirectories:true)
                try text.write(to:u,atomically:true,encoding:.utf8)
            }
            let tasks = try run(gradle,["engine":"gradle","task":"tasks","action":"tasks"],root:temporary.path)
            try expect(tasks,true,"Offline Gradle task discovery",tasks.output.contains("collisions - "))
            let built = try run(gradle,["engine":"gradle","task":"test","action":"test"],root:temporary.path)
            try expect(built,true,"Gradle verification",built.output.contains("BUILD SUCCESSFUL"))
            let exec = try run(gradle,["engine":"gradle","task":"run"],root:temporary.path)
            try expect(exec,true,"Gradle application",exec.output.contains("11.40"))
            // Synthetic JUnit output is produced by a local, isolated fixture.
            let wrapper = """
            mkdir -p build/test-results/test
            echo '<testsuite><testcase classname="sample" name="ok"/><testcase name="skip"><skipped/></testcase><testcase name="broken"><failure message="bad"/></testcase></testsuite>' > build/test-results/test/TEST-fixture.xml
            exit 1
            """
            try wrapper.write(to:temporary.appendingPathComponent("gradlew"),atomically:true,encoding:.utf8)
            let xml = try run(gradle,["engine":"gradle","task":"test","action":"test","wrapper":true],root:temporary.path)
            try expect(xml,false,"JUnit pass, skipped and failed results",xml.results.count == 3 && xml.results[0]["name"] as? String == "sample.ok" && xml.results[1]["skipped"] as? Bool == true && xml.results[2]["message"] as? String == "bad")
        }
    }
}
