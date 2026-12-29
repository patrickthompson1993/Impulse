// SPDX-License-Identifier: Apache-2.0
// Long-lived compiler service for a single Impulse editor. Application
// classes are javac/K2 data, never part of this process's own class path.
import com.sun.source.tree.*;
import com.sun.source.util.*;
import java.io.*;
import java.lang.module.*;
import java.lang.reflect.InvocationTargetException;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import java.util.regex.*;
import java.util.zip.*;
import javax.lang.model.element.*;
import javax.lang.model.type.*;
import javax.lang.model.util.*;
import javax.tools.*;

public final class ImpulseAnalysis {
    private static final int MAX_FILES = 4096;
    private static final int MAX_DIAGNOSTICS = 300;
    private static final int MAX_SOURCE = 1_048_576;
    private static final Pattern CLASS = Pattern.compile("[\\p{L}_$][\\p{L}\\p{N}_$]*");
    private static final Base64.Decoder DECODER = Base64.getDecoder();
    private static final String SEP = File.pathSeparator;
    private static final String MARKER = "__impulse_receiver__";
    private final Path folder, mirror, classes, kotlinClasses;
    private final String dependencies;
    private final JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
    private final Map<String, String> sources = new LinkedHashMap<>();
    private final Map<String, Unit> units = new HashMap<>();
    private final Set<String> uncompiled = new LinkedHashSet<>();
    private final Map<String, Set<String>> available = new TreeMap<>();
    private final Map<String, Path> archives = new HashMap<>();
    private final List<Map<String,Object>> kotlinProblems = new ArrayList<>();
    private StandardJavaFileManager manager;
    private boolean indexed, valid, hasKotlin;
    private int checked;

    private static final class Unit {
        final String path;
        final Set<String> declares = new LinkedHashSet<>(), uses = new HashSet<>(), words = new HashSet<>();
        final Set<String> nestedTypes = new HashSet<>(), imported = new HashSet<>();
        int firstImport = -1, packageEnd = -1;
        final List<Map<String,Object>> diagnostics = new ArrayList<>();
        final List<Map<String,Object>> optimizations = new ArrayList<>();
        String packageName = "";
        Unit(String path) { this.path = path; }
    }
    private record Request(String action, String path, int cursor, Map<String,String> changes, String candidate) {}
    private record Target(String owner, String name, String detail, String signature, boolean type,
                          String declaringClass, List<String> parameterTypes) {}
    private ImpulseAnalysis(Path folder) throws IOException {
        this.folder = folder.toRealPath();
        this.dependencies = Files.readString(folder.resolve("classpath.txt"));
        mirror = Files.createDirectory(this.folder.resolve("src"));
        classes = Files.createDirectory(this.folder.resolve("classes"));
        kotlinClasses = Files.createDirectory(this.folder.resolve("kotlin"));
    }
    private static String decode(String encoded) {
        return new String(DECODER.decode(encoded), StandardCharsets.UTF_8);
    }
    private static String shorten(String value, int n) {
        if (value == null) return "";
        return value.length() > n ? value.substring(0, n) + "…" : value;
    }
    private static String json(Object obj) {
        if (obj == null) return "null";
        if (obj instanceof Number || obj instanceof Boolean) return obj.toString();
        if (obj instanceof Map<?,?> map) {
            var out = new StringJoiner(",", "{", "}");
            map.forEach((k,v) -> out.add(json(k.toString()) + ":" + json(v)));
            return out.toString();
        }
        if (obj instanceof Collection<?> list) {
            var out = new StringJoiner(",", "[", "]");
            for (Object item : list) out.add(json(item));
            return out.toString();
        }
        String value = obj.toString();
        StringBuilder out = new StringBuilder(value.length()+2).append('"');
        for (int i=0; i<value.length(); ++i) {
            char c = value.charAt(i);
            if (c == '"' || c == '\\') out.append('\\').append(c);
            else if (c == '\n') out.append("\\n");
            else if (c == '\t') out.append("\\t");
            else if (c < 32 || Character.isSurrogate(c) || c == '\u2028' || c == '\u2029')
                out.append(String.format("\\u%04x", (int)c));
            else out.append(c);
        }
        return out.append('"').toString();
    }
    private Path file(String path) throws IOException {
        if (!(path.endsWith(".java") || path.endsWith(".kt")) || path.contains("\\") || path.contains(":")
                || path.startsWith("/") || path.isBlank() || path.length() > 4096)
            throw new IOException("Invalid Java or Kotlin source path.");
        for (String part : path.split("/")) if (part.equals(".") || part.equals("..") || part.isEmpty())
            throw new IOException("Use project-relative source paths.");
        Path input = mirror.resolve(path).normalize();
        if (!input.startsWith(mirror)) throw new IOException("Source file outside the project.");
        return input;
    }
    private String relative(JavaFileObject source) {
        if (source == null || !"file".equals(source.toUri().getScheme())) return "";
        Path file = Path.of(source.toUri());
        return file.startsWith(mirror) ? mirror.relativize(file).toString().replace('\\','/') : "";
    }
    private void write(String path, String text) throws IOException {
        Path input = file(path);
        Files.createDirectories(input.getParent());
        Files.writeString(input, text, StandardCharsets.UTF_8);
    }
    private static void clean(Path root) throws IOException {
        try (var files = Files.walk(root)) {
            for (var file : files.sorted(Comparator.reverseOrder()).toList())
                if (!file.equals(root)) Files.delete(file);
        }
    }
    private Request read(BufferedReader in, String line) throws IOException {
        var parts = line.split("\t",-1);
        if (parts.length != 5 || !Set.of("analyze","complete","definition","preview").contains(parts[0]))
            throw new IOException("Invalid compiler request.");
        String path = decode(parts[1]);
        int count = Integer.parseInt(parts[3]);
        if (count < 0 || count > MAX_FILES) throw new IOException("Too many source files.");
        var changes = new LinkedHashMap<String,String>();
        for (int i = 0; i < count; ++i) {
            var row = in.readLine().split("\t",-1);
            String name = decode(row[0]);
            if (row.length != 2 || !sources.isEmpty() && !sources.containsKey(name))
                throw new IOException("Sync again after adding or removing files.");
            file(name);
            changes.put(name, decode(row[1]));
        }
        return new Request(parts[0],path,Integer.parseInt(parts[2]),changes,decode(parts[4]));
    }
    private void run() throws IOException {
        try (var in = new BufferedReader(new InputStreamReader(System.in,StandardCharsets.UTF_8))) {
            for (String line; (line = in.readLine()) != null;) {
                try {
                    var request = read(in,line);
                    var result = handle(request);
                    System.out.println(json(result));
                } catch (Throwable error) {
                    if (error instanceof InvocationTargetException && error.getCause()!=null) error = error.getCause();
                    System.out.println(json(Map.of("error", "Live compiler stopped. " + shorten(error.toString(),512))));
                    return;
                }
            }
        } finally {
            if (manager != null) manager.close();
        }
    }
    public static void main(String[] args) throws Exception {
        new ImpulseAnalysis(Path.of(args[0])).run();
    }

