// SPDX-License-Identifier: Apache-2.0
import Foundation

struct JVMRun {
    var code = -99
    var output = ""
    var stops = [Payload]()
    var results = [Payload]()
    var model = Payload()
    var symbols = Payload()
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
            if kind == "symbols" { result.symbols = info }
            if kind == "model" { result.model = info }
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
    static func cursor(_ files:[String:String], kotlin:Bool) throws {
        let source = kotlin ? "src/relay/Relay.kt" : "src/relay/Momentum.java"
        let line = kotlin ? 8 : 7
        let settings: Payload = ["engine":kotlin ? "kotlinc":"javac","action":"debug","args":[],
                                 "points":[["path":source,"line":line]],"entry":kotlin ? "relay.MainKt":"relay.Main"]
        var rejected = false
        let session = try run(files, settings) { job, info, n in
            if info["event"] as? String == "cursorRejected" {
                if rejected { job.cancel(); return }
                rejected = true
                try job.command(["command":"runToCursor","path":source,"line":line+1])
            } else if info["event"] as? String == "paused" {
                if n == 1 { try job.command(["command":"runToCursor","path":source,"line":2]) }
                else { try job.command(["command":"resume"]) }
            }
        }
        let second = session.stops.dropFirst().first
        let whereStopped = (second?["frames"] as? [Payload])?.first
        let locations = session.stops.map { row -> String in
            let first = (row["frames"] as? [Payload])?.first
            return (row["reason"] as? String ?? "?") + "@" + String(first?["line"] as? Int ?? -1)
        }
        try expect(session,true,(kotlin ? "Kotlin":"Java") + " Run to Cursor, rejected blank \(rejected), stops \(locations)",
                   rejected && session.stops.count == (kotlin ? 4 : 2) &&
                   second?["reason"] as? String == "Run to Cursor" && whereStopped?["line"] as? Int == line+1)
    }
    static func linkedGradle() throws {
        let core = "core/src/main/java/relay/Core.java"
        let app = "app/src/main/java/app/Entry.java"
        let files = [
            "settings.gradle":"rootProject.name = 'linked'\ninclude 'app', 'core'\n",
            "core/build.gradle":"plugins { id 'java-library' }",
            "app/build.gradle":"""
            plugins { id 'application' }
            dependencies { implementation project(':core') }
            application { mainClass = 'app.Entry' }
            tasks.named('run') { doFirst { throw new GradleException('Do not execute the run task') } }
            """,
            app:"""
            package app;
            import relay.Core;
            public class Entry {
                public static void main(String[] args) {
                    System.out.println(Core.label(args[0]) + Core.label(4));
                }
            }
            """,
            core:"""
            package relay;
            public class Core {
                public static String label(String value) {
                    return "speed " + value;
                }
                public static int label(int value) {
                    return value * 2;
                }
            }
            """
        ]
        let root = fm.temporaryDirectory.appendingPathComponent("Impulse modules \(UUID().uuidString)")
        try fm.createDirectory(at:root,withIntermediateDirectories:false)
        defer { try? fm.removeItem(at:root) }
        for (path,text) in files {
            let url = root.appendingPathComponent(path)
            try fm.createDirectory(at:url.deletingLastPathComponent(),withIntermediateDirectories:true)
            try text.write(to:url,atomically:true,encoding:.utf8)
        }
        let workspace = try Workspace(selection: root)
        let versions = try Dictionary(uniqueKeysWithValues: files.keys.map { key in
            (key, try workspace.read(key).string("version"))
        })
        var stale = versions
        stale[core] = "earlier"
        let rejected = try run(files, ["engine":"gradle","action":"sync","task":"classes","versions":stale],root:root.path)
        try expect(rejected, false, "Stop stale sync before Gradle starts",
                   rejected.output.contains("Source changed on disk") && rejected.symbols.isEmpty && rejected.model.isEmpty)
        let missing = try run(files, ["engine":"gradle","action":"sync","task":"classes"],root:root.path)
        try expect(missing, false, "Require saved versions for source sync", missing.output.contains("Source changed on disk"))
        let sync = try run(files,["engine":"gradle","action":"sync","task":"classes","versions":versions],root:root.path)
        let modules = sync.model["modules"] as? [Payload] ?? []
        let links = modules.first(where: { $0["name"] as? String == ":app" })?["links"] as? [String] ?? []
        try expect(sync,true,"Gradle module graph and source sets", modules.count == 2 && links == [":core"])
        let methods = sync.symbols["methods"] as? [[Any]] ?? []
        let names = sync.symbols["files"] as? [String] ?? []
        let callSites = methods.filter { $0.count == 3 && $0.first as? Int == 1 }.compactMap { row -> Int? in
            guard let decl = row[1] as? [Int], let call = row[2] as? [Int], names[decl[0]] == core, names[call[0]] == app else { return nil }
            return call[1]
        }.sorted()
        let appText = files[app]! as NSString
        try expect(sync,true,"Resolve same-arity Java overloads across Gradle modules",
                   callSites == [appText.range(of:"label(args").location,appText.range(of:"label(4").location])
        let pause: [Payload] = [["path":core,"line":4,"condition":""]]
        let debug = try run(files,["engine":"gradle","action":"debug","task":":app:run",
                                   "entry":"wrong.Entry","args":["12."],"points":pause],root:root.path) { job,event,_ in
            if event["event"] as? String == "paused" { try job.command(["command":"resume"]) }
        }
        let top = (debug.stops.first?["frames"] as? [Payload])?.first
        let libs = debug.model["jars"] as? [String] ?? []
        try expect(debug,true,"Gradle JavaExec launch with subproject JAR, argument and dependency breakpoint",
                   debug.stops.count == 1 && top?["line"] as? Int == 4 && debug.output.contains("speed 12.8") &&
                   libs.contains("core.jar") && debug.model["main"] as? String == "app.Entry")
        let partial = try run(files,["engine":"gradle","action":"sync","task":"classes","partialIndex":true,
                                     "paths":["settings.gradle"]],root:root.path)
        try expect(partial,true,"Sync modules without publishing partial Java results",
                   (partial.model["modules"] as? [Payload])?.count == 2 && partial.symbols.isEmpty &&
                   partial.output.contains("Module sync complete."))
        let invalid = try run(files,["engine":"gradle","action":"debug","task":":app:build"],root:root.path)
        try expect(invalid,false,"Reject a non-JavaExec Gradle task",invalid.output.contains("Choose a JavaExec task"))
    }
    static func main() throws {
        if CommandLine.arguments.contains("--linked-only") { try linkedGradle(); return }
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
        try expect(run(java,["partialIndex":true]),false,"Block direct compilation of a partial index")
        try expect(run(["build.gradle":""],["engine":"gradle","task":"test","partialIndex":true]),false,"Block partial in-memory Gradle builds")
        try expect(run(java,["entry":"-version"]),false,"Reject launcher flags")
        try expect(run(java,["engine":"gradle","task":"--init-script"]),false,"Reject build flags")
        try debug(java,kotlin:false)
        try cursor(java,kotlin:false)
        if !CommandLine.arguments.contains("--java-only") {
            let kotlin = try sample("Kotlin")
            let kt = try run(kotlin,["engine":"kotlinc","action":"test","tests":["relay.RelayTestKt"]])
            try expect(kt,true,"Kotlin test entry",kt.output.contains("Both collision"))
            try debug(kotlin,kotlin:true)
            try cursor(kotlin,kotlin:true)
            try linkedGradle()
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
            echo '<testsuite><testcase classname="sample" name="ok"/><testcase name="skip"><skipped/></testcase><testcase name="broken"><failure message="bad"><![CDATA[bad
                at relay.Main.main(Main.java:5)]]></failure><system-out>PRIVATE</system-out></testcase><testcase name="err"><error>Oops&#10;    at relay.Other.test(Other.kt:6)</error></testcase><testcase name="after"/></testsuite>' > build/test-results/test/TEST-fixture.xml
            exit 1
            """
            try wrapper.write(to:temporary.appendingPathComponent("gradlew"),atomically:true,encoding:.utf8)
            let xml = try run(gradle,["engine":"gradle","task":"test","action":"test","wrapper":true],root:temporary.path)
            let failure = xml.results.dropFirst(2).first?["message"] as? String ?? ""
            try expect(xml,false,"JUnit status, CDATA and plain source frames, isolated test output",
                       xml.results.count == 5 && xml.results[0]["name"] as? String == "sample.ok" &&
                       xml.results[1]["skipped"] as? Bool == true && failure.hasPrefix("bad\n") &&
                       failure.hasSuffix("at relay.Main.main(Main.java:5)") &&
                       (xml.results[3]["message"] as? String ?? "").contains("Other.kt:6") &&
                       xml.results[4]["message"] as? String == "")
        }
    }
}
