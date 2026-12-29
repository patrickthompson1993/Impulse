// SPDX-License-Identifier: Apache-2.0
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.regex.Pattern;
import jdk.jfr.consumer.RecordedClass;
import jdk.jfr.consumer.RecordedEvent;
import jdk.jfr.consumer.RecordedFrame;
import jdk.jfr.consumer.RecordedMethod;
import jdk.jfr.consumer.RecordedStackTrace;
import jdk.jfr.consumer.RecordedThread;
import jdk.jfr.consumer.RecordingFile;

/**
 * Read only events enabled in Profiler.swift. Group repeated stacks per time
 * slice and thread so the UI can filter without retaining the raw recording.
 * No application arguments, thread names, local values or JFR metadata leave
 * this process. Launch via the selected JDK's single-file source mode.
 */
public final class ImpulseProfile {
    private int bucketMs = 250;
    private static final long MAX_IMPORT_MS = 3_600_000L;
    private static final int JAVA = 0, NATIVE = 1, ALLOCATION = 2;
    private static final int ENTER = 0, WAIT = 1, PARK = 2, SLEEP = 3, MAX_WAITS = 6_000;
    private static final int FILE_READ = 0, FILE_WRITE = 1, SOCKET_READ = 2, SOCKET_WRITE = 3, MAX_IO = 6_000;
    private static final int MAX_POINTS = 30_000, MAX_FRAMES = 6_000, MAX_STACKS = 8_000;
    private static final int MAX_FRAME_REFERENCES = 135_000, MAX_TEXT_BYTES = 700_000;
    // Hidden lambda classes sometimes append a per-VM address. Strip that
    // suffix so the same class can also line up between two recordings.
    private static final Pattern HIDDEN_SUFFIX = Pattern.compile("[+./]0x[0-9a-fA-F]{8,16}(?=;|$)");
    private static String stableName(String name) {
        return name.contains("0x") ? HIDDEN_SUFFIX.matcher(name).replaceAll("") : name;
    }

    private record Frame(String owner, String method, String descriptor, int line) {}
    private record Key(int kind, long thread, int stack, int type) {}
    private record Wait(java.time.Instant start, long duration, int kind, long thread,
                        long peer, int stack, int type, boolean timedOut) {}
    private final List<Wait> waits = new ArrayList<>();
    private record IO(java.time.Instant end, long duration, int kind, long thread,
                      int stack, long bytes, boolean eof) {}
    private final List<IO> io = new ArrayList<>();
    private long droppedIO;
    private static final class Counts {
        long events, bytes;
    }
    private static final class Bucket {
        long samples, nativeSamples, allocated, allocations;
        long resident = -1, before = -1, after = -1;
        java.time.Instant latestAfter;
        long gcCount, pause, longest;
        double load;
        long loads;
        final Map<Key,Counts> points = new LinkedHashMap<>();
    }
    private final TreeMap<Long,Bucket> buckets = new TreeMap<>();
    private final Map<Frame,Integer> frames = new LinkedHashMap<>();
    private final Map<List<Integer>,Integer> stacks = new LinkedHashMap<>();
    private final Map<String,Integer> types = new LinkedHashMap<>();
    private int points, references, textBytes;
    private long samples, nativeSamples, allocations, allocated, dropped, trimmed, droppedWaits;
    private long earliest = Long.MAX_VALUE, latest = Long.MIN_VALUE;

