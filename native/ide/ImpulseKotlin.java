// SPDX-License-Identifier: Apache-2.0
// Source-file-mode helper. Run with the selected Kotlin SDK's lib/* on the
// classpath. No project code or plugins run here. FIR resolves the overload,
// PSI supplies UTF-16 positions in the editor's LF-normalized source snapshot.
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import com.intellij.openapi.util.Disposer;
import com.intellij.psi.PsiElement;
import com.intellij.psi.PsiMethod;
import com.intellij.psi.PsiModifier;
import org.jetbrains.kotlin.KtPsiSourceElement;
import org.jetbrains.kotlin.KtSourceElement;
import org.jetbrains.kotlin.cli.common.messages.*;
import org.jetbrains.kotlin.cli.jvm.K2JVMCompiler;
import org.jetbrains.kotlin.cli.pipeline.*;
import org.jetbrains.kotlin.cli.pipeline.jvm.*;
import org.jetbrains.kotlin.config.Services;
import org.jetbrains.kotlin.descriptors.Modality;
import org.jetbrains.kotlin.fileClasses.JvmFileClassUtil;
import org.jetbrains.kotlin.fir.*;
import org.jetbrains.kotlin.fir.backend.jvm.FirJvmTypeMapper;
import org.jetbrains.kotlin.fir.declarations.*;
import org.jetbrains.kotlin.fir.expressions.FirExpression;
import org.jetbrains.kotlin.fir.expressions.FirFunctionCall;
import org.jetbrains.kotlin.fir.expressions.FirResolvedQualifier;
import org.jetbrains.kotlin.fir.expressions.impl.FirResolvedArgumentList;
import org.jetbrains.kotlin.fir.references.FirResolvedNamedReference;
import org.jetbrains.kotlin.fir.resolve.providers.FirSymbolProviderKt;
import org.jetbrains.kotlin.fir.symbols.impl.*;
import org.jetbrains.kotlin.fir.types.ConeClassLikeType;
import org.jetbrains.kotlin.fir.types.ConeKotlinType;
import org.jetbrains.kotlin.fir.types.ConeKotlinTypeProjection;
import org.jetbrains.kotlin.fir.types.FirResolvedTypeRef;
import org.jetbrains.kotlin.fir.visitors.FirVisitor;
import org.jetbrains.kotlin.lexer.KtTokens;
import org.jetbrains.kotlin.load.kotlin.TypeMappingMode;
import org.jetbrains.kotlin.psi.*;
import org.jetbrains.kotlin.resolve.jvm.JvmClassName;
import org.jetbrains.kotlin.util.PerformanceManager;

