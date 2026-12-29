# Java, Kotlin, Gradle and Maven in Impulse

Open a folder containing your application, then open a Java or Kotlin source file. Choose **Run → JVM tools and tasks** (⌘⌥J on Mac) to see index progress, compiler output and build actions.

The desktop workflows below have been exercised on macOS. Windows is a preview with portable JVM tooling. A real Windows session has yet to be verified. The browser edition provides source indexing and editing. Compiler, build and debugger operations need a desktop host and local toolchains.

## Get compiler resolution on Mac

1. Open **Run → JDK, Kotlin, Gradle and Maven toolchains** and check the detected paths. Use a full JDK. For Kotlin, install the command-line SDK with its `lib` folder. Gradle and Maven can use the project's wrapper or an installed distribution.
2. Open **Run → Edit run configurations**. Use the direct compiler for a simple source folder. Select Gradle or Maven when the project needs dependencies or source sets. If a project has both builds, choose explicitly. Impulse defaults to Gradle.
3. Save changes and choose **Run → Sync JVM project**. Trust only projects you intend to run. Sync can execute project scripts, wrappers and plugins, resolve dependencies and compile classes. A successful sync lists compiler-linked declarations in the JVM panel.
4. Place the caret on a declaration or use. Try **Go to definition** (⌘B), **Find usages** (Shift F12), or **Rename symbol** (F2).

The Mac host checks `JAVA_HOME`, `KOTLIN_HOME`, `GRADLE_HOME`, `MAVEN_HOME`, `M2_HOME`, common installation folders and `~/Library/Application Support/Impulse/Toolchains`. The compiler helpers were exercised with JDK 21, Kotlin 2.2.21, Gradle 8.14.3 and Maven 3.9.16. Kotlin analysis uses K2 frontend APIs from the installed SDK. An incompatible SDK can still provide a working command-line compiler while semantic sync fails. Check JVM output before refactoring.

## Check unsaved code as you type

1. Sync a trusted desktop project as above. Run **Toggle live JVM analysis** from the command palette. The first pass starts a local compiler process and gives it a temporary copy of your Java and Kotlin buffers, including unsaved edits.
2. In a Java method with a `List<String> values` parameter, type `values.get(0).`. Impulse offers members of `String`. Type `substring(` for parameter help. The compiler can suggest a candidate overload while a call is incomplete. Kotlin uses K2 for receiver and call types.
3. Try **Go to definition** on `substring`. The library viewer opens source from the JDK or an available dependency source archive. If source is unavailable it displays a read-only compiler API. Use the viewer’s search field to find other members.
4. Remove an import, then use **Quick fix** on the diagnostic in **Problems**. Select a candidate when multiple packages match. Impulse can add several unambiguous imports together. **Optimize imports** previews cleanup of the current file. The compiler checks a temporary copy before showing the diff. Fix outstanding compile errors first if the proposed change is rejected.
5. Apply the preview to your editor buffer or close it to leave the code untouched. Undo works before you save. Run **Toggle live JVM analysis** again to stop the compiler.

The Java worker rechecks changed files, transitive consumers and any files still awaiting a successful compile. Type-set changes can trigger a full pass. Projects containing Kotlin use a full mixed-language pass. Analysis uses a combined classpath from the last sync. Run the actual Gradle or Maven build to check module boundaries, generated code, annotation processors and project-specific compiler options. Sync again after changing build files, moving files or adding sources.

Live analysis accepts up to 4,096 synced Java and Kotlin files, 2 MiB per file and 16 MiB total. These are separate from the larger source index limits below.

## Debug a Maven app across modules

Open **JVM toolchains → Maven example** or open the folder that contains the root `pom.xml` of your own project. The example uses JDK 17 or later, Maven 3.9 and two modules. The `app` module calls `core`, which uses Apache Commons Lang. Its JUnit 5 test depends on both modules. The first build needs repository access. Once dependencies and plugins are available locally, you can enable **Offline**.

