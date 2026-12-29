// SPDX-License-Identifier: Apache-2.0
import Foundation

@main
enum ProfilerFixtures {
    static let fm = FileManager.default
    static let probe = URL(fileURLWithPath: fm.currentDirectoryPath)
        .appendingPathComponent("native/ide/ImpulseProbe.java")
    static let secret = "profile-argument-must-stay-private"
    static let source = """
    package pulses;
    public class Compute {
        static volatile Object recent;
        static volatile long result;
        static void calculate() {
            long value = result;
            for (int i = 1; i < 300000; i++) value = (value * 1664525L + i) ^ (value >>> 17);
            result = value;
        }
        static final Object gate = new Object();
        static void acquireGate() {
            synchronized (gate) { recent = gate; }
        }
        static void exerciseThreads() throws InterruptedException {
            Thread blocked = new Thread(Compute::acquireGate);
            synchronized (gate) {
                blocked.start();
                long start = System.nanoTime();
                while (blocked.getState() != Thread.State.BLOCKED && System.nanoTime()-start < 500_000_000L)
                    Thread.onSpinWait();
                Thread.sleep(50);
            }
            blocked.join();
            synchronized (gate) { gate.wait(12); }
            java.util.concurrent.locks.LockSupport.parkNanos(gate, 15_000_000L);
        }
        public static void main(String[] args) throws InterruptedException {
            Thread.currentThread().setName(args[0]);
            exerciseThreads();
            long end = System.nanoTime() + 950_000_000L;
            int n = 0;
            do {
                calculate();
                if (n++ < 160) recent = new byte[256 * 1024];
                if (n == 20) System.gc();
            } while (System.nanoTime() < end);
            System.out.println("complete " + result);
        }
    }
    """

    struct Run {
        var code = -1
        var text = ""
        var profile: Payload?
    }

    static func require(_ good: Bool, _ message: String) throws {
        if !good { throw IDEError(message) }
    }

    static func run(_ files: [String:String], engine: String = "javac",
                    entry: String = "pulses.Compute", stop: Bool = false) throws -> Run {
        let spec: Payload = [
            "id": UUID().uuidString, "action": "run", "engine": engine,
            "root": "", "paths": files.keys.sorted(), "files": files,
            "entry": entry, "args": [secret], "profileSeconds": 3, "task": "run",
            "offline": true, "wrapper": false
        ]
        weak var running: JVMJob?
        var result = Run()
        let instance = try JVMJob(spec, activeRoot: "", probe: probe) { event in
            switch event["event"] as? String {
            case "profile": result.profile = event["report"] as? Payload
            case "output": result.text += event["text"] as? String ?? ""
            case "ready": if stop { running?.cancel() }
            case "end":
                result.text += event["message"] as? String ?? ""
                result.code = event["code"] as? Int ?? -1
            default: break
            }
        }
        running = instance
        instance.run()
        return result
    }

    static func validate(_ run: Run, owner: String) throws -> Data {
        guard let profile = run.profile, run.code == 0,
              profile["format"] as? String == "impulse.jfr.1",
              let frames = profile["frames"] as? [[Any]],
              let stacks = profile["stacks"] as? [[Int]],
              let types = profile["types"] as? [String],
              let points = profile["points"] as? [[Int]],
              let waits = profile["waits"] as? [[Int]],
              let bins = profile["bins"] as? [[NSNumber]],
              let samples = profile["samples"] as? Int, samples > 0,
              let allocations = profile["allocationEvents"] as? Int, allocations > 0 else {
            throw IDEError("Missing profile for \(owner). \(run.text.suffix(1500))")
        }
        let encoded = try JSONSerialization.data(withJSONObject: profile)
        let text = String(decoding: encoded, as: UTF8.self)
        try require(!text.contains(secret) && !text.contains(fm.homeDirectoryForCurrentUser.path)
                    && !text.contains("JAVA_HOME") && encoded.count < 4 * 1024 * 1024, "Unexpected private profile data.")
        try require(frames.contains { $0[0] as? String == owner && $0[1] as? String == "calculate"
                    && ($0[3] as? Int ?? 0) > 0 }, "Expected the hot line in \(owner).")
        try require(!bins.isEmpty && bins.allSatisfy { $0.count == 13 }, "Invalid timeline.")
        try require(bins.contains { $0[6].intValue > 0 }, "No sampled JVM load.")
        try require(bins.contains { $0[8].intValue >= 0 } && bins.contains { $0[9].intValue >= 0 }
                    && bins.contains { $0[10].intValue > 0 },
                    "No GC heap observations.")
        try require(stacks.flatMap { $0 }.allSatisfy { frames.indices.contains($0) }, "Invalid stack frame id.")
        try require(points.allSatisfy { $0.count == 7 && bins.indices.contains($0[0]) &&
            stacks.indices.contains($0[3]) && ($0[4] == -1 || types.indices.contains($0[4])) }, "Invalid sample.")
        let javaCount = points.filter { $0[1] == 0 }.reduce(0) { $0 + $1[5] }
        let allocationWeight = points.filter { $0[1] == 2 }.reduce(0) { $0 + $1[6] }
        try require(javaCount == samples && allocationWeight > 0 && allocationWeight == profile["allocatedBytes"] as? Int,
                    "Aggregates must match detailed samples.")
        try require(waits.allSatisfy { w in w.count == 8 && w[0] >= 0 && w[1] > 0 && (0...3).contains(w[2]) &&
            stacks.indices.contains(w[5]) && (w[6] == -1 || types.indices.contains(w[6])) }, "Invalid wait event.")
        if owner == "pulses.Compute" {
            let local = waits.filter { w in stacks[w[5]].contains { frames[$0][0] as? String == owner } }
            try require(Set(local.map { $0[2] }) == Set(0...3), "Expected monitor entry, wait, park and sleep.")
            try require(local.contains { $0[2] == 0 && $0[3] != $0[4] && $0[4] > 0 && $0[1] >= 1_000_000 },
                        "Expected monitor contention with a recorded previous owner.")
            try require(local.contains { $0[2] == 1 && $0[7] == 1 }, "Expected a timed out wait.")
        }
        print("✓ \(owner) • \(samples) Java samples • \(allocations) allocation samples • \(waits.count) wait events • \(bins.count) time bins • \(encoded.count) B")
        return encoded
    }

