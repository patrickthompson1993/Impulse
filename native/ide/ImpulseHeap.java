// SPDX-License-Identifier: Apache-2.0
// Local HPROF analysis for Impulse. Run in JDK source-file mode, with a
// private input copy and separate output file. Only class names, abstract
// edge roles, opaque row numbers and aggregate measurements leave the helper.
// Format reference: OpenJDK src/hotspot/share/services/heapDumper.cpp
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.PriorityQueue;
import java.util.function.IntBinaryOperator;

final class ImpulseHeap {
    // Reject over-budget graphs. Dropping edges would make a retained-size
    // estimate look trustworthy while changing the dominance relation.
    private static final int MAX_BYTES = 256 << 20;
    private static final int MAX_OBJECTS = 1_500_000;
    private static final int MAX_EDGES = 8_000_000;
    private static final int MAX_CLASSES = 65_536;
    private static final int MAX_ROOTS = 500_000;
    private static final int MAX_FIELDS = 1_500_000;
    private static final int TOP_OBJECTS = 2_000;
    private static final int TOP_TYPES = 3_000;
    private static final int DETAIL_OBJECTS = 18_000;
    private static final int DETAIL_TYPES = 10_000;
    private static final int LINKED_CHILDREN = 12;
    private static final int LIMIT = 3;
    private static final int MALFORMED = 4;

