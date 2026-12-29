# Scope of the preview

The priority is a fast loop from editing to inspecting a result. These are the boundaries to consider before moving a large project into Impulse.

| Area | Available | Work ahead |
| --- | --- | --- |
| Editing | Work in two groups, pin tabs, jump to recent locations, save live templates and selectively restore local changes | More than two groups, detachable windows and collaborative sessions |
| Cradle analysis | Follow callers and affected tests, preview parameter changes, test editable guide examples | More refactorings for complex signatures and dynamic calls |
| Cradle debugging | Inspect values from a selected run, step recorded calls, run to the cursor, use conditions and replay a failure | Pause and change a running native process |
| Search and analysis | Navigate 50,000-file folders, find symbols in unopened files, page through matches, select replacements, pause indexing and opt in to separate local search and JVM symbol caches on desktop | Track changes outside a workspace and scale beyond the in-memory token limit |
| Java and Kotlin | Use named run profiles, attach to a local JVM, inspect threads and evaluate expressions. Sync Java and Kotlin, check unsaved changes, follow type hierarchies, preview renames and signature edits across overrides, move classes and safely delete declarations within supported scopes | External library overrides, generated source, Android variants and further Windows validation |
| Frameworks and SQL | [Follow Spring requests and dependencies, inspect live Actuator data, explore schema diagrams and bind SQL parameters in SQLite or local PostgreSQL on Mac](docs/IDE-SERVICES.md) | Advanced Spring conditions, ORM mapping and broader database support |
| Plugins | [Write and test private extensions in Cradle](docs/IDE-PLUGINS.md), inspect project scopes, add syntax and file navigation for languages such as Python and Rust, design interactive tool windows and inline notes, capture UI tests and replay them offline | Semantic language servers, debugger providers and a registry |
| Profiling | [Compare recordings](docs/IDE-PROFILER.md), attach to a local JVM, follow callers and hot lines, inspect CPU samples, allocations, locks and retained heap data, sample native Cradle on Mac | Long recordings, native allocations and remote profiling |
| Gradle and Maven | Discover tasks, run builds and tests, sync modules and debug JavaExec or Maven main classes with resolved classpaths | Composite builds, variant selection, arbitrary task configuration and remote launch orchestration |
| Git | Review changes, resolve text conflicts, use history, linked checkouts, branches, remotes and GitHub reviews on Mac | More visual workflows for submodules and binary merges. Use the terminal for the wider Git command set. |
| Relay | Snapshot selected files, compare tests, create parallel Git worktrees, resolve conflicts with sample outputs, check outgoing commits with saved peers, stream changes and query context | Shared network hosting and broader evidence from non-Cradle test runners |
| Distribution | Offline HTML, an Apple silicon application and portable Windows x64 and ARM64 previews | Notarized installers and more native targets |

## How close is Impulse to IntelliJ IDEA?

For Cradle, try a complete change in Impulse. Open the Pendulum project, change a calculation, trace a failing test, inspect a live value and capture a UI regression. For a JVM project, check the workflows below before switching editors. Support varies by language and platform. This comparison covers capabilities, with no performance or feature-count score.

| Workflow | What the Impulse checks exercise | Where IntelliJ IDEA still covers more |
| --- | --- | --- |
| Navigate and change code | Open a Java call across modules, distinguish same-arity overloads, preview checked Java and Kotlin refactorings, leave other uses alone | [Refactorings](https://www.jetbrains.com/help/idea/refactoring-source-code.html) across class hierarchies, packages and languages |
| Import and debug a build | Sync a two-module Gradle project, resolve a JAR, pause in the library and run a 2,002-source build and guard incomplete projects | [Gradle integration](https://www.jetbrains.com/help/idea/gradle.html) across linked builds, dependencies and build settings |
| Detect mistakes | Compiler output, Cradle test feedback, named inspection profiles and grouped fixes | [Inspection profiles and quick fixes](https://www.jetbrains.com/help/idea/code-inspection.html) for large JVM projects |
| Develop services | Trace a request to a bean, inspect profile values and run SQL queries | [Spring tooling](https://www.jetbrains.com/help/idea/spring-support.html) for beans, configuration and application structure |
| Diagnose performance | Cradle timings and native CPU samples, JFR recordings, heap dump analysis, time ranges and flame graphs | [JVM profiling](https://www.jetbrains.com/help/idea/profiler-intro.html) for CPU and allocation analysis |

To reproduce the Mac checks, run `npm test`, `npm run test:mac` and `npm run test:jvm` with the toolchains in [the contributor guide](CONTRIBUTING.md). Inspect [the Gradle fixture](native/ide/tests/JVMFixtures.swift) and [the editor walkthrough](native/ide/tests/JVMWorkbench.js). The fixture deliberately fails if the debugger runs custom Gradle task actions. The editor tests include disposable overloads, a 2,002-file project and explicit partial-index cases. The [large-folder search fixture](native/ide/tests/Search.py) uses 10,000 files in a temporary directory. Repeat the workflow in a representative repository before migrating.

Impulse uses its own project and editor model. It has no IntelliJ plugin compatibility layer. Test a representative project, build, debugger session and Git operation before relying on it for daily work.
