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
        static void exerciseIO() throws Exception {
            java.net.InetAddress local = java.net.InetAddress.getLoopbackAddress();
            try (java.net.ServerSocket listener = new java.net.ServerSocket(0, 1, local);
                 java.net.Socket reader = new java.net.Socket(local, listener.getLocalPort());
                 java.net.Socket writer = listener.accept()) {
                reader.setSoTimeout(1500);
                Thread send = new Thread(() -> {
                    try {
                        Thread.sleep(35);
                        writer.getOutputStream().write("private-jfr".getBytes());
                        writer.shutdownOutput();
                    } catch (Exception failure) { throw new RuntimeException(failure); }
                });
                send.start();
                if (reader.getInputStream().readAllBytes().length != 11) throw new AssertionError();
                send.join();
            }
        }
        public static void main(String[] args) throws Exception {
            Thread.currentThread().setName(args[0]);
            exerciseThreads();
            exerciseIO();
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
              let io = profile["io"] as? [[Int]],
              let bins = profile["bins"] as? [[NSNumber]],
              let samples = profile["samples"] as? Int, samples > 0,
              let allocations = profile["allocationEvents"] as? Int, allocations > 0 else {
            throw IDEError("Missing profile for \(owner). \(run.text.suffix(1500))")
        }
        let encoded = try JSONSerialization.data(withJSONObject: profile)
        let text = String(decoding: encoded, as: UTF8.self)
        try require(!text.contains(secret) && !text.contains("private-jfr") &&
                    !text.contains("127.0.0.1") && !text.contains("localhost") && !text.contains(fm.homeDirectoryForCurrentUser.path)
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
        try require(io.allSatisfy { x in x.count == 7 && x[0] >= x[1] && x[1] >= 0 && (0...3).contains(x[2]) &&
            stacks.indices.contains(x[4]) && x[5] >= 0 && (0...1).contains(x[6]) }, "Invalid I/O event.")
        if owner == "pulses.Compute" {
            let local = waits.filter { w in stacks[w[5]].contains { frames[$0][0] as? String == owner } }
            try require(Set(local.map { $0[2] }) == Set(0...3), "Expected monitor entry, wait, park and sleep.")
            try require(local.contains { $0[2] == 0 && $0[3] != $0[4] && $0[4] > 0 && $0[1] >= 1_000_000 },
                        "Expected monitor contention with a recorded previous owner.")
            try require(local.contains { $0[2] == 1 && $0[7] == 1 }, "Expected a timed out wait.")
            try require(io.contains { x in x[2] == 2 && x[1] >= 1_000_000 && x[5] == 11 &&
                stacks[x[4]].contains { frames[$0][1] as? String == "exerciseIO" } }, "Expected a slow loopback read.")
        }
        print("✓ \(owner) • \(samples) Java samples • \(allocations) allocation samples • \(waits.count) waits • \(io.count) I/O • \(bins.count) time bins • \(encoded.count) B")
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

    static func external(_ tools: JVMTools, output: URL) throws {
        if !fm.fileExists(atPath: output.path) {
            try fm.createDirectory(at: output, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        }
        let analyzer = probe.deletingLastPathComponent().appendingPathComponent("ImpulseProfile.java")
        let folder = fm.temporaryDirectory.appendingPathComponent("Impulse-Attach-Test-" + UUID().uuidString)
        try fm.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: folder) }
        func path(_ name: String) -> URL { folder.appendingPathComponent(name) }
        func ticket() -> ExternalProfile { ExternalProfile(session: UUID().uuidString, tools: tools, analyzer: analyzer) }
        func checkThrows(_ label: String, _ block: () throws -> Void) throws {
            do { try block() } catch { return }
            throw IDEError(label)
        }
        func write(_ report: Payload, _ name: String) throws {
            let data = try JSONSerialization.data(withJSONObject: report)
            let content = String(decoding: data, as: UTF8.self)
            try require(data.count <= 4 * 1024 * 1024 && !content.contains(secret) &&
                        !content.contains("private-jfr") && !content.contains("127.0.0.1") && !content.contains("localhost") &&
                        !content.contains(folder.path) && !content.contains("0x0000"),
                        "Unexpected private data in \(name).")
            try data.write(to: output.appendingPathComponent(name + ".json"), options: .withoutOverwriting)
        }
        func tool(_ name: String, _ arguments: [String]) throws -> Process {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: try tools.require(name))
            p.environment = tools.environment
            p.currentDirectoryURL = folder
            p.arguments = arguments
            p.standardInput = FileHandle.nullDevice
            p.standardOutput = FileHandle.nullDevice
            try p.run()
            return p
        }
        let java = """
        package pulses;
        import java.nio.file.*;
        import java.time.Duration;
        import jdk.jfr.*;
        public class Compute {
            static volatile Object recent;
            static volatile int number;
            static Compute[] retained = new Compute[6144];
            static void calculate() {
                int x = number;
                for (int i = 0; i < 500000; i++) x = (x + i) ^ (x >>> 11);
                number = x;
                recent = new byte[128 * 1024];
            }
            static void transferData() throws Exception {
                Path fixture = Path.of("private-jfr-file");
                Files.write(fixture, "private-jfr".getBytes());
                java.net.InetAddress local = java.net.InetAddress.getLoopbackAddress();
                try (java.net.ServerSocket listener = new java.net.ServerSocket(0, 1, local);
                     java.net.Socket reader = new java.net.Socket(local, listener.getLocalPort());
                     java.net.Socket writer = listener.accept()) {
                    reader.setSoTimeout(1500);
                    writer.getOutputStream().write(Files.readAllBytes(fixture));
                    writer.shutdownOutput();
                    if (reader.getInputStream().readAllBytes().length != 11) throw new AssertionError();
                }
            }
            public static void main(String[] args) throws Exception {
                Thread.currentThread().setName(args[0]);
                try (Recording r = new Recording()) {
                    r.enable("jdk.ExecutionSample").withPeriod(Duration.ofMillis(4));
                    r.enable("jdk.ThreadSleep").withThreshold(Duration.ofMillis(1)).withStackTrace();
                    r.enable("jdk.ObjectAllocationSample").withStackTrace();
                    for (String kind : new String[]{"FileRead","FileWrite","SocketRead","SocketWrite"})
                        r.enable("jdk." + kind).withThreshold(Duration.ZERO).withStackTrace();
                    r.enable("jdk.JVMInformation");
                    r.start();
                    transferData();
                    for (int i = 0; i < 2048; i++) retained[i] = new Compute();
                    Files.writeString(Path.of("ready"), "ready");
                    long started = System.nanoTime();
                    while (System.nanoTime() - started < 45_000_000_000L && !Files.exists(Path.of("stop"))) {
                        calculate();
                        Thread.sleep(2);
                        if (r.getState() == RecordingState.RUNNING && System.nanoTime() - started > 1_000_000_000L) {
                            r.stop();
                            r.dump(Path.of("reference.jfr"));
                        }
                        if (retained[2048] == null && Files.exists(Path.of("grow"))) {
                            for (int i = 2048; i < retained.length; i++) retained[i] = new Compute();
                            Files.writeString(Path.of("grown"), "grown");
                        }
                    }
                    for (Recording a : FlightRecorder.getFlightRecorder().getRecordings())
                        if (a.getName().startsWith("Impulse_") && a.getState() == RecordingState.RUNNING)
                            throw new AssertionError("Impulse left its recording active");
                }
            }
        }
        """
        try java.write(to: path("Compute.java"), atomically: true, encoding: .utf8)
        let compiler = try tool("javac", ["-d", ".", "Compute.java"])
        compiler.waitUntilExit()
        try require(compiler.terminationStatus == 0, "Couldn’t compile the attachment fixture.")
        let vm = try tool("java", ["-Xmx128m", "-cp", ".", "pulses.Compute", secret])
        defer { if vm.isRunning { vm.terminate(); vm.waitUntilExit() } }
        func wait(_ filename: String) throws {
            let end = DispatchTime.now() + .seconds(8)
            while vm.isRunning && DispatchTime.now() < end {
                if fm.fileExists(atPath: path(filename).path) { return }
                Thread.sleep(forTimeInterval: 0.05)
            }
            throw IDEError("Test JVM did not produce \(filename) in time.")
        }
        try wait("ready")
        guard let target = try ticket().discover(only: vm.processIdentifier).first else {
            throw IDEError("The picker didn’t find the dedicated test JVM.")
        }
        try require(target.pid == vm.processIdentifier && target.current && target.name == "pulses.Compute",
                    "Picker identity doesn’t match the owned test JVM.")
        try require(ProfileTarget.identify(pid: getpid(), label: "java") == nil, "Non-Java PID accepted.")
        try checkThrows("Invalid external duration accepted.") { _ = try ticket().attach(target, seconds: 1) }
        try checkThrows("Partial histogram accepted.") {
            _ = try ExternalProfile.parseHistogram("1: 2 64 a.Type\nTotal 2 32\n", entry: "Malformed")
        }
        func snapshot(_ step: Int) throws -> Int {
            let heap = try ticket().histogram(target)
            guard heap["format"] as? String == "impulse.heap.1", let classes = heap["classes"] as? [[Any]],
                  let own = classes.first(where: { $0[0] as? String == "pulses.Compute" }),
                  let instances = own[1] as? Int, instances == (step == 1 ? 2048 : 6144),
                  let size = own[2] as? Int, size > 0 else { throw IDEError("Wrong shallow heap counts.") }
            try require(vm.isRunning && target.current, "Heap sampling stopped the target.")
            try write(heap, "heap-\(step)")
            return size
        }
        let first = try snapshot(1)
        try Data().write(to: path("grow"))
        try wait("grown")
        let second = try snapshot(2)
        try require(second == first * 3, "A tripled instance count did not triple shallow bytes.")
        print("✓ Heap snapshot observed 2048 → 6144 fixture objects, \(first) → \(second) shallow bytes")
        let cancel = ticket()
        DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(900)) { cancel.cancel() }
        try checkThrows("Cancel failed to discard a recording.") { _ = try cancel.attach(target, seconds: 10) }
        try require(cancel.cancelled && target.current && vm.isRunning, "Cancel stopped an external JVM.")
        let attached = try ticket().attach(target, seconds: 3)
        try require(target.current && vm.isRunning, "Profiling stopped an external JVM.")
        try Data().write(to: path("stop"))
        vm.waitUntilExit()
        try require(vm.terminationStatus == 0 && !target.current, "Stale Java identity survived process exit.")
        try checkThrows("Stale identity was allowed.") { _ = try ticket().histogram(target) }
        let reference = path("reference.jfr")
        let imported = try ticket().openRecording(reference)
        for (name, report) in [("attached", attached), ("imported", imported)] {
            guard report["format"] as? String == "impulse.jfr.1",
                  report["origin"] as? String == (name == "attached" ? "attached" : "file"),
                  let frames = report["frames"] as? [[Any]], frames.contains(where: {
                      $0[0] as? String == "pulses.Compute" && $0[1] as? String == "calculate"
                  }), let samples = report["samples"] as? Int, samples > 0,
                  let allocations = report["allocationEvents"] as? Int, allocations > 0,
                  let waits = report["waits"] as? [[Int]], waits.contains(where: { $0[2] == 3 }) else {
                throw IDEError("Incomplete external report for \(name).")
            }
            let io = report["io"] as? [[Int]] ?? []
            if name == "imported" {
                let stacks = report["stacks"] as? [[Int]] ?? []
                let local = io.filter { x in stacks[x[4]].contains { frames[$0][1] as? String == "transferData" } }
                try require(Set(local.filter { $0[5] == 11 }.map { $0[2] }) == Set(0...3),
                            "Expected 11-byte file and socket reads and writes.")
                try require(local.contains { $0[2] == 2 && $0[6] == 1 }, "Expected a socket EOF event.")
            }
            try write(report, name)
            print("✓ \(name) JFR captured \(samples) execution samples, \(allocations) allocation samples, \(waits.count) waits, \(io.count) I/O")
        }
        let bad = path("bad.jfr")
        try Data("Invalid fixture".utf8).write(to: bad)
        try checkThrows("Malformed JFR accepted.") { _ = try ticket().openRecording(bad) }
        let linked = path("alias.jfr")
        try fm.createSymbolicLink(at: linked, withDestinationURL: reference)
        try checkThrows("JFR symlink accepted.") { _ = try ticket().openRecording(linked) }
        let oversized = path("oversized.jfr")
        try Data().write(to: oversized)
        let writer = try FileHandle(forWritingTo: oversized)
        try writer.truncate(atOffset: 97 * 1024 * 1024)
        try writer.close()
        try checkThrows("Oversized JFR accepted.") { _ = try ticket().openRecording(oversized) }
        print("✓ Canceled only our own recording, refused stale process, malformed file, symlink and oversized file")
        // A real heap, with exclusive arrays, a shared array, a cycle,
        // an inherited field and a weak alternate path. No production JVM
        // data or heap addresses leave the fixture's temporary directory.
        let heapJava = """
        import com.sun.management.HotSpotDiagnosticMXBean;
        import java.lang.management.ManagementFactory;
        import java.lang.ref.WeakReference;
        import java.util.Random;
        public class HeapProbe {
            static class Base { byte[] common; }
            static final class Holder extends Base {
                byte[] exclusive;
                Holder next;
                Holder(byte[] shared, int n) { common = shared; exclusive = new byte[n]; }
            }
            static final class Owner {
                Holder left, right;
                Owner() {
                    byte[] common = new byte[512 * 1024];
                    left = new Holder(common, 64 * 1024);
                    right = new Holder(common, 32 * 1024);
                    left.next = right;
                    right.next = left;
                }
            }
            static Owner root;
            static WeakReference<byte[]> watch;
            static byte[] sensitive;

            // Independent oracle. If deleting a node disconnects another
            // reachable node, it must appear on its dominator chain.
            static boolean[] reach(int[] first, int[] edges, int skip) {
                int n = first.length - 1, size = 1;
                boolean[] seen = new boolean[n];
                int[] queue = new int[n];
                if (skip == 0) return seen;
                seen[0] = true;
                for (int i = 0; i < size; i++) {
                    int v = queue[i];
                    for (int j = first[v]; j < first[v + 1]; j++) {
                        int child = edges[j];
                        if (child == skip || seen[child]) continue;
                        seen[child] = true;
                        queue[size++] = child;
                    }
                }
                return seen;
            }
            static void check(Random r) {
                int n = 1 + r.nextInt(26), at = 0;
                int[] first = new int[n + 1], edges = new int[n * n];
                double p = r.nextDouble() * 5 / n;
                for (int i = 0; i < n; i++) {
                    first[i] = at;
                    for (int j = 0; j < n; j++) if (r.nextDouble() <= p) edges[at++] = j;
                }
                first[n] = at;
                int[] dom = ImpulseHeap.dominators(first, edges);
                boolean[] all = reach(first, edges, -1);
                for (int i = 0; i < n; i++) {
                    boolean[] cut = reach(first, edges, i);
                    for (int j = 0; j < n; j++) {
                        boolean found = false;
                        int fuel = n;
                        for (int k = j; k >= 0 && fuel-- > 0; k = dom[k]) {
                            if (k == i && all[j]) { found = true; break; }
                        }
                        if (found != (all[j] && !cut[j])) throw new AssertionError("Invalid dominance.");
                    }
                }
            }
            public static void main(String[] args) throws Exception {
                var r = new Random(828);
                for (int i = 0; i < 18_000; i++) check(r);
                int n = 1_500_000;
                int[] first = new int[n+1], chain = new int[n-1];
                for (int i = 0; i < n; i++) { first[i] = i; if (i < n-1) chain[i] = i+1; }
                first[n] = n-1;
                int[] dom = ImpulseHeap.dominators(first, chain);
                for (int i = 0; i < n; i++) if (dom[i] != i-1) throw new AssertionError("Deep chain.");
                first = chain = dom = null;
                root = new Owner();
                watch = new WeakReference<>(root.left.exclusive);
                sensitive = args[0].getBytes();
                ManagementFactory.getPlatformMXBean(HotSpotDiagnosticMXBean.class).dumpHeap("fixture.hprof", true);
            }
        }
        """
        try heapJava.write(to: path("HeapProbe.java"), atomically: true, encoding: .utf8)
        let heapSource = analyzer.deletingLastPathComponent().appendingPathComponent("ImpulseHeap.java")
        let builder = try tool("javac", ["-d", ".", heapSource.path, "HeapProbe.java"])
        builder.waitUntilExit()
        try require(builder.terminationStatus == 0, "Couldn’t compile the heap dump fixture.")
        let fixture = try tool("java", ["-Xmx320m", "-cp", ".", "HeapProbe", secret])
        fixture.waitUntilExit()
        try require(fixture.terminationStatus == 0, "Dominator oracle or heap creation failed.")
        let raw = path("fixture.hprof")
        let parsed = try ticket().openHeap(raw)
        guard let labels = parsed["labels"] as? [String], let nodes = parsed["nodes"] as? [[Int]],
              let types = parsed["classes"] as? [[Int]], let width = parsed["idBytes"] as? Int,
              let owner = types.first(where: { labels[$0[0]] == "HeapProbe$Owner" }),
              let holder = types.first(where: { labels[$0[0]] == "HeapProbe$Holder" }),
              let common = nodes.first(where: { labels[$0[0]] == "byte[]" && $0[1] == 512 * 1024 && $0[4] == owner[6] }),
              let objects = parsed["objects"] as? Int, let ignored = parsed["skipped"] as? Int, ignored > 0 else {
            throw IDEError("Missing heap graph data.")
        }
        let shared = 512 * 1024, exclusive = (64 + 32) * 1024
        try require(owner[1] == 1 && owner[4] == shared + exclusive + 8 * width && owner[5] == 6 &&
                    holder[1] == 2 && holder[4] == exclusive + 6 * width && holder[5] == 4 &&
                    nodes[holder[6]][4] == owner[6] && nodes[holder[6]][2] == 64 * 1024 + 3 * width &&
                    common[2] == shared && common[5] != owner[6] && common[6] == 15,
                    "Wrong retained payload for cycles, inheritance, weak links or shared arrays.")
        try write(parsed, "hprof")
        let alias = path("alias.hprof")
        try fm.createSymbolicLink(at: alias, withDestinationURL: raw)
        try checkThrows("HPROF symlink accepted.") { _ = try ticket().openHeap(alias) }
        try checkThrows("JFR accepted as a heap.") { _ = try ticket().openHeap(reference) }
        let truncated = path("incomplete.hprof")
        let header = try FileHandle(forReadingFrom: raw)
        try header.read(upToCount: 256)?.write(to: truncated)
        try header.close()
        try checkThrows("Partial HPROF accepted.") { _ = try ticket().openHeap(truncated) }
        let long = try FileHandle(forWritingTo: truncated)
        try long.truncate(atOffset: 257 * 1024 * 1024)
        try long.close()
        try checkThrows("Oversized HPROF accepted.") { _ = try ticket().openHeap(truncated) }
        print("✓ Dominators matched 18,000 graphs, a 1.5M chain and a live \(objects)-object HPROF with \(owner[4]) retained payload bytes")
    }

    static func native(_ tools: JVMTools, compiler: URL, output: URL) throws {
        if !fm.fileExists(atPath: output.path) {
            try fm.createDirectory(at: output, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        }
        func ticket() -> ExternalProfile { ExternalProfile(session: UUID().uuidString, tools: tools, analyzer: probe) }
        func reject(_ label: String, _ action: () throws -> Void) throws {
            do { try action() } catch { return }
            throw IDEError(label)
        }
        let code = """
        // profile-argument-must-stay-private 🌒 Δ
        const velocity = (x: number, y: number) -> number -> sqrt(x*x + y*y + 1)
        simulation pulse(steps) {
            state x = [1, 2, 3, 4]
            state y = [5, 6, 7, 8]
            step {
                for i in 0..4 {
                    let speed = velocity(x[i], y[i])
                    x[i] = y[i] + x[i] / speed
                    y[i] = x[i] - y[i] / speed
                }
            }
            result x[0] + y[0] + x[1] + y[1] + x[2] + y[2] + x[3] + y[3]
        }
        test "steady" { pulse(10) > 0 }
        """
        func request(_ entry: String, _ args: [Any], _ files: [String: String]? = nil) throws -> NativeProfileRequest {
            try NativeProfileRequest(["files": files ?? ["": code], "entry": entry, "arguments": args])
        }
        try reject("Invalid native entry accepted.") { _ = try request("pulse();", [1]) }
        try reject("Invalid workspace name accepted.") { _ = try request("pulse", [1], ["../../sensitive": code]) }
        try reject("Non-finite input accepted.") { _ = try request("pulse", [Double.nan]) }
        try reject("Excess native parameters accepted.") { _ = try request("pulse", Array(repeating: 1, count: 65)) }
        try reject("Excess source accepted.") { _ = try request("pulse", [1], ["": String(repeating: "x", count: 1_048_577)]) }
        try reject("Unexported function accepted.") {
            _ = try ticket().recordNative(request("velocity", [2, 2]), compiler: compiler)
        }
        try reject("Incorrect native argument count accepted.") {
            _ = try ticket().recordNative(request("pulse", []), compiler: compiler)
        }
        try reject("Boolean in numeric argument accepted.") {
            _ = try ticket().recordNative(request("pulse", [true]), compiler: compiler)
        }
        try reject("Latch read accepted.") {
            let read = "const held = latch(1)\nconst read = () -> number -> held.read()\nexport { read }"
            _ = try ticket().recordNative(request("read", [], ["": read]), compiler: compiler)
        }
        let ready = try request("pulse", [30000])
        let cancelled = ticket()
        DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(650)) { cancelled.cancel() }
        try reject("Native cancellation ignored.") { _ = try cancelled.recordNative(ready, compiler: compiler) }
        try require(cancelled.cancelled, "Native run failed before cancellation.")
        let report = try ticket().recordNative(ready, compiler: compiler)
        guard let samples = report["samples"] as? Int, samples > 0,
              let work = report["work"] as? [Payload], !work.isEmpty,
              let wall = report["series"] as? [Double], wall.count > 1, wall.allSatisfy({ $0 > 0 }),
              let cpu = report["cpuSeries"] as? [Double], cpu.count == wall.count, cpu.contains(where: { $0 > 0 }),
              (report["peakRSS"] as? Int ?? 0) > 0, (report["moduleBytes"] as? Int ?? 0) > 0 else {
            throw IDEError("Missing native CPU samples or measurements.")
        }
        var mapped = 0, expressions = 0
        for item in work {
            guard let path = item["path"] as? [String], let slots = item["slots"] as? [Int], slots.count == path.count,
                  path.first == "pulse", path.last == "velocity" || path.last == "pulse",
                  let count = item["count"] as? Int, count > 0 else { throw IDEError("Unknown native code location.") }
            mapped += count
            if slots.contains(where: { $0 >= 0 }) { expressions += count }
        }
        let overhead = ["systemSamples", "runnerSamples", "unknownSamples"].reduce(0) { $0 + (report[$1] as? Int ?? 0) }
        try require(samples == mapped + overhead && expressions > 0, "Missing native expression mapping.")
        func clock(_ data: Payload, _ work: [Payload]) throws {
            guard let marks = data["sampleMarks"] as? [[Int]], marks.count == data["samples"] as? Int,
                  let span = data["sampleSpanNs"] as? Int, span >= 1_000_000_000 else {
                throw IDEError("Missing timed native samples.")
            }
            var seen = [Int: Int](), last = 0
            for mark in marks {
                guard mark.count == 2, mark[0] >= last, mark[0] <= span, (-3..<work.count).contains(mark[1]) else {
                    throw IDEError("Invalid point on diagnostic timeline.")
                }
                last = mark[0]
                seen[mark[1], default: 0] += 1
            }
            for (id, item) in work.enumerated() {
                try require(seen[id] == item["count"] as? Int, "Diagnostic timeline has a different sample count.")
            }
            for (row, name) in ["runnerSamples", "systemSamples", "unknownSamples"].enumerated() {
                try require(seen[-1 - row, default: 0] == data[name] as? Int, "Missing external timeline entry.")
            }
        }
        try clock(report, work)
        let json = try JSONSerialization.data(withJSONObject: report)
        let text = String(decoding: json, as: UTF8.self)
        try require(!text.contains(secret) && !text.contains("\"arguments\"") && !text.contains("\"offsets\"") &&
                    !text.contains("\"stacks\"") && !text.contains("\"addresses\"") &&
                    !text.contains("methods.c") && !text.contains("Impulse-Profile-"), "Unexpected native report fields.")
        try json.write(to: output.appendingPathComponent("native.json"), options: .withoutOverwriting)
        try Data(code.utf8).write(to: output.appendingPathComponent("native.cradle"), options: .withoutOverwriting)
        print("✓ Native release \(wall.count) batches, \(samples) CPU samples, \(mapped) mapped, \(expressions) with expression slots")

        // Use a substantial export so the optimizer keeps its physical
        // call boundary. Preserve a balanced expression tree.
        func combine(_ values: Range<Int>) -> String {
            if values.count == 1 { return "sqrt(x + y + \(values.lowerBound))" }
            let mid = values.lowerBound + values.count / 2
            return "(\(combine(values.lowerBound..<mid))+\(combine(mid..<values.upperBound)))"
        }
        let workload = code.replacingOccurrences(of: "sqrt(x*x + y*y + 1)", with: combine(32..<128)) + "\nexport { velocity }"
        let stack = try ticket().recordNative(request("pulse", [4000], ["": workload]), compiler: compiler)
        guard let chains = stack["stackSamples"] as? Int, chains > 0,
              let details = stack["work"] as? [Payload],
              details.contains(where: { $0["path"] as? [String] == ["pulse", "velocity"] }) else {
            throw IDEError("Missing physical caller in native Cradle profile.")
        }
        try clock(stack, details)
        try JSONSerialization.data(withJSONObject: stack).write(to: output.appendingPathComponent("native-stack.json"), options: .withoutOverwriting)
        try Data(workload.utf8).write(to: output.appendingPathComponent("native-stack.cradle"), options: .withoutOverwriting)
        print("✓ Physical caller in \(chains) native samples, inlined caller in \(report["inlineSamples"] as? Int ?? 0) lightweight samples")

        let logic = "const check = (a: bool) -> bool -> !a\nexport { check }"
        let app = "use library logic\nconst invert = (b: bool) -> bool -> logic.check(b)\nexport { invert }"
        let bool = try request("client.invert", [true], ["logic": logic, "client": app])
        let connected = try ticket().recordNative(bool, compiler: compiler)
        try require(connected["entry"] as? String == "client.invert" && (connected["samples"] as? Int ?? 0) > 0,
                    "Missing connected native export.")
        try clock(connected, connected["work"] as? [Payload] ?? [])
        print("✓ Native privacy, input validation, cancellation and connected boolean export")
    }

    static func main() throws {
        let tools = JVMTools()
        let args = CommandLine.arguments
        let env = ProcessInfo.processInfo.environment
        if args.count == 3 && args[1] == "--write-native" {
            guard let compiler = env["IMPULSE_PROFILE_COMPILER"] else {
                throw IDEError("Set IMPULSE_PROFILE_COMPILER to your compiled Cradle executable.")
            }
            try native(tools, compiler: URL(fileURLWithPath: compiler), output: URL(fileURLWithPath: args[2]))
            return
        }
        if let compiler = env["IMPULSE_PROFILE_COMPILER"], let directory = env["IMPULSE_PROFILE_EXTRA_DIR"] {
            try native(tools, compiler: URL(fileURLWithPath: compiler), output: URL(fileURLWithPath: directory))
        }
        let optional = args.count == 3 && args[1] == "--write-if-available"
        if optional && tools.available["java"] == nil {
            print("Skipping JVM profile fixtures. No JDK is available.")
            return
        }
        guard tools.available["java"] != nil else { throw IDEError("Install a local JDK 21 or newer.") }
        if args.count == 3 && args[1] == "--write-external" {
            try external(tools, output: URL(fileURLWithPath: args[2]))
            return
        }
        if let directory = ProcessInfo.processInfo.environment["IMPULSE_PROFILE_EXTRA_DIR"] {
            try external(tools, output: URL(fileURLWithPath: directory))
        }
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