    private static final class LimitExceeded extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }
    static void require(boolean ok) {
        if (!ok) throw new IllegalArgumentException();
    }
    static void bound(boolean ok) {
        if (!ok) throw new LimitExceeded();
    }

    public static void main(String[] args) {
        if (args.length != 2) System.exit(MALFORMED);
        try (FileChannel file = FileChannel.open(Path.of(args[0]), StandardOpenOption.READ)) {
            long size = file.size();
            bound(size <= MAX_BYTES);
            require(size > 30);
            var dump = new ImpulseHeap(file.map(FileChannel.MapMode.READ_ONLY, 0, size));
            String json = dump.analyze();
            bound(json.length() <= 4 * 1024 * 1024);
            Files.writeString(Path.of(args[1]), json, StandardCharsets.US_ASCII, StandardOpenOption.CREATE_NEW);
        } catch (LimitExceeded | OutOfMemoryError tooLarge) {
            System.exit(LIMIT);
        } catch (RuntimeException | IOException badFile) {
            // Never echo untrusted source bytes, paths or values to the IDE.
            System.exit(MALFORMED);
        }
    }

    // Compact nonzero heap ID -> graph index map. Index 0 is the artificial
    // root and the sentinel for a null or unresolved reference.
    static final class Index {
        private long[] keys = new long[65_536];
        private int[] values = new int[keys.length];
        int size;
        private int slot(long key) {
            long h = key * 0x9e3779b97f4a7c15L;
            int i = (int)(h ^ (h >>> 32)) & (keys.length - 1);
            while (keys[i] != 0 && keys[i] != key) i = (i + 1) & (keys.length - 1);
            return i;
        }
        int get(long key) { return key == 0 ? 0 : values[slot(key)]; }
        void add(long key) {
            require(key != 0);
            bound(size < MAX_OBJECTS);
            if ((size + 1) * 3 > keys.length * 2) {
                long[] old = keys;
                int[] data = values;
                keys = new long[old.length * 2];
                values = new int[keys.length];
                for (int i = 0; i < old.length; i++) {
                    if (old[i] == 0) continue;
                    int slot = slot(old[i]);
                    keys[slot] = old[i];
                    values[slot] = data[i];
                }
            }
            int i = slot(key);
            require(keys[i] == 0);
            keys[i] = key;
            values[i] = ++size;
        }
    }

    static final class Klass {
        long parent;
        int declared;
        int[] references;
        long[] fieldNames;
        int[] strong;
        int skipped;
        int width;
        int type;
    }
    static final class Type {
        final String name;
        int instances, live, peak, covered;
        long payload, union;
        Type(String name) { this.name = name; }
    }

    private final ByteBuffer data;
    private final int idBytes, recordsAt;
    private Index ids = new Index();
    private final HashMap<Long, Long> classNames = new HashMap<>();
    private final HashMap<Long, String> names = new HashMap<>();
    private final HashSet<Long> referentNames = new HashSet<>();
    private final HashMap<Long, Klass> classes = new HashMap<>();
    private final HashMap<Long, ArrayList<Long>> defined = new HashMap<>();
    private final HashMap<String, Integer> typeIndex = new HashMap<>();
    private final ArrayList<Type> types = new ArrayList<>();
    private int[] kind, own, first;
    private int[] edges = new int[65_536];
    private byte[] role = new byte[edges.length];
    private long[] roots = new long[8192];
    private byte[] rootKinds = new byte[roots.length];
    private int node, edgeCount, rootCount, fieldCount, layoutCount, missing, weak;
    private static final String[] PRIMITIVES = {"","","","","boolean","char","float","double","byte","short","int","long"};

    ImpulseHeap(ByteBuffer source) {
        data = source;
        byte[] header = new byte[19];
        data.get(header);
        String version = new String(header, StandardCharsets.US_ASCII);
        require(version.equals("JAVA PROFILE 1.0.1\0") || version.equals("JAVA PROFILE 1.0.2\0"));
        idBytes = data.getInt();
        require(idBytes == 4 || idBytes == 8);
        data.getLong(); // archive timestamp
        recordsAt = data.position();
    }

    private int u1() { return data.get() & 255; }
    private int u2() { return data.getShort() & 0xffff; }
    private int length() {
        int n = data.getInt();
        require(n >= 0);
        return n;
    }
    private long id() { return idBytes == 4 ? Integer.toUnsignedLong(data.getInt()) : data.getLong(); }
    private void skip(long bytes) {
        require(bytes >= 0 && bytes <= data.remaining());
        data.position(data.position() + (int)bytes);
    }
    private int width(int type) {
        return switch (type) {
            case 2 -> idBytes;
            case 4,8 -> 1;
            case 5,9 -> 2;
            case 6,10 -> 4;
            case 7,11 -> 8;
            default -> throw new IllegalArgumentException();
        };
    }

    private int type(String name) {
        Integer previous = typeIndex.get(name);
        if (previous != null) return previous;
        int index = types.size();
        types.add(new Type(name));
        typeIndex.put(name, index);
        return index;
    }

    // Decode only class metadata. Literal strings, primitive fields, thread
    // names and arrays of bytes/chars are never copied into the report.
    private static String classLabel(String name) {
        int dimensions = 0;
        while (dimensions < name.length() && name.charAt(dimensions) == '[') dimensions++;
        String base = name.substring(dimensions);
        if (dimensions > 0) {
            if (base.startsWith("L") && base.endsWith(";")) base = base.substring(1, base.length() - 1);
            else base = switch (base) {
                case "Z" -> "boolean";
                case "C" -> "char";
                case "F" -> "float";
                case "D" -> "double";
                case "B" -> "byte";
                case "S" -> "short";
                case "I" -> "int";
                case "J" -> "long";
                default -> "unresolved";
            };
        }
        base = base.replaceFirst("[+/]0x[0-9A-Fa-f]+$", "").replace('/', '.');
        if (base.isEmpty() || !base.matches("[a-zA-Z0-9_$.]+") || base.length() + 2*dimensions > 160) return "unresolved";
        return base + "[]".repeat(dimensions);
    }

    private void readName() {
        long key = id();
        int n = data.remaining();
        if (n == 8 && data.getLong(data.position()) == 0x7265666572656e74L) {
            bound(referentNames.size() < MAX_CLASSES);
            referentNames.add(key); // java.lang.ref.Reference.referent
        }
        if (names.containsKey(key) && n > 0 && n <= 192) {
            byte[] bytes = new byte[n];
            data.get(bytes);
            names.put(key, classLabel(new String(bytes, StandardCharsets.US_ASCII)));
        }
    }
    private String name(long typeID) {
        return names.getOrDefault(classNames.get(typeID), "unresolved");
    }

    private void addRoot(long id, int tag) {
        if (id == 0) return;
        bound(rootCount < MAX_ROOTS);
        if (rootCount == roots.length) {
            roots = Arrays.copyOf(roots, roots.length * 2);
            rootKinds = Arrays.copyOf(rootKinds, roots.length);
        }
        roots[rootCount] = id;
        rootKinds[rootCount++] = (byte)(tag == 255 ? 0 : tag);
    }

    private void edge(long target, int how) {
        if (target == 0) return;
        int index = ids.get(target);
        if (index == 0) { missing++; return; }
        bound(edgeCount < MAX_EDGES);
        if (edgeCount == edges.length) {
            edges = Arrays.copyOf(edges, edges.length * 2);
            role = Arrays.copyOf(role, edges.length);
        }
        edges[edgeCount] = index;
        role[edgeCount++] = (byte)how;
    }

    // 0 indexes objects and field layouts, 1 resolves only relevant metadata,
    // 2 constructs the graph. HPROF references can point in either direction.
    private void scan(int pass) {
        data.position(recordsAt);
        int end = data.limit();
        boolean segments = false, complete = false;
        while (data.hasRemaining()) {
            int tag = u1();
            skip(4);
            int size = length();
            require(size <= data.remaining());
            int next = data.position() + size;
            data.limit(next);
            if (pass == 0 && tag == 0x02) {
                require(size == 8 + 2 * idBytes);
                skip(4);
                long key = id();
                skip(4);
                long label = id();
                require(key != 0 && label != 0);
                classNames.put(key, label);
                names.put(label, "unresolved");
                bound(classNames.size() <= MAX_CLASSES && names.size() <= MAX_CLASSES);
            } else if (pass == 1 && tag == 0x01) {
                readName();
            } else if (tag == 0x0c || tag == 0x1c) {
                require(!complete && (tag == 0x1c || !segments));
                segments = tag == 0x1c;
                complete = !segments;
                if (pass != 1) while (data.hasRemaining()) readHeap(pass == 2);
            } else if (tag == 0x2c) {
                require(size == 0 && segments && !complete);
                complete = true;
            }
            data.limit(end);
            data.position(next);
        }
        require(complete);
    }

    private void readHeap(boolean graph) {
        int tag = u1();
        long key = id();
        if (tag == 0xff || (tag >= 1 && tag <= 8)) {
            if (!graph) addRoot(key, tag);
            switch (tag) {
                case 1 -> skip(idBytes);
                case 2, 3, 8 -> skip(8);
                case 4, 6 -> skip(4);
                default -> { }
            }
            return;
        }
        require(tag >= 0x20 && tag <= 0x23);
        skip(4);
        if (graph) {
            node++;
            require(ids.get(key) == node);
            first[node] = edgeCount;
            var loaded = defined.get(key);
            if (loaded != null) for (long classID : loaded) edge(classID, 18);
        } else ids.add(key);
        switch (tag) {
            case 0x20 -> readClass(key, graph);
            case 0x21 -> {
                long classID = id();
                int bytes = length();
                require(bytes <= data.remaining());
                if (graph) {
                    Klass klass = classes.get(classID);
                    require(klass != null && klass.width == bytes);
                    kind[node] = klass.type;
                    own[node] = bytes;
                    weak += klass.skipped;
                    edge(classID, 17);
                    int base = data.position();
                    for (int offset : klass.strong) {
                        data.position(base + offset);
                        edge(id(), 15);
                    }
                    data.position(base + bytes);
                } else skip(bytes);
            }
            case 0x22 -> {
                int count = length();
                long classID = id();
                require((long)count * idBytes <= data.remaining());
                if (graph) {
                    kind[node] = type(name(classID));
                    own[node] = count * idBytes;
                    edge(classID, 17);
                    for (int i = 0; i < count; i++) edge(id(), 16);
                } else skip((long)count * idBytes);
            }
            case 0x23 -> {
                int count = length(), element = u1();
                require(element != 2);
                long bytes = (long)count * width(element);
                skip(bytes);
                if (graph) {
                    kind[node] = type(PRIMITIVES[element] + "[]");
                    own[node] = (int)bytes;
                }
            }
        }
    }

    private void readClass(long key, boolean graph) {
        long parent = id(), loader = id(), signers = id(), domain = id();
        skip(2 * idBytes + 4);
        if (graph) {
            kind[node] = type("class " + name(key));
            edge(parent, 9);
            edge(loader, 10);
            edge(signers, 11);
            edge(domain, 12);
        }
        for (int group = 0; group <= 1; group++) {
            int count = u2();
            for (int i = 0; i < count; i++) {
                skip(group == 0 ? 2 : idBytes);
                int tag = u1();
                if (graph && tag == 2) edge(id(), 13 + group);
                else skip(width(tag));
            }
        }
        int count = u2();
        if (graph) {
            skip((long)count * (idBytes + 1));
            return;
        }
        bound(classes.size() < MAX_CLASSES && (fieldCount += count) <= MAX_FIELDS);
        var klass = new Klass();
        klass.parent = parent;
        classes.put(key, klass);
        if (loader != 0) defined.computeIfAbsent(loader, unused -> new ArrayList<>()).add(key);
        int[] refs = new int[count];
        long[] labels = new long[count];
        int references = 0;
        for (int i = 0; i < count; i++) {
            long label = id();
            int tag = u1();
            if (tag == 2) {
                refs[references] = klass.declared;
                labels[references++] = label;
            }
            klass.declared += width(tag);
        }
        klass.references = Arrays.copyOf(refs, references);
        klass.fieldNames = Arrays.copyOf(labels, references);
    }

    private Klass layout(long key, int depth) {
        Klass klass = classes.get(key);
        require(klass != null);
        if (klass.strong != null) return klass;
        bound(depth <= 256);
        Klass parent = klass.parent == 0 ? null : layout(klass.parent, depth + 1);
        String className = name(key);
        klass.type = type(className);
        klass.width = klass.declared + (parent == null ? 0 : parent.width);
        int n = klass.references.length + (parent == null ? 0 : parent.strong.length);
        bound((layoutCount += n) <= MAX_FIELDS * 4);
        int[] offsets = new int[n];
        int count = 0;
        for (int i = 0; i < klass.references.length; i++) {
            if (className.equals("java.lang.ref.Reference") && referentNames.contains(klass.fieldNames[i])) {
                klass.skipped++;
            } else offsets[count++] = klass.references[i];
        }
        if (parent != null) {
            klass.skipped += parent.skipped;
            for (int offset : parent.strong) offsets[count++] = klass.declared + offset;
        }
        klass.strong = count == n ? offsets : Arrays.copyOf(offsets, count);
        klass.references = null;
        klass.fieldNames = null;
        return klass;
    }

    private void readGraph() {
        scan(0);
        require(ids.size > 0 && rootCount > 0);
        scan(1);
        for (long key : classes.keySet()) layout(key, 0);
        kind = new int[ids.size + 1];
        own = new int[ids.size + 1];
        first = new int[ids.size + 2];
        for (int i = 0; i < rootCount; i++) edge(roots[i], rootKinds[i]);
        require(edgeCount > 0);
        scan(2);
        require(node == ids.size);
        first[node + 1] = edgeCount;
        ids = null;
        classNames.clear();
        classes.clear();
        names.clear();
        defined.clear();
        referentNames.clear();
        typeIndex.clear();
        roots = null;
        rootKinds = null;
    }

    // Lengauer-Tarjan with path compression. Iterative traversal keeps deep
    // linked lists and cycles off the Java stack. Results use original rows.
    static int[] dominators(int[] first, int[] edges) {
        int n = first.length - 1;
        int[] order = new int[n], vertex = new int[n + 1], parent = new int[n + 1];
        int[] cursor = first.clone();
        int size = 1;
        order[0] = 1;
        for (int here = 0;;) {
            if (cursor[here] < first[here + 1]) {
                int child = edges[cursor[here]++];
                if (order[child] == 0) {
                    parent[++size] = order[here];
                    vertex[size] = child;
                    order[child] = size;
                    here = child;
                }
            } else {
                if (here == 0) break;
                here = vertex[parent[order[here]]];
            }
        }
        int[] start = new int[size + 2];
        for (int i = 1; i <= size; i++) {
            int here = vertex[i];
            for (int e = first[here]; e < first[here + 1]; e++) start[order[edges[e]] + 1]++;
        }
        for (int i = 1; i <= size; i++) start[i + 1] += start[i];
        int[] incoming = new int[start[size + 1]];
        cursor = start.clone();
        for (int i = 1; i <= size; i++) {
            int here = vertex[i];
            for (int e = first[here]; e < first[here + 1]; e++) incoming[cursor[order[edges[e]]]++] = i;
        }
        int[] semi = new int[size + 1], label = new int[size + 1], ancestor = new int[size + 1];
        int[] head = new int[size + 1], link = new int[size + 1], idom = new int[size + 1];
        for (int i = 1; i <= size; i++) semi[i] = label[i] = i;
        for (int i = size; i >= 2; i--) {
            for (int e = start[i]; e < start[i + 1]; e++) {
                int v = evaluate(incoming[e], ancestor, label, semi, cursor);
                semi[i] = Math.min(semi[i], semi[v]);
            }
            link[i] = head[semi[i]];
            head[semi[i]] = i;
            int p = parent[i];
            ancestor[i] = p;
            for (int v = head[p]; v != 0; v = link[v]) {
                int u = evaluate(v, ancestor, label, semi, cursor);
                idom[v] = semi[u] < semi[v] ? u : p;
            }
            head[p] = 0;
        }
        int[] result = new int[n];
        Arrays.fill(result, -1);
        for (int i = 2; i <= size; i++) {
            if (idom[i] != semi[i]) idom[i] = idom[idom[i]];
            require(idom[i] > 0 && idom[i] < i);
            result[vertex[i]] = vertex[idom[i]];
        }
        return result;
    }

    private static int evaluate(int v, int[] ancestor, int[] label, int[] semi, int[] stack) {
        int top = 0;
        for (int i = v; ancestor[ancestor[i]] != 0; i = ancestor[i]) stack[top++] = i;
        while (top != 0) {
            int i = stack[--top], p = ancestor[i];
            if (semi[label[p]] < semi[label[i]]) label[i] = label[p];
            ancestor[i] = ancestor[p];
        }
        return label[v];
    }

    private int[] dom, prev, retained, dominated, children, sibling, childCount;
    private byte[] reason;
    private int live;
    private long payload;

    private void aggregate() {
        dom = dominators(first, edges);
        int n = node + 1;
        prev = new int[n];
        reason = new byte[n];
        int[] queue = new int[n];
        Arrays.fill(prev, -1);
        prev[0] = 0;
        for (int cursor = 0; cursor <= live; cursor++) {
            int here = queue[cursor];
            for (int i = first[here]; i < first[here + 1]; i++) {
                int target = edges[i];
                if (prev[target] != -1) continue;
                queue[++live] = target;
                prev[target] = here;
                reason[target] = role[i];
            }
        }
        retained = own.clone();
        dominated = new int[n];
        children = new int[n];
        childCount = new int[n];
        sibling = new int[n];
        for (int i = 1; i < n; i++) {
            Type type = types.get(kind[i]);
            type.instances++;
            type.payload += own[i];
            payload += own[i];
        }
        // Every strict dominator precedes its descendants on *all* paths,
        // including the shortest path chosen for the root inspector.
        for (int i = live; i > 0; i--) {
            int here = queue[i], parent = dom[here];
            require(parent >= 0);
            dominated[here]++;
            retained[parent] += retained[here];
            dominated[parent] += dominated[here];
            sibling[here] = children[parent];
            children[parent] = here;
            childCount[parent]++;
            Type type = types.get(kind[here]);
            type.live++;
            if (type.peak == 0 || compareNodes(here, type.peak) > 0) type.peak = here;
        }
        require(dominated[0] == live && retained[0] <= payload);
        // A class can recursively dominate more of its own objects. Count
        // their payload once per class, never sum overlapping subtrees.
        int[] active = new int[types.size()];
        int here = children[0];
        while (here != 0) {
            int t = kind[here];
            if (active[t]++ == 0) {
                Type type = types.get(t);
                type.union += retained[here];
                type.covered += dominated[here];
            }
            if (children[here] != 0) here = children[here];
            else {
                while (here != 0 && sibling[here] == 0) {
                    active[kind[here]]--;
                    here = dom[here];
                }
                if (here != 0) {
                    active[kind[here]]--;
                    here = sibling[here];
                }
            }
        }
    }

    private int compareNodes(int a, int b) {
        int delta = Integer.compare(retained[a], retained[b]);
        if (delta == 0) delta = Integer.compare(dominated[a], dominated[b]);
        if (delta == 0) delta = Integer.compare(b, a);
        return delta;
    }

    private int compareTypes(int a, int b) {
        Type one = types.get(a), two = types.get(b);
        int delta = Long.compare(one.union, two.union);
        if (delta == 0) delta = Long.compare(one.payload, two.payload);
        if (delta == 0) delta = Integer.compare(one.instances, two.instances);
        if (delta == 0) delta = two.name.compareTo(one.name);
        return delta;
    }

    private static final class Top {
        private final PriorityQueue<Integer> heap;
        private final IntBinaryOperator compare;
        private final int max;
        Top(int max, IntBinaryOperator compare) {
            this.max = max;
            this.compare = compare;
            heap = new PriorityQueue<>(compare::applyAsInt);
        }
        void add(int i) {
            if (heap.size() == max) {
                if (compare.applyAsInt(heap.element(), i) >= 0) return;
                heap.remove();
            }
            heap.add(i);
        }
        int[] descending() {
            int[] result = new int[heap.size()];
            for (int i = result.length - 1; i >= 0; i--) result[i] = heap.remove();
            return result;
        }
    }

    // Only views are bounded. Dominators and type totals above cover the
    // complete parsed graph. Row IDs have no relation to process addresses.
    private int[] display, labelIndex;
    private final ArrayList<Integer> rows = new ArrayList<>();
    private final ArrayList<String> labels = new ArrayList<>();
    private int trimmedPaths;

    private int label(int type) {
        if (labelIndex[type] == 0) {
            bound(labels.size() < DETAIL_TYPES);
            labels.add(types.get(type).name);
            labelIndex[type] = labels.size();
        }
        return labelIndex[type] - 1;
    }
    private void include(int object) {
        if (object <= 0 || display[object] != 0 || rows.size() >= DETAIL_OBJECTS) return;
        if (labelIndex[kind[object]] == 0 && labels.size() >= DETAIL_TYPES) return;
        label(kind[object]);
        rows.add(object);
        display[object] = rows.size();
    }
    private int reference(int object) {
        if (object == 0) return -1;
        if (display[object] == 0) {
            trimmedPaths++;
            return -2;
        }
        return display[object] - 1;
    }

    String analyze() {
        readGraph();
        aggregate();
        var objects = new Top(TOP_OBJECTS, this::compareNodes);
        var classes = new Top(TOP_TYPES, this::compareTypes);
        for (int i = 1; i <= node; i++) if (prev[i] >= 0) objects.add(i);
        int typeCount = 0;
        for (int i = 0; i < types.size(); i++) {
            if (types.get(i).instances == 0) continue;
            typeCount++;
            classes.add(i);
        }
        int[] ranked = objects.descending(), grouped = classes.descending();
        display = new int[node + 1];
        labelIndex = new int[types.size()];
        for (int t : grouped) {
            label(t);
            include(types.get(t).peak);
        }
        for (int item : ranked) include(item);
        // Prioritize complete root paths for ranked objects and class peaks.
        int primary = rows.size();
        for (int i = 0; i < rows.size() && rows.size() < DETAIL_OBJECTS; i++) {
            int here = rows.get(i);
            include(dom[here]);
            include(prev[here]);
        }
        for (int i = 0; i < primary && rows.size() < DETAIL_OBJECTS; i++) {
            int head = children[rows.get(i)];
            if (head == 0) continue;
            var top = new Top(LINKED_CHILDREN, this::compareNodes);
            for (int item = head; item != 0; item = sibling[item]) top.add(item);
            for (int child : top.descending()) include(child);
        }
        for (int i = primary; i < rows.size() && rows.size() < DETAIL_OBJECTS; i++) {
            int here = rows.get(i);
            include(dom[here]);
            include(prev[here]);
        }
        var out = new StringBuilder(256_000);
        out.append("{\"format\":\"impulse.hprof.1\",\"entry\":\"Imported heap dump\"")
            .append(",\"idBytes\":").append(idBytes)
            .append(",\"objects\":").append(node)
            .append(",\"reachable\":").append(live)
            .append(",\"edges\":").append(edgeCount)
            .append(",\"roots\":").append(first[1])
            .append(",\"unresolved\":").append(missing)
            .append(",\"skipped\":").append(weak)
            .append(",\"payload\":").append(payload)
            .append(",\"livePayload\":").append(retained[0])
            .append(",\"typeCount\":").append(typeCount)
            .append(",\"labels\":[");
        for (int i = 0; i < labels.size(); i++) {
            if (i != 0) out.append(',');
            out.append('"').append(labels.get(i)).append('"');
        }
        out.append("],\"nodes\":[");
        for (int i = 0; i < rows.size(); i++) {
            int here = rows.get(i);
            if (i != 0) out.append(',');
            out.append('[').append(label(kind[here])).append(',').append(own[here])
                .append(',').append(retained[here]).append(',').append(dominated[here])
                .append(',').append(reference(dom[here])).append(',').append(reference(prev[here]))
                .append(',').append(reason[here]).append(',').append(childCount[here]).append(']');
        }
        out.append("],\"ranked\":[");
        for (int i = 0; i < ranked.length; i++) {
            if (i != 0) out.append(',');
            out.append(reference(ranked[i]));
        }
        out.append("],\"classes\":[");
        for (int i = 0; i < grouped.length; i++) {
            Type t = types.get(grouped[i]);
            if (i != 0) out.append(',');
            out.append('[').append(label(grouped[i])).append(',').append(t.instances)
                .append(',').append(t.live).append(',').append(t.payload)
                .append(',').append(t.union).append(',').append(t.covered)
                .append(',').append(reference(t.peak)).append(']');
        }
        return out.append("],\"trimmedPaths\":").append(trimmedPaths).append('}').toString();
    }
}