    private Map<String,Object> handle(Request r) throws Exception {
        var result = new LinkedHashMap<String,Object>();
        long start = System.nanoTime();
        var dirty = new LinkedHashSet<String>();
        for (var e : r.changes.entrySet()) {
            String path = e.getKey(), source = e.getValue();
            if (source.equals(sources.get(path))) continue;
            hasKotlin |= path.endsWith(".kt");
            write(path, source);
            sources.put(path, source);
            dirty.add(path);
        }
        if (!sources.containsKey(r.path) || r.cursor < 0 || r.cursor > sources.get(r.path).length())
            throw new IOException("That file or caret is no longer current.");
        checked = 0;
        if (!dirty.isEmpty() || units.isEmpty() && kotlinProblems.isEmpty() && !valid)
            analyze(dirty, hasKotlin || manager == null || units.isEmpty());
        if (r.action.equals("preview")) {
            // Preview compilation owns a separate source mirror and classes.
            // An invalid candidate must not invalidate the working dependency
            // graph, leave stale bytecode or change the next revision's cost.
            Path temp = Files.createTempDirectory(folder, "preview-");
            ImpulseAnalysis proposed = null;
            try {
                Files.writeString(temp.resolve("classpath.txt"),dependencies);
                proposed = new ImpulseAnalysis(temp);
                var patch = new LinkedHashMap<>(sources);
                patch.put(r.path,r.candidate);
                var report = proposed.handle(new Request("analyze",r.path,0,patch,""));
                result.put("accepted",proposed.valid);
                result.put("diagnostics",report.get("diagnostics"));
                checked = proposed.checked;
            } finally {
                if (proposed != null && proposed.manager != null) proposed.manager.close();
                clean(temp);
                Files.delete(temp);
            }
        } else {
            if (r.action.equals("analyze")) {
                result.put("diagnostics",problems());
                var unit = units.get(r.path);
                result.put("optimizations",unit == null ? List.of() : unit.optimizations);
            } else {
                query(r,result);
            }
        }
        result.put("checked",checked);
        result.put("total",sources.size());
        result.put("ms",Math.round((System.nanoTime()-start)/100_000.0)/10.0);
        return result;
    }
    private List<Map<String,Object>> problems() {
        var all = new ArrayList<Map<String,Object>>(kotlinProblems);
        for (var name : sources.keySet()) {
            var unit = units.get(name);
            if (unit != null) all.addAll(unit.diagnostics);
            if (all.size()>=MAX_DIAGNOSTICS) break;
        }
        return all.subList(0,Math.min(all.size(),MAX_DIAGNOSTICS));
    }

    // Record dependencies using compiler-resolved top-level owners, not file
    // names. Include transitive dependants so changed signatures, constants and
    // inheritance propagate. Failed batches are retried together, as javac
    // may not have emitted their classes. Mixed builds rebuild conservatively.
    private Set<String> dependants(Set<String> changes) {
        var batch = new LinkedHashSet<>(changes);
        batch.addAll(uncompiled);
        var reverse = new HashMap<String,Set<String>>();
        for (var entry : units.values()) for (var name : entry.uses)
            reverse.computeIfAbsent(name,k->new LinkedHashSet<>()).add(entry.path);
        var todo = new ArrayDeque<>(batch);
        while (!todo.isEmpty()) {
            Unit previous = units.get(todo.remove());
            if (previous == null) continue;
            for (var owner : previous.declares)
                for (var path : reverse.getOrDefault(owner,Set.of()))
                    if (batch.add(path)) todo.add(path);
        }
        return batch;
    }
    private void analyze(Set<String> changes, boolean full) throws Exception {
        compile(changes,full);
        if (hasKotlin) kotlinFixes();
    }
    private void compile(Set<String> changes, boolean full) throws Exception {
        Set<String> batch = full ? new LinkedHashSet<>(sources.keySet()) : dependants(changes);
        checked = batch.size();
        if (full) {
            if (manager != null) { manager.close(); manager = null; }
            clean(classes); units.clear(); kotlinProblems.clear(); uncompiled.clear();
        }
        valid = true;
        if (hasKotlin) {
            clean(kotlinClasses);
            var output = kotlin("analyze", "", 0);
            valid = Boolean.TRUE.equals(output.get("valid"));
            if (output.get("diagnostics") instanceof List<?> items) for (var item : items)
                if (item instanceof Map<?,?> problem) {
                    var copy = new HashMap<String,Object>();
                    problem.forEach((k,v)->copy.put(k.toString(),v));
                    kotlinProblems.add(copy);
                }
            // Java consumers can import the real types emitted by K2.
            kotlinImports();
        }
        List<Path> files = new ArrayList<>();
        for (var name : batch) if (name.endsWith(".java")) files.add(file(name));
        if (files.isEmpty()) return;
        if (manager == null) {
            manager = compiler.getStandardFileManager(null,Locale.ROOT,StandardCharsets.UTF_8);
            manager.setLocationFromPaths(StandardLocation.CLASS_OUTPUT,List.of(classes));
            var cp = new ArrayList<>(List.of(classes,kotlinClasses));
            for (var value : dependencies.split(Pattern.quote(SEP))) if (!value.isBlank()) cp.add(Path.of(value));
            manager.setLocationFromPaths(StandardLocation.CLASS_PATH,cp);
            manager.setLocationFromPaths(StandardLocation.SOURCE_PATH,List.of());
        }
        var collector = new DiagnosticCollector<JavaFileObject>();
        var task = task(files, collector);
        var parsed = new ArrayList<CompilationUnitTree>();
        task.parse().forEach(parsed::add);
        task.analyze();
        var trees = Trees.instance(task);
        boolean changedTypes = false;
        for (var tree : parsed) {
            String name = relative(tree.getSourceFile());
            var unit = new Unit(name);
            unit.packageName = tree.getPackageName()==null ? "" : tree.getPackageName().toString();
            var previous = units.put(name,unit);
            var scan = new Analyze(task,trees,unit,tree);
            scan.scan(tree,null);
            scan.imports();
            changedTypes |= previous == null || !previous.declares.equals(unit.declares)
                    || !previous.nestedTypes.equals(unit.nestedTypes);
        }
        if (changedTypes && !full) { compile(changes,true); return; }
        boolean errors = collector.getDiagnostics().stream().anyMatch(d->d.getKind()==Diagnostic.Kind.ERROR);
        // Index imports and process diagnostics while the compiler model lives.
        recordProblems(collector,task);
        valid &= !errors;
        if (!errors) {
            int n = collector.getDiagnostics().size();
            task.generate();
            if (collector.getDiagnostics().size() > n)
                for (var d : collector.getDiagnostics().subList(n,collector.getDiagnostics().size()))
                    if (d.getKind()==Diagnostic.Kind.ERROR) {
                        valid=false;
                        record(d,null);
                    }
            manager.flush();
        }
        uncompiled.clear();
        if (!valid) uncompiled.addAll(batch);
    }
    private JavacTask task(List<Path> files, DiagnosticCollector<JavaFileObject> collector) {
        return (JavacTask) compiler.getTask(null,manager,collector,
            List.of("-proc:none","-implicit:none","-parameters","-Xlint:unchecked,rawtypes,deprecation","-Xmaxerrs","300"),
            null,manager.getJavaFileObjectsFromPaths(files));
    }
    @SuppressWarnings("unchecked")
    private Map<String,Object> kotlin(String action,String path,int cursor) throws Exception {
        var method = Class.forName("ImpulseKotlin").getMethod("inspect",Path.class,List.class,String.class,Path.class,String.class,String.class,int.class);
        var roots = new ArrayList<Path>();
        for (var name : sources.keySet()) roots.add(file(name));
        return (Map<String,Object>) method.invoke(null,mirror,roots,dependencies,kotlinClasses,action,path,cursor);
    }

