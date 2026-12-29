// SPDX-License-Identifier: Apache-2.0
import Foundation

struct JVMRun {
    var code = -99
    var output = ""
    var stops = [Payload]()
    var results = [Payload]()
    var goals = [Payload]()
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
          (["java","kt","gradle","kts"].contains((path as NSString).pathExtension) || (path as NSString).lastPathComponent == "pom.xml") && !path.hasPrefix(".") && !path.hasPrefix("build/") {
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
            if kind == "goals" { result.goals = info["tasks"] as? [Payload] ?? [] }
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
    static func attach(suspended: Bool) throws {
        let root = fm.temporaryDirectory.appendingPathComponent("JDI local \(UUID())")
        try fm.createDirectory(at:root,withIntermediateDirectories:false)
        defer { try? fm.removeItem(at:root) }
        let source = """
        public class Local {
            public static void main(String[] args) throws Exception {
                int size = 21;
                while (!new java.io.File("ready").exists()) Thread.sleep(20);
                System.out.println("done "+(size * 2));
            }
        }
        """
        let tools = JVMTools()
        try source.write(to:root.appendingPathComponent("Local.java"),atomically:true,encoding:.utf8)
        let build=Process()
        build.currentDirectoryURL=root
        build.executableURL=URL(fileURLWithPath:try tools.require("javac"))
        build.arguments=["-g","Local.java"]
        try build.run()
        build.waitUntilExit()
        guard build.terminationStatus == 0 else { throw IDEError("Failed to compile local attach fixture.") }
        let child=Process(),out=Pipe()
        child.currentDirectoryURL=root
        child.executableURL=URL(fileURLWithPath:try tools.require("java"))
        let wait=suspended ? "y" : "n"
        child.arguments=["-agentlib:jdwp=transport=dt_socket,server=y,suspend=\(wait),address=127.0.0.1:0","Local"]
        child.standardOutput=out
        child.standardError=out
        child.environment=tools.environment
        try child.run()
        defer { if child.isRunning { child.terminate() } }
        // Bound either a blocked launch or an unexpected refusal to suspend.
        DispatchQueue.global().asyncAfter(deadline: .now()+30) {
            if child.isRunning { kill(child.processIdentifier, SIGKILL) }
        }
        let message=String(decoding:out.fileHandleForReading.availableData,as:UTF8.self)
        guard let port=Int(message.trimmingCharacters(in:.whitespacesAndNewlines).split(separator:" ").last ?? "") else {
            throw IDEError("No local attach port \(message)")
        }
        let args: Payload=["action":"debug","attachPort":port,"points":[["path":"Local.java","line":5]]]
        let files=["Local.java":source]
        var rejected=0,attached=false,result=""
        let invalid: [Payload]=[["attachPort":-1],["attachPort":65536],["attachPort":"8080"],["action":"run"]]
        for entry in invalid {
            do { _ = try run(files,args.merging(entry) { _,v in v },root:root.path) }
            catch { rejected+=1 }
        }
        let session = try run(files,args,root:root.path) { job, info, n in
            switch info["event"] as? String {
            case "attached":
                attached=true
                do { try job.command(["command":"input","text":"must not forward"]) }
                catch { rejected+=1 }
                try Data().write(to:root.appendingPathComponent("ready"))
            case "paused":
                try job.command(["command":"evaluate","pause":info["pause"]!,"frame":0,"request":1,"expressions":["size * 2"]])
            case "evaluated":
                result=(info["results"] as? [Payload])?.first?["value"] as? String ?? ""
                try job.command(["command":"stop"])
            default: break
            }
        }
        guard attached else { throw IDEError("Local attach failed. \(session.output)") }
        child.waitUntilExit()
        let output=String(decoding:out.fileHandleForReading.readDataToEndOfFile(),as:UTF8.self)
        try expect(session,true,"JDI attach suspend=\(wait), evaluate and detach without killing debuggee",
                   rejected==5 && result=="42" && session.stops.count==1 && child.terminationStatus==0 && output.contains("done 42"))
    }

    static func threads() throws {
        let source = """
        package relay;
        import java.util.concurrent.CountDownLatch;
        public class Main {
            static volatile int sink;
            static volatile boolean live = true;
            static final CountDownLatch started = new CountDownLatch(1);
            static void work() {
                int sample = 21;
                started.countDown();
                while (live) {
                    sink = sample;
                    try { Thread.sleep(10); } catch (InterruptedException e) { return; }
                }
            }
            public static void main(String[] args) throws Exception {
                var worker = new Thread(Main::work, "impulse-worker");
                worker.setDaemon(true);
                worker.start();
                started.await();
                try { throw new IllegalStateException("first"); }
                catch (IllegalStateException expected) { System.out.println("first caught"); }
                try { throw new ArithmeticException("suppressed"); }
                catch (ArithmeticException expected) { System.out.println("[ready]"); }
                for (int i=0; i<1000 && System.in.available()==0; i++) Thread.sleep(10);
                try { throw new ArithmeticException("after pause"); }
                catch (ArithmeticException expected) { System.out.println("second caught"); }
                try { throw new ArithmeticException("ignored"); }
                catch (ArithmeticException expected) { System.out.println("end"); }
                live=false;
                worker.join();
            }
        }
        """
        let path = "relay/Main.java", files = [path:source]
        let settings: Payload = ["action":"debug","exceptions":"caught","args":[],
                                 "points":[["path":path,"line":20,"condition":"false"]]]
        var value="", rejected=0, requested=false, initial=0
        var invalid=settings
        invalid["exceptions"]="unknown"
        do { _ = try run(files,invalid) } catch { rejected+=1 }
        let session = try run(files,settings) { job, info, n in
            let event=info["event"] as? String
            if event == "output", (info["text"] as? String ?? "").contains("[ready]"), !requested {
                requested=true
                try job.command(["command":"pause"])
            } else if event == "evaluated" {
                value=(info["results"] as? [Payload])?.first?["value"] as? String ?? ""
                try job.command(["command":"thread","pause":initial,"thread":0])
                try job.command(["command":"exceptions","mode":"off"])
                try job.command(["command":"breakpoints","points":[]])
                try job.command(["command":"resume"])
            } else if event == "paused" {
                let threads=info["threads"] as? [Payload] ?? [], frames=info["frames"] as? [Payload] ?? []
                let pause=info["pause"] as? Int ?? 0
                if n==1, let index=threads.firstIndex(where: { $0["name"] as? String == "impulse-worker" }) {
                    initial=pause
                    for bad:Payload in [["command":"thread","pause":pause,"thread":128],
                                        ["command":"thread","pause":0,"thread":0],
                                        ["command":"exceptions","mode":"bad"]] {
                        do { try job.command(bad) } catch { rejected+=1 }
                    }
                    try job.command(["command":"thread","pause":pause,"thread":index])
                } else if n==2, let frame=frames.firstIndex(where: { $0["method"] as? String == "relay.Main.work" }) {
                    try job.command(["command":"evaluate","pause":pause,"frame":frame,"request":1,"expressions":["sample * 2"]])
                } else {
                    if n==3 {
                        try job.command(["command":"exceptions","mode":"all"])
                        try job.command(["command":"input","text":"go\n"])
                    } else { try job.command(["command":"exceptions","mode":"uncaught"]) }
                    try job.command(["command":"resume"])
                }
            }
        }
        let stops=session.stops, reasons=stops.map{$0["reason"] as? String ?? ""}
        try expect(session,true,"JDI pause, thread switch and evaluation, stale requests, caught exceptions and live filters \(reasons)",
            rejected==4 && requested && value=="42" && stops.count==4 &&
            reasons==["Caught java.lang.IllegalStateException · first","Caught java.lang.IllegalStateException · first",
                      "Paused by user","Caught java.lang.ArithmeticException · after pause"] &&
            (stops[0]["handler"] as? Payload)?["line"] as? Int == 21 &&
            stops[1]["thread"] as? String=="impulse-worker" && stops[2]["thread"] as? String=="main" &&
            session.output.contains("end"))
    }

    static func evaluation(kotlin: Bool) throws {
        let path = kotlin ? "relay/Main.kt" : "relay/Main.java"
        let source = kotlin ? """
        package relay
        class Main {
            private val limit = 3
            fun sample() {
                val values = intArrayOf(7,11,13)
                val label = "signal"
                var total = 0
                for (i in 1..6) {
                    total += i
                    println("read $total")
                }
            }
        }
        fun main() {
            val parent = "entry"
            Main().sample()
            println(parent)
        }
        """ : """
        package relay;
        public class Main {
            private int limit = 3;
            void sample() {
                int[] values = {7,11,13};
                String label = "signal";
                int total = 0;
                for (int i=1;i<=6;i++) {
                    total += i;
                    System.out.println("read " + total);
                }
            }
            public static void main(String[] args) {
                String parent = "entry";
                new Main().sample();
                System.out.println(parent);
            }
        }
        """
        let lines = source.components(separatedBy: "\n")
        let first = lines.firstIndex { $0.contains("total +=") }! + 1
        let points: [Payload] = [
            ["path":path,"line":first,"condition":"i > 0 && (i & 1) == 0","logMessage":"i={i} next={total+i} {{total}}","hitCount":2],
            ["path":path,"line":first+1,"condition":"i >= this.limit && i < 6 && values[1] == 11","hitCount":2]
        ]
        let settings: Payload = ["engine":kotlin ? "kotlinc":"javac","action":"debug","args":[],"points":points,
                                 "entry":kotlin ? "relay.MainKt":"relay.Main"]
        var rows = [Payload](), caller = "", rejected = 0, requestIDs = [Int]()
        let expressions = ["total + i * 2","(total + i) * 2","this.limit * 2","values[1] + values.length",
                           "label.length","label[2]","label == \"signal\"","i < 5 || values[99] == 1","false && missing",
                           "i == 4 ? \"ok\" : missing","(1L << 54) + 3L","0x10 | 0b11","0.0/0.0 != 0.0/0.0","0.5 * i",
                           "null == null","i++","++i","i = 5","this.toString()","missing","values[9]","1/0","1 + true"]
        let session = try run([path:source],settings) { job, info, n in
            if info["event"] as? String == "paused" {
                guard n == 1, let pause = info["pause"] as? Int else {
                    try job.command(["command":"resume"]); return
                }
                let command: Payload = ["command":"evaluate","pause":pause,"request":1,"frame":0,"expressions":expressions]
                let invalid: [Payload] = [["frame":-1],["frame":48],["request":0],["pause":0],["expressions":[]],
                                          ["expressions":[" "]],["expressions":Array(repeating:"x",count:33)],
                                          ["expressions":[String(repeating:"é",count:1024)]]]
                for row in invalid {
                    do { try job.command(command.merging(row) { _,new in new }) }
                    catch { rejected += 1 }
                }
                try job.command(["command":"evaluate","pause":pause+1,"request":77,"frame":0,"expressions":["total"]])
                try job.command(command)
                try job.command(["command":"evaluate","pause":pause,"request":2,"frame":1,"expressions":["parent"]])
            } else if info["event"] as? String == "evaluated" {
                requestIDs.append(info["request"] as? Int ?? -1)
                let result = info["results"] as? [Payload] ?? []
                if info["request"] as? Int == 1 { rows=result }
                if info["request"] as? Int == 2 {
                    caller = result.first?["value"] as? String ?? ""
                    try job.command(["command":"resume"])
                }
            }
        }
        let expected = ["18","28","6","14","6","'g'","true","true","false","\"ok\"","18014398509481987",
                        "19","true","2.0","true"]
        let values = rows.prefix(expected.count).map { $0["value"] as? String ?? ($0["error"] as? String ?? "") }
        let errors = rows.dropFirst(expected.count).allSatisfy { $0["error"] is String }
        let logs = session.output.components(separatedBy: "[log]").count - 1 == 3 &&
            ["i=2 next=3 {total}","i=4 next=10 {total}","i=6 next=21 {total}"].allSatisfy(session.output.contains)
        let ok = session.stops.count==1 && requestIDs == [1,2] && values == expected && rows.count == expressions.count &&
                 errors && logs && caller == "\"entry\"" && rejected == 8 && session.output.contains("read 21")
        if !ok { print("stops",session.stops.count,"requests",requestIDs,"values",values,"caller",caller,"rejected",rejected,"errors",errors,"logs",logs) }
        try expect(session,true,(kotlin ? "Kotlin":"Java") + " JDI expressions, frame selection, logpoints, condition, hit count and mutation guards",ok)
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
    /// Run explicitly with --maven-only. The first run resolves normal project
    /// dependencies. A private Maven repository keeps the user's cache intact.
    static func linkedMaven() throws {
        let files = try sample("Maven")
        let core = "core/src/main/java/dev/example/Core.java"
        let app = "app/src/main/java/dev/example/App.java"
        let test = "app/src/test/java/dev/example/AppTest.java"
        let root = fm.temporaryDirectory.appendingPathComponent("Impulse Maven \(UUID().uuidString)")
        try fm.createDirectory(at:root,withIntermediateDirectories:false)
        defer { try? fm.removeItem(at:root) }
        for (path,text) in files {
            let url = root.appendingPathComponent(path)
            try fm.createDirectory(at:url.deletingLastPathComponent(),withIntermediateDirectories:true)
            try text.write(to:url,atomically:true,encoding:.utf8)
        }
        let repo = ProcessInfo.processInfo.environment["IMPULSE_MAVEN_TEST_REPO"] ?? root.appendingPathComponent("private-repo").path
        let maven = try JVMTools().require("mvn")
        func quoted(_ text:String) -> String { "'" + text.replacingOccurrences(of:"'",with:"'\\''") + "'" }
        let wrapper = "#!/bin/sh\nexec " + quoted(maven) + " " + quoted("-Dmaven.repo.local="+repo) + " \"$@\"\n"
        try wrapper.write(to:root.appendingPathComponent("mvnw"),atomically:true,encoding:.utf8)
        let workspace = try Workspace(selection:root)
        let versions = try Dictionary(uniqueKeysWithValues: files.keys.map { key in
            (key,try workspace.read(key).string("version"))
        })
        let id = UUID().uuidString
        func spec(_ action:String,_ details:Payload = [:]) -> Payload {
            var args:Payload = ["engine":"maven","action":action,"wrapper":true,"versions":versions,
                "entry":"dev.example.App","entryPath":app,"args":["Impulse"]]
            args.merge(details) { _,next in next }
            return args
        }
        let invalid = try run(files,spec("maven",["task":"--file"]),root:root.path)
        try expect(invalid,false,"Maven accepts only listed lifecycle phases",invalid.output.contains("listed Maven"))
        let invalidFilter = try run(files,spec("test",["filter":"@other"]),root:root.path)
        try expect(invalidFilter,false,"Reject invalid Surefire filters",invalidFilter.output.contains("Surefire pattern"))
        let stale = try run(files,spec("sync",["versions":versions.merging(["app/pom.xml":"old"]){ _,new in new }]),root:root.path)
        try expect(stale,false,"Stop a stale POM before invoking Maven",stale.output.contains("Source changed"))
        let built = try run(files,spec("build",["offline":false]),root:root.path)
        try expect(built,true,"Package the Maven reactor, run JUnit 5 and read Surefire reports",
             built.results.count == 1 && built.results.first?["passed"] as? Bool == true &&
             fm.fileExists(atPath:root.appendingPathComponent("app/target/app-1.0.jar").path))
        let goals = try run(files,spec("tasks"),root:root.path)
        try expect(goals,true,"List Maven lifecycle phases",goals.goals.compactMap{$0["name"] as? String}.contains("verify"))
        let sync = try run(files,spec("sync",["id":id]),root:root.path)
        let modules = sync.model["modules"] as? [Payload] ?? []
        let links = modules.last?["links"] as? [String] ?? []
        let libraries = sync.model["jars"] as? [String] ?? []
        let main = sync.model["main"] as? String
        try expect(sync,true,"Resolve the app → core reactor graph and external classpath",
             modules.count == 2 && links == ["dev.example:core"] && main == "dev.example.App" &&
             libraries.contains("commons-lang3-3.18.0.jar") && !String(describing:sync.model).contains(repo))
        let methods = sync.symbols["methods"] as? [[Any]] ?? []
        let names = sync.symbols["files"] as? [String] ?? []
        let binding = methods.contains { row in
            guard row.count == 4, row[0] as? Int == 1, let declaration = row[1] as? [Int] else { return false }
            let refs = row.dropFirst(2).compactMap { ($0 as? [Int]).map { names[$0[0]] } }
            return names[declaration[0]] == core && Set(refs) == [app,test]
        }
        try expect(sync,true,"javac resolves callers across main and test modules",binding)
        let edits = Dictionary(uniqueKeysWithValues:[core,app,test].map { path in
            (path,files[path]!.replacingOccurrences(of:"greet(",with:"salute("))
        })
        let checked = try run(files,spec("verify",["baseId":id,"edits":edits]),root:root.path)
        try expect(checked,true,"Check a reactor rename against the real compiler classpath",
            !checked.symbols.isEmpty && !checked.output.contains("Scanning for projects"))
        let broken = try run(files,spec("verify",["baseId":id,"edits":[core:edits[core]!]]),root:root.path)
        try expect(broken,false,"Reject a missing downstream edit even when old classes remain",
                   broken.symbols.isEmpty && broken.output.contains("greet"))
        let leak = files[app]!.replacingOccurrences(of:"System.out.println(",with:"org.junit.jupiter.api.Assertions.assertNotNull(")
        let denied = try run(files,spec("verify",["baseId":id,"edits":[app:leak]]),root:root.path)
        try expect(denied,false,"Keep test dependencies out of production during verification",
                   denied.symbols.isEmpty && denied.output.contains("junit"))
        for (key,value) in versions { precondition((try? workspace.read(key).string("version")) == value) }
        let exec = try run(files,spec("run",["entry":"","entryPath":""]),root:root.path)
        try expect(exec,true,"Run the POM main with reactor and third-party libraries",exec.output.contains("Welcome, IMPULSE"))
        let debug = try run(files,spec("debug",["points":[["path":core,"line":6]]]),root:root.path) { job, event, _ in
            if event["event"] as? String == "paused" { try job.command(["command":"resume"]) }
        }
        let frames = debug.stops.first?["frames"] as? [Payload] ?? []
        try expect(debug,true,"Step into a dependency using the Maven runtime classpath",
            debug.stops.count == 1 && frames.first?["line"] as? Int == 6 &&
            (frames.first?["method"] as? String ?? "").contains("Core.greet") && debug.output.contains("Welcome, IMPULSE"))
        let filtered = try run(files,spec("test",["filter":"AppTest#greets"]),root:root.path)
        try expect(filtered,true,"Filter Surefire across multiple modules",
                   filtered.results.count == 1 && filtered.results.first?["passed"] as? Bool == true)
        let empty = try run(files,spec("test",["filter":"AppTest#absent"]),root:root.path)
        try expect(empty,false,"A missing Surefire test cannot reuse stale passing reports",empty.results.isEmpty)
        let partial = try run(files,spec("sync",["partialIndex":true,"paths":["pom.xml"]]),root:root.path)
        try expect(partial,true,"Partial Maven sync keeps modules and withholds call bindings",
                   !partial.model.isEmpty && partial.symbols.isEmpty)
        let badTest = files[test]!.replacingOccurrences(of:"Welcome, IMPULSE",with:"Wrong")
        try badTest.write(to:root.appendingPathComponent(test),atomically:true,encoding:.utf8)
        let fail = try run(files,spec("test"),root:root.path)
        try expect(fail,false,"Expose the actual JUnit failure and stack frame",
                   fail.results.count == 1 && fail.results.first?["passed"] as? Bool == false &&
                   (fail.results.first?["message"] as? String ?? "").contains("Wrong"))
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
    // Explicit stress run: creates 50,000 real sources outside the checkout.
    // A main in the first file calls a type in the last one. This cannot
    // succeed by compiling a prefix of the file list.
    static func large() throws {
        let root = fm.temporaryDirectory.appendingPathComponent("Impulse Large \(UUID().uuidString)")
        let dir = "@sources # \"quoted\" 'files' λ"
        let folder = root.appendingPathComponent(dir)
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }
        var files = [String:String]()
        for i in 0..<50_000 {
            let file = String(format: "Entry%04d.java", i)
            let source = i == 0 ?
                "class Entry0000 { public static void main(String[] args){ System.out.println(Entry49999.answer()); } }" :
                "class \(file.dropLast(5)) { static int answer() { return \(i); } }"
            try Data(source.utf8).write(to: folder.appendingPathComponent(file), options: .withoutOverwriting)
            files[dir + "/" + file] = source
        }
        let start = Date()
        let java = try run(files, ["entry":"Entry0000"], root:root.path)
        let elapsed = String(format:"%.2f",Date().timeIntervalSince(start))
        try expect(java,true,"50,000 saved Java files · direct run in \(elapsed)s",
                   java.output.contains("49999") && !fm.fileExists(atPath:folder.appendingPathComponent("Entry0000.class").path))
        files["Over.java"] = "class Over {}"
        let oversized = try run(files, ["action":"check"], root:root.path)
        try expect(oversized,false,"Reject a too-large direct build",oversized.output.contains("50,000 files"))
        if !CommandLine.arguments.contains("--java-only") {
            let sample = files.keys.sorted().prefix(640)
            var mixed = files.filter { sample.contains($0.key) }
            mixed[dir + "/Entry49999.java"] = files[dir + "/Entry49999.java"]
            mixed[dir + "/Main.kt"] = "fun main() { println(Entry49999.answer()) }"
            let kt = try run(mixed,["entry":"MainKt","engine":"kotlinc"])
            try expect(kt,true,"Kotlin and Java response files with quoted paths",kt.output.contains("49999"))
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
    static func liveAnalysis() throws {
        let workspace = fm.temporaryDirectory.appendingPathComponent("jvm-analysis-fixture-" + UUID().uuidString)
        try fm.createDirectory(at:workspace,withIntermediateDirectories:false)
        defer { try? fm.removeItem(at:workspace) }
        let base = UUID().uuidString, root = workspace.path
        let path = "Feature.java", imported = "Library.java"
        let bodies = [path:"class Feature { String title(){ return Library.title().strip(); } }",
                      imported:"class Library { static String title(){ return \" ok \"; } }"]
        for (name, source) in bodies {
            try source.write(to:workspace.appendingPathComponent(name), atomically:true, encoding:.utf8)
        }
        let saved = try Workspace(selection:workspace)
        let versions = try Dictionary(uniqueKeysWithValues:bodies.keys.map { path in
            (path, try saved.read(path).string("version"))
        })
        let sync = try run(bodies, ["id":base,"action":"sync","versions":versions], root:root)
        try expect(sync, true, "Sync the disposable project for live compiler tests")
        let service = JVMAnalysis(helper:cwd.appendingPathComponent("native/ide/ImpulseAnalysis.java"))
        defer { service.reset() }
        let initial:Payload = ["root":root,"baseId":base,"action":"analyze","path":path,
                               "changes":bodies,"cursor":0,"sequence":0]
        func inspect(_ fields:Payload, shouldFail:Bool = false) throws -> Payload {
            let done = DispatchSemaphore(value:0)
            var answer:Payload?, failure:String?
            do {
                try service.inspect(initial.merging(fields) { _, new in new }, activeRoot:root) { value, error in
                    answer = value
                    failure = error
                    done.signal()
                }
            } catch {
                if shouldFail { return [:] }
                throw error
            }
            if done.wait(timeout:.now()+20) != .success { throw IDEError("Live compiler did not return.") }
            if shouldFail, failure != nil { return [:] }
            guard !shouldFail, let answer else { throw IDEError(failure ?? "Invalid live request accepted.") }
            return answer
        }
        for fields:Payload in [
            ["root":""], ["root":root+"/other"], ["baseId":UUID().uuidString], ["action":"run"], ["cursor":-1],
            ["path":"../outside.java"], ["changes":["../outside.java":""]], ["changes":[path:""]],
            ["changes":[path:"",imported:String(repeating:" ", count:2_097_153)]],
            ["action":"preview"], ["changes":"bad packet"]
        ] {
            _ = try inspect(fields,shouldFail:true)
        }
        print("✓ Reject missing or stale roots, foreign and partial sources, oversized text and invalid actions")
        let first = try inspect([:])
        guard first["sequence"] as? Int == 1, first["checked"] as? Int == 2 else { throw IDEError("Initial compiler seed failed.") }
        let stale = try inspect(["sequence":2,"changes":[String:String]()])
        guard stale["seed"] as? Bool == true else { throw IDEError("Late update was not rejected.") }
        let invalid = try inspect(["sequence":1,"changes":[String:String](),"action":"preview","candidate":"class Feature { invalid }"])
        guard invalid["accepted"] as? Bool == false else { throw IDEError("Invalid preview accepted.") }
        let edit = try inspect(["sequence":2,"changes":[path:bodies[path]!.replacingOccurrences(of:"strip",with:"trim")]])
        guard edit["checked"] as? Int == 1, (edit["diagnostics"] as? [Payload])?.isEmpty == true else {
            throw IDEError("A rejected preview affected the next valid dependency check.")
        }
        let changed = try inspect(["sequence":3,"changes":[imported:"class Library { static int title(){ return 5; } }"]])
        guard changed["checked"] as? Int == 2,
              (changed["diagnostics"] as? [Payload])?.contains(where:{ $0["path"] as? String == path }) == true else {
            throw IDEError("An edited return type did not mark its consumer.")
        }
        print("✓ Reject stale deltas, isolate invalid previews and recheck transitive unsaved errors")
        _ = try inspect(["action":"close"])
        let late = try inspect(["sequence":4,"changes":[String:String]()])
        guard late["seed"] as? Bool == true else { throw IDEError("A stopped live compiler accepted a late edit.") }
        let signal = DispatchSemaphore(value:0)
        var discarded = false
        try service.inspect(initial, activeRoot:root) { value,error in
            discarded = value == nil && error != nil
            signal.signal()
        }
        service.reset()
        guard signal.wait(timeout:.now()+10) == .success && discarded else { throw IDEError("Compiler cancellation did not discard pending work.") }
        let next = try run(bodies, ["action":"sync","versions":versions], root:root)
        try expect(next, true, "Renew a live compiler snapshot")
        _ = try inspect([:],shouldFail:true)
        for (name, source) in bodies where try String(contentsOf:workspace.appendingPathComponent(name),encoding:.utf8) != source {
            throw IDEError("Live analysis changed the original \(name).")
        }
        guard try Set(fm.contentsOfDirectory(atPath:root)) == Set(bodies.keys) else { throw IDEError("Compiler outputs leaked into the project.") }
        print("✓ Cancel live work, expire old sync IDs, preserve source and leave no generated files in the project")
    }
    static func main() throws {
        if CommandLine.arguments.contains("--threads-only") { try threads(); return }
        if CommandLine.arguments.contains("--attach-only") {
            try attach(suspended:true)
            try attach(suspended:false)
            return
        }
        if CommandLine.arguments.contains("--debug-only") {
            try evaluation(kotlin:false)
            if !CommandLine.arguments.contains("--java-only") { try evaluation(kotlin:true) }
            return
        }
        if CommandLine.arguments.contains("--analysis-only") { try liveAnalysis(); return }
        if CommandLine.arguments.contains("--java-semantic-only") { try javaSemantics(); return }
        if CommandLine.arguments.contains("--semantic-only") { try semantics(); return }
        if CommandLine.arguments.contains("--large-only") { try large(); return }
        if CommandLine.arguments.contains("--maven-only") { try linkedMaven(); return }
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
