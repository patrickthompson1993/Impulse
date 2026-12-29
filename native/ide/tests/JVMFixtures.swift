// SPDX-License-Identifier: Apache-2.0
import Foundation

struct JVMRun {
    var code = -99
    var output = ""
    var stops = [Payload]()
    var results = [Payload]()
    var model = Payload()
    var symbols = Payload()
    var bindings = [String:Payload]()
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
            if kind == "symbols" {
                result.symbols = info
                result.bindings[info["language"] as? String ?? "Java"] = info
            }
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
    // Explicit stress run: creates 10,000 real sources outside the checkout.
    // A main in the first file calls a type in the last one. This cannot
    // succeed by compiling a prefix of the file list.
    static func large() throws {
        let root = fm.temporaryDirectory.appendingPathComponent("Impulse Large \(UUID().uuidString)")
        let dir = "@sources # \"quoted\" 'files' λ"
        let folder = root.appendingPathComponent(dir)
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }
        var files = [String:String]()
        for i in 0..<10_000 {
            let file = String(format: "Entry%04d.java", i)
            let source = i == 0 ?
                "class Entry0000 { public static void main(String[] args){ System.out.println(Entry9999.answer()); } }" :
                "class \(file.dropLast(5)) { static int answer() { return \(i); } }"
            try Data(source.utf8).write(to: folder.appendingPathComponent(file), options: .withoutOverwriting)
            files[dir + "/" + file] = source
        }
        let start = Date()
        let java = try run(files, ["entry":"Entry0000"], root:root.path)
        let elapsed = String(format:"%.2f",Date().timeIntervalSince(start))
        try expect(java,true,"10,000 saved Java files · direct run in \(elapsed)s",
                   java.output.contains("9999") && !fm.fileExists(atPath:folder.appendingPathComponent("Entry0000.class").path))
        files["Over.java"] = "class Over {}"
        try expect(run(files, ["action":"check"], root:root.path),false,"Reject a too-large direct build")
        if !CommandLine.arguments.contains("--java-only") {
            let sample = files.keys.sorted().prefix(640)
            var mixed = files.filter { sample.contains($0.key) }
            mixed[dir + "/Entry9999.java"] = files[dir + "/Entry9999.java"]
            mixed[dir + "/Main.kt"] = "fun main() { println(Entry9999.answer()) }"
            let kt = try run(mixed,["entry":"MainKt","engine":"kotlinc"])
            try expect(kt,true,"Kotlin and Java response files with quoted paths",kt.output.contains("9999"))
        }
    }
    static func javaSemantics() throws {
        let physics = """
        package demo;
        interface Orbit { double force(double d); }
        public final class Physics implements Orbit {
            private int id = 0;
            public static int tap(int speed) { var next = speed * 2; return next; }
            public static double tap(double speed) { return speed / 2; }
            public double force(double d) { return d + this.id; }
            public double respond(double speed) { return speed * 2.0; }
        }
        """
        let view = """
        package demo;
        import static demo.Physics.tap;
        public class View {
            double next() {
                var number = tap(2);
                double value = tap(5.0);
                var obj = new Physics();
                java.util.function.DoubleUnaryOperator op = obj::respond;
                java.util.function.DoubleUnaryOperator other = Physics::tap;
                return value + number + op.applyAsDouble(1.0);
            }
        }
        """
        let paths = ["demo/Physics.java","demo/View.java"], id = UUID().uuidString
        let files = [paths[0]:physics, paths[1]:view]
        let sync = try run(files, ["id":id,"action":"sync"])
        let rows = sync.symbols["methods"] as? [[Any]] ?? []
        func offset(_ file: Int, _ string: String, _ plus: Int = 0) -> [Int] {
            [file, ((file == 0 ? physics : view) as NSString).range(of:string).location + plus]
        }
        func linked(_ flag: Int, _ sites: [[Int]]) -> Bool {
            rows.contains{ row in
                row.first as? Int == flag && row.dropFirst().compactMap { $0 as? [Int] } == sites
            }
        }
        try expect(sync,true,"javac checks final methods, overloaded static imports, private fields, inferred locals and shadowing",
            linked(1, [offset(0,"tap(double"),offset(1,"tap(5.0)"),offset(1,"Physics::tap",9),offset(1,"tap;")+[1]]) &&
            linked(1, [offset(0,"respond"),offset(1,"respond")]) && linked(0,[offset(0,"public double force",14)]) &&
            linked(2, [offset(0,"id ="),offset(0,"this.id",5)]) &&
            linked(2, [offset(0,"next ="),offset(0,"return next",7)]) &&
            linked(2, [offset(0,"int speed",4),offset(0,"speed *")]))
        let edits = [paths[0]:physics.replacingOccurrences(of:"tap(double", with:"bounce(double"),
                     paths[1]:view.replacingOccurrences(of:"import static",with:"import static demo.Physics.bounce;\nimport static")
                        .replacingOccurrences(of:"tap(5.0)",with:"bounce(5.0)")
                        .replacingOccurrences(of:"::tap",with:"::bounce")]
        let preview: Payload = ["action":"verify","baseId":id,"edits":edits]
        let verified = try run(files,preview)
        try expect(verified,true,"javac checks the candidate in isolation",verified.symbols["language"] as? String == "Java")
        var changed = files
        changed[paths[0]] = physics + "\n"
        let stale = try run(changed,preview)
        try expect(stale,false,"Reject a stale in-memory source set",stale.output.contains("Source changed in the editor"))
        var bad = preview
        bad["edits"] = [paths[0]:edits[paths[0]]!]
        let failed = try run(files,bad)
        try expect(failed,false,"Reject missing Java callers",failed.symbols.isEmpty && failed.output.contains("error"))
    }
    static func semantics() throws {
        try javaSemantics()
        let core = "src/Math.kt", app = "test/Release.kt"
        let math = """
        package relay
        // 🌎 · Position markers are UTF-16 code units
        fun transfer(value: Int) = value * 2
        fun transfer(value: Double) = value * 0.94
        open class Catch { open fun release() = 1 }
        class Other : Catch() { override fun release() = 2 }
        """.replacingOccurrences(of:"\n",with:"\r\n")
        let caller = """
        package demo
        import relay.transfer
        fun result() = transfer(2) + transfer(2.0)
        val launch: (Double) -> Double = ::transfer
        fun caption(amount: Int): String {
            val doubled = amount * 2
            return "output = $doubled"
        }
        fun render() = caption(amount = 7)
        """
        let files = [core:math, app:caller]
        let root = fm.temporaryDirectory.appendingPathComponent("Impulse Refactor \(UUID().uuidString)")
        try fm.createDirectory(at:root,withIntermediateDirectories:false)
        defer { try? fm.removeItem(at:root) }
        for (path,text) in files {
            let url = root.appendingPathComponent(path)
            try fm.createDirectory(at:url.deletingLastPathComponent(),withIntermediateDirectories:true)
            try text.write(to:url,atomically:true,encoding:.utf8)
        }
        let ws = try Workspace(selection:root)
        let versions = try Dictionary(uniqueKeysWithValues: files.keys.map { path in
            (path, try ws.read(path).string("version"))
        })
        let id = UUID().uuidString
        let sync = try run(files,["id":id, "engine":"kotlinc", "action":"sync", "versions":versions],root:root.path)
        let methods = sync.symbols["methods"] as? [[Any]] ?? []
        let names = sync.symbols["files"] as? [String] ?? []
        let text = math.replacingOccurrences(of:"\r\n",with:"\n") as NSString
        let uses = caller as NSString
        let row = methods.first(where:{ ($0[1] as? [Int]) == [0,text.range(of:"transfer(value: Double").location] })
        let offset = uses.range(of:"::transfer").location+2
        let sites = row?.dropFirst().compactMap { $0 as? [Int] }
        let expected = [[0,text.range(of:"transfer(value: Double").location],
                        [1,uses.range(of:"transfer").location,1],[1,uses.range(of:"transfer(2.0)").location],[1,offset]]
        try expect(sync,true,"Kotlin K2 resolves overloaded calls, shared imports and callable references",
                   names == [core,app] && row?.first as? Int == 1 && sites == expected &&
                   methods.filter { $0.first as? Int == 0 }.count == 2)
        let variables = methods.filter { $0.first as? Int == 2 }.map { $0.dropFirst().compactMap { $0 as? [Int] } }
        let parameter = [[1,uses.range(of:"amount:").location],[1,uses.range(of:"amount *").location],
                         [1,uses.range(of:"amount =").location]]
        let local = [[1,uses.range(of:"doubled =").location],[1,uses.range(of:"$doubled").location + 1]]
        try expect(sync,true,"Kotlin parameters include named arguments and template references",
                   variables.contains(parameter) && variables.contains(local))
        let edits = [core:math.replacingOccurrences(of:"transfer(value: Double",with:"propagate(value: Double"),
                     app:caller.replacingOccurrences(of:"import relay.transfer",with:"import relay.transfer\nimport relay.propagate")
                        .replacingOccurrences(of:"transfer(2.0)",with:"propagate(2.0)")
                        .replacingOccurrences(of:"::transfer",with:"::propagate")]
        let preview: Payload = ["action":"verify","baseId":id,"engine":"kotlinc","edits":edits]
        let valid = try run(files,preview,root:root.path)
        let retained = try files.allSatisfy { try ws.read($0.key).string("version") == versions[$0.key] }
        try expect(valid,true,"Checked Kotlin candidate leaves originals untouched",
                   valid.symbols["language"] as? String == "Kotlin" && retained)
        var bad = preview
        bad["edits"] = [core:edits[core]!]
        let failed = try run(files,bad,root:root.path)
        try expect(failed,false,"Uncompiled candidate produces no symbols",
                   failed.symbols.isEmpty && failed.output.contains("error"))
        bad["edits"] = ["Other.kt":""]
        try expect(run(files,bad,root:root.path),false,"Reject edits outside the synced source set")
        try (caller+"\n").write(to:root.appendingPathComponent(app),atomically:true,encoding:.utf8)
        let stale = try run(files,preview,root:root.path)
        try expect(stale,false,"Reject stale preview before compilation",stale.output.contains("Source changed on disk"))
        let mixed = try run(["Scale.java":"class Scale { static int speed(int x) { return x; } }",
                             "Entry.kt":"fun speed(x: Int) = Scale.speed(x)"],["engine":"kotlinc","action":"sync"])
        try expect(mixed,true,"Mixed JVM sync publishes separate Java and Kotlin symbol sets",
                   Set(mixed.bindings.keys) == ["Java","Kotlin"])
    }
    static func main() throws {
        if CommandLine.arguments.contains("--java-semantic-only") { try javaSemantics(); return }
        if CommandLine.arguments.contains("--semantic-only") { try semantics(); return }
        if CommandLine.arguments.contains("--large-only") { try large(); return }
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
            try semantics()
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