    private static TypeElement parentType(Element element) {
        for (var e = element; e != null; e = e.getEnclosingElement())
            if (e instanceof TypeElement owner) return owner;
        return null;
    }
    private static TypeElement topLevel(Element element) {
        TypeElement owner = null;
        for (var e = element; e != null; e = e.getEnclosingElement())
            if (e instanceof TypeElement type) owner=type;
        return owner;
    }
    private static Map<String,Object> fix(String title,int start,int end,String replacement) {
        return Map.of("title",title,"start",start,"end",end,"text",replacement);
    }
    private final class Analyze extends TreePathScanner<Void,Void> {
        final Trees trees;
        final Unit unit;
        final CompilationUnitTree tree;
        final String source;
        final SourcePositions positions;
        Analyze(JavacTask task,Trees trees,Unit unit,CompilationUnitTree tree) {
            this.trees = trees;
            this.unit = unit;
            this.tree = tree;
            this.source = sources.get(unit.path);
            this.positions = trees.getSourcePositions();
        }
        int start(Tree value) { return (int)positions.getStartPosition(tree,value); }
        int end(Tree value) { return (int)positions.getEndPosition(tree,value); }
        private void use() {
            Element e = trees.getElement(getCurrentPath());
            var type = topLevel(e);
            if (type != null) unit.uses.add(type.getQualifiedName().toString());
        }
        @Override public Void visitClass(ClassTree t, Void ignored) {
            if (trees.getElement(getCurrentPath()) instanceof TypeElement type) {
                if (type.getNestingKind() == NestingKind.TOP_LEVEL) unit.declares.add(type.getQualifiedName().toString());
                if (type.getNestingKind() == NestingKind.MEMBER) unit.nestedTypes.add(type.getQualifiedName().toString());
            }
            return super.visitClass(t,ignored);
        }
        @Override public Void visitIdentifier(IdentifierTree t, Void ignored) {
            unit.words.add(t.getName().toString());
            use();
            return null;
        }
        @Override public Void visitMemberSelect(MemberSelectTree t, Void ignored) {
            use();
            return super.visitMemberSelect(t,ignored);
        }
        @Override public Void visitMemberReference(MemberReferenceTree t, Void ignored) {
            use();
            return super.visitMemberReference(t,ignored);
        }
        @Override public Void visitImport(ImportTree t,Void ignored) {
            var item = trees.getElement(new TreePath(getCurrentPath(),t.getQualifiedIdentifier()));
            var type = topLevel(item);
            if (type != null) unit.uses.add(type.getQualifiedName().toString());
            return null;
        }
        void imports() {
            if (tree.getPackage()!=null) unit.packageEnd=end(tree.getPackage());
            var entries = tree.getImports();
            if (entries.isEmpty()) return;
            int from = start(entries.get(0)), to = end(entries.get(entries.size()-1));
            if (from < 0 || to < from || to > source.length()) return;
            // Never rewrite a commented group or discard Javadoc imports.
            unit.firstImport=from;
            for (var entry:entries) unit.imported.add(entry.getQualifiedIdentifier().toString());
            documented(source,unit.words);
            String raw = source.substring(from,to);
            if (raw.contains("//") || raw.contains("/*")) return;
            Set<String> keep = new TreeSet<>(), statics = new TreeSet<>();
            var seen = new HashSet<String>();
            for (var entry : entries) {
                String qualified = entry.getQualifiedIdentifier().toString();
                String simple = qualified.substring(qualified.lastIndexOf('.')+1);
                int first = start(entry), last = end(entry);
                if (first < 0 || last <= first || !source.substring(first,last).endsWith(";")) return;
                String declaration = source.substring(first,last);
                boolean duplicate = !seen.add(declaration);
                boolean unused = !simple.equals("*") && !unit.words.contains(simple);
                if (duplicate || unused) {
                    var replacement = fix("Remove " + (duplicate ? "duplicate" : "unused") + " import " + simple,first,last,"");
                    unit.diagnostics.add(Map.of("path",unit.path,"start",first,"end",last,"line",tree.getLineMap().getLineNumber(first),
                        "severity","warning","code",duplicate ? "duplicate.import" : "unused.import",
                        "message",(duplicate ? "Duplicate import of " : "Unused import of ") + qualified + ".","fixes",List.of(replacement)));
                } else (entry.isStatic() ? statics : keep).add(declaration);
            }
            String nl = source.contains("\r\n") ? "\r\n" : "\n";
            String better = String.join(nl,keep) + (!keep.isEmpty() && !statics.isEmpty() ? nl+nl : "") + String.join(nl,statics);
            if (!raw.equals(better)) unit.optimizations.add(fix("Sort and remove unused imports",from,to,better));
        }
    }

