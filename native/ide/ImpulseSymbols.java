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
    private final List<List<Integer>> constants = new ArrayList<>();
    private List<Integer> placement;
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
        return rows.toString() + (placement == null ? "" : ",\"placement\":" + placement);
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
        boolean familyCandidate;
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
    private final StringJoiner foreignParents = new StringJoiner(",", "[", "]");
    private final StringJoiner foreignTypes = new StringJoiner(",", "[", "]");
    private final Set<List<Integer>> hierarchy = new LinkedHashSet<>(), overrides = new LinkedHashSet<>();
    private final List<List<Integer>> contracts = new ArrayList<>();
    private final Set<Symbol> incompleteFamilies = new HashSet<>();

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
    private String binaryKey(Element e) {
        TypeElement owner = e instanceof TypeElement type ? type : (TypeElement)e.getEnclosingElement();
        var desc = new StringBuilder(elements.getBinaryName(owner));
        if (e instanceof ExecutableElement method) {
            desc.append('#').append(method.getSimpleName()).append('(');
            for (var param : method.getParameters()) desc.append(descriptor(param.asType()));
            desc.append(')');
        }
        return Base64.getEncoder().encodeToString(desc.toString().getBytes(StandardCharsets.UTF_8));
    }
    private boolean kotlin(TypeElement owner) {
        return owner.getAnnotationMirrors().stream().anyMatch(a -> a.getAnnotationType().toString().equals("kotlin.Metadata"));
    }
    private void linkKotlin() {
        for (var entry : symbols.entrySet()) {
            var m = entry.getValue();
            // Java imports, constructor names, generics and class literals
            // all resolve to the same Kotlin binary type. Keep those separate
            // from overloaded method calls. The IDE matches only project FQNs.
            if (m.declaration == null && entry.getKey() instanceof TypeElement type &&
                    type.getNestingKind() == NestingKind.TOP_LEVEL && !m.uses.isEmpty() && kotlin(type)) {
                var sites = new StringJoiner(",", "[", "]");
                for (Site s : m.uses) sites.add(s.json(false));
                foreignTypes.add("[\"" + binaryKey(type) + "\"," + sites + "]");
                continue;
            }
            if (m.declaration != null || !(entry.getKey() instanceof ExecutableElement method) ||
                    !(method.getEnclosingElement() instanceof TypeElement owner) ||
                    !kotlin(owner))
                continue;
            String key = binaryKey(method);
            StringJoiner uses = new StringJoiner(",", "[", "]");
            for (Site s : m.uses) uses.add(s.json(false));
            for (Site s : m.sharedImports)
                if (m.uses.stream().anyMatch(use -> use.file() == s.file())) uses.add(s.json(true));
            String calls = m.editable ? "[" + String.join(",", m.calls) + "]" : "null";
            foreign.add("[\"" + key + "\"," + (m.complete && !unresolvedImports.contains(m.name) ? 1 : 0)
                    + "," + uses + "," + calls + "]");
        }
    }
    private static boolean present(Symbol m) {
        return m != null && m.complete && m.declaration != null;
    }
    private void parent(Element child, Element base, boolean mixed) {
        Symbol from = symbols.get(child), to = symbols.get(base);
        boolean method = child instanceof ExecutableElement;
        if (present(from) && present(to)) {
            if (from == to) return;
            var p = from.declaration;
            var q = to.declaration;
            (method ? overrides : hierarchy).add(List.of(p.file, p.offset, q.file, q.offset));
            return;
        }
        if (mixed && present(from) && (to == null || to.declaration == null) &&
                kotlin(method ? (TypeElement)base.getEnclosingElement() : (TypeElement)base)) {
            foreignParents.add("[" + (method ? 1 : 0) + "," + from.declaration.json(false)
                    + ",\"" + binaryKey(base) + "\"]");
        } else if (method) {
            if (present(from)) incompleteFamilies.add(from);
            if (present(to)) incompleteFamilies.add(to);
        }
    }
    private final Map<TypeElement,Map<Name,List<ExecutableElement>>> members = new HashMap<>();
    private Map<Name,List<ExecutableElement>> members(TypeElement owner) {
        return members.computeIfAbsent(owner, parent -> {
            var groups = new LinkedHashMap<Name,List<ExecutableElement>>();
            for (var e : elements.getAllMembers(parent))
                if (e.getKind() == ElementKind.METHOD && !e.getModifiers().contains(Modifier.STATIC) &&
                        !e.getModifiers().contains(Modifier.PRIVATE))
                    groups.computeIfAbsent(e.getSimpleName(), ignored -> new ArrayList<>()).add((ExecutableElement)e);
            return groups;
        });
    }
    // Use javac's override predicate in the concrete owner, including type
    // substitutions, covariant returns and inherited implementations. Looking
    // for identical text would also collect methods with unrelated overloads.
    private void relationships(boolean mixed) {
        for (var entry : symbols.entrySet()) {
            if (!(entry.getKey() instanceof TypeElement owner) || !present(entry.getValue())) continue;
            var parents = new ArrayList<TypeElement>();
            for (var raw : types.directSupertypes(owner.asType())) {
                if (!(types.asElement(raw) instanceof TypeElement base)) continue;
                parents.add(base);
                parent(owner, base, mixed);
            }
            for (var member : owner.getEnclosedElements()) {
                if (member.getKind() != ElementKind.METHOD || member.getModifiers().contains(Modifier.STATIC) ||
                        member.getModifiers().contains(Modifier.PRIVATE)) continue;
                var method = (ExecutableElement)member;
                for (var base : parents) {
                    for (var inherited : members(base).getOrDefault(method.getSimpleName(), List.of())) {
                        if (elements.overrides(method, inherited, owner)) parent(method, inherited, mixed);
                    }
                }
            }
            // An existing base-class method can implement an interface in a
            // subclass even though the subclass declares no method of its own.
            if (parents.size() > 1 && owner.getKind() == ElementKind.CLASS) {
                for (var base : parents) {
                    if (base.getKind() != ElementKind.INTERFACE) continue;
                    for (var group : members(base).entrySet()) {
                        for (var method : members(owner).getOrDefault(group.getKey(), List.of())) {
                            if (owner.equals(method.getEnclosingElement()) || method.getModifiers().contains(Modifier.ABSTRACT)) continue;
                            for (var inherited : group.getValue())
                                if (!method.equals(inherited) && elements.overrides(method, inherited, owner))
                                    parent(method, inherited, mixed);
                        }
                    }
                }
            }
        }
        for (var entry : symbols.entrySet()) {
            if (!(entry.getKey() instanceof ExecutableElement method) || !present(entry.getValue()) ||
                    !(method.getEnclosingElement() instanceof TypeElement owner)) continue;
            Symbol m = entry.getValue(), enclosing = symbols.get(owner);
            if (!present(enclosing)) continue;
            var modifiers = method.getModifiers();
            boolean permitted = !incompleteFamilies.contains(m) && !unresolvedImports.contains(m.name) &&
                    !m.name.equals("main") && !modifiers.contains(Modifier.NATIVE) &&
                    !modifiers.contains(Modifier.STATIC) && !modifiers.contains(Modifier.PRIVATE) &&
                    method.getAnnotationMirrors().stream().allMatch(a -> a.getAnnotationType().toString().equals("java.lang.Override"));
            m.familyCandidate = permitted;
            var a = m.declaration;
            var b = enclosing.declaration;
            contracts.add(List.of(a.file,a.offset,b.file,b.offset,(permitted ? 1 : 0) |
                    (modifiers.contains(Modifier.ABSTRACT) ? 2 : 0) | (incompleteFamilies.contains(m) ? 4 : 0)));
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
            // Hoisting before a statement is only safe if every earlier
            // operand is inert and evaluation cannot be skipped. In particular
            // do not lift division out of a short circuit, branch or loop.
            private boolean inert(TreePath path,ExpressionTree expr) {
                if (expr instanceof LiteralTree) return true;
                if (!(expr instanceof IdentifierTree)) return false;
                var e=trees.getElement(new TreePath(path,expr));
                return e instanceof VariableElement v && extractType(v.asType())!=0 &&
                        (v.getKind()==ElementKind.LOCAL_VARIABLE || v.getKind()==ElementKind.PARAMETER);
            }
            private List<Integer> localPlacement(Tree expression) {
                var parent=getCurrentPath();
                Tree item=expression;
                while (parent!=null) {
                    Tree outer=parent.getLeaf();
                    if ((outer instanceof ReturnTree r && r.getExpression()==item) ||
                            (outer instanceof VariableTree v && v.getInitializer()==item)) {
                        if (parent.getParentPath()==null || !(parent.getParentPath().getLeaf() instanceof BlockTree)) return null;
                        int from=(int)positions.getStartPosition(unit,outer), to=(int)positions.getEndPosition(unit,outer);
                        if (from<0 || to<selectionEnd || to>src.text.length() || src.text.charAt(to-1)!=';') return null;
                        return List.of(from,to,0);
                    } else if (outer instanceof BinaryTree binary) {
                        if (binary.getLeftOperand()!=item && (binary.getKind()==Tree.Kind.CONDITIONAL_AND ||
                                binary.getKind()==Tree.Kind.CONDITIONAL_OR || !inert(parent,binary.getLeftOperand()))) return null;
                    } else if (!(outer instanceof ParenthesizedTree || outer instanceof TypeCastTree ||
                            outer instanceof UnaryTree && Set.of(Tree.Kind.UNARY_PLUS,Tree.Kind.UNARY_MINUS,
                                    Tree.Kind.LOGICAL_COMPLEMENT,Tree.Kind.BITWISE_COMPLEMENT).contains(outer.getKind()))) return null;
                    item=outer;
                    parent=parent.getParentPath();
                }
                return null;
            }
            private boolean literal(ExpressionTree tree) {
                if (tree instanceof LiteralTree literal) return literal.getValue()!=null;
                if (tree instanceof ParenthesizedTree p) return literal(p.getExpression());
                if (tree instanceof UnaryTree op) return literal(op.getExpression());
                if (tree instanceof BinaryTree op) return literal(op.getLeftOperand()) && literal(op.getRightOperand());
                return false;
            }
            private void constant(VariableTree tree) {
                ExpressionTree init=tree.getInitializer();
                if (init==null || !(getCurrentPath().getParentPath().getLeaf() instanceof BlockTree) ||
                        !(trees.getElement(getCurrentPath()) instanceof VariableElement local) ||
                        local.getKind()!=ElementKind.LOCAL_VARIABLE || local.getConstantValue()==null ||
                        !tree.getModifiers().getAnnotations().isEmpty() || !literal(init)) return;
                var symbol=symbols.get(local);
                int type=extractType(local.asType());
                if (symbol==null || symbol.declaration==null || !symbol.eligible || type==0 ||
                        type!=extractType(trees.getTypeMirror(new TreePath(getCurrentPath(),init)))) return;
                int from=(int)positions.getStartPosition(unit,tree), to=(int)positions.getEndPosition(unit,tree);
                int start=(int)positions.getStartPosition(unit,init), end=(int)positions.getEndPosition(unit,init);
                if (from<0 || to<=from || to>src.text.length() || start<=from || end>to || end<=start ||
                        src.text.charAt(to-1)!=';' || src.text.substring(from,start).indexOf(',')>=0) return;
                constants.add(List.of(src.index,symbol.declaration.offset,from,to,start,end,type));
            }
            @Override public Void scan(Tree tree, Void unused) {
                if (src.index == selectedFile && tree instanceof ExpressionTree) {
                    var positions = trees.getSourcePositions();
                    long start = positions.getStartPosition(unit, tree), end = positions.getEndPosition(unit, tree);
                    if (start == selectionStart && end == selectionEnd) {
                        resultType = extractType(trees.getTypeMirror(new TreePath(getCurrentPath(), tree)));
                        placement = localPlacement(tree);
                    }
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
                        | (movable(tree, mods) ? 16 : 0)
                        | (mods.contains(Modifier.ABSTRACT) ? 32 : 0);
                // Integer arithmetic is the first source-level inlining case.
                // Retain compiler evidence even when the names are shadowed.
                if ((m.attributes & 3) == 3 && !mods.contains(Modifier.SYNCHRONIZED)
                        && element instanceof ExecutableElement fn && tree instanceof MethodTree method
                        && fn.getReturnType().getKind() == TypeKind.INT && method.getBody() != null
                        && method.getBody().getStatements().size() == 1
                        && method.getBody().getStatements().get(0) instanceof ReturnTree
                        && fn.getParameters().stream().allMatch(p -> p.asType().getKind() == TypeKind.INT))
                    m.attributes |= 64;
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
                            ? parameters(unit, src, getCurrentPath(), m, (MethodTree)tree)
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
                constant(t);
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
            relationships(mixed);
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
            if ((eligible || m.familyCandidate) && !m.variable && !m.type) {
                String plan = signature(m);
                if (plan != null) signatures.add(plan);
            }
        }
        String interop = mixed ? ",\"interop\":{\"version\":1,\"foreign\":" + foreign +
                ",\"parents\":" + foreignParents + ",\"types\":" + foreignTypes + "}" : "";
        String locals=",\"constants\":" + constants + ",\"hierarchy\":" + hierarchy +
                ",\"overrides\":" + overrides + ",\"contracts\":" + contracts;
        Files.writeString(output, "{\"methods\":" + rows + selectedTypes() + locals + ",\"bodies\":" + bodies + ",\"signatures\":" +
                (rows.length() + bodies.length() + locals.length() + signatures.length() + interop.length() < 8 * 1024 * 1024 - 96 ? signatures : "[]") + interop + "}");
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
