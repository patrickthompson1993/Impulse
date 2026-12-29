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
import org.jetbrains.kotlin.fir.expressions.impl.FirResolvedArgumentList;
import org.jetbrains.kotlin.fir.references.FirResolvedNamedReference;
import org.jetbrains.kotlin.fir.symbols.impl.*;
import org.jetbrains.kotlin.fir.types.FirResolvedTypeRef;
import org.jetbrains.kotlin.fir.visitors.FirVisitor;
import org.jetbrains.kotlin.lexer.KtTokens;
import org.jetbrains.kotlin.load.kotlin.TypeMappingMode;
import org.jetbrains.kotlin.psi.*;
import org.jetbrains.kotlin.resolve.jvm.JvmClassName;
import org.jetbrains.kotlin.util.PerformanceManager;

public final class ImpulseKotlin {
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
    private final Map<Path, Integer> javaFiles = new HashMap<>();
    private final Map<Site, Symbol> javaMethods = new LinkedHashMap<>();
    private final Map<KtValueArgument, KtParameter> argumentTargets = new IdentityHashMap<>();
    private FirJvmTypeMapper mapper;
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

    private void scan(FirFile file) throws IOException {
        Integer index = files.get(Path.of(file.getSourceFile().getPath()).toRealPath());
        if (index == null) throw new IOException("Unexpected Kotlin compilation unit.");
        file.accept(new FirVisitor<Void, Void>() {
            @Override public Void visitElement(FirElement elem, Void unused) {
                if (elem instanceof FirSimpleFunction fn && psi(fn.getSource()) instanceof KtNamedFunction decl) {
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
        StringJoiner exports = new StringJoiner(",", "[", "]");
        for (var m : symbols.values()) {
            if (m.declaration == null || !m.complete) continue;
            addImports(m, overloads.getOrDefault(m.qualified, 0) > 1);
            int flag = m.variable ? (m.eligible ? 2 : 3) : (m.eligible ? 1 : 0);
            StringJoiner sites = new StringJoiner(",", "[" + flag + ",", "]");
            sites.add(m.declaration.json(false));
            for (var site : m.uses) sites.add(site.json(m.sharedImports.contains(site)));
            rows.add(sites.toString());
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
        return "{\"methods\":" + rows + ",\"signatures\":" +
                (rows.length() + signatures.length() + interop.length() < 8 * 1024 * 1024 - 64 ? signatures : "[]") + interop + "}";
    }

    private static String decode(String line) {
        return new String(Base64.getDecoder().decode(line), StandardCharsets.UTF_8);
    }
    private void index(Path input, Path output) throws Exception {
        // The launcher owns this temporary directory and removes it even
        // when the compiler is cancelled or fails before the frontend starts.
        Path mirror = Files.createDirectory(input.getParent().resolve("kotlin-snapshot"));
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
    public static void main(String[] args) throws Exception {
        new ImpulseKotlin().index(Path.of(args[0]), Path.of(args[1]));
    }
}