    private void recordProblems(DiagnosticCollector<JavaFileObject> collector,JavacTask task) throws IOException {
        int n = 0;
        for (var d : collector.getDiagnostics()) {
            if (++n > MAX_DIAGNOSTICS) break;
            record(d,task);
        }
    }
    private void record(Diagnostic<? extends JavaFileObject> d,JavacTask task) throws IOException {
        if (d.getKind() == Diagnostic.Kind.NOTE || d.getKind() == Diagnostic.Kind.OTHER) return;
        String path = relative(d.getSource());
        var unit = units.get(path);
        if (unit == null) return;
        String source = sources.get(path);
        int start = Math.max(0,Math.min(source.length(),(int)d.getStartPosition()));
        int end = Math.max(start,Math.min(source.length(),(int)d.getEndPosition()));
        String code = d.getCode(), message = shorten(d.getMessage(Locale.ENGLISH),1024);
        var fixes = new ArrayList<Map<String,Object>>();
        if (code.equals("compiler.err.expected") && message.equals("';' expected"))
            fixes.add(fix("Insert missing semicolon",start,start,";"));
        if (task != null && (code.contains("cant.resolve") || code.contains("doesnt.exist"))
                && end>start && end-start<128) {
            String word = source.substring(start,end);
            if (Character.isUpperCase(word.codePointAt(0)) && CLASS.matcher(word).matches())
                for (var item : imports(word, task,unit)) {
                    var action = addImport(source,item,false,unit);
                    if (action != null) fixes.add(action);
                    if (fixes.size()>=8) break;
                }
        }
        unit.diagnostics.add(Map.of("path",path,"start",start,"end",end,"line",Math.max(1,d.getLineNumber()),
                "code",code,"severity",d.getKind()==Diagnostic.Kind.ERROR?"error":"warning",
                "message",message,"fixes",fixes));
    }
    private static void documented(String source, Set<String> words) {
        int at=source.indexOf("/**");
        while (at>=0) {
            int end=source.indexOf("*/",at+3);
            if (end<0) break;
            var names=CLASS.matcher(source).region(at,end);
            while (names.find()) words.add(names.group());
            at=source.indexOf("/**",end+2);
        }
    }
    private static Map<String,Object> addImport(String source, String qualified, boolean kotlin, Unit unit) {
        if (unit==null || unit.imported.contains(qualified)) return null;
        String declaration = "import " + qualified + (kotlin?"":";");
        String nl = source.contains("\r\n") ? "\r\n" : "\n";
        int first = unit.firstImport;
        if (first >= 0) return fix("Import " + qualified,first,first,declaration+nl);
        if (unit.packageEnd>=0) {
            int at=unit.packageEnd;
            return fix("Import " + qualified,at,at,nl+nl+declaration+
                    (at<source.length() && !"\n\r".contains(source.substring(at,at+1))?nl:""));
        }
        return fix("Import " + qualified,0,0,declaration+nl+nl);
    }
    private void addType(String qualified,Path archive) {
        int dot = qualified.lastIndexOf('.');
        if (dot < 0 || qualified.contains("$")) return;
        String name = qualified.substring(dot+1);
        if (name.isEmpty() || !Character.isUpperCase(name.codePointAt(0))) return;
        available.computeIfAbsent(name,k->new TreeSet<>()).add(qualified);
        if (archive != null) archives.putIfAbsent(qualified,archive);
    }
    private void catalog() throws IOException {
        if (indexed) return;
        indexed = true;
        for (var ref : ModuleFinder.ofSystem().findAll()) {
            if (!ref.descriptor().name().startsWith("java.")) continue;
            Set<String> exported = new HashSet<>();
            for (var e : ref.descriptor().exports()) if (!e.isQualified()) exported.add(e.source());
            try (var reader = ref.open(); var names = reader.list()) {
                names.filter(name->name.endsWith(".class") && !name.contains("$")).forEach(entry->{
                    String owner = entry.substring(0,entry.length()-6).replace('/','.');
                    int split = owner.lastIndexOf('.');
                    if (split > 0 && exported.contains(owner.substring(0,split))) addType(owner,null);
                });
            }
        }
        int scanned = 0;
        for (String item : dependencies.split(Pattern.quote(SEP))) {
            if (!item.endsWith(".jar") || ++scanned>800 || archives.size()>250_000) continue;
            Path jar = Path.of(item);
            if (!Files.isRegularFile(jar,LinkOption.NOFOLLOW_LINKS)) continue;
            try (var zip = new ZipFile(jar.toFile()); var stream=zip.stream()) {
                stream.limit(60_000).map(ZipEntry::getName)
                        .filter(name->name.endsWith(".class") && !name.startsWith("META-INF/"))
                        .forEach(name->addType(name.substring(0,name.length()-6).replace('/','.'),jar));
            } catch (IOException ignored) { /* javac reports invalid dependencies */ }
        }
    }
    private Set<String> imports(String name,JavacTask task,Unit unit) throws IOException {
        catalog();
        Set<String> candidates = new LinkedHashSet<>(), result = new LinkedHashSet<>();
        for (var project : units.values()) for (var type : project.declares)
            if (type.endsWith("."+name)) candidates.add(type);
        candidates.addAll(available.getOrDefault(name,Set.of()));
        for (var type : candidates) {
            String pkg = type.substring(0,type.lastIndexOf('.'));
            if (pkg.equals(unit.packageName) || pkg.equals("java.lang")) continue;
            TypeElement e;
            try { e = task.getElements().getTypeElement(type); }
            catch (RuntimeException ambiguous) { continue; }
            if (e != null && e.getModifiers().contains(Modifier.PUBLIC)) result.add(type);
            if (result.size()>=8) break;
        }
        return result;
    }

