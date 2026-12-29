# Scope of the preview

The priority is a fast loop from editing to inspecting a result. These are the boundaries to consider before moving a large project into Impulse.

| Area | Available | Work ahead |
| --- | --- | --- |
| Cradle debugging | Inspect values from a selected run, step recorded calls, use conditions and replay a failure | Pause and change a running native process |
| Java and Kotlin | Index local source, navigate declarations, preview renames, run local tools and inspect supported direct launches over JDI | Full classpath resolution, compiler-aware overloads and safe refactors across dependencies |
| Gradle | Discover tasks, run builds and tests, inspect test output | Import complex module models, synchronize dependencies and attach to arbitrary tasks |
| Git | Review changes, resolve text conflicts, use history, linked checkouts, branches, remotes and GitHub reviews on Mac | More visual workflows for submodules and binary merges. Use the terminal for the wider Git command set. |
| Relay | Snapshot selected files, compare tests, create parallel Git worktrees, resolve conflicts with sample outputs, check outgoing commits with saved peers, stream changes and query context | Shared network hosting and broader evidence from non-Cradle test runners |
| Distribution | Offline HTML, an Apple silicon application and portable Windows x64 and ARM64 previews | Notarized installers and more native targets |

Impulse uses its own project and editor model. It has no IntelliJ plugin compatibility layer. Test a representative project, build, debugger session and Git operation before relying on it for daily work.
