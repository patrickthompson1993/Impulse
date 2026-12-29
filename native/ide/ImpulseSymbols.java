// SPDX-License-Identifier: Apache-2.0
// A source-file-mode JDK helper. Only the editor's verified snapshots are
// compilation units. It never invokes annotation processors or emits classes.
import com.sun.source.tree.*;
import com.sun.source.util.*;
import javax.lang.model.element.*;
import javax.lang.model.type.*;
import javax.lang.model.util.Elements;
import javax.lang.model.util.Types;
import javax.tools.*;
import java.io.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;

public final class ImpulseSymbols {
    // Extract Method requests types for one exact source range only. Never
    // ship a project-wide expression tree or any expression text to the UI.
    private int selectedFile = -1, selectionStart, selectionEnd, resultType;
    private final Map<Integer,Integer> references = new TreeMap<>();
    private static int extractType(TypeMirror type) {
        if (type == null) return 0;
        return switch (type.getKind()) {
            case INT -> 1; case LONG -> 2; case FLOAT -> 3; case DOUBLE -> 4;
            case BOOLEAN -> 5;
            case DECLARED -> ((DeclaredType)type).asElement() instanceof TypeElement t &&
                    t.getQualifiedName().contentEquals("java.lang.String") ? 6 : 0;
            case BYTE -> 7; case SHORT -> 8; case CHAR -> 9;
            default -> 0;
        };
    }
    private String selectedTypes() {
        if (selectedFile < 0 || resultType <= 0 || references.size() > 512) return "";
        var rows = new StringJoiner(",", ",\"selection\":[", "]");
        rows.add(List.of(selectedFile, selectionStart, selectionEnd, resultType).toString());
        references.forEach((offset, type) -> rows.add(List.of(offset, type).toString()));
        return rows.toString();
    }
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
        String json(boolean shared) { return "[" + file + "," + offset + (shared ? ",1]" : "]"); }
    }
    private static final class Symbol {
        final String name;
        final boolean variable;
        final boolean type;
        final Set<Site> uses = new TreeSet<>();
        final Set<Site> sharedImports = new TreeSet<>();
        Site declaration;
        boolean eligible;
        boolean complete = true;
        int begin = -1, end = -1, attributes;
        int open = -1, close = -1;
        boolean editable = true;
        final List<Parameter> parameters = new ArrayList<>();
        final List<String> calls = new ArrayList<>();
        Symbol(Element element) {
            name = element.getSimpleName().toString();
            type = element instanceof TypeElement;
            variable = !type && element.getKind() != ElementKind.METHOD;
        }
    }
    private record Parameter(int start, int end, Symbol value) {}

    private final Map<Element,Symbol> symbols = new LinkedHashMap<>();
    private final Set<String> unresolvedImports = new HashSet<>();
    private final Map<URI,Source> sources = new HashMap<>();
    private int count;
    private Trees trees;
    private Elements elements;
    private Types types;
    private SourcePositions positions;
    private final StringJoiner foreign = new StringJoiner(",", "[", "]");

    // Kotlin is compiled before javac sees the Java units. A Kotlin member
    // therefore has no javac source position. Match the JVM binary owner,
    // method name and erased parameter descriptor emitted by the K2 mapper.
    // No class loading, annotation processing or reflection is involved.
    private String descriptor(TypeMirror raw) {
        TypeMirror type = types.erasure(raw);
        return switch (type.getKind()) {
            case BOOLEAN -> "Z"; case BYTE -> "B"; case CHAR -> "C"; case SHORT -> "S";
            case INT -> "I"; case LONG -> "J"; case FLOAT -> "F"; case DOUBLE -> "D";
            case ARRAY -> "[" + descriptor(((ArrayType)type).getComponentType());
            case DECLARED -> "L" + elements.getBinaryName((TypeElement)types.asElement(type))
                    .toString().replace('.', '/') + ";";
            default -> throw new IllegalArgumentException("Could not resolve a JVM parameter type.");
        };
    }
    private void linkKotlin() {
        for (var entry : symbols.entrySet()) {
            var m = entry.getValue();
            if (m.declaration != null || !(entry.getKey() instanceof ExecutableElement method) ||
                    !(method.getEnclosingElement() instanceof TypeElement owner) ||
                    owner.getAnnotationMirrors().stream().noneMatch(a -> a.getAnnotationType().toString().equals("kotlin.Metadata")))
                continue;
            var desc = new StringBuilder(elements.getBinaryName(owner)).append('#').append(m.name).append('(');
            for (var param : method.getParameters()) desc.append(descriptor(param.asType()));
            String key = Base64.getEncoder().encodeToString(desc.append(')').toString().getBytes(StandardCharsets.UTF_8));
            StringJoiner uses = new StringJoiner(",", "[", "]");
            for (Site s : m.uses) uses.add(s.json(false));
            for (Site s : m.sharedImports)
                if (m.uses.stream().anyMatch(use -> use.file() == s.file())) uses.add(s.json(true));
            String calls = m.editable ? "[" + String.join(",", m.calls) + "]" : "null";
            foreign.add("[\"" + key + "\"," + (m.complete && !unresolvedImports.contains(m.name) ? 1 : 0)
                    + "," + uses + "," + calls + "]");
        }
    }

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
        int end = i + name.length();
        return text.startsWith(name, i) && (!Character.isJavaIdentifierPart(name.charAt(0)) ||
                end == text.length() || !Character.isJavaIdentifierPart(text.charAt(end))) ? i : -1;
    }
    private boolean eligible(Element e) {
        if (!e.getAnnotationMirrors().isEmpty()) return false;
        var mods = e.getModifiers();
        if (e instanceof TypeElement type)
            return type.getNestingKind() == NestingKind.TOP_LEVEL &&
                    (e.getKind() == ElementKind.CLASS || e.getKind() == ElementKind.INTERFACE);
        if (e.getKind() == ElementKind.FIELD)
            return mods.contains(Modifier.PRIVATE) && e.getEnclosingElement().getKind() == ElementKind.CLASS;
        if (!(e instanceof ExecutableElement method)) return true; // Local or parameter.
        if (!(e.getEnclosingElement() instanceof TypeElement owner) || mods.contains(Modifier.NATIVE) ||
                mods.contains(Modifier.ABSTRACT) || method.getSimpleName().contentEquals("main")) return false;
        if (mods.contains(Modifier.PRIVATE)) return true;
        if (owner.getKind() != ElementKind.CLASS || (!mods.contains(Modifier.STATIC) &&
                !mods.contains(Modifier.FINAL) && !owner.getModifiers().contains(Modifier.FINAL))) return false;
        // A final class can still implement an interface, and a final method
        // can still override an inherited declaration without @Override.
        for (var parent : types.directSupertypes(owner.asType())) {
            if (!(types.asElement(parent) instanceof TypeElement type)) continue;
            for (var member : elements.getAllMembers(type)) {
                if (member instanceof ExecutableElement inherited &&
                        inherited.getSimpleName().contentEquals(method.getSimpleName()) &&
                        (elements.overrides(method, inherited, owner) || elements.hides(method, inherited))) return false;
            }
        }
        return true;
    }
    private void staticImport(CompilationUnitTree unit, Source src, MemberSelectTree member) {
        String name = member.getIdentifier().toString();
        if (name.equals("*")) return;
        Element owner = trees.getElement(TreePath.getPath(unit, member.getExpression()));
        long offset = positions.getEndPosition(unit, member) - name.length();
        if (!(owner instanceof TypeElement type) || offset < 0 || offset >= src.text.length() ||
                !src.text.startsWith(name, (int)offset)) {
            unresolvedImports.add(name);
            return;
        }
        var targets = elements.getAllMembers(type).stream().filter(e ->
                e.getSimpleName().contentEquals(name) && e.getModifiers().contains(Modifier.STATIC)).toList();
        if (targets.isEmpty()) unresolvedImports.add(name);
        Site site = new Site(src.index, (int)offset);
        for (var e : targets) {
            if (e.getKind() != ElementKind.METHOD) continue;
            Symbol m = symbols.computeIfAbsent(e, Symbol::new);
            if (targets.size() == 1) m.uses.add(site);
            else m.sharedImports.add(site);
        }
    }
    // Only reorder or drop expressions whose evaluation and conversion
    // have no observable effects. A boxed Integer can throw on unboxing,
    // and reading a field may initialize its owner or observe another thread.
    private boolean harmless(TreePath path, ExpressionTree arg, VariableElement formal) {
        if (arg instanceof LiteralTree literal && (literal.getValue() == null || literal.getValue() instanceof String))
            return !formal.asType().getKind().isPrimitive();
        if (!formal.asType().getKind().isPrimitive()) return false;
        if (arg instanceof LiteralTree) return true;
        if (arg instanceof UnaryTree unary)
            return (arg.getKind() == Tree.Kind.UNARY_MINUS || arg.getKind() == Tree.Kind.UNARY_PLUS) &&
                    unary.getExpression() instanceof LiteralTree;
        if (!(arg instanceof IdentifierTree)) return false;
        var value = trees.getElement(new TreePath(path, arg));
        return value != null && (value.getKind() == ElementKind.LOCAL_VARIABLE || value.getKind() == ElementKind.PARAMETER)
                && value.asType().getKind().isPrimitive();
    }
    private boolean parameters(CompilationUnitTree unit, Source src, TreePath path, Symbol m, MethodTree method) {
        if (!method.getTypeParameters().isEmpty() || method.getReceiverParameter() != null ||
                method.getParameters().size() > 128) return false;
        m.open = nameAfter(src.text, m.declaration.offset + m.name.length(), "(");
        if (m.open < 0) return false;
        int previous = m.open + 1;
        for (var p : method.getParameters()) {
            Element e = trees.getElement(new TreePath(path, p));
            int start = (int)positions.getStartPosition(unit, p), end = (int)positions.getEndPosition(unit, p);
            if (e == null || !e.getAnnotationMirrors().isEmpty() || start < previous || end <= start) return false;
            m.parameters.add(new Parameter(start, end, symbols.computeIfAbsent(e, Symbol::new)));
            previous = end;
        }
        m.close = nameAfter(src.text, previous, ")");
        return m.close >= 0;
    }
    private boolean invocation(CompilationUnitTree unit, Source src, TreePath path, Symbol m, Site site,
                               ExecutableElement method) {
        TreePath parent = path.getParentPath();
        if (!(parent.getLeaf() instanceof MethodInvocationTree call) || call.getMethodSelect() != path.getLeaf() ||
                call.getArguments().size() != method.getParameters().size() || call.getArguments().size() > 128) return false;
        int open = nameAfter(src.text, site.offset + m.name.length(), "(");
        int close = (int)positions.getEndPosition(unit, call) - 1;
        if (open < 0 || close <= open || close >= src.text.length() || src.text.charAt(close) != ')') return false;
        var item = new StringBuilder("[").append(src.index).append(',').append(site.offset).append(',')
                .append(open).append(',').append(close);
        int index = 0;
        for (var arg : call.getArguments()) {
            int start = (int)positions.getStartPosition(unit, arg), end = (int)positions.getEndPosition(unit, arg);
            if (start <= open || end <= start || end > close) return false;
            boolean safe = harmless(parent, arg, method.getParameters().get(index));
            item.append(",[").append(start).append(',').append(end).append(',').append(index++)
                    .append(safe ? ",1,0]" : ",0,0]");
        }
        m.calls.add(item.append(']').toString());
        return true;
    }
    private static String signature(Symbol m) {
        if (!m.editable || m.open < 0 || m.close <= m.open) return null;
        var result = new StringJoiner(",", "[", "]");
        result.add(m.declaration.json(false));
        var params = new StringBuilder("[").append(m.open).append(',').append(m.close);
        for (var p : m.parameters) {
            var symbol = p.value;
            if (!symbol.complete || symbol.declaration == null || symbol.declaration.file != m.declaration.file)
                return null;
            params.append(",[").append(p.start).append(',').append(p.end).append(',')
                    .append(symbol.declaration.offset).append(symbol.uses.isEmpty() ? ",0]" : ",1]");
        }
        result.add(params.append(']').toString());
        m.calls.forEach(result::add);
        return result.toString();
    }
    private void scan(CompilationUnitTree unit) {
        Source src = sources.get(unit.getSourceFile().toUri());
        if (src == null) throw new IllegalArgumentException("Unexpected Java compilation unit.");
        for (ImportTree imp : unit.getImports()) {
            if (imp.isStatic() && imp.getQualifiedIdentifier() instanceof MemberSelectTree member)
                staticImport(unit, src, member);
        }
        new TreePathScanner<Void, Void>() {
            private boolean inImport;
            @Override public Void scan(Tree tree, Void unused) {
                if (src.index == selectedFile && tree instanceof ExpressionTree) {
                    var positions = trees.getSourcePositions();
                    long start = positions.getStartPosition(unit, tree), end = positions.getEndPosition(unit, tree);
                    if (start == selectionStart && end == selectionEnd)
                        resultType = extractType(trees.getTypeMirror(new TreePath(getCurrentPath(), tree)));
                    if (start >= selectionStart && end <= selectionEnd && end > start && tree instanceof IdentifierTree &&
                            trees.getElement(new TreePath(getCurrentPath(), tree)) instanceof VariableElement variable &&
                            (variable.getKind() == ElementKind.PARAMETER || variable.getKind() == ElementKind.LOCAL_VARIABLE))
                        references.put((int)start, extractType(variable.asType()));
                }
                return super.scan(tree, unused);
            }
            // Moving a static method can change which class initializes, or
            // which class monitor is acquired. Restrict both owners to types
            // without executable class initializers or custom inheritance.
            private boolean movable(Tree tree, Set<Modifier> mods) {
                if (tree instanceof MethodTree)
                    return mods.contains(Modifier.STATIC) && !mods.contains(Modifier.SYNCHRONIZED);
                if (!(tree instanceof ClassTree type) || type.getKind() != Tree.Kind.CLASS ||
                        type.getExtendsClause() != null || !type.getImplementsClause().isEmpty()) return false;
                for (Tree member : type.getMembers()) {
                    if (member instanceof BlockTree init && init.isStatic()) return false;
                    if (member instanceof VariableTree var && var.getModifiers().getFlags().contains(Modifier.STATIC) &&
                            var.getInitializer() != null && !(var.getModifiers().getFlags().contains(Modifier.FINAL) &&
                            var.getInitializer() instanceof LiteralTree && (var.getType() instanceof PrimitiveTypeTree ||
                            var.getType().toString().equals("String")))) return false;
                }
                return true;
            }
            private void header(Tree tree, Element element, Symbol m) {
                long start = positions.getStartPosition(unit, tree), end = positions.getEndPosition(unit, tree);
                if (start < 0 || end <= start || end > src.text.length()) return;
                m.begin = (int)start;
                m.end = (int)end;
                var mods = element.getModifiers();
                m.attributes = (mods.contains(Modifier.STATIC) ? 1 : 0)
                        | (mods.contains(Modifier.PRIVATE) ? 2 : 0)
                        | (mods.contains(Modifier.PUBLIC) ? 4 : 0)
                        | (movable(tree, mods) ? 16 : 0);
            }
            // javac models a constructor as <init>. Record its source token
            // against the class, excluding synthetic default constructors.
            private void typeName(Tree tree, ModifiersTree modifiers, TypeElement owner, boolean constructor) {
                if (positions.getEndPosition(unit, tree) < 0 || owner.getNestingKind() != NestingKind.TOP_LEVEL ||
                        (owner.getKind() != ElementKind.CLASS && owner.getKind() != ElementKind.INTERFACE)) return;
                Symbol m = symbols.computeIfAbsent(owner, Symbol::new);
                long from = positions.getEndPosition(unit, modifiers);
                if (from < 0) from = positions.getStartPosition(unit, tree);
                if (!constructor) {
                    String kind = owner.getKind() == ElementKind.CLASS ? "class" : "interface";
                    int keyword = nameAfter(src.text, from, kind);
                    if (keyword < 0) { m.complete = false; return; }
                    from = keyword + kind.length();
                }
                int offset = nameAfter(src.text, from, m.name);
                if (offset < 0) { m.complete = false; return; }
                var site = new Site(src.index, offset);
                if (constructor) m.uses.add(site);
                else {
                    m.declaration = site;
                    m.eligible = eligible(owner);
                    header(tree, owner, m);
                }
            }
            private void record(Tree tree, Tree type) {
                Element e = trees.getElement(getCurrentPath());
                if (inImport && !(e instanceof TypeElement)) return;
                // Inferred `var` types are synthetic javac nodes.
                if (e instanceof TypeElement && positions.getEndPosition(unit, tree) < 0) return;
                if (e == null || switch (e.getKind()) {
                    case METHOD, FIELD, LOCAL_VARIABLE, PARAMETER, RESOURCE_VARIABLE, EXCEPTION_PARAMETER, CLASS, INTERFACE -> false;
                    default -> true;
                }) return;
                Symbol m = symbols.computeIfAbsent(e, Symbol::new);
                if (++count > 200000) throw new IllegalStateException("Open a smaller Java source root.");
                boolean declaration = type != null;
                long offset = declaration ? nameAfter(src.text, positions.getEndPosition(unit, type), m.name)
                                          : positions.getEndPosition(unit, tree) - m.name.length();
                if (declaration && offset < 0 && tree instanceof VariableTree) {
                    // javac replaces 'var' with an inferred type with no
                    // source position. Limit recovery to this exact token.
                    long start = positions.getStartPosition(unit, tree);
                    int inferred = nameAfter(src.text, start, "var");
                    if (inferred >= 0) offset = nameAfter(src.text, inferred + 3, m.name);
                }
                if (offset < 0 || offset >= src.text.length() || !src.text.startsWith(m.name, (int)offset)) {
                    m.complete = false;
                    return;
                }
                Site site = new Site(src.index, (int)offset);
                if (declaration) {
                    m.declaration = site;
                    m.eligible = eligible(e);
                    if (!m.variable) header(tree, e, m);
                } else m.uses.add(site);
                if (m.editable && e instanceof ExecutableElement method) {
                    m.editable = !method.isVarArgs() && (declaration
                            ? m.eligible && parameters(unit, src, getCurrentPath(), m, (MethodTree)tree)
                            : invocation(unit, src, getCurrentPath(), m, site, method));
                }
            }
            @Override public Void visitImport(ImportTree t, Void p) {
                inImport = true;
                try { return super.visitImport(t, p); }
                finally { inImport = false; }
            }
            @Override public Void visitClass(ClassTree t, Void p) {
                if (trees.getElement(getCurrentPath()) instanceof TypeElement owner)
                    typeName(t, t.getModifiers(), owner, false);
                return super.visitClass(t, p);
            }
            @Override public Void visitVariable(VariableTree t, Void p) {
                if (t.getType() != null) record(t, t.getType());
                return super.visitVariable(t, p);
            }
            @Override public Void visitMethod(MethodTree t, Void p) {
                if (t.getReturnType() != null) record(t, t.getReturnType());
                else if (trees.getElement(getCurrentPath()) instanceof ExecutableElement ctor &&
                        ctor.getEnclosingElement() instanceof TypeElement owner)
                    typeName(t, t.getModifiers(), owner, true);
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
    private void index(Path input, Path output, boolean mixed) throws Exception {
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
            elements = task.getElements();
            types = task.getTypes();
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
            if (mixed) linkKotlin();
        }
        // Numeric tuples only. The editor joins these onto its own tokens by
        // file index and UTF-16 position. First site is always the declaration.
        StringJoiner rows = new StringJoiner(",", "[", "]");
        StringJoiner signatures = new StringJoiner(",", "[", "]");
        StringJoiner bodies = new StringJoiner(",", "[", "]");
        for (var m : symbols.values()) {
            if (m.declaration == null || !m.complete) continue;
            boolean eligible = m.eligible && (m.variable || !unresolvedImports.contains(m.name));
            int flag = m.type ? (eligible ? 4 : 5) : m.variable ? (eligible ? 2 : 3) : (eligible ? 1 : 0);
            StringJoiner sites = new StringJoiner(",", "[" + flag + ",", "]");
            sites.add(m.declaration.json(false));
            for (Site s : m.uses) sites.add(s.json(false));
            for (Site s : m.sharedImports)
                if (m.uses.stream().anyMatch(use -> use.file() == s.file())) sites.add(s.json(true));
            rows.add(sites.toString());
            if (m.begin >= 0) bodies.add("[" + m.declaration.file + "," + m.declaration.offset + ","
                    + m.begin + "," + m.end + "," + m.attributes + "]");
            if (eligible && !m.variable && !m.type) {
                String plan = signature(m);
                if (plan != null) signatures.add(plan);
            }
        }
        String interop = mixed ? ",\"interop\":{\"version\":1,\"foreign\":" + foreign + "}" : "";
        Files.writeString(output, "{\"methods\":" + rows + selectedTypes() + ",\"bodies\":" + bodies + ",\"signatures\":" +
                (rows.length() + bodies.length() + signatures.length() + interop.length() < 8 * 1024 * 1024 - 96 ? signatures : "[]") + interop + "}");
    }
    public static void main(String[] args) throws Exception {
        var symbols = new ImpulseSymbols();
        int at = List.of(args).indexOf("selection");
        if (at >= 2) {
            symbols.selectedFile = Integer.parseInt(args[at + 1]);
            symbols.selectionStart = Integer.parseInt(args[at + 2]);
            symbols.selectionEnd = Integer.parseInt(args[at + 3]);
        }
        symbols.index(Path.of(args[0]), Path.of(args[1]), args.length > 2 && args[2].equals("mixed"));
    }
}