    private static final Pattern KOTLIN_PACKAGE = Pattern.compile("package[\\t ]+([\\p{L}\\p{N}_$.]+)[\\t ]*;?[\\t ]*(?://[^\\n\\r]*)?");
    private static final Pattern KOTLIN_IMPORT = Pattern.compile("(?m)^import[\\t ]+([\\p{L}\\p{N}_$.*]+)(?:[\\t ]+as[\\t ]+([\\p{L}\\p{N}_$]+))?[\\t ]*;?$");
    @SuppressWarnings("unchecked")
    private void kotlinImports() throws Exception {
        var header = Class.forName("ImpulseKotlin").getMethod("header",String.class);
        for (var entry : sources.entrySet()) {
            String source=entry.getValue(), path=entry.getKey();
            if (!path.endsWith(".kt")) continue;
            Unit unit=new Unit(path);
            units.put(path,unit);
            var data=(Map<String,Object>)header.invoke(null,source);
            int start=(int)data.get("package");
            if (start>=0) {
                var pkg=KOTLIN_PACKAGE.matcher(source).region(start,source.length());
                if (pkg.lookingAt()) { unit.packageName=pkg.group(1); unit.packageEnd=pkg.end(); }
            }
            for (var type:(Set<String>)data.get("types"))
                unit.declares.add((unit.packageName.isEmpty()?"":unit.packageName+".")+type);
            var positions=(Set<Integer>)data.get("imports");
            if (positions.isEmpty()) continue;
            unit.firstImport=positions.iterator().next();
            Set<String> used=(Set<String>)data.get("used");
            documented(source,used);
            var imports=KOTLIN_IMPORT.matcher(source);
            int first=-1,last=-1;
            var kept=new TreeSet<String>();
            boolean safe=true;
            int line=1, previous=0, matched=0;
            while (imports.find()) {
                if (!positions.contains(imports.start())) continue;
                ++matched;
                while (previous<imports.start()) if (source.charAt(previous++)=='\n') ++line;
                if (first<0) first=imports.start();
                if (last>=0 && !source.substring(last,imports.start()).isBlank()) safe=false;
                last=imports.end();
                String target=imports.group(1), name=imports.group(2);
                if (name==null) unit.imported.add(target);
                if (name==null) name=target.substring(target.lastIndexOf('.')+1);
                // Operator functions may be called implicitly. Only propose
                // removing unused class imports and literal duplicates.
                boolean unused=!name.isEmpty() && Character.isUpperCase(name.codePointAt(0)) && !used.contains(name);
                boolean duplicate=!unused && !kept.add(imports.group());
                if (unused||duplicate) {
                    int from=imports.start();
                    var remove=fix("Remove "+(unused?"unused":"duplicate")+" import "+name,from,last,"");
                    unit.diagnostics.add(Map.of("path",path,"start",from,"end",last,"line",line,
                            "severity","warning","code",unused?"unused.import":"duplicate.import",
                            "message",(unused?"Unused":"Duplicate")+" import of "+target+".","fixes",List.of(remove)));
                }
            }
            if (first>=0 && safe && matched==positions.size()) {
                String better=String.join(source.contains("\r\n")?"\r\n":"\n",kept);
                if (!source.substring(first,last).equals(better)) unit.optimizations.add(fix("Sort and remove unused imports",first,last,better));
            }
        }
    }
    private void kotlinFixes() throws IOException {
        for (var issue : kotlinProblems) {
            if (!issue.get("code").toString().contains("UNRESOLVED_REFERENCE")) continue;
            String source=sources.get(issue.get("path"));
            int from=(int)issue.get("start"), to=(int)issue.get("end");
            if (from>=to || to>source.length()) continue;
            String name=source.substring(from,to);
            if (!CLASS.matcher(name).matches() || !Character.isUpperCase(name.codePointAt(0))) continue;
            catalog();
            var options=new LinkedHashSet<String>();
            for (var unit:units.values()) for (var declared:unit.declares)
                if (declared.endsWith("."+name) && !declared.startsWith(".")) options.add(declared);
            options.addAll(available.getOrDefault(name,Set.of()));
            var fixes=new ArrayList<Map<String,Object>>();
            for (String type:options) {
                var action=addImport(source,type,true,units.get(issue.get("path")));
                if (action!=null) fixes.add(action);
                if (fixes.size()>=8) break;
            }
            issue.put("fixes",fixes);
        }
    }