    private static String quote(String s) {
        StringBuilder out = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' || c == '\\') out.append('\\').append(c);
            else if (c < 32 || c == '\u2028' || c == '\u2029') out.append(String.format("\\u%04x", (int)c));
            else out.append(c);
        }
        return out.append('"').toString();
    }

    private boolean reserve(String... fields) {
        int n = 0;
        for (String field : fields) {
            if (field.length() > 2_048) return false;
            n += quote(field).getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
        }
        if (textBytes + n > MAX_TEXT_BYTES) return false;
        textBytes += n;
        return true;
    }

    private int intern(Frame frame) {
        Integer id = frames.get(frame);
        if (id != null) return id;
        if (frames.size() >= MAX_FRAMES || !reserve(frame.owner, frame.method, frame.descriptor)) return -1;
        int next = frames.size();
        frames.put(frame, next);
        return next;
    }

    private int type(RecordedClass objectClass) {
        if (objectClass == null) return -1;
        String name = stableName(objectClass.getName());
        Integer id = types.get(name);
        if (id != null) return id;
        if (types.size() >= MAX_FRAMES || !reserve(name)) return -1;
        int next = types.size();
        types.put(name, next);
        return next;
    }

    private int stack(RecordedStackTrace trace) {
        List<Integer> path = new ArrayList<>();
        if (trace != null) {
            if (trace.isTruncated()) trimmed++;
            for (RecordedFrame frame : trace.getFrames()) {
                if (path.size() == 96) { trimmed++; break; }
                RecordedMethod method = frame.getMethod();
                if (method == null || method.getType() == null) continue;
                int id = intern(new Frame(stableName(method.getType().getName()), method.getName(),
                                          stableName(method.getDescriptor()), frame.getLineNumber()));
                if (id < 0) return -1;
                path.add(id);
            }
        }
        Integer id = stacks.get(path);
        if (id != null) return id;
        if (stacks.size() >= MAX_STACKS || references + path.size() > MAX_FRAME_REFERENCES) return -1;
        references += path.size();
        int next = stacks.size();
        stacks.put(path, next);
        return next;
    }

    private void sample(RecordedEvent event, Bucket bucket, int kind) {
        long weight = 0;
        int object = -1;
        RecordedThread thread;
        if (kind == ALLOCATION) {
            thread = event.getThread();
            weight = Math.max(0, event.getLong("weight"));
            allocated += weight;
            bucket.allocated += weight;
            allocations++;
            bucket.allocations++;
            object = type(event.getClass("objectClass"));
        } else {
            thread = event.getThread("sampledThread");
            if (kind == JAVA) { samples++; bucket.samples++; }
            else { nativeSamples++; bucket.nativeSamples++; }
        }
        int path = stack(event.getStackTrace());
        if (path == -1) { dropped++; return; }
        Key key = new Key(kind, thread == null ? -1 : thread.getJavaThreadId(), path, object);
        Counts counts = bucket.points.get(key);
        if (counts == null) {
            if (points >= MAX_POINTS) { dropped++; return; }
            counts = new Counts();
            bucket.points.put(key, counts);
            points++;
        }
        counts.events++;
        counts.bytes += weight;
    }

    private static long id(RecordedThread t) {
        return t == null ? -1 : t.getJavaThreadId();
    }

    // A completed wait is a duration event, never inferred from stack samples.
    // Only numeric thread IDs and class names survive the private recording.
    private void blocked(RecordedEvent event, int kind) {
        if (waits.size() >= MAX_WAITS) { droppedWaits++; return; }
        int path = stack(event.getStackTrace());
        if (path == -1) { droppedWaits++; return; }
        int owner = switch (kind) {
            case ENTER, WAIT -> type(event.getClass("monitorClass"));
            case PARK -> type(event.getClass("parkedClass"));
            default -> -1;
        };
        long peer = switch (kind) {
            case ENTER -> id(event.getThread("previousOwner"));
            case WAIT -> id(event.getThread("notifier"));
            default -> -1;
        };
        waits.add(new Wait(event.getStartTime(), event.getDuration().toNanos(), kind,
            id(event.getThread()), peer, path, owner, kind == WAIT && event.getBoolean("timedOut")));
    }

    private static boolean waitEvent(String name) {
        return switch (name) {
            case "jdk.JavaMonitorEnter", "jdk.JavaMonitorWait", "jdk.ThreadPark", "jdk.ThreadSleep" -> true;
            default -> false;
        };
    }

    // File and socket events also carry paths, host names, addresses and ports.
    // Never access these fields. Export counts, times and the call site only.
    private void transfer(RecordedEvent event, int kind) {
        if (io.size() >= MAX_IO) { droppedIO++; return; }
        int path = stack(event.getStackTrace());
        if (path == -1) { droppedIO++; return; }
        boolean read = kind == FILE_READ || kind == SOCKET_READ;
        String end = kind == FILE_READ ? "endOfFile" : "endOfStream";
        boolean eof = read && event.hasField(end) && event.getBoolean(end);
        io.add(new IO(event.getEndTime(), event.getDuration().toNanos(), kind, id(event.getThread()),
            path, Math.max(0, event.getLong(read ? "bytesRead" : "bytesWritten")), eof));
    }

    private static boolean ioEvent(String name) {
        return switch (name) {
            case "jdk.FileRead", "jdk.FileWrite", "jdk.SocketRead", "jdk.SocketWrite" -> true;
            default -> false;
        };
    }

    // Imported files can contain system properties, command lines and other
    // applications' events. Never use those events even to set the time axis.
    private static boolean supported(String name) {
        return switch (name) {
            case "jdk.ExecutionSample", "jdk.NativeMethodSample", "jdk.ObjectAllocationSample",
                 "jdk.CPULoad", "jdk.ResidentSetSize", "jdk.GCHeapSummary", "jdk.GarbageCollection" -> true;
            default -> waitEvent(name) || ioEvent(name);
        };
    }

    // An import can cover a much longer period than a launched recording.
    // Scan timestamps first so the display stays below 500 bins and event
    // aggregation happens only once, using the chosen resolution.
    private void read(Path recording, boolean importFile, boolean timestampsOnly) throws Exception {
        try (RecordingFile input = new RecordingFile(recording)) {
            while (input.hasMoreEvents()) {
                RecordedEvent e = input.readEvent();
                String name = e.getEventType().getName();
                if (!supported(name)) continue;
                if (waitEvent(name) || ioEvent(name)) {
                    long duration = e.getDuration().toMillis();
                    if (waitEvent(name) && duration < 1) continue;
                    if (e.getDuration().isNegative() || duration > (importFile ? MAX_IMPORT_MS : 62_000L)) {
                        if (!timestampsOnly) {
                            if (waitEvent(name)) droppedWaits++;
                            else droppedIO++;
                        }
                        continue;
                    }
                }
                long ms = e.getStartTime().toEpochMilli();
                earliest = Math.min(earliest, ms);
                latest = Math.max(latest, e.getEndTime().toEpochMilli());
                if (Math.subtractExact(latest, earliest) > (importFile ? MAX_IMPORT_MS : 124_000L))
                    throw new IllegalArgumentException("Recording span exceeds the display limit.");
                if (timestampsOnly) continue;
                long key = Math.floorDiv(ms, bucketMs);
                Bucket b = buckets.computeIfAbsent(key, t -> new Bucket());
                switch (name) {
                    case "jdk.ExecutionSample" -> sample(e, b, JAVA);
                    case "jdk.NativeMethodSample" -> sample(e, b, NATIVE);
                    case "jdk.ObjectAllocationSample" -> sample(e, b, ALLOCATION);
                    case "jdk.JavaMonitorEnter" -> blocked(e, ENTER);
                    case "jdk.JavaMonitorWait" -> blocked(e, WAIT);
                    case "jdk.ThreadPark" -> blocked(e, PARK);
                    case "jdk.ThreadSleep" -> blocked(e, SLEEP);
                    case "jdk.FileRead" -> transfer(e, FILE_READ);
                    case "jdk.FileWrite" -> transfer(e, FILE_WRITE);
                    case "jdk.SocketRead" -> transfer(e, SOCKET_READ);
                    case "jdk.SocketWrite" -> transfer(e, SOCKET_WRITE);
                    case "jdk.CPULoad" -> {
                        double load = e.getFloat("jvmUser") + e.getFloat("jvmSystem");
                        if (Double.isFinite(load) && load >= 0) {
                            b.load += load;
                            b.loads++;
                        }
                    }
                    case "jdk.ResidentSetSize" -> b.resident = Math.max(b.resident, e.getLong("size"));
                    case "jdk.GCHeapSummary" -> {
                        long heap = e.getLong("heapUsed");
                        if ("Before GC".equals(e.getString("when"))) b.before = Math.max(b.before, heap);
                        else if ("After GC".equals(e.getString("when")) &&
                                 (b.latestAfter == null || !e.getStartTime().isBefore(b.latestAfter))) {
                            b.after = heap;
                            b.latestAfter = e.getStartTime();
                        }
                    }
                    case "jdk.GarbageCollection" -> {
                        b.gcCount++;
                        b.pause += e.getDuration("sumOfPauses").toNanos();
                        b.longest = Math.max(b.longest, e.getDuration("longestPause").toNanos());
                    }
                    default -> { /* no other event fields are retained */ }
                }
            }
        }
        if (timestampsOnly && earliest != Long.MAX_VALUE)
            bucketMs = 250 * (1 + (int)((latest - earliest) / 124_000));
    }

    /**
     * Versioned column order decoded in host/profiler.js. Values of -1 stand
     * for unavailable readings. Frame lists start at the sampled leaf.
     */
    private String report() {
        StringBuilder out = new StringBuilder("{\"format\":\"impulse.jfr.1\"");
        out.append(",\"bucketMs\":").append(bucketMs)
           .append(",\"spanMs\":").append(buckets.isEmpty() ? 0 : latest - earliest)
           .append(",\"samples\":").append(samples)
           .append(",\"nativeSamples\":").append(nativeSamples)
           .append(",\"allocationEvents\":").append(allocations)
           .append(",\"allocatedBytes\":").append(allocated)
           .append(",\"dropped\":").append(dropped)
           .append(",\"trimmed\":").append(trimmed)
           .append(",\"frames\":[");
        boolean first = true;
        for (Frame f : frames.keySet()) {
            if (!first) out.append(',');
            first = false;
            out.append('[').append(quote(f.owner)).append(',').append(quote(f.method)).append(',')
               .append(quote(f.descriptor)).append(',').append(f.line).append(']');
        }
        out.append("],\"types\":[");
        first = true;
        for (String name : types.keySet()) {
            if (!first) out.append(',');
            first = false;
            out.append(quote(name));
        }
        out.append("],\"stacks\":[");
        first = true;
        for (List<Integer> stack : stacks.keySet()) {
            if (!first) out.append(',');
            first = false;
            out.append('[');
            for (int i = 0; i < stack.size(); i++) {
                if (i != 0) out.append(',');
                out.append(stack.get(i));
            }
            out.append(']');
        }
        out.append("],\"bins\":[");
        first = true;
        for (Map.Entry<Long,Bucket> entry : buckets.entrySet()) {
            if (!first) out.append(',');
            first = false;
            Bucket b = entry.getValue();
            out.append('[').append((entry.getKey() - buckets.firstKey()) * bucketMs)
               .append(',').append(b.samples).append(',').append(b.nativeSamples)
               .append(',').append(b.allocations).append(',').append(b.allocated)
               .append(',').append(b.loads == 0 ? -1 : b.load / b.loads).append(',').append(b.loads)
               .append(',').append(b.resident).append(',').append(b.before).append(',').append(b.after)
               .append(',').append(b.gcCount).append(',').append(b.pause).append(',').append(b.longest)
               .append(']');
        }
        out.append("],\"points\":[");
        first = true;
        int index = 0;
        for (Bucket bucket : buckets.values()) {
            for (Map.Entry<Key,Counts> entry : bucket.points.entrySet()) {
                if (!first) out.append(',');
                first = false;
                Key k = entry.getKey();
                Counts c = entry.getValue();
                out.append('[').append(index).append(',').append(k.kind).append(',').append(k.thread)
                   .append(',').append(k.stack).append(',').append(k.type).append(',').append(c.events)
                   .append(',').append(c.bytes).append(']');
            }
            index++;
        }
        out.append("],\"droppedWaits\":").append(droppedWaits).append(",\"waits\":[");
        first = true;
        waits.sort(java.util.Comparator.comparing(Wait::start));
        for (Wait w : waits) {
            if (!first) out.append(',');
            first = false;
            long offset = (w.start.toEpochMilli() - buckets.firstKey() * bucketMs) * 1_000_000L
                          + w.start.getNano() % 1_000_000;
            out.append('[').append(offset).append(',').append(w.duration).append(',').append(w.kind)
               .append(',').append(w.thread).append(',').append(w.peer).append(',').append(w.stack)
               .append(',').append(w.type).append(',').append(w.timedOut ? 1 : 0).append(']');
        }
        out.append("],\"droppedIO\":").append(droppedIO).append(",\"io\":[");
        first = true;
        io.sort(java.util.Comparator.comparing(IO::end));
        for (IO event : io) {
            if (!first) out.append(',');
            first = false;
            long end = (event.end.toEpochMilli() - buckets.firstKey() * bucketMs) * 1_000_000L
                       + event.end.getNano() % 1_000_000;
            out.append('[').append(end).append(',').append(event.duration).append(',').append(event.kind)
               .append(',').append(event.thread).append(',').append(event.stack).append(',')
               .append(event.bytes).append(',').append(event.eof ? 1 : 0).append(']');
        }
        return out.append("]}").toString();
    }

    public static void main(String[] args) {
        try {
            ImpulseProfile reader = new ImpulseProfile();
            boolean imported = args.length == 3 && args[2].equals("--import");
            Path recording = Path.of(args[0]);
            if (imported) reader.read(recording, true, true);
            reader.read(recording, imported, false);
            if (imported && reader.buckets.isEmpty()) System.exit(3);
            Files.writeString(Path.of(args[1]), reader.report(), StandardOpenOption.CREATE_NEW);
        } catch (Exception failure) {
            System.err.println("Flight Recorder data is incomplete or unsupported (" +
                               failure.getClass().getSimpleName() + ").");
            System.exit(2);
        }
    }
}