1. Choose **Sync project**. Impulse runs `test-compile` and shows the resolved modules, source folders, dependencies and JARs. Look for `dev.example:app → dev.example:core`. Check the JVM log for a compiler error before trying to refactor.
2. Choose **Configure**. Select `dev.example.App` and enter `["Impulse"]` for program arguments. **Run** prints `Welcome, IMPULSE`. Both **Run** and **Debug** use the selected module’s runtime classpath and the local JDK.
3. In `App.java`, use **Go to definition** on `greet`. Click the gutter beside the return statement in `Core.java`. **Debug** stops there with the uppercase result visible. Resume to finish.
4. Set **Test filter** to `AppTest#greets`. Choose **Test** and inspect the Surefire result. Clear the filter to run every unit test. A filter with no fresh results fails explicitly.
5. Choose **Maven phases** in the JVM panel. Pick **package** to run the unit tests and produce JARs, or **verify** to include the configured integration checks. The picker also offers `validate`, `compile`, `test-compile` and `test`. Use the terminal for other plugin goals.
6. In `Core.java`, select `greet` and press F2. Try `salute`. Check the preview for the declaration, caller and unit test. Undo the accepted change to restore all three buffers.

Sync and launch read Maven’s resolved model through a temporary Maven 3 extension. Checked refactors rebuild each affected source set in a temporary copy in dependency order. The check separates production and test dependencies, substitutes fresh outputs for the original module classes and checks the compiler bindings again. It does not run tests or reproduce custom code generation. Run **Build** before shipping. If a generated file falls outside every indexed source root, Impulse stops the checked edit.

In a browser, open the IDE with `#maven` for the same six-file example. Run commands open a local command preview. Use a desktop build for native compilation and breakpoints.

## Debug Java and Kotlin

Set a breakpoint in the gutter and start **Debug**. With no breakpoints a launched program stops in `main`. Use **Step Into**, **Step Over**, **Step Out** or **Run to Cursor**. Pick an executable line in a loaded class for the latter. If the line is blank, ambiguous or unavailable, Impulse keeps the program paused.

Choose **Pause** to inspect a running program. The thread picker shows up to 128 suspended threads with stack frames, including the thread that hit the breakpoint. Select one to inspect its frames and evaluate watches. **Resume** continues the process. Stepping and **Run to Cursor** follow the selected thread.

**Pause on exceptions** defaults to uncaught exceptions. Set it in the run configuration, in the Attach dialog or during debugging. Choose **Caught**, **Caught and uncaught** or **None** to change which exceptions stop execution. A caught exception shows its class and message, with **Go to catch** when Impulse can locate the handler in your project. The probe skips internal caught exceptions when it finds no application frame in the first 32 frames or at the throw and catch sites.

Right-click a gutter breakpoint to configure it. **Every N hits** counts visits before checking the condition. For example, set it to `10` and use `speed > 12 && samples.length > 0` to inspect only high speeds on every tenth visit. Add a log message such as `speed {speed}, first {samples[0]}` to log without stopping. Use `{{` and `}}` for literal braces. An invalid condition at a stopping breakpoint pauses with a diagnostic. A broken logpoint reports the error and continues.

Choose a frame in the Debug panel to see its variables and editor annotations. Select code and choose **Run → Evaluate Expression** or type in the evaluator. Press Enter to inspect once or Shift+Enter to pin a watch. Up to 31 watches can follow stack frame changes and later stops in this workspace. Expressions support locals, fields, array indices, lengths, arithmetic, comparisons, short-circuit logic and conditional expressions. The evaluator reads the suspended VM without invoking getters, methods or constructors. Assignment and increment are unavailable. A missing local may require recompiling with debug information.

For a JVM you start yourself, open the matching source folder. Start the process with a loopback JDWP listener, for example `java -agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:5005 -cp out app.Main`. Set a breakpoint and choose **Run → Attach to Local JVM**. Use port `5005` or the port you started it with. The IDE connects only to `127.0.0.1`, skips compilation and leaves input and output in the original terminal. **Detach** resumes the process without terminating it.

## Try a checked rename

Create two files in an empty local folder.

`Motion.kt`

```kotlin
package relay

fun tap(n: Int) = n * 2
fun tap(n: Double) = n * 3
```

`Use.kt`