    static func failedLaunchCleanup() throws {
        guard let profile = try JVMProfile.request(["profileSeconds": 3], action: "run", probe: probe)
        else { throw IDEError("A valid duration should create a recorder.") }
        var folder = ""
        enum Failure: Error { case launch }
        do {
            _ = try profile.capture(entry: "Compute", target: [], cwd: fm.temporaryDirectory,
                execute: { command, _, _ in
                    guard let option = command.first(where: { $0.contains("repository=") }),
                          let path = option.components(separatedBy: "repository=").last
                    else { throw IDEError("No private recording folder.") }
                    folder = path
                    let attributes = try fm.attributesOfItem(atPath: path)
                    try require(attributes[.posixPermissions] as? Int == 0o700, "Recording folder must be private.")
                    let config = try String(contentsOfFile: path + "/settings.jfc", encoding: .utf8)
                    try require(!config.contains("Environment") && !config.contains("SystemProperty"),
                                "Unexpected settings in JFR configuration.")
                    throw Failure.launch
                }, cancelled: { false }, output: { _ in }, event: { _ in })
            throw IDEError("The launch failure was swallowed.")
        } catch Failure.launch {}
        try require(!folder.isEmpty && !fm.fileExists(atPath: folder), "A failed launch left a raw recording.")
    }

    static func main() throws {
        let tools = JVMTools()
        let args = CommandLine.arguments
        let optional = args.count == 3 && args[1] == "--write-if-available"
        if optional && tools.available["java"] == nil {
            print("Skipping JVM profile fixtures. No JDK is available.")
            return
        }
        guard tools.available["java"] != nil else { throw IDEError("Install a local JDK 21 or newer.") }
        for (args, action) in [(["profileSeconds": 0], "run"), (["profileSeconds": 10_000], "run"),
                               (["profileSeconds": 3], "debug"), (["profileSeconds": 3], "test")] {
            var rejected = false
            do { _ = try JVMProfile.request(args, action: action, probe: probe) }
            catch { rejected = true }
            try require(rejected, "Invalid profile request was accepted.")
        }
        let files = ["src/main/java/pulses/Compute.java": source]
        let direct = try run(files)
        let json = try validate(direct, owner: "pulses.Compute")
        try require(direct.profile?["limited"] as? Bool == false && direct.text.contains("complete "),
                    "Expected a normal program exit.")
        if optional || (args.count == 3 && args[1] == "--write-report") {
            try json.write(to: URL(fileURLWithPath: args[2]), options: .withoutOverwriting)
        }

        let loop = ["pulses/Compute.java": source.replacingOccurrences(
            of: "950_000_000L", with: "12_000_000_000L")]
        let cancelled = try run(loop, stop: true)
        try require(cancelled.code == 130 && cancelled.profile == nil, "Stop must discard the in-flight capture.")
        let timed = try run(loop)
        try require(timed.code == 0 && timed.profile?["limited"] as? Bool == true &&
                    (timed.profile?["wallMs"] as? Double ?? 0) < 10_000, "JVM time limit failed. \(timed.text)")
        try failedLaunchCleanup()
        print("✓ Profile request bounds, cancellation, automatic stop and cleanup")

        if tools.available["kotlinc"] != nil {
            let kotlin = """
            package pulses
            @Volatile var recent: Any? = null
            @Volatile var result = 0L
            fun calculate() {
                var value = result
                for (i in 1..300000) value = (value * 1664525L + i) xor (value ushr 17)
                result = value
            }
            fun main(args: Array<String>) {
                Thread.currentThread().name = args[0]
                val end = System.nanoTime() + 950_000_000L
                var n = 0
                do {
                    calculate()
                    if (n++ < 160) recent = ByteArray(256 * 1024)
                    if (n == 20) System.gc()
                } while (System.nanoTime() < end)
            }
            """
            _ = try validate(run(["pulses/Compute.kt": kotlin], engine: "kotlinc", entry: "pulses.ComputeKt"),
                             owner: "pulses.ComputeKt")
        }
        if tools.available["gradle"] != nil {
            var gradle = files
            gradle["settings.gradle"] = "rootProject.name = 'profiler'"
            gradle["build.gradle"] = """
            plugins { id 'application' }
            application { mainClass = 'pulses.Compute' }
            """
            _ = try validate(run(gradle, engine: "gradle"), owner: "pulses.Compute")
            print("✓ Gradle JavaExec classpath")
        }
    }
}
