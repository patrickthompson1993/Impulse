# Scope of the preview

The priority is a fast loop from editing to inspecting a result. These are the boundaries to consider before moving a large project into Impulse.

| Area | Available | Work ahead |
| --- | --- | --- |
| Editing | Work in two groups, pin tabs, jump to recent locations, save live templates and selectively restore local changes | More than two groups, detachable windows and collaborative sessions |
| Cradle analysis | Follow callers and affected tests, preview parameter changes, test editable guide examples | More refactorings for complex signatures and dynamic calls |
| Cradle debugging | Inspect values from a selected run, step recorded calls, run to the cursor, use conditions and replay a failure | Pause and change a running native process |
| Java and Kotlin | Index local source, navigate declarations, use named run profiles and inspect JDI frames. Sync Java calls with javac on Mac and preview eligible overload renames | Compiler-backed Kotlin analysis, hierarchy and mixed-language refactoring, automatic incremental indexing |
| Gradle | Discover tasks, run builds and tests, sync JVM modules and debug JavaExec main classes with resolved runtime classpaths on Mac | Composite builds, variant selection, arbitrary task configuration and attaching to existing processes |
| Git | Review changes, resolve text conflicts, use history, linked checkouts, branches, remotes and GitHub reviews on Mac | More visual workflows for submodules and binary merges. Use the terminal for the wider Git command set. |
| Relay | Snapshot selected files, compare tests, create parallel Git worktrees, resolve conflicts with sample outputs, check outgoing commits with saved peers, stream changes and query context | Shared network hosting and broader evidence from non-Cradle test runners |
| Distribution | Offline HTML, an Apple silicon application and portable Windows x64 and ARM64 previews | Notarized installers and more native targets |

## How close is Impulse to IntelliJ IDEA?

For Cradle, try a complete change in Impulse. Open the Pendulum project, change a calculation, trace a failing test, inspect a live value and capture a UI regression. For a JVM project, check the workflows below before switching editors. Support varies by language and platform. This comparison covers capabilities, with no performance or feature-count score.

| Workflow | What the Impulse checks exercise | Where IntelliJ IDEA still covers more |
| --- | --- | --- |
| Navigate and change code | Open a Java call across modules, distinguish same-arity overloads, preview a rename, leave other uses alone | [Refactorings](https://www.jetbrains.com/help/idea/refactoring-source-code.html) across class hierarchies, packages and languages |
| Import and debug a build | Sync a two-module Gradle project, resolve a JAR, pause in the library and run a 2,002-source build beyond the editor index | [Gradle integration](https://www.jetbrains.com/help/idea/gradle.html) across linked builds, dependencies and build settings |
| Detect mistakes | Syntax diagnostics, compiler output, Java call resolution, Cradle test feedback and suggested repairs | [Inspection profiles and quick fixes](https://www.jetbrains.com/help/idea/code-inspection.html) for large JVM projects |
| Develop services | Launch local programs, inspect stack traces, follow tests and connected Cradle services | [Spring tooling](https://www.jetbrains.com/help/idea/spring-support.html) for beans, configuration and application structure |
| Diagnose performance | Cradle trace timings and editor latency benchmarks | [JVM profiling](https://www.jetbrains.com/help/idea/profiler-intro.html) for CPU and allocation analysis |

To reproduce the Mac checks, run `npm test`, `npm run test:mac` and `npm run test:jvm` with the toolchains in [the contributor guide](CONTRIBUTING.md). Inspect [the Gradle fixture](native/ide/tests/JVMFixtures.swift) and [the editor walkthrough](native/ide/tests/JVMWorkbench.js). The fixture deliberately fails if the debugger runs custom Gradle task actions. The editor test changes one overload in a disposable copy. It also opens 2,002 Java files, runs a Gradle program that needs a class beyond the 1,800-file index and checks that incomplete renames and direct builds stay blocked. Repeat the workflow in a representative repository before migrating.

Impulse uses its own project and editor model. It has no IntelliJ plugin compatibility layer. Test a representative project, build, debugger session and Git operation before relying on it for daily work.