```kotlin
package demo

import relay.tap

fun release() = tap(1.5)
fun caption() = "tap = ${tap(n = 3.5)}"
val launch: (Double) -> Double = ::tap
fun count() = tap(1)
```

Select `tap` in `release` and press F2. Choose **Sync and continue** if prompted. Enter `bounce` and choose **Review**. The preview should keep the original import for `count`, add `import relay.bounce` and change the double overload, its two calls and its callable reference. The literal text `tap = ` stays the same.

Impulse compiles a temporary copy including indexed test sources. It resolves every changed location again to check that calls still bind to the intended declaration. The preview reports which compiler verified the result. **Apply changes** updates unsaved editor buffers. One undo restores all files together. Run your tests before saving.

- javac resolves Java overloads, method references, static imports, locals, parameters and private fields. Individual method renames include eligible private methods and non-overriding final methods.
- K2 resolves Kotlin calls, named arguments, template expressions and callable references. Operator syntax, import aliases, annotations and unsupported generated references can prevent a checked rename.
- Reflection, generated sources outside the index and downstream consumers outside the open folder are outside the proof. A failed compiler check leaves files unchanged. Review JVM output, refresh changed files and sync again.
- Browser and desktop builds without native JVM tools offer highlighting, completion, local navigation and explicitly labeled text previews for unambiguous matches. Use a compiler-enabled build to resolve overloads.

## Jump to a class or method

Open a Java or Kotlin file, a Gradle script or a Maven POM. Use **Navigate → Go to JVM class** or **Go to JVM method** in the browser or desktop IDE. Search runs over the current project index, including unsaved source changes. It works before a compiler sync.

- Try `NP` for `NumberParser`, `relay.Gauge` for one package or `Outer.Inner` for a nested class.
- Try `Parser#read(int, String)` for one overload. Use the parameter types as written, including generic arguments. Use `read()` for zero parameters.
- Add a path fragment after a space to narrow a module, as in `Meter#rA logic`. Use `*` between name fragments. Add `:42` at the end to open line 42 of the matching file.
- The list shows up to 80 matches. Use ↑ and ↓ or Page Up and Page Down to inspect signatures. Press Enter to jump. A **Partial index** label means files outside the current index are missing from the results.

## Navigate a hierarchy and refactor related methods

After syncing a Java and Kotlin project, use **Go to Definition** or **Find Usages** on a top-level class or interface in either language. Imports, constructor names, class literals and generic type arguments link to the declaration. For example, a Kotlin `Gauge(n)` and `List<Gauge>` resolve to the same Java `relay.Gauge` and exclude `other.Gauge`. The match uses compiler identities. Use the declaration's original spelling when navigating. Aliases and generated classes may be missing, and mixed-language type renames are disabled.

1. Open a Java or Kotlin source, select a project class or interface and choose **Navigate → JVM Type Hierarchy**. Sync when prompted. The view lists supertypes, subtypes and declared methods. Type a name, signature or file path to filter the results. Press Enter to open the first match.
2. Select a method declaration or a call. **Navigate → Go to JVM Implementations** shows concrete implementations below that declaration. Use **Show hierarchy** for overridden methods and abstract declarations.
3. Press F2 on an eligible method. For example, if `Lens.scale(int)` has two overrides, the prompt should list three related declarations. Rename to `amplify` to change the interface, both implementations, their calls and `super.scale(...)` together. A separate `scale(String)` overload keeps its name.
4. To change parameters instead, use **Change Signature**. Look for the declaration and call counts. Add `boost` with type `int` (Kotlin `Int`) and call value `3`, then move it above `value`. Impulse updates the interface, both implementations and known callers. Java calls become `scale(3, value)`. Kotlin calls to Kotlin methods preserve evaluation order with `scale(value = value, boost = 3)`. You can remove a parameter only when every related implementation leaves it unused and every dropped argument can be discarded safely.
5. Check the preview before applying. Impulse recompiles the proposed sources and compares compiler references, declaring types, argument positions and override relationships. An unresolved parent, library contract such as `Runnable.run`, unsupported member or changed binding can block the edit. Check reflective and external callers separately. **Undo** restores all edited buffers together.