    private static int wordStart(String text,int offset) {
        while (offset>0 && Character.isJavaIdentifierPart(text.charAt(offset-1))) --offset;
        return offset;
    }
    private static int wordEnd(String text,int offset) {
        while (offset<text.length() && Character.isJavaIdentifierPart(text.charAt(offset))) ++offset;
        return offset;
    }
    private static String brief(Object type) {
        return shorten(String.valueOf(type).replace("java.lang.",""),256);
    }
    private static int bytes(CharSequence value) { return value.toString().getBytes(StandardCharsets.UTF_8).length; }
    private void query(Request r,Map<String,Object> result) throws Exception {
        if (r.path.endsWith(".kt")) {
            var answer = kotlin(r.action,r.path,r.cursor);
            result.putAll(answer);
            if (answer.get("owner") instanceof String owner && !answer.containsKey("definition"))
                result.put("definition",library(new Target(owner,Objects.toString(answer.get("name"),""),
                        Objects.toString(answer.get("detail"),""),Objects.toString(answer.get("signature"),""),false,"",null)));
            return;
        }
        String text = sources.get(r.path);
        int first = wordStart(text,r.cursor), last=wordEnd(text,r.cursor);
        boolean complete = r.action.equals("complete");
        int dot = first;
        while (dot>0 && Character.isWhitespace(text.charAt(dot-1))) --dot;
        boolean argument = complete && (dot==0 || text.charAt(dot-1)!='.');
        String parsedText = text;
        if (complete && !argument) {
            String suffix = text.substring(last);
            parsedText = text.substring(0,first) + MARKER + (suffix.stripLeading().startsWith("(")?"":"()") + suffix;
        }
        String content = parsedText;
        var current = new SimpleJavaFileObject(file(r.path).toUri(), JavaFileObject.Kind.SOURCE) {
            @Override public CharSequence getCharContent(boolean ignore) { return content; }
        };
        var files = new ArrayList<JavaFileObject>();
        files.add(current);
        // Use emitted classes for unaffected siblings. Once javac identifies
        // a project declaration, add just that source to obtain its exact span.
        var paths = new ArrayList<Path>();
        for (var path : uncompiled) if (!path.equals(r.path) && path.endsWith(".java")) paths.add(file(path));
        manager.getJavaFileObjectsFromPaths(paths).forEach(files::add);
        for (int pass=0;pass<2;++pass) {
            var collector = new DiagnosticCollector<JavaFileObject>();
            var task = (JavacTask)compiler.getTask(null,manager,collector,List.of("-proc:none","-implicit:none","-parameters"),null,files);
            var parsed = task.parse().iterator().next();
            task.analyze();
            var query = new Query(task,parsed,text,first,last,r.cursor,result,complete,argument);
            query.scan(parsed,null);
            if (query.library==null || result.containsKey("definition")) return;
            String owner = query.library.owner;
            var unit = units.values().stream().filter(u->u.declares.contains(owner)).findFirst().orElse(null);
            if (unit == null) {
                result.put("definition",library(query.library));
                return;
            }
            if (pass>0 || unit.path.equals(r.path) || uncompiled.contains(unit.path) || !unit.path.endsWith(".java")) return;
            manager.getJavaFileObjectsFromPaths(List.of(file(unit.path))).forEach(files::add);
        }
    }
    private final class Query extends TreePathScanner<Void,Void> {
        final JavacTask task;
        final Trees trees;
        final Types types;
        final Elements elements;
        final CompilationUnitTree tree;
        final String text;
        final int first,last,cursor;
        final boolean completion,argument;
        final Map<String,Object> result;
        Target library;
        Query(JavacTask task,CompilationUnitTree tree,String text,int first,int last,int cursor,
              Map<String,Object> result,boolean completion,boolean argument) {
            this.task=task;
            this.trees=Trees.instance(task);
            this.types=task.getTypes();
            this.elements=task.getElements();
            this.tree=tree;
            this.text=text;
            this.first=first;
            this.last=last;
            this.cursor=cursor;
            this.result=result;
            this.completion=completion;
            this.argument=argument;
        }
        @Override public Void visitErroneous(ErroneousTree t,Void ignored) {
            for (var item : t.getErrorTrees()) scan(item,ignored);
            return null;
        }
        @Override public Void visitIdentifier(IdentifierTree t,Void ignored) {
            if (!completion) resolve(t,t.getName());
            return null;
        }
        @Override public Void visitMemberReference(MemberReferenceTree t,Void ignored) {
            if (!completion) resolve(t,t.getName());
            return super.visitMemberReference(t,ignored);
        }
        @Override public Void visitMemberSelect(MemberSelectTree t,Void ignored) {
            if (completion && t.getIdentifier().contentEquals(MARKER)) members(t.getExpression());
            if (!completion) resolve(t,t.getIdentifier());
            return super.visitMemberSelect(t,ignored);
        }
        @Override public Void visitMethodInvocation(MethodInvocationTree t,Void ignored) {
            if (argument) hint(t,t.getMethodSelect(),t.getArguments(),false);
            return super.visitMethodInvocation(t,ignored);
        }
        @Override public Void visitNewClass(NewClassTree t,Void ignored) {
            if (argument) hint(t,t.getIdentifier(),t.getArguments(),true);
            return super.visitNewClass(t,ignored);
        }
        private void hint(Tree call,Tree selected,List<? extends ExpressionTree> arguments,boolean constructor) {
            var positions=trees.getSourcePositions();
            int start=(int)positions.getEndPosition(tree,selected);
            int end=(int)positions.getEndPosition(tree,call);
            if (start<0 || cursor<=start || end<cursor || end>text.length()) return;
            if (cursor==end && text.charAt(cursor-1)==')') return;
            TreePath path=getCurrentPath(),select=new TreePath(path,selected);
            TypeMirror selectedType=trees.getTypeMirror(select);
            // javac substitutes inferred method and receiver arguments when
            // it resolves a complete call. Prefer that exact signature.
            if (trees.getElement(path) instanceof ExecutableElement method) {
                ExecutableType actual=selectedType instanceof ExecutableType t?t:null;
                if (actual==null && selectedType instanceof DeclaredType receiver)
                    actual=memberType(receiver,method);
                if (actual==null) actual=(ExecutableType)method.asType();
                signature(method,actual,false);
                return;
            }
            // During input an invocation can be syntactically complete but
            // still lack an argument. Rank accessible overloads against the
            // receiver type and all arguments that have a known type.
            String name;
            TypeMirror receiver;
            Scope scope=trees.getScope(path);
            boolean requireStatic=false;
            if (constructor) {
                receiver=selectedType;
                name="<init>";
            } else if (selected instanceof MemberSelectTree member) {
                TreePath expression=new TreePath(select,member.getExpression());
                receiver=trees.getTypeMirror(expression);
                name=member.getIdentifier().toString();
                requireStatic=trees.getElement(expression) instanceof TypeElement &&
                        !Set.of("this","super").contains(member.getExpression().toString());
            } else if (selected instanceof IdentifierTree id && scope.getEnclosingClass()!=null) {
                name=id.getName().toString();
                receiver=scope.getEnclosingClass().asType();
                requireStatic=scope.getEnclosingMethod()!=null && scope.getEnclosingMethod().getModifiers().contains(Modifier.STATIC);
            } else return;
            if (receiver instanceof TypeVariable variable) receiver=variable.getUpperBound();
            if (!(receiver instanceof DeclaredType type) || !(type.asElement() instanceof TypeElement owner)) return;
            List<TypeMirror> values=new ArrayList<>();
            int needed=0;
            for (var expression : arguments) {
                values.add(trees.getTypeMirror(new TreePath(path,expression)));
                if (positions.getStartPosition(tree,expression)<cursor) ++needed;
            }
            if (text.substring(start,cursor).stripTrailing().endsWith(",")) ++needed;
            int best=Integer.MIN_VALUE;
            for (var element : constructor?owner.getEnclosedElements():elements.getAllMembers(owner)) {
                if (!(element instanceof ExecutableElement method) || !method.getSimpleName().contentEquals(name)
                        || (requireStatic && !method.getModifiers().contains(Modifier.STATIC))
                        || !trees.isAccessible(scope,method,type)) continue;
                var actual=memberType(type,method);
                if (actual==null) continue;
                var params=actual.getParameterTypes();
                int arity=params.size();
                if (arity<Math.max(needed,values.size()) && !method.isVarArgs()) continue;
                int score=-Math.abs(arity-Math.max(1,needed));
                for (int i=0;i<values.size();++i) {
                    var value=values.get(i);
                    if (value==null || value.getKind()==TypeKind.ERROR) continue;
                    TypeMirror parameter=params.get(Math.min(i,arity-1));
                    if (i>=arity-1 && method.isVarArgs() && parameter instanceof ArrayType array)
                        parameter=array.getComponentType();
                    score+=types.isSameType(value,parameter)?8:types.isAssignable(value,parameter)?4:-32;
                }
                if (score>best) {
                    signature(method,actual,true);
                    best=score;
                }
            }
        }
        private ExecutableType memberType(DeclaredType receiver, ExecutableElement method) {
            try {
                var actual=types.asMemberOf(receiver,method);
                return actual instanceof ExecutableType executable ? executable : null;
            } catch (IllegalArgumentException unavailable) { return null; }
        }
        private void signature(ExecutableElement method,ExecutableType actual,boolean suggested) {
            if (actual.getParameterTypes().size()!=method.getParameters().size()) return;
            var parameters=new ArrayList<Map<String,String>>();
            for (int i=0;i<method.getParameters().size();++i) {
                String name=method.getParameters().get(i).getSimpleName().toString();
                String type=brief(actual.getParameterTypes().get(i));
                if (method.isVarArgs() && i==method.getParameters().size()-1) type=type.replaceFirst("\\[\\]$","...");
                parameters.add(Map.of("name",name,"type",type));
            }
            boolean constructor=method.getKind()==ElementKind.CONSTRUCTOR;
            var owner=method.getEnclosingElement();
            String name=(constructor?owner:method).getSimpleName().toString();
            String returns=constructor?brief(owner.asType()):brief(actual.getReturnType());
            String documentation=owner+(suggested?" · javac · candidate overload":" · javac");
            result.put("signature",Map.of("name",name,"parameters",parameters,"type",returns,"documentation",documentation));
        }
        private void resolve(Tree selected,Name name) {
            var positions = trees.getSourcePositions();
            int end = (int)positions.getEndPosition(tree,selected);
            if (end!=last || end-name.length()!=first) return;
            var element = trees.getElement(getCurrentPath());
            var owner = topLevel(element);
            if (element==null || owner==null || element.asType().getKind()==TypeKind.ERROR) return;
            var path = trees.getPath(element);
            if (path!=null) {
                var source = path.getCompilationUnit();
                String relative = relative(source.getSourceFile());
                String content = sources.get(relative);
                int from = (int)positions.getStartPosition(source,path.getLeaf());
                int to = (int)positions.getEndPosition(source,path.getLeaf());
                if (content!=null && from>=0 && to>=from && to<=content.length()) {
                    String word=name.toString();
                    int at = content.indexOf(word,from);
                    if (path.getLeaf() instanceof MethodTree) {
                        Matcher m = Pattern.compile("\\b"+Pattern.quote(word)+"\\s*\\(").matcher(content).region(from,to);
                        if (m.find()) at=m.start();
                    }
                    if (at<from || at>=to) at=from;
                    result.put("definition",Map.of("path",relative,"start",at,"end",at+word.length(),
                            "line",source.getLineMap().getLineNumber(at),"detail",element.toString()));
                    return;
                }
            }
            String detail = element instanceof ExecutableElement method ? brief(method.getReturnType())+" "+method : element.toString();
            StringBuilder signature = new StringBuilder("/* Compiler API · implementation source unavailable */\n");
            signature.append(owner.getKind().name().toLowerCase(Locale.ROOT)).append(" ").append(owner.getQualifiedName()).append(" {\n");
            for (var member : owner.getEnclosedElements()) {
                if (!member.getModifiers().contains(Modifier.PUBLIC) && !member.equals(element)) continue;
                signature.append("    ");
                if (member instanceof ExecutableElement method) signature.append(brief(method.getReturnType())).append(" ");
                else signature.append(brief(member.asType())).append(" ");
                signature.append(member).append(";\n");
                if (signature.length()>64_000) break;
            }
            signature.append("}\n");
            var declaring=parentType(element);
            library = new Target(owner.getQualifiedName().toString(),name.toString(),detail,signature.toString(),
                    element instanceof TypeElement,declaring==null?"":declaring.getSimpleName().toString(),
                    element instanceof ExecutableElement method ? method.getParameters().stream()
                            .map(p->simpleType(p.asType().toString())).toList() : null);
        }
        private void members(ExpressionTree receiver) {
            TreePath ref = new TreePath(getCurrentPath(),receiver);
            TypeMirror mirror = trees.getTypeMirror(ref);
            if (mirror == null || mirror.getKind()==TypeKind.ERROR) return;
            boolean classReference = trees.getElement(ref) instanceof TypeElement &&
                    !Set.of("this","super").contains(receiver.toString());
            String prefix = text.substring(first,cursor).toLowerCase(Locale.ROOT);
            var items = new ArrayList<Map<String,Object>>();
            result.put("receiver",brief(mirror));
            result.put("items",items);
            if (mirror.getKind()==TypeKind.ARRAY && "length".startsWith(prefix))
                items.add(Map.of("label","length","detail","int length","kind","field","insert","length","priority",0));
            if (mirror.getKind()==TypeKind.TYPEVAR) mirror=((TypeVariable)mirror).getUpperBound();
            if (!(mirror instanceof DeclaredType declared) || !(declared.asElement() instanceof TypeElement type)) return;
            var scope = trees.getScope(ref);
            boolean alreadyCalled = text.substring(last).stripLeading().startsWith("(");
            for (var element : elements.getAllMembers(type)) {
                String name = element.getSimpleName().toString();
                if (!name.toLowerCase(Locale.ROOT).startsWith(prefix) || name.startsWith("<")) continue;
                boolean isStatic = element.getModifiers().contains(Modifier.STATIC);
                if (isStatic!=classReference && !(classReference && element instanceof TypeElement)) continue;
                if (element.getKind()!=ElementKind.METHOD && !element.getKind().isField() && !(element instanceof TypeElement)) continue;
                if (!trees.isAccessible(scope,element,declared)) continue;
                TypeMirror actual;
                try { actual = types.asMemberOf(declared,element); }
                catch (IllegalArgumentException e) { actual=element.asType(); }
                StringBuilder insert = new StringBuilder(name);
                String detail = brief(actual)+" "+name,kind="field";
                var fields = new ArrayList<Map<String,Integer>>();
                if (element instanceof ExecutableElement method && actual instanceof ExecutableType executable) {
                    kind="method";
                    var params = new StringJoiner(", ");
                    if (!alreadyCalled) insert.append('(');
                    for (int i=0;i<method.getParameters().size();++i) {
                        String argument=method.getParameters().get(i).getSimpleName().toString();
                        String data=brief(executable.getParameterTypes().get(i));
                        if (method.isVarArgs() && i==method.getParameters().size()-1) data=data.replaceFirst("\\[\\]$","...");
                        params.add(data+" "+argument);
                        if (alreadyCalled) continue;
                        if (i>0) insert.append(", ");
                        int a=bytes(insert);
                        insert.append(argument);
                        fields.add(Map.of("start",a,"end",bytes(insert)));
                    }
                    if (!alreadyCalled) insert.append(')');
                    detail=brief(executable.getReturnType())+" "+name+"("+params+")";
                } else if (element instanceof TypeElement) kind="type";
                String owner=Objects.toString(parentType(element.getEnclosingElement()),"");
                items.add(Map.of("label",name,"detail",shorten(detail,512),"documentation",owner+" · javac",
                        "insert",insert.toString(),"priority",element.getEnclosingElement().equals(type)?0:1,
                        "kind",kind,"fields",fields));
                if (items.size()>=180) break;
            }
            items.sort(Comparator.<Map<String,Object>,Integer>comparing(e->(Integer)e.get("priority"))
                    .thenComparing(e->e.get("label").toString()).thenComparing(e->e.get("detail").toString()));
        }
    }

