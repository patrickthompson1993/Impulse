# How Impulse for Cradle works

Open the [user guide](../../docs/IDE.md) to start coding. To try changes to the editor itself, select the **IDE core** sample. Edits there run in a separate project. Rebuilding Impulse installs changes to its own behavior.

All editions use [the same entry point](index.html). The builder checks the Cradle programs and embeds their sources, a compiler compiled to WebAssembly, a numeric editor kernel, the local fonts and the browser host. It also checks the [Pendulum starter](Starter), the [interactive UI kit](../UI) and the [Relay simulation](Relay.cradle). No external editor engine or network connection is required for the example projects.

## Where to make a change

| Task | Cradle source | Platform code |
| --- | --- | --- |
| Add a menu action or shortcut | [Workbench](Workbench.cradle), [Frame](Frame.cradle) | [panels](host/panels.js), [editor](host/editor.js) |
| Change token colors or word boundaries | [Language](Language.cradle), [Kernel](Kernel.cradle) | [highlighter](host/highlighter.js), [editor CSS](host/code.css) |
| Change line editing or refactoring | [Editing](Editing.cradle), [Refactor](Refactor.cradle) | [text buffer](host/buffer.js), [refactor analysis](host/refactor.js) |
| Build a local extension | [Plugins](Plugins.cradle), [sample plugins](Plugins) | [manager](host/plugins.js), [worker](host/plugin-worker.js), [inspections](host/inspections.js) |
| Explore Spring and SQL | [Services](Services.cradle) | [workspace](host/services.js) |
| Record and compare performance | [Profiler](Profiler.cradle) | [profiles](host/profiler.js) |
| Navigate and save project files | [Navigator](Navigator.cradle), [Projects](Projects.cradle) | [search](host/search.js), [files](host/files.js) |
| Inspect an execution | [Debugger](Debugger.cradle), [Values](Values.cradle) | [debugger](host/debug.js), [live values](host/values.js) |
| Change a live preview or its test | [Preview](Preview.cradle), [UI types](../UI/ui.cradle) | [preview](host/preview.js), [website preview](host/site.js) |
| Add a palette | [Frame](Frame.cradle) | [theme manager](host/themes.js), [theme CSS](host/themes.css) |
| Change JVM execution or indexing | [JVM](JVM.cradle) | [index](host/jvm-index.js), [runner](host/jvm.js), [Mac tools](../../native/ide/JVMTools.swift) |
| Change interactive shells | [Terminal](Terminal.cradle) | [screen](host/terminal-buffer.js), [sessions](host/terminal.js), [Mac PTY](../../native/ide/Terminal.swift) |
| Review branches and history | [Projects](Projects.cradle) | [version control](host/version.js), [local Git](../../native/ide/LocalTools.swift) |
| Review a push or a merge conflict | [Repository](Repository.cradle) | [repository](host/repository.js), [conflicts](host/conflict.js), [remotes](host/remotes.js), [GitHub](host/github.js) |
| Compare connected projects | [Connections](Connections.cradle) | [map](host/connections.js), [Relay history](../../tools/relay/store.mjs), [MCP and SSE](../../tools/relay/transport.mjs) |

The [manifest](cradle.json) registers fourteen Cradle modules. The numeric kernel is compiled separately. Cradle implements command definitions, transformations, navigation rules, trace ordering and preview policies. JavaScript handles input, rendering, worker coordination and browser storage, including substantial editor logic. The native compiler is written in Rust. The [Mac shell](../../native/ide/README.md) supplies native windows, menus, workspace access and process integration in Swift. This is a working mixed-language IDE.

## Follow an edit

1. [Editor input](host/editor.js) updates the text buffer. The visible selection uses UTF-16 offsets. Compiler spans use UTF-8 bytes. Keep the conversion at the [runtime boundary](host/runtime.js).
2. [The compiler worker](host/worker.js) checks a project snapshot. The [runner](host/runner.js) coordinates results with the editor. A response for a superseded edit must never be presented as the current result.
3. [Live values](host/values.js) binds one run or test to the active file. Repeated calls have separate visit numbers. [Live UI](host/preview.js) keeps the last working view available while the editor reports a failed check.
4. A multi-file action builds proposed changes, displays a diff and groups the accepted edits for undo. For example, `Convert project to -> arrows` changes signature, match and callback tokens while leaving strings and comments alone.

## Build and verify

See the [build instructions](../../README.md#build-from-source) and [test script](../../tools/test.sh).