The hierarchy represents compiler-resolved declarations in project sources. Library sources, generated members and types unavailable in the index can make the view incomplete. The desktop compiler requires a current sync. The lightweight browser index cannot verify dynamic dispatch.

## Rename a type and its file

In a saved, single-language project, select a top-level class or interface and invoke **Rename**. If the file and type have the same name, the preview includes the new file name. A collision or stale file version stops the operation.

**Rename file and edit** moves the file on disk and updates references in the editor. Save all changed files together so the public Java type matches its file name. Before saving, **Undo** reverses the move and the grouped edits. **Redo** reapplies both. Check string lookups, reflection, external clients and launch configurations separately.

## Extract a calculation

Select just `value * factor` in the following Kotlin function and press Command + Option + M. Choose **Sync and continue**, enter `calculateGain` and select **Review**.

```kotlin
fun gain(value: Int, factor: Int): Int = value * factor + 1
```

The preview shows a typed call and a new helper.

```kotlin
fun gain(value: Int, factor: Int): Int = calculateGain(value, factor) + 1

private fun calculateGain(value: Int, factor: Int): Int = value * factor
```

For Java the same command creates a private static method. The compiler resolves the result type and the selected references, including supported inferred locals. The second compilation checks the helper, the call and each captured input. Use arithmetic, comparisons or text expressions over primitive or string locals and parameters. Keep calls, field reads, updates and unsupported nullable values outside the selection. The selection must be one expression, with up to 32 distinct inputs.

For a local calculation, select a return expression or local initializer and use **Refactor → Extract Variable**. A Java selection such as `value * factor` in `return value * factor + 1;` becomes `final int subtotal = value * factor; return subtotal + 1;` if you name it `subtotal`. Impulse checks whether introducing a variable before the statement could change evaluation order. A conditional branch or the right side of a short-circuit operator can prevent extraction.

Use **Refactor → Inline Constant** on an immutable local initialized with a supported literal. Review the replacement of each use and the removal of the local declaration. Mutating locals and initializers with side effects require manual review.

**Refactor → Inline JVM Method** expands a small, private integer helper in its own file. For example, select `square` in `private fun square(a: Int): Int = a * a` or `private static int square(int a) { return a * a; }`. Review the updated calls, unchanged overloads and removed helper. Impulse recompiles the preview and verifies that copied variable references still resolve to the same declarations.

The current command handles a single arithmetic expression with decimal integers, parentheses, addition, subtraction and multiplication. It accepts direct calls with integer literals, integer parameters and Java primitive locals. A call like `square(++count)` is blocked because duplicating the argument would increment twice. Evaluate it in a local first. Check reflective uses separately and run the affected tests before saving.

## Move or delete a method

- **Refactor → Move JVM Declaration** shows eligible destinations in the same folder and package. Select a Java static method or a top-level Kotlin function. The preview includes affected callers. A move changes the JVM owner, so check external clients before saving. Use a single-language project with no file-level initialization or custom class initialization affecting the move.
- **Refactor → Safe Delete JVM Declaration** checks an unannotated private method or local function. Impulse opens references if the method still has callers. An eligible unused function and its adjacent documentation can be removed after checking the proposed sources in isolation. Check reflective entry points yourself.

## Change a signature across Java and Kotlin

Use a separate folder for this example. Save both files and choose **Sync JVM project**.

`Physics.kt`

```kotlin
package relay

fun scale(speed: Int, gain: Int) = speed * gain
fun scale(name: String) = name.length
fun speed() = 6
fun bounce() = scale(speed(), 3)
```

`Meter.java`

```java
package relay;

import static relay.PhysicsKt.scale;

final class Meter {
    int read() { return scale(2, 3); }
    int label() { return scale("spring"); }
}
```

1. Put the caret on `scale` inside `read` and choose **Code → Change signature** (⌘F6).
2. Move `speed` below `gain` using the arrow or Option + Down. **Add parameter** accepts an explicit type and a literal for each caller. An unused parameter can be removed when dropping its arguments is safe.
3. Choose **Preview changes**. Look for the javac + K2 confirmation. The Java caller should become `scale(3, 2)`. In Kotlin, `scale(speed = speed(), gain = 3)` keeps the original evaluation order. The String overload stays untouched.
4. **Apply changes** edits both buffers. Inspect the result, then save and test. One undo restores the previous signature and callers.

