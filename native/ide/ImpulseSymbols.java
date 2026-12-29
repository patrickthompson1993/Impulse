// SPDX-License-Identifier: Apache-2.0
// A source-file-mode JDK helper. Only the editor's verified snapshots are
// compilation units. It never invokes annotation processors or emits classes.
import com.sun.source.tree.*;
import com.sun.source.util.*;
import javax.lang.model.element.*;
import javax.tools.*;
import java.io.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;

public final class ImpulseSymbols {
    private static final class Source extends SimpleJavaFileObject {
        final int index;
        final String text;
        Source(int index, String path, String text) throws Exception {
            super(new URI("mem", null, "/" + path, null), Kind.SOURCE);
            this.index = index;
            this.text = text.replace("\r\n", "\n").replace('\r', '\n');
        }
        @Override public CharSequence getCharContent(boolean ignoreEncodingErrors) { return text; }
    }

    private record Site(int file, int offset) implements Comparable<Site> {
        public int compareTo(Site other) {
            return file == other.file ? Integer.compare(offset, other.offset) : Integer.compare(file, other.file);
        }
        String json() { return "[" + file + "," + offset + "]"; }
    }
    private static final class Method {
        final String name;
        final Set<Site> uses = new TreeSet<>();
        Site declaration;
        boolean eligible;
        boolean complete = true;
        Method(Element element) { name = element.getSimpleName().toString(); }
    }

    private final Map<Element,Method> methods = new LinkedHashMap<>();
    private final Set<String> imported = new HashSet<>();
    private final Map<URI,Source> sources = new HashMap<>();
    private int count;
    private Trees trees;
    private SourcePositions positions;

    // Locate the first identifier after the return type, accounting for
    // comments between the type and the name. Never guess a missing offset.
    private static int nameAfter(String text, long from, String name) {
        if (from < 0 || from >= text.length()) return -1;
        int i = (int)from;
        while (i < text.length()) {
            if (Character.isWhitespace(text.charAt(i))) { ++i; continue; }
            if (text.startsWith("/*", i)) {
                int end = text.indexOf("*/", i + 2);
                if (end < 0) return -1;
                i = end + 2;
            } else if (text.startsWith("//", i)) {
                int end = text.indexOf('\n', i + 2);
                if (end < 0) return -1;
                i = end + 1;
            } else break;
        }
        return text.startsWith(name, i) ? i : -1;
    }
    private void scan(CompilationUnitTree unit) {
        Source src = sources.get(unit.getSourceFile().toUri());
        if (src == null) throw new IllegalArgumentException("Unexpected Java compilation unit.");
        for (ImportTree imp : unit.getImports()) {
            if (imp.isStatic() && imp.getQualifiedIdentifier() instanceof MemberSelectTree member)
                imported.add(member.getIdentifier().toString());
        }
        new TreePathScanner<Void, Void>() {
            private void record(Tree tree, Tree returnType) {
                Element e = trees.getElement(getCurrentPath());
                if (e == null || e.getKind() != ElementKind.METHOD) return;
                Method m = methods.computeIfAbsent(e, Method::new);
                if (++count > 200000) throw new IllegalStateException("Open a smaller Java source root.");
                boolean declaration = returnType != null;
                long offset = declaration ? nameAfter(src.text, positions.getEndPosition(unit, returnType), m.name)
                                          : positions.getEndPosition(unit, tree) - m.name.length();
                if (offset < 0 || offset >= src.text.length() || !src.text.startsWith(m.name, (int)offset)) {
                    m.complete = false;
                    return;
                }
                Site site = new Site(src.index, (int)offset);
                if (declaration) {
                    m.declaration = site;
                    Set<Modifier> mods = e.getModifiers();
                    m.eligible = (mods.contains(Modifier.PRIVATE) || mods.contains(Modifier.STATIC))
                            && !mods.contains(Modifier.NATIVE) && !m.name.equals("main")
                            && e.getAnnotationMirrors().isEmpty();
                } else m.uses.add(site);
            }
            @Override public Void visitMethod(MethodTree t, Void p) {
                if (t.getReturnType() != null) record(t, t.getReturnType());
                return super.visitMethod(t, p);
            }
            @Override public Void visitMemberSelect(MemberSelectTree t, Void p) {
                record(t, null);
                return super.visitMemberSelect(t, p);
            }
            @Override public Void visitMemberReference(MemberReferenceTree t, Void p) {
                record(t, null);
                return super.visitMemberReference(t, p);
            }
            @Override public Void visitIdentifier(IdentifierTree t, Void p) {
                record(t, null);
                return super.visitIdentifier(t, p);
            }
        }.scan(unit, null);
    }
    private static String decode(String encoded) {
        return new String(Base64.getDecoder().decode(encoded), StandardCharsets.UTF_8);
    }
    private void index(Path input, Path output) throws Exception {
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        if (compiler == null) throw new IllegalStateException("Select a full JDK to index Java.");
        List<Source> units = new ArrayList<>();
        String cp;
        try (BufferedReader lines = Files.newBufferedReader(input)) {
            cp = decode(lines.readLine());
            for (String line; (line = lines.readLine()) != null;) {
                int tab = line.indexOf('\t');
                Source src = new Source(units.size(), decode(line.substring(0, tab)), decode(line.substring(tab + 1)));
                units.add(src);
                sources.put(src.toUri(), src);
            }
        }
        DiagnosticCollector<JavaFileObject> diagnostics = new DiagnosticCollector<>();
        try (StandardJavaFileManager files = compiler.getStandardFileManager(diagnostics, Locale.ROOT, StandardCharsets.UTF_8)) {
            files.setLocationFromPaths(StandardLocation.SOURCE_PATH, List.of());
            var options = List.of("-proc:none", "-implicit:none", "-encoding", "UTF-8", "-classpath", cp);
            JavacTask task = (JavacTask)compiler.getTask(null, files, diagnostics, options, null, units);
            trees = Trees.instance(task);
            positions = trees.getSourcePositions();
            var parsed = task.parse();
            task.analyze();
            int errors = 0;
            for (var d : diagnostics.getDiagnostics()) {
                if (d.getKind() != Diagnostic.Kind.ERROR) continue;
                if (++errors <= 24) {
                    String file = d.getSource() == null ? "Java" : d.getSource().getName().substring(1);
                    System.err.println(file + ":" + d.getLineNumber() + ": error: " + d.getMessage(Locale.ROOT));
                }
            }
            if (errors > 0) {
                System.err.println("Java analysis incomplete. Fix errors or check the source sets and classpath.");
                System.exit(1);
            }
            for (var unit : parsed) scan(unit);
        }
        // Numeric tuples only. The editor joins these onto its own tokens by
        // file index and UTF-16 position. First site is always the declaration.
        StringJoiner rows = new StringJoiner(",", "[", "]");
        for (var m : methods.values()) {
            if (m.declaration == null || !m.complete) continue;
            boolean eligible = m.eligible && !imported.contains(m.name);
            StringJoiner sites = new StringJoiner(",", "[" + (eligible ? 1 : 0) + ",", "]");
            sites.add(m.declaration.json());
            for (Site s : m.uses) sites.add(s.json());
            rows.add(sites.toString());
        }
        Files.writeString(output, rows.toString());
    }
    public static void main(String[] args) throws Exception {
        new ImpulseSymbols().index(Path.of(args[0]), Path.of(args[1]));
    }
}