public final class ImpulseKotlin {
    private int selectedFile = -1, selectionStart, selectionEnd, resultType;
    private final Map<Integer,Integer> references = new TreeMap<>();
    private static int extractType(ConeKotlinType type) {
        if (!(type instanceof ConeClassLikeType value) || value.isMarkedNullable()) return 0;
        return switch (value.getLookupTag().getClassId().asSingleFqName().asString()) {
            case "kotlin.Int" -> 1; case "kotlin.Long" -> 2; case "kotlin.Float" -> 3;
            case "kotlin.Double" -> 4; case "kotlin.Boolean" -> 5; case "kotlin.String" -> 6;
            case "kotlin.Byte" -> 7; case "kotlin.Short" -> 8; case "kotlin.Char" -> 9;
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
    private record Site(int file, int offset) implements Comparable<Site> {
        public int compareTo(Site other) {
            return file == other.file ? Integer.compare(offset, other.offset) : Integer.compare(file, other.file);
        }
        String json(boolean sharedImport) {
            return "[" + file + "," + offset + (sharedImport ? ",1]" : "]");
        }
    }
    private static final class Symbol {
        final String name;
        final boolean variable;
        final Set<Site> uses = new TreeSet<>();
        final Set<Site> sharedImports = new TreeSet<>();
        final Map<Site,KtCallExpression> calls = new TreeMap<>();
        final KtNamedDeclaration declarationPsi;
        Site declaration;
        String qualified;
        String binary;
        boolean overloaded;
        boolean eligible;
        boolean complete = true;
        boolean editable = true;
        boolean read;
        Symbol(KtNamedDeclaration decl) {
            declarationPsi = decl;
            name = decl.getName();
            variable = !(decl instanceof KtNamedFunction);
        }
        Symbol(PsiMethod method, Site site) {
            declarationPsi = null;
            name = method.getName();
            variable = false;
            declaration = site;
            eligible = true;
            var owner = method.getContainingClass();
            if (owner != null && method.hasModifierProperty(PsiModifier.STATIC)) {
                qualified = owner.getQualifiedName() + "." + name;
                overloaded = Arrays.stream(owner.findMethodsByName(name, true))
                        .filter(m -> m.hasModifierProperty(PsiModifier.STATIC)).count() > 1;
            }
        }
    }
    private record Import(Site site, boolean aliased) {}

    // Key on the declaration PSI, not the call site's substituted symbol.
    // A generic member may have different resolved symbols at different calls.
    private final Map<KtNamedDeclaration, Symbol> symbols = new LinkedHashMap<>();
    private final Map<String, List<Import>> imports = new HashMap<>();
    private final Map<Path, Integer> files = new HashMap<>();
    private final Set<Integer> movable = new TreeSet<>();
    private final Map<Path, Integer> javaFiles = new HashMap<>();
    private final Map<Site, Symbol> javaMethods = new LinkedHashMap<>();
    private final Map<KtValueArgument, KtParameter> argumentTargets = new IdentityHashMap<>();
    private FirJvmTypeMapper mapper;
    private FirSession session;
    private int count;

    private static PsiElement psi(KtSourceElement source) {
        return source instanceof KtPsiSourceElement s ? s.getPsi() : null;
    }

    // Use K2's backend type mapper. In particular Int and Int? have distinct
    // JVM descriptors, so a source-level type spelling is insufficient here.
    private String binaryKey(FirSimpleFunction fn, KtNamedFunction decl) {
        var id = fn.getSymbol().getCallableId();
        if (mapper == null || id.isLocal() || fn.getStatus().isSuspend() ||
                fn.getReceiverParameter() != null || !fn.getContextParameters().isEmpty() ||
                !fn.getTypeParameters().isEmpty() || decl.hasModifier(KtTokens.INTERNAL_KEYWORD) ||
                !decl.getContainingKtFile().getAnnotationEntries().isEmpty()) return null;
        String owner = id.getClassId() == null ?
                JvmFileClassUtil.getFileClassInternalName(decl.getContainingKtFile()) :
                JvmClassName.byClassId(id.getClassId()).getInternalName();
        var desc = new StringBuilder(owner.replace('/', '.')).append('#').append(decl.getName()).append('(');
        for (var p : fn.getValueParameters()) {
            if (!(p.getReturnTypeRef() instanceof FirResolvedTypeRef type)) return null;
            desc.append(mapper.mapType(type.getConeType(), TypeMappingMode.DEFAULT, null, s -> s).getDescriptor());
        }
        return Base64.getEncoder().encodeToString(desc.append(')').toString().getBytes(StandardCharsets.UTF_8));
    }

    // K2 gives direct Java source PSI for project methods, even if several
    // overloads have the same name. Ignore SDK and library declarations.
    private void javaReference(int index, PsiMethod method, PsiElement usage) {
        if (javaFiles.isEmpty() || method.isConstructor() || method.getNameIdentifier() == null) return;
        var virtual = method.getContainingFile().getVirtualFile();
        if (virtual == null || !virtual.isInLocalFileSystem()) return;
        Integer file = javaFiles.get(Path.of(virtual.getPath()).toAbsolutePath().normalize());
        if (file == null) return;
        var site = new Site(file, method.getNameIdentifier().getTextOffset());
        reference(index, javaMethods.computeIfAbsent(site, s -> new Symbol(method, s)), usage);
    }

    private void variable(int file, KtNamedDeclaration decl, boolean eligible) {
        var token = decl.getNameIdentifier();
        if (token == null || decl.getName() == null) return;
        var m = symbols.computeIfAbsent(decl, Symbol::new);
        m.declaration = new Site(file, token.getTextOffset());
        m.eligible = eligible && token.getText().equals(m.name);
    }

    private void reference(int file, KtNamedDeclaration decl, PsiElement usage) {
        reference(file, symbols.computeIfAbsent(decl, Symbol::new), usage);
    }
    private void reference(int file, Symbol m, PsiElement usage) {
        if (++count > 200000) throw new IllegalStateException("Open a smaller Kotlin source root.");
        if (!(usage instanceof KtNameReferenceExpression) || !usage.getText().equals(m.name)) {
            m.complete = false; // Operator syntax, alias or generated reference.
            return;
        }
        var site = new Site(file, usage.getTextOffset());
        m.uses.add(site);
        if (m.variable) {
            if (!(usage.getParent() instanceof KtValueArgumentName)) m.read = true;
        } else if (usage.getParent() instanceof KtCallExpression call && call.getCalleeExpression() == usage)
            m.calls.put(site, call);
        else m.editable = false; // A callable reference cannot accept another argument.
    }

    // Match user-written type references against their resolved FIR class.
    // The synthetic return/receiver types K2 creates have no KtTypeReference.
    private void typeUse(int index, KtTypeReference ref, ConeKotlinType type, int depth) {
        if (depth > 48 || ref == null || !(type instanceof ConeClassLikeType cls)) return;
        KtTypeElement element = ref.getTypeElement();
        if (element instanceof KtNullableType nullable) element = nullable.getInnerType();
        if (!(element instanceof KtUserType user)) return;
        var id = cls.getLookupTag().getClassId();
        if (!id.isLocal()) {
            var symbol = FirSymbolProviderKt.getSymbolProvider(session).getClassLikeSymbolByClassId(id);
            if (symbol != null && psi(symbol.getSource()) instanceof KtClass owner && owner.isTopLevel())
                reference(index, owner, user.getReferenceExpression());
        }
        var args = user.getTypeArguments();
        var types = type.getTypeArguments();
        if (args.size() == types.length)
            for (int i = 0; i < types.length; i++) {
                if (types[i] instanceof ConeKotlinTypeProjection child)
                    typeUse(index, args.get(i).getTypeReference(), child.getType(), depth + 1);
            }
    }
    private void scan(FirFile file) throws IOException {
        Integer index = files.get(Path.of(file.getSourceFile().getPath()).toRealPath());
        if (index == null) throw new IOException("Unexpected Kotlin compilation unit.");
        // A top-level val can run arbitrary code when its file facade is
        // initialized. Do not silently introduce or skip these effects.
        if (psi(file.getSource()) instanceof KtFile unit && unit.getFileAnnotationList() == null &&
                unit.getDeclarations().stream().noneMatch(decl ->
                        decl instanceof KtProperty property && !property.hasModifier(KtTokens.CONST_KEYWORD)))
            movable.add(index);
        file.accept(new FirVisitor<Void, Void>() {
            @Override public Void visitElement(FirElement elem, Void unused) {
                if (index == selectedFile && elem instanceof FirExpression expr &&
                        psi(expr.getSource()) instanceof KtExpression source) {
                    var range = source.getTextRange();
                    int start = range.getStartOffset(), end = range.getEndOffset();
                    if (start == selectionStart && end == selectionEnd)
                        resultType = extractType(expr.getConeTypeOrNull());
                    if (start >= selectionStart && end <= selectionEnd && source instanceof KtNameReferenceExpression)
                        references.put(start, extractType(expr.getConeTypeOrNull()));
                }
                if (elem instanceof FirRegularClass cls && psi(cls.getSource()) instanceof KtClass decl &&
                        decl.isTopLevel() && !decl.isAnnotation() && !decl.isEnum() && decl.getNameIdentifier() != null) {
                    var m = symbols.computeIfAbsent(decl, Symbol::new);
                    var status = cls.getStatus();
                    m.declaration = new Site(index, decl.getNameIdentifier().getTextOffset());
                    m.eligible = !status.isExpect() && !status.isActual() && !status.isExternal()
                            && cls.getAnnotations().isEmpty() && decl.getNameIdentifier().getText().equals(m.name);
                    m.qualified = cls.getSymbol().getClassId().asSingleFqName().asString();
                } else if (elem instanceof FirResolvedTypeRef type && psi(type.getSource()) instanceof KtTypeReference ref) {
                    typeUse(index, ref, type.getConeType(), 0);
                } else if (elem instanceof FirResolvedQualifier qualifier && qualifier.getSymbol() != null &&
                        psi(qualifier.getSymbol().getSource()) instanceof KtClass owner && owner.isTopLevel()) {
                    PsiElement use = psi(qualifier.getSource());
                    if (use instanceof KtDotQualifiedExpression qualified) use = qualified.getSelectorExpression();
                    if (use instanceof KtNameReferenceExpression) reference(index, owner, use);
                } else if (elem instanceof FirSimpleFunction fn && psi(fn.getSource()) instanceof KtNamedFunction decl) {
                    PsiElement token = decl.getNameIdentifier();
                    if (token != null && decl.getName() != null) {
                        var m = symbols.computeIfAbsent(decl, Symbol::new);
                        var status = fn.getStatus();
                        m.declaration = new Site(index, token.getTextOffset());
                        if (!fn.getSymbol().getCallableId().isLocal())
                            m.qualified = fn.getSymbol().getCallableId().asSingleFqName().asString();
                        m.eligible = status.getModality() == Modality.FINAL && !status.isOverride()
                                && !status.isOperator() && !status.isExpect() && !status.isActual()
                                && !status.isExternal() && !m.name.equals("main")
                                && fn.getAnnotations().isEmpty() && token.getText().equals(m.name);
                        if (m.eligible) m.binary = binaryKey(fn, decl);
                    }
                } else if (elem instanceof FirProperty prop && psi(prop.getSource()) instanceof KtProperty decl) {
                    variable(index, decl, (decl.isLocal() || decl.hasModifier(KtTokens.PRIVATE_KEYWORD)) &&
                            !decl.hasDelegate() && !prop.getStatus().isOverride() && prop.getAnnotations().isEmpty());
                } else if (elem instanceof FirValueParameter param && psi(param.getSource()) instanceof KtParameter decl
                        && param.getContainingDeclarationSymbol() instanceof FirNamedFunctionSymbol fn) {
                    var owner = fn.getFir();
                    variable(index, decl, !decl.hasValOrVar() && owner.getStatus().getModality() == Modality.FINAL &&
                            !owner.getStatus().isOverride() && !owner.getStatus().isExpect() && !owner.getStatus().isActual()
                            && !owner.getStatus().isExternal() && param.getAnnotations().isEmpty());
                } else if (elem instanceof FirResolvedArgumentList args) {
                    // FIR strips 'label =' from the expression and maps the
                    // remaining value to a specific overload's parameter.
                    for (var entry : args.getMapping().entrySet()) {
                        if (!(psi(entry.getValue().getSource()) instanceof KtParameter decl)) continue;
                        PsiElement value = psi(entry.getKey().getSource());
                        if (value != null && value.getParent() instanceof KtValueArgument arg) {
                            argumentTargets.put(arg, decl);
                            if (arg.getArgumentName() != null)
                                reference(index, decl, arg.getArgumentName().getReferenceExpression());
                        }
                    }
                } else if (elem instanceof FirResolvedNamedReference ref) {
                    var symbol = ref.getResolvedSymbol();
                    var target = psi(symbol.getSource());
                    if ((symbol instanceof FirNamedFunctionSymbol && target instanceof KtNamedFunction) ||
                        (symbol instanceof FirValueParameterSymbol && target instanceof KtParameter) ||
                        (symbol instanceof FirPropertySymbol && target instanceof KtProperty))
                        reference(index, (KtNamedDeclaration)target, psi(ref.getSource()));
                    else if (symbol instanceof FirNamedFunctionSymbol && target instanceof PsiMethod method)
                        javaReference(index, method, psi(ref.getSource()));
                    else if (symbol instanceof FirConstructorSymbol) {
                        if (target instanceof KtConstructor<?> ctor) target = ctor.getContainingClassOrObject();
                        if (target instanceof KtClass owner && owner.isTopLevel()
                                && psi(ref.getSource()) instanceof KtNameReferenceExpression use)
                            reference(index, owner, use);
                    }
                } else if (elem instanceof FirImport imp && psi(imp.getSource()) instanceof KtImportDirective dir
                        && !dir.isAllUnder() && dir.getImportedFqName() != null && dir.getImportedReference() != null) {
                    var name = dir.getImportedFqName();
                    int start = dir.getImportedReference().getTextRange().getEndOffset() - name.shortName().asString().length();
                    imports.computeIfAbsent(name.asString(), k -> new ArrayList<>())
                           .add(new Import(new Site(index, start), dir.getAliasName() != null));
                }
                elem.acceptChildren(this, null);
                return null;
            }
        }, null);
    }

    // Calling with named arguments lets Kotlin keep the original left-to-right
    // evaluation sequence after a reorder. Removal needs stronger proof.
    private static boolean harmless(KtExpression expr) {
        if (expr instanceof KtConstantExpression) return true;
        if (expr instanceof KtStringTemplateExpression str) return !str.hasInterpolation();
        return expr instanceof KtPrefixExpression unary && unary.getBaseExpression() instanceof KtConstantExpression &&
                (unary.getOperationToken() == KtTokens.MINUS || unary.getOperationToken() == KtTokens.PLUS);
    }
    private String signature(Symbol m) {
        if (!m.editable || !(m.declarationPsi instanceof KtNamedFunction fn) ||
                !fn.getTypeParameters().isEmpty() || fn.hasModifier(KtTokens.INFIX_KEYWORD)) return null;
        var list = fn.getValueParameterList();
        if (list == null || list.getLeftParenthesis() == null || list.getRightParenthesis() == null) return null;
        var values = list.getParameters();
        if (values.size() > 128) return null;
        var result = new StringJoiner(",", "[", "]");
        result.add(m.declaration.json(false));
        var params = new StringBuilder("[").append(list.getLeftParenthesis().getTextOffset())
                .append(',').append(list.getRightParenthesis().getTextOffset());
        for (var value : values) {
            var symbol = symbols.get(value);
            if (symbol == null || symbol.declaration == null || !symbol.eligible || !symbol.complete ||
                    value.hasDefaultValue() || value.isVarArg() || value.isContextParameter()) return null;
            var range = value.getTextRange();
            params.append(",[").append(range.getStartOffset()).append(',').append(range.getEndOffset())
                    .append(',').append(symbol.declaration.offset).append(symbol.read ? ",1]" : ",0]");
        }
        result.add(params.append(']').toString());
        var sites = calls(m, values);
        if (sites == null) return null;
        sites.forEach(result::add);
        return result.toString();
    }
    private List<String> calls(Symbol m, List<KtParameter> values) {
        if (!m.editable) return null;
        List<String> result = new ArrayList<>();
        for (var entry : m.calls.entrySet()) {
            var site = entry.getKey();
            var call = entry.getValue();
            var args = call.getValueArgumentList();
            if (args == null || args.getLeftParenthesis() == null || args.getRightParenthesis() == null ||
                    !call.getLambdaArguments().isEmpty() || args.getArguments().size() > 128 ||
                    (values != null && args.getArguments().size() != values.size())) return null;
            var item = new StringBuilder("[").append(site.file).append(',').append(site.offset).append(',')
                    .append(args.getLeftParenthesis().getTextOffset()).append(',').append(args.getRightParenthesis().getTextOffset());
            int position = 0;
            for (var arg : args.getArguments()) {
                if (values == null && arg.isNamed()) return null;
                int index = values == null ? position++ : values.indexOf(argumentTargets.get(arg));
                if (index < 0 || arg.isSpread() || arg.getArgumentExpression() == null) return null;
                var range = arg.getTextRange();
                item.append(",[").append(range.getStartOffset()).append(',').append(range.getEndOffset())
                        .append(',').append(index).append(harmless(arg.getArgumentExpression()) ? ",1" : ",0")
                        .append(arg.isNamed() ? ",1]" : ",0]");
            }
            result.add(item.append(']').toString());
        }
        return result;
    }

    private void addImports(Symbol m, boolean overloaded) {
        for (Import imp : imports.getOrDefault(m.qualified, List.of())) {
            if (imp.aliased) { m.eligible = false; continue; }
            if (overloaded) {
                // Keep the old import for sibling overloads. Add the new
                // import only where a resolved call needs it.
                if (m.uses.stream().noneMatch(s -> s.file == imp.site.file)) continue;
                m.sharedImports.add(imp.site);
            }
            m.uses.add(imp.site);
        }
    }

    private String result() {
        Map<String, Integer> overloads = new HashMap<>();
        for (var m : symbols.values())
            if (m.qualified != null) overloads.merge(m.qualified, 1, Integer::sum);
        StringJoiner rows = new StringJoiner(",", "[", "]");
        StringJoiner signatures = new StringJoiner(",", "[", "]");
        StringJoiner bodies = new StringJoiner(",", "[", "]");
        StringJoiner exports = new StringJoiner(",", "[", "]");
        for (var m : symbols.values()) {
            if (m.declaration == null || !m.complete) continue;
            addImports(m, overloads.getOrDefault(m.qualified, 0) > 1);
            boolean type = m.declarationPsi instanceof KtClass;
            int flag = type ? (m.eligible ? 4 : 5) : m.variable ? (m.eligible ? 2 : 3) : (m.eligible ? 1 : 0);
            StringJoiner sites = new StringJoiner(",", "[" + flag + ",", "]");
            sites.add(m.declaration.json(false));
            for (var site : m.uses) if (!site.equals(m.declaration)) sites.add(site.json(m.sharedImports.contains(site)));
            rows.add(sites.toString());
            if (type || !m.variable) {
                var d = m.declarationPsi;
                var range = d.getTextRange();
                int attributes = (d.getParent() instanceof KtFile ? 1 : 0)
                        | (d.hasModifier(KtTokens.PRIVATE_KEYWORD) ? 2 : 0)
                        | (d.hasModifier(KtTokens.PUBLIC_KEYWORD) ? 4 : 0)
                        | (d instanceof KtNamedFunction fn && fn.isLocal() ? 8 : 0);
                bodies.add("[" + m.declaration.file + "," + m.declaration.offset + "," + range.getStartOffset()
                        + "," + range.getEndOffset() + "," + attributes + "]");
            }
            if (m.eligible && !m.variable) {
                if (m.binary != null) exports.add("[\"" + m.binary + "\"," + m.declaration.json(false) + "]");
                String plan = signature(m);
                if (plan != null) signatures.add(plan);
            }
        }
        String interop = "";
        if (!javaFiles.isEmpty()) {
            StringJoiner foreign = new StringJoiner(",", "[", "]");
            for (var m : javaMethods.values()) {
                addImports(m, m.overloaded);
                var sites = new StringJoiner(",", "[", "]");
                for (var site : m.uses) sites.add(site.json(m.sharedImports.contains(site)));
                var calls = calls(m, null);
                foreign.add("[" + m.declaration.json(false) + "," + (m.eligible && m.complete ? 1 : 0)
                        + "," + sites + "," + (calls == null ? "null" : "[" + String.join(",", calls) + "]") + "]");
            }
            interop = ",\"interop\":{\"version\":1,\"foreign\":" + foreign + ",\"exports\":" + exports + "}";
        }
        return "{\"methods\":" + rows + selectedTypes() + ",\"movable\":" + movable + ",\"bodies\":" + bodies + ",\"signatures\":" +
                (rows.length() + bodies.length() + signatures.length() + interop.length() < 8 * 1024 * 1024 - 96 ? signatures : "[]") + interop + "}";
    }

    private static String decode(String line) {
        return new String(Base64.getDecoder().decode(line), StandardCharsets.UTF_8);
    }
    private void index(Path input, Path output) throws Exception {
        // The launcher owns this temporary directory and removes it even
        // when the compiler is cancelled or fails before the frontend starts.
        Path mirror = Files.createDirectory(input.getParent().resolve("kotlin-snapshot")).toRealPath();
        String classpath;
        List<String> roots = new ArrayList<>();
        try (BufferedReader lines = Files.newBufferedReader(input)) {
            classpath = decode(lines.readLine());
            for (String line; (line = lines.readLine()) != null;) {
                int tab = line.indexOf('\t');
                String relative = decode(line.substring(0, tab));
                Path file = mirror.resolve(relative).normalize();
                if (!file.startsWith(mirror) || !(relative.endsWith(".kt") || relative.endsWith(".java")))
                    throw new IOException("Invalid Kotlin source path.");
                String text = decode(line.substring(tab + 1)).replace("\r\n", "\n").replace('\r', '\n');
                Files.createDirectories(file.getParent());
                Files.writeString(file, text, StandardOpenOption.CREATE_NEW);
                if (relative.endsWith(".kt")) files.put(file.toRealPath(), files.size());
                else javaFiles.put(file.toRealPath(), javaFiles.size());
                roots.add(file.toString());
            }
        }
        var owner = Disposer.newDisposable();
        var printer = new PrintingMessageCollector(System.err, MessageRenderer.PLAIN_RELATIVE_PATHS, false);
        var messages = new GroupingMessageCollector(printer, false, false);
        try {
            var compiler = new K2JVMCompiler();
            var opts = compiler.createArguments();
            opts.setFreeArgs(roots);
            opts.setNoStdlib(true);
            opts.setNoReflect(true);
            opts.setUseFirLT(false);
            opts.setDisableDefaultScriptingPlugin(true);
            opts.setDisableStandardScript(true);
            opts.setJdkHome(System.getProperty("java.home"));
            opts.setClasspath(classpath);
            var perf = new PerformanceManager(compiler.getPlatform(), "Impulse") {};
            var config = JvmConfigurationPipelinePhase.INSTANCE.executePhase(
                    new ArgumentsPipelineArtifact<>(opts, Services.EMPTY, owner, messages, perf));
            var analysis = JvmFrontendPipelinePhase.INSTANCE.executePhase(config);
            if (analysis == null || analysis.getDiagnosticCollector().getHasErrors() || messages.hasErrors())
                throw new IOException("Kotlin analysis incomplete. Check the sources and classpath.");
            int parsed = 0;
            for (var module : analysis.getResult().getOutputs()) {
                session = module.getSession();
                if (!javaFiles.isEmpty()) mapper = new FirJvmTypeMapper(module.getSession());
                for (var file : module.getFir()) { scan(file); ++parsed; }
            }
            if (parsed != files.size()) throw new IOException("Kotlin did not analyze every source.");
            Files.writeString(output, result(), StandardOpenOption.CREATE_NEW);
        } finally {
            messages.flush();
            Disposer.dispose(owner);
        }
    }
    // Entry point used by the persistent editor worker. All paths are in a
    // private normalized source mirror. Disable classpath scripting and plugin
    // discovery; editor queries must never run project code.
    /** Preserve comment and string contents when working with Kotlin imports.
     * In particular, an import-shaped line inside a raw string is data. */
    public static Map<String,Object> header(String source) {
        var lexer = new org.jetbrains.kotlin.lexer.KotlinLexer();
        var imports = new LinkedHashSet<Integer>();
        var used = new HashSet<String>();
        var types = new LinkedHashSet<String>();
        int packageStart = -1, level = 0;
        boolean importing = false, naming = false;
        lexer.start(source);
        for (;lexer.getTokenType()!=null;lexer.advance()) {
            var kind = lexer.getTokenType();
            String token = lexer.getTokenText();
            if (KtTokens.WHITE_SPACE_OR_COMMENT_BIT_SET.contains(kind)) {
                if (token.indexOf('\n')>=0 || token.indexOf('\r')>=0) importing=false;
                continue;
            }
            if (kind == KtTokens.LBRACE) ++level;
            if (kind == KtTokens.RBRACE) --level;
            if (level==0 && kind==KtTokens.PACKAGE_KEYWORD) packageStart=lexer.getTokenStart();
            if (level==0 && (kind==KtTokens.IMPORT_KEYWORD || kind==KtTokens.IDENTIFIER && token.equals("import"))) {
                importing=true;
                imports.add(lexer.getTokenStart());
            }
            if (kind==KtTokens.SEMICOLON) importing=false;
            if (!importing && kind==KtTokens.IDENTIFIER) {
                if (naming && !token.startsWith("\u0060")) types.add(token);
                used.add(token.replace("\u0060",""));
            }
            naming = level==0 && (kind==KtTokens.CLASS_KEYWORD || kind==KtTokens.INTERFACE_KEYWORD || kind==KtTokens.OBJECT_KEYWORD);
        }
        return Map.of("imports",imports,"used",used,"types",types,"package",packageStart);
    }

    public static Map<String,Object> inspect(Path mirror, List<Path> roots, String classpath, Path destination,
                                              String action, String path, int cursor) throws Exception {
        var compiler = new K2JVMCompiler();
        var opts = compiler.createArguments();
        opts.setFreeArgs(roots.stream().map(Path::toString).toList());
        opts.setNoStdlib(true);
        opts.setNoReflect(true);
        opts.setUseFirLT(false);
        opts.setDisableDefaultScriptingPlugin(true);
        opts.setDisableStandardScript(true);
        opts.setRenderInternalDiagnosticNames(true);
        opts.setJdkHome(System.getProperty("java.home"));
        opts.setClasspath(classpath);
        opts.setDestination(destination.toString());
        var result = new LinkedHashMap<String,Object>();
        var messages = new EditorMessages(mirror);
        if (action.equals("analyze")) {
            var status = compiler.exec(messages,Services.EMPTY,opts);
            result.put("valid",status.getCode()==0 && !messages.hasErrors());
            result.put("diagnostics",messages.items);
            if (status.getCode()!=0 && messages.items.isEmpty())
                throw new IOException("Kotlin compiler failed. " + messages.failure);
            return result;
        }
        var disposable = Disposer.newDisposable();
        var grouped = new GroupingMessageCollector(messages,false,false);
        try {
            var perf = new PerformanceManager(compiler.getPlatform(),"Impulse editor") {};
            var config = JvmConfigurationPipelinePhase.INSTANCE.executePhase(
                    new ArgumentsPipelineArtifact<>(opts, Services.EMPTY, disposable, grouped, perf));
            var analysis = JvmFrontendPipelinePhase.INSTANCE.executePhase(config);
            if (analysis==null) return result;
            Path active = mirror.resolve(path);
            String content = Files.readString(active);
            int start=Math.min(content.length(),cursor), end=start;
            while (start>0 && Character.isJavaIdentifierPart(content.charAt(start-1))) --start;
            while (end<content.length() && Character.isJavaIdentifierPart(content.charAt(end))) ++end;
            int dot=start;
            while (dot>0 && Character.isWhitespace(content.charAt(dot-1))) --dot;
            final boolean hint=action.equals("complete") && (dot==0 || content.charAt(dot-1)!='.');
            if (dot>0) --dot;
            if (dot>0 && content.charAt(dot-1)=='?') --dot;
            while (dot>0 && Character.isWhitespace(content.charAt(dot-1))) --dot;
            final int targetEnd=dot,wordStart=start,wordEnd=end;
            for (var module : analysis.getResult().getOutputs()) for (var source : module.getFir()) {
                if (!Path.of(source.getSourceFile().getPath()).normalize().equals(active)) continue;
                source.accept(new FirVisitor<Void,Void>() {
                    int longest=0;
                    @Override public Void visitElement(FirElement element, Void unused) {
                        if (hint && element instanceof FirFunctionCall call &&
                                call.getCalleeReference() instanceof FirResolvedNamedReference ref &&
                                ref.getResolvedSymbol() instanceof FirFunctionSymbol<?> callable &&
                                psi(ref.getSource()) instanceof KtNameReferenceExpression callee &&
                                callee.getParent() instanceof KtCallExpression expression &&
                                expression.getValueArgumentList()!=null) {
                            var list=expression.getValueArgumentList();
                            var range=list.getTextRange();
                            if (cursor>range.getStartOffset() && (cursor<range.getEndOffset() ||
                                    cursor==range.getEndOffset() && list.getRightParenthesis()==null)) {
                                var parameters=new ArrayList<Map<String,String>>();
                                for (var p : callable.getValueParameterSymbols())
                                    parameters.add(Map.of("name",p.getName().asString(),"type",typeName(p.getResolvedReturnType())));
                                var id=callable.getCallableId();
                                String owner=id.getClassId()!=null?id.getClassId().asSingleFqName().asString():id.getPackageName().asString();
                                String name=callable instanceof FirConstructorSymbol && id.getClassId()!=null
                                        ? id.getClassId().getShortClassName().asString() : callable.getName().asString();
                                boolean resolved=!(ref instanceof org.jetbrains.kotlin.fir.references.FirResolvedErrorReference);
                                var returns=resolved?call.getConeTypeOrNull():callable.getResolvedReturnType();
                                var signature=new LinkedHashMap<String,Object>();
                                signature.put("name",name);
                                signature.put("parameters",parameters);
                                signature.put("type",typeName(returns));
                                signature.put("documentation",owner+(resolved?" · K2":" · K2 · candidate overload"));
                                for (var arg : list.getArguments()) {
                                    if (arg.getArgumentName()==null || cursor<arg.getTextRange().getStartOffset()
                                            || cursor>arg.getTextRange().getEndOffset()) continue;
                                    var key=arg.getArgumentName().getAsName().asString();
                                    for (int i=0;i<parameters.size();++i)
                                        if (parameters.get(i).get("name").equals(key)) signature.put("active",i);
                                }
                                result.put("signature",signature);
                            }
                        }
                        if (!hint && action.equals("complete") && element instanceof FirExpression expr &&
                                psi(expr.getSource()) instanceof KtExpression expression) {
                            var range = expression.getTextRange();
                            if (range.getEndOffset()==targetEnd && range.getLength()>longest &&
                                    expr.getConeTypeOrNull() instanceof ConeClassLikeType type) {
                                var scope = org.jetbrains.kotlin.fir.resolve.ScopeUtilsKt.scope(type,module.getSession(),
                                        module.getScopeSession(),
                                        org.jetbrains.kotlin.fir.scopes.CallableCopyTypeCalculator.DoNothing.INSTANCE,
                                        FirResolvePhase.BODY_RESOLVE);
                                if (scope!=null) {
                                    longest=range.getLength();
                                    var items = new ArrayList<Map<String,Object>>();
                                    String prefix = content.substring(wordStart,cursor).toLowerCase(Locale.ROOT);
                                    boolean called = content.substring(wordEnd).stripLeading().startsWith("(");
                                    for (var name : scope.getCallableNames()) {
                                        if (name.isSpecial() || !name.asString().toLowerCase(Locale.ROOT).startsWith(prefix)) continue;
                                        scope.processFunctionsByName(name, symbol->{
                                            member(symbol,items,called);
                                            return kotlin.Unit.INSTANCE;
                                        });
                                        scope.processPropertiesByName(name, symbol->{
                                            member(symbol,items,called);
                                            return kotlin.Unit.INSTANCE;
                                        });
                                        if (items.size()>=180) break;
                                    }
                                    items.sort(Comparator.comparing(x->x.get("label").toString()));
                                    result.put("receiver",typeName(type));
                                    result.put("items",items);
                                }
                            }
                        }
                        if (action.equals("definition") && element instanceof FirResolvedNamedReference ref &&
                                psi(ref.getSource()) instanceof KtNameReferenceExpression token &&
                                token.getTextRange().getStartOffset()==wordStart && token.getTextRange().getEndOffset()==wordEnd) {
                            var symbol=ref.getResolvedSymbol();
                            var decl=psi(symbol.getSource());
                            if (decl instanceof KtNamedDeclaration named && named.getNameIdentifier()!=null) {
                                String location = named.getContainingKtFile().getVirtualFilePath();
                                Path file = Path.of(location);
                                if (file.startsWith(mirror)) {
                                    var range=named.getNameIdentifier().getTextRange();
                                    String relative = mirror.relativize(file).toString().replace('\\','/');
                                    long line = named.getContainingKtFile().getText().substring(0,range.getStartOffset())
                                            .chars().filter(ch->ch=='\n').count()+1;
                                    result.put("definition",Map.of("path",relative,"start",range.getStartOffset(),
                                            "end",range.getEndOffset(),"line",line,"detail",token.getText()));
                                }
                            } else if (symbol instanceof FirCallableSymbol<?> callable) {
                                var id = callable.getCallableId();
                                if (id.getClassId()!=null) {
                                    String owner=id.getClassId().asSingleFqName().asString();
                                    String name=callable.getName().asString();
                                    String summary=callableSignature(callable);
                                    result.put("owner",owner);
                                    result.put("name",name);
                                    result.put("detail",summary);
                                    result.put("signature","/* Kotlin compiler API */\nclass "+owner+" {\n    "+summary+"\n}\n");
                                }
                            }
                        }
                        element.acceptChildren(this,unused);
                        return null;
                    }
                }, null);
            }
            return result;
        } finally {
            grouped.flush();
            Disposer.dispose(disposable);
        }
    }
    private static String typeName(ConeKotlinType type) {
        if (type == null) return "?";
        return type.toString().replace("kotlin/collections/","").replace("kotlin/","").replace('/','.');
    }
    private static String callableSignature(FirCallableSymbol<?> callable) {
        String name=callable.getName().asString();
        String type=typeName(callable.getResolvedReturnType());
        if (!(callable instanceof FirNamedFunctionSymbol fn)) return "val "+name+": "+type;
        var params = new StringJoiner(", ");
        for (var param : fn.getValueParameterSymbols())
            params.add(param.getName().asString()+": "+typeName(param.getResolvedReturnType()));
        return "fun "+name+"("+params+"): "+type;
    }
    private static void member(FirCallableSymbol<?> callable, List<Map<String,Object>> items, boolean called) {
        var visibility=callable.getResolvedStatus().getVisibility().toString();
        if (!visibility.equals("public") || callable.getName().isSpecial()) return;
        String name=callable.getName().asString();
        StringBuilder insert=new StringBuilder(name);
        var fields=new ArrayList<Map<String,Integer>>();
        boolean method=callable instanceof FirNamedFunctionSymbol;
        if (!called && callable instanceof FirNamedFunctionSymbol fn) {
            insert.append('(');
            for (var param : fn.getValueParameterSymbols()) {
                if (!fields.isEmpty()) insert.append(", ");
                int start=insert.toString().getBytes(StandardCharsets.UTF_8).length;
                insert.append(param.getName().asString());
                fields.add(Map.of("start",start,"end",insert.toString().getBytes(StandardCharsets.UTF_8).length));
            }
            insert.append(')');
        }
        items.add(Map.of("label",name,"detail",callableSignature(callable),"documentation",
                callable.getCallableId().asSingleFqName().asString()+" · K2","kind",method?"method":"field",
                "insert",insert.toString(),"fields",fields,"priority",0));
    }
    private static final class EditorMessages implements MessageCollector {
        final List<Map<String,Object>> items = new ArrayList<>();
        final Map<Path,String> texts = new HashMap<>();
        final Path mirror;
        String failure="";
        boolean errors;
        EditorMessages(Path mirror) { this.mirror=mirror; }
        public void clear() { items.clear(); errors=false; failure=""; }
        public boolean hasErrors() { return errors; }
        public void report(CompilerMessageSeverity severity,String message,CompilerMessageSourceLocation location) {
            if (!severity.isError() && !severity.isWarning()) return;
            errors |= severity.isError();
            if (severity.isError()) failure=message.substring(0,Math.min(512,message.length()));
            if (location==null || location.getPath()==null || items.size()>=300) return;
            Path file=Path.of(location.getPath()).normalize();
            if (!file.startsWith(mirror) || !file.toString().endsWith(".kt")) return;
            String source=texts.get(file);
            if (source==null) {
                try { source=Files.readString(file); }
                catch (IOException e) { return; }
                texts.put(file,source);
            }
            int line=Math.max(1,location.getLine()),start=0;
            for (int i=1;i<line;++i) {
                start=source.indexOf('\n',start)+1;
                if (start==0) break;
            }
            start=Math.min(source.length(),start+Math.max(0,location.getColumn()-1));
            int end=start;
            if (location.getLineEnd()==line && location.getColumnEnd()>location.getColumn())
                end=Math.min(source.length(),start+location.getColumnEnd()-location.getColumn());
            else while (end<source.length() && Character.isJavaIdentifierPart(source.charAt(end))) ++end;
            String code="kotlin";
            if (message.startsWith("[") && message.indexOf(']')>1) {
                code=message.substring(1,message.indexOf(']'));
                message=message.substring(message.indexOf(']')+1).stripLeading();
            }
            items.add(Map.of("path",mirror.relativize(file).toString().replace('\\','/'),"line",line,
                    "start",start,"end",end,"severity",severity.isError()?"error":"warning","code",code,
                    "message",message.substring(0,Math.min(1024,message.length()))));
        }
    }
    public static void main(String[] args) throws Exception {
        var symbols = new ImpulseKotlin();
        int at = List.of(args).indexOf("selection");
        if (at >= 2) {
            symbols.selectedFile = Integer.parseInt(args[at + 1]);
            symbols.selectionStart = Integer.parseInt(args[at + 2]);
            symbols.selectionEnd = Integer.parseInt(args[at + 3]);
        }
        symbols.index(Path.of(args[0]), Path.of(args[1]));
    }
}
