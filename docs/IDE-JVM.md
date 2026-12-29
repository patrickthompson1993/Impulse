# Java, Kotlin and Gradle in Impulse

Open a folder containing your application, then open a Java or Kotlin source file. Choose **Run → JVM tools and tasks** (⌘⌥J on Mac) to see index progress, compiler output and build actions.

## Get compiler resolution on Mac

1. Open **Run → JDK, Kotlin and Gradle toolchains** and check the detected paths. Use a full JDK. For Kotlin, install the command-line SDK with its `lib` folder. For a Gradle build, use the configured Gradle installation or your project's wrapper.
2. Open **Run → Edit run configurations**. Use the direct compiler for a simple source folder. Select Gradle when your project needs its dependencies or source sets.
3. Save changes and choose **Run → Sync JVM project**. Trust only projects you intend to run. Gradle sync evaluates build scripts and compiles project classes. A successful sync lists compiler-linked declarations in the JVM panel.
4. Place the caret on a declaration or use. Try **Go to definition** (⌘B), **Find usages** (Shift F12), or **Rename symbol** (F2).

The desktop host checks `JAVA_HOME`, `KOTLIN_HOME`, `GRADLE_HOME`, common installation folders and `~/Library/Application Support/Impulse/Toolchains`. The compiler helpers were exercised with JDK 21, Kotlin 2.2.21 and Gradle 8.14.3. Kotlin analysis uses K2 frontend APIs from the installed SDK. An incompatible SDK can still provide a working command-line compiler while semantic sync fails. Check JVM output before refactoring.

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

- javac resolves Java overloads, method references, static imports, locals, parameters and private fields. Rename is limited to eligible declarations such as private methods and non-overriding final methods.
- K2 resolves Kotlin calls, named arguments, template expressions and callable references. Open and overridden members, operator syntax, import aliases, annotations and unsupported generated references can prevent a checked rename.
- Reflection, generated sources outside the index and downstream consumers outside the open folder are outside the proof. A failed compiler check leaves files unchanged. Review JVM output, refresh changed files and sync again.
- Browser and desktop builds without native JVM tools offer highlighting, completion, local navigation and explicitly labeled text previews for unambiguous matches. Use a compiler-enabled build to resolve overloads.

## Work with large projects

The first scan loads sources in batches, yields between chunks and publishes a consistent snapshot. Later checks reuse unchanged file indexes. The JVM panel shows updated and reused counts and elapsed indexing time. **Pause** leaves a partial index usable for browsing. **Resume** retries the scan and reuses previously loaded files.

The index targets up to 10,000 JVM source and build files, 32 million UTF-16 code units and 2.5 million tokens. The active file gets priority. A truncated listing or unreadable file can also make the index partial. Open a smaller root or correct file access and choose **Retry index**. A partial index disables project rename and direct compilation. Saved Gradle builds can still run against the full folder if files were omitted for size. Read failures require attention first.

## Verify a local build

From a development checkout with the IDE build dependencies installed, run the following commands. Browser tests use a disposable in-memory project. Desktop fixtures create temporary folders and copy the app before driving the editor.

```sh
python3 -B tools/ide.py
node tests/ide-jvm.mjs
node tests/ide-jvm-incremental.mjs
bash tools/build-ide-mac.sh
python3 -B native/ide/tests/JVMWorkbench.py dist/Impulse.app
```

The incremental benchmark reports the first index, the 95th percentile for 30 one-file updates and the corresponding check including synchronous UI refresh. It excludes disk loading, animation frames, painting and JVM startup. Compare repeated runs on the same machine and fixture.