    private static String simpleType(String type) {
        StringBuilder result=new StringBuilder();
        int level=0;
        for (int i=0;i<type.length();++i) {
            char next=type.charAt(i);
            if (next=='<') ++level;
            else if (next=='>') --level;
            else if (level==0 && !Character.isWhitespace(next)) result.append(next);
        }
        String plain=result.toString().replace("...","[]");
        return plain.substring(plain.lastIndexOf('.')+1);
    }

    // Parse only. A dependency source archive may use flags, preview syntax or
    // dependencies unavailable here. Do not typecheck or run its processors.
    private int overload(String source,Target target) {
        if (target.parameterTypes==null || manager==null) return -1;
        var f=new SimpleJavaFileObject(java.net.URI.create("string:///Library.java"),JavaFileObject.Kind.SOURCE) {
            @Override public CharSequence getCharContent(boolean ignore) { return source; }
        };
        try {
            var diagnostics=new DiagnosticCollector<JavaFileObject>();
            var parser=(JavacTask)compiler.getTask(null,manager,diagnostics,List.of("-proc:none"),null,List.of(f));
            var parsed=parser.parse().iterator().next();
            var positions=Trees.instance(parser).getSourcePositions();
            var search=new TreePathScanner<Void,Void>() {
                int at=-1, score=-1;
                @Override public Void visitMethod(MethodTree tree, Void ignored) {
                    if (!tree.getName().contentEquals(target.name)
                            || tree.getParameters().size()!=target.parameterTypes.size()) return null;
                    int rank=0;
                    if (getCurrentPath().getParentPath().getLeaf() instanceof ClassTree owner
                            && owner.getSimpleName().contentEquals(target.declaringClass)) rank+=1000;
                    for (int i=0;i<tree.getParameters().size();++i) {
                        String type=simpleType(tree.getParameters().get(i).getType().toString());
                        if (type.equals(target.parameterTypes.get(i))) ++rank;
                        else return null;
                    }
                    if (rank<=score) return null;
                    int start=(int)positions.getStartPosition(parsed,tree);
                    int end=(int)positions.getEndPosition(parsed,tree);
                    if (start<0 || end<start || end>source.length()) return null;
                    var m=Pattern.compile("\\b"+Pattern.quote(target.name)+"\\s*\\(").matcher(source).region(start,end);
                    if (m.find()) { at=m.start(); score=rank; }
                    return null;
                }
            };
            search.scan(parsed,null);
            return search.at;
        } catch (IOException | RuntimeException unavailable) {
            return -1;
        }
    }
    private static Path attachedSources(Path jar) {
        String sources=jar.getFileName().toString().replaceFirst("\\.jar$","-sources.jar");
        Path beside=jar.resolveSibling(sources);
        if (Files.isRegularFile(beside,LinkOption.NOFOLLOW_LINKS)) return beside;
        // Gradle stores each artifact of a version in its own digest folder.
        var group=jar.getParent();
        if (group!=null && group.getParent()!=null && group.getFileName()!=null
                && group.getFileName().toString().matches("[0-9a-f]{40,64}")) {
            try (var entries=Files.list(group.getParent())) {
                return entries.limit(128).filter(p->p.getFileName().toString().matches("[0-9a-f]{40,64}")
                        && Files.isDirectory(p,LinkOption.NOFOLLOW_LINKS)).map(p->p.resolve(sources))
                        .filter(p->Files.isRegularFile(p,LinkOption.NOFOLLOW_LINKS)).findFirst().orElse(null);
            } catch (IOException ignored) {}
        }
        return null;
    }
    private Map<String,Object> library(Target target) throws IOException {
        String owner=target.owner;
        Path archive = null;
        boolean jdk = owner.startsWith("java.") || owner.startsWith("javax.") || owner.startsWith("jdk.");
        if (jdk) archive=Path.of(System.getProperty("java.home"),"lib","src.zip");
        else {
            catalog();
            Path jar = archives.get(owner);
            if (jar!=null) archive=attachedSources(jar);
        }
        String source=null;
        String entryName=owner.replace('.','/')+".java";
        if (archive!=null && Files.isRegularFile(archive) && (jdk || !Files.isSymbolicLink(archive))) {
            try (ZipFile zip = new ZipFile(archive.toFile())) {
                ZipEntry entry = zip.getEntry(entryName);
                if (entry==null && !jdk) entry=zip.getEntry(owner.replace('.','/')+".kt");
                if (entry==null && jdk) entry=zip.stream().filter(e->e.getName().endsWith("/"+entryName)).findFirst().orElse(null);
                if (entry!=null && entry.getSize()>=0 && entry.getSize()<=MAX_SOURCE) {
                    try (var in=zip.getInputStream(entry)) {
                        byte[] data=in.readNBytes(MAX_SOURCE+1);
                        if (data.length<=MAX_SOURCE) source=new String(data,StandardCharsets.UTF_8);
                    }
                }
            } catch (IOException ignored) { /* display compiler signatures instead */ }
        }
        boolean api=source==null;
        if (api) source=target.signature;
        int at = source.indexOf(target.name);
        String escaped=Pattern.quote(target.name);
        var pattern=Pattern.compile(target.type ? "\\b(?:class|interface|enum|record)\\s+("+escaped+")\\b"
                : "(?m)^\\s*(?:public|protected|private|static|final|fun|default|abstract|native)\\s+[^;{}\\n]*?\\b("+escaped+")\\s*\\(");
        Matcher m=pattern.matcher(source);
        if (m.find()) at=m.start(1);
        if (!api) {
            int selected=overload(source,target);
            if (selected>=0) at=selected;
        } else {
            int detail=source.indexOf(target.detail);
            if (detail>=0 && target.detail.contains(target.name)) at=detail+target.detail.indexOf(target.name);
        }
        at=Math.max(0,at);
        long line=source.substring(0,at).chars().filter(c->c=='\n').count()+1;
        return Map.of("owner",owner,"detail",target.detail,"source",source,"start",at,"line",line,
                "end",at+target.name.length(),"api",api);
    }
}
