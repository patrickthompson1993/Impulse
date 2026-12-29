# Impulse for Cradle

A local IDE for macOS, Windows and the browser. Follow a value from a line of code into a running UI, save an interaction as a test, then trace the effect of an edit across connected projects.

[First run](docs/IDE.md) · [Visual plugin guide](docs/IDE-PLUGINS.md#build-a-visual-plugin) · [Cradle syntax](docs/SYNTAX.md) · [Build with GCC](docs/GCC.md) · [Connected projects](docs/RELAY.md) · [Build](#build-from-source) · [Contribute](CONTRIBUTING.md)

![Impulse showing Cradle source and an interactive UI preview](docs/preview.png)

## Try a change

Open the **Pendulum** sample and run `motion.main`. Its result is `3.84`. Jump from `steel.transfer` to the material library with **⌘B** on Mac or **Ctrl+B** elsewhere. Edit the rebound coefficient, run the tests and select a result to see the values from that execution beside the code.

To try a file of your own, create a Cradle project and enter this program.

```typescript
const double = (x: number) -> number -> x * 2
const main = () -> number -> double(21)

test "a pair" { double(2) == 4 }
```

Press **Shift twice** to search files, symbols and commands. Open **View → Keyboard shortcuts** to customize the bindings.

In the Pendulum example, put the cursor on `transfer`. **Navigate → Find affected tests** shows the five tests that depend on it. Pick a test, follow its calls across files, then choose **Show live values**. To try a change in isolation, press **Shift+F1** and edit a runnable example in the [Cradle language guide](docs/SYNTAX.md).

See the [Impulse handbook](docs/IDE.md#edit-and-navigate) for live templates, checked signature changes, split editors, snapshots and keyboard shortcuts.

![Cradle source with typed arrows in the Impulse editor](docs/arrows.png)

## What runs where

| Workflow | All editions | Mac with a local project |
| --- | --- | --- |
| Editing | Highlighting, completion, navigation, search, rename and refactoring previews, themes and custom keymaps | Native windows, menus and direct folder access |
| Cradle | Run, test, REPL, execution replay, live values, UI preview, captured interactions and WebAssembly builds | Bundled command-line compiler |
| Java, Kotlin, Gradle and Maven | Incremental source indexing, highlighting, suggestions, references and sample projects | [JDK and K2 compiler analysis, checked refactorings](docs/IDE-JVM.md), Gradle and Maven sync, task execution, test results, conditional breakpoints, watches and local JVM attach |
| Services and data | [Spring routes, beans and configuration, SQLite explorer and SQL console](docs/IDE-SERVICES.md) | Local Spring requests, SQLite copies, migration previews and read-only PostgreSQL sessions |
| Performance | [Cradle measurements, report comparison and flame graphs](docs/IDE-PROFILER.md) | Native Cradle CPU sampling, Java Flight Recorder, JVM attachment and heap dump analysis |
| Extensions | [Write Cradle plugins](docs/IDE-PLUGINS.md), try Python and Rust highlighting, run inspections, preview grouped fixes, design interactive diagrams and charts, capture UI tests and exchange tested plugin packs | Same SDK and native menus |
| Impulse Relay | Compare saved project snapshots and trace dependency paths | Multi-folder history, Git import/export, parallel copies, read-only MCP and live events |
| Development tools | Project import and ZIP export | Interactive terminal, Git graph, staging, branch and remote controls, conflict resolution and GitHub reviews |

The Windows preview adds native file and folder access, external file change detection, recovery and a local Cradle command-line compiler. Its desktop bridge also supports compiler analysis, Gradle and Maven, debugging, Flight Recorder and heap dump analysis. The JVM checks run through a portable host fixture and Chromium. Windows execution and WebView2 integration still need validation on Windows. See the [Windows guide](native/windows/README.md) for prerequisites.

This is an early release. See [the IntelliJ workflow comparison and current boundaries](ROADMAP.md) for the differences between source indexing and compiler-backed analysis, and between replay and live debugging.

## Build from source

Use Node.js 22.14+ with npm and Python 3.10+. Building the browser file uses the checked-in compiler and requires no npm package installation.

```sh
python3 -B tools/verify.py
npm run build
```

Open `dist/IDE.html` in a modern browser with WebAssembly, workers, IndexedDB and gzip decompression. It works offline. On an Apple silicon Mac running macOS 14 or later, install the Xcode command line tools. The Mac package command rebuilds the browser edition automatically.

```sh
npm run test:mac
```

This builds `dist/Impulse.app` and `dist/Impulse-macOS-arm64.zip` and verifies the extracted app. Local builds are ad hoc signed and have no Apple notarization. See the [Mac host guide](native/ide/README.md) for tool discovery. GitHub integration uses a separately installed, authenticated `gh`. Relay uses Node.js. Direct Java and Kotlin runs require local toolchains.

## Test and measure

Install Google Chrome for the browser checks. The tests use temporary repositories and a simulated GitHub API. They do not post reviews or push to GitHub.

```sh
npm ci --ignore-scripts
npm test
npm run bench
```

On Mac, run `npm run test:jvm` after the Mac build with a JDK, Kotlin and Gradle available. The [contribution guide](CONTRIBUTING.md) describes how to run a focused check.

### Windows x64 and ARM64

With Rust stable, the Windows SDK and Visual Studio C++ build tools installed, open a Developer PowerShell at the repository root. Use the Python launcher named `python` for these commands.

```powershell
npm run build:windows
npm ci --ignore-scripts
npm run test:windows
```

Extract the matching `dist/Impulse-Windows-*.zip`. Keep the files together and open `Impulse.exe`. The app needs Microsoft Edge WebView2 Runtime. The portable builds are unsigned. See the [Windows guide](native/windows/README.md) for verification, cross builds and the native launch test.

## Source and licenses

[Cradle modules](examples/IDE/README.md) define commands, editing transformations, trace and preview policies, JVM workflows and other IDE behavior. The custom editor and browser host use JavaScript and CSS. The Mac application uses Swift and a Java debugging helper. The Windows application uses Rust, Win32 and WebView2.

The original IDE source and examples use [Apache-2.0](LICENSE). The **Cradle compiler is proprietary**. Its [binary license](compiler/LICENSE) permits free personal and commercial use and redistribution of unchanged binaries with the required license and notices, including in forks. Compiler source and modification rights are reserved. See [NOTICE](NOTICE), [compiler checksums](compiler/SHA256SUMS), [third-party notices](compiler/THIRD_PARTY_NOTICES.txt) and the [font license](web/fonts/OFL.txt).