Java calls and Kotlin calls to Java use positional arguments. A reorder involving side effects stops before preview. Store intermediate values in primitive locals first. Kotlin calls to Kotlin can preserve evaluation order with named arguments, including nested calls. Defaults, variable argument lists, callable references, generated accessors, some JVM name mappings and comments between arguments can prevent a checked change.

Mixed projects use both compilers. javac identifies compiled Kotlin functions by owner and JVM parameter types. K2 links JVM calls back to Java source declarations. Impulse then checks that the candidate compiles and that retained references still resolve to the correct declarations. A successful compile alone does not prove that a different overload wasn't selected.

## Work with large projects

The first scan loads sources in batches, yields between chunks and publishes a consistent snapshot. Later checks reuse unchanged file indexes. The JVM panel shows updated and reused counts and elapsed indexing time. **Pause** leaves a partial index usable for browsing. **Resume** retries the scan and reuses previously loaded files.

The desktop project listing and JVM index target up to 50,000 files. The JVM index also limits itself to 32 million UTF-16 code units and 2.5 million tokens. The active file gets priority. A truncated listing or unreadable file can also make the index partial. Open a smaller root or correct file access and choose **Retry index**. A partial index disables project refactoring and direct compilation. Saved Gradle and Maven builds can still run against the full folder if files were omitted for size. Read failures require attention first.

## Verify a local build

From a development checkout with the IDE build dependencies installed, run the following commands. Browser tests use a disposable in-memory project. Desktop fixtures create temporary folders and copy the app before driving the editor.

```sh
python3 -B tools/ide.py
node tests/ide-jvm.mjs
node tests/ide-jvm-incremental.mjs
python3 -B native/ide/tests/JVMAnalysis.py
bash tools/build-ide-mac.sh
python3 -B native/ide/tests/JVMWorkbench.py dist/Impulse.app
python3 -B native/ide/tests/JVMWorkbench.py dist/Impulse.app --analysis-only
python3 -B native/ide/tests/JVMWorkbench.py dist/Impulse.app --debug-only
python3 -B native/ide/tests/JVMWorkbench.py dist/Impulse.app --threads-only
python3 -B native/ide/tests/JVMWorkbench.py dist/Impulse.app --attach-only
python3 -B native/ide/tests/JVMWorkbench.py dist/Impulse.app --hierarchy-only
python3 -B native/ide/tests/JVMWorkbench.py dist/Impulse.app --family-only
python3 -B native/ide/tests/JVMWorkbench.py dist/Impulse.app --types-only
python3 -B native/ide/tests/JVMWorkbench.py dist/Impulse.app --local-only
python3 -B native/ide/tests/JVMWorkbench.py dist/Impulse.app --inline-only
python3 -B native/ide/tests/JVMWorkbench.py dist/Impulse.app --method-only
```

The `--types-only` check builds three Gradle modules with the local JDK and Kotlin SDK. It checks navigation in both directions and verifies that same-named classes in different packages stay separate. To run the two-module Mac editor fixture, put Maven 3.9 on `PATH` and run `python3 -B native/ide/tests/JVMWorkbench.py dist/Impulse.app --maven-only`. The test uses a disposable Maven repository by default. Set `IMPULSE_MAVEN_TEST_REPO` to an isolated test cache to reuse downloaded artifacts between runs.

The incremental benchmark reports the first index, the 95th percentile for 30 one-file updates and the corresponding check including synchronous UI refresh. It excludes disk loading, animation frames, painting and JVM startup. Compare repeated runs on the same machine and fixture.

`JVMAnalysis.py` requires the JDK and Kotlin CLI on `PATH`. It exercises the compiler process directly, including a 1,024-file Java fixture with 20 incomplete member edits and a two-hop dependency break and repair. Its timings exclude process startup, request transport, the editor debounce and rendering.
