# Impulse for Cradle

Impulse is a local IDE for writing, testing and tracing Cradle programs. Open `Impulse.app` on macOS 14 or later, `Impulse.exe` in the extracted Windows package, or `IDE.html` directly in a modern browser. The compiler, examples and language guide work offline.

[First run](#first-run) · [Write a function](#write-a-function) · [Themes](#themes) · [Java, Kotlin and Gradle](#java-kotlin-and-gradle) · [Live values](#live-values) · [Live UI](#live-ui) · [Website preview](#website-preview) · [Trace a ranked list](#trace-a-ranked-list) · [Explore the examples](#explore-the-examples) · [Save and build](#save-and-build) · [Git and GitHub](#local-git-on-mac) · [Impulse Relay](RELAY.md) · [Troubleshooting](#troubleshooting)

## Work across a project

Press Shift twice to run any of these actions.

| Goal | Where to start |
| --- | --- |
| Inspect Java and Kotlin overloads, sync Gradle or Maven and preview refactorings | [Sync JVM project](IDE-JVM.md) |
| Follow a Spring route to its bean and configuration, run a local request or query SQLite or PostgreSQL | [Spring Boot endpoints and beans](IDE-SERVICES.md) |
| Record a JVM application, drill into allocations or time a Cradle calculation | [CPU, memory and allocation profiler](IDE-PROFILER.md) |
| Design visual plugins, try Python and Rust syntax, write a formatter or inspection in Cradle | [Manage Cradle plugins](IDE-PLUGINS.md) |
| Apply checked fixes across selected files or export diagnostics | [Inspect code…](IDE-PLUGINS.md#inspect-a-whole-project) |

## First run

1. Start with **Pendulum**. If Impulse reopened other work, choose **View → Cradle language guide → Example projects**, select **Pendulum**, then **Open in new project**. Examples open as editable copies.
2. Select `motion.main` in the run target menu. Choose **Run → Run configuration**. The **Run** panel shows `3.84`.
3. Choose **Run → Run all tests**. Look for **6 of 6 passed**. The report separates tests executed now from results reused from a previous check.
4. Open `app/Motion.cradle`. Put the cursor on `steel.transfer` and press **Mod+B** to see the calculation in `lib/Steel.cradle`. With speed `2`, the collision retains `2 × 0.96 = 1.92`. Back in `motion.impulse`, mass `2` doubles the result to `3.84`.

**Mod** means ⌘ on Mac and Ctrl elsewhere. Press **Shift twice** to search files, symbols and actions. Use **Mod+Shift+P** to find an action by name. If the browser or operating system takes a key, use the menu or change it in **View → Keyboard shortcuts**. Some Macs need **Fn** for function keys.

### Learn from the code under the cursor

Place the cursor on a Cradle keyword or a call and press **Shift+F1**. Use **Edit** on a runnable example, change a value and press **Mod+Enter** to test it separately. Click a diagnostic to select the expression that failed. **Reset** restores the example. **Open example** keeps your version in a new local project. Drafts disappear when you close the guide.

### Follow a change across files

1. In Pendulum, put the cursor on `transfer` in `app/Motion.cradle`. Press **Mod+Alt+K** for **Call hierarchy**. Switch between **Callers** and **Calls** to explore both directions. **Follow** makes the selected item the new starting point.
2. Press **Mod+Shift+Y** on `transfer` to find the five tests that depend on it. Select **opposite pushes have equal magnitude** and follow the path through `motion.impulse` to `steel.transfer`. Select a step to preview its source.
3. Choose **Show live values** to see values from that test in the editor. Run the full suite before shipping a change. The affected list follows dependencies the Cradle compiler can see.

## Write a function

For a working example, open Arrows (`IDE.html#arrows`) or choose **View → Cradle language guide → Example projects → Arrows → Open in new project**. Run `main` and check the **speed** column for `0, 2, 4, 6`. Click row 4 to see `x * 2` give `6` and `match` select `"Moving"`. Choose a calculation to select its source, or expand **All calculations** for the entire recorded sequence. Change `x * 2` to `x * 3` and run again. The last speed becomes `9`. Run the tests to see which expectation changed, then undo the edit.

Choose **Project → New Cradle project**, name it **Transfer**, then click **Create**. Replace the entire contents of `Main.cradle` and save with **Mod+S**.

```cradle
const transfer = (speed: number) -> number -> {
    let incoming = abs(speed)
    return incoming * 0.75
}

const main = () -> number -> transfer(-4)
export { main, transfer }

test "direction does not change the speed" {
    transfer(-4) == 3 && transfer(4) == 3
}
```

The colon after `speed` declares the input type. After `)`, the first `->` introduces the return type and the second introduces the body. A one-line function like `main` returns its expression. A block like `transfer` can name intermediate values with `let` and use `return`. Here `number` is a 64-bit floating-point value.

1. Select `main`. **Mod+Enter** returns `3`. **Mod+Shift+Enter** runs the test.
2. Change `0.75` to `0.5` and run the test again. Both calls now return `2`. Select the failed test to open its assertion. Undo with **Mod+Z**, then run the test again.
3. Click the gutter on line 2, beside `let incoming`. Press **F5**. The **Debug** panel shows `speed = -4` and the recorded assignment `incoming = 4`. Add `speed < 0` under **Watch**. Step back and forward to see when the local becomes available.
4. Stop with **Shift+F5**. Press **Mod+J** to open the **REPL** and enter `transfer(-8)`. Expect `6`. Enter `*1` to recall the last result.

For more on declarations, classes and control flow, see [Cradle syntax](SYNTAX.md).

### Move existing code to arrows

**Code → Convert project to -> arrows** shows a project diff. Review it before applying, then use **Mod+Z** if you want to undo the conversion. Impulse leaves string contents, comments, argument types and field annotations intact. For a partially typed declaration such as `const double = (x) -> x * 2`, use **Fill inferred types** to get `const double = (x: number) -> number -> x * 2`. A list callback can stay short, as in `items.map(item -> item.title)`. Existing files still compile with their original arrows.

## Themes

Use **View → Color themes** or **Mod+Alt+T** to switch palettes. Carbon, Orbit, Ember, Fjord and Contrast use dark backgrounds. Light, Dune and Bloom use light backgrounds. Turn on **Follow system appearance** to pick a separate palette for each mode.

The project tree, tabs, breadcrumbs and file search use the same icons offline. A swinging amber ball marks a Cradle file. A small play badge marks a test, including `tests/Collision.cradle` and `RelayTest.cradle`. The badge describes the file's name or location. Open **Tests** for the actual results.

Use ↑ and ↓ to move through the project tree. Press → to expand a folder or enter it, ← to close it or move up, and Enter to open a file. Home, End, Page Up and Page Down also work. Switching tabs reveals the active file. For more than 96 rows, Impulse draws the visible rows and a small buffer, keeping keyboard focus even when you scroll away.

Select **Edit colors → Duplicate** to make your own copy. Give it a name, then change a color with the picker or type a six-digit hex value. Look at an active selection, a breakpoint and a diagnostic when tuning contrast. **Export** saves the colors in a `.impulse.json` file. **Import** validates the palette before adding a copy. Themes live in editor preferences, outside your project.

## Java, Kotlin and Gradle

All editions can open Java, Kotlin, Gradle Groovy, Gradle Kotlin and Maven files. Open **Example projects** to try the starters. The editor uses a local source index for completions, navigation, usages, reindentation and rename previews. Review the proposed locations. Overloads, inheritance and external dependencies can make name-based matches ambiguous. On a trusted desktop project, **Run → Sync JVM project** adds compiler-resolved calls. Turn on compiler analysis to check changed buffers before saving. The browser shows command previews for JVM runs. See the [JVM guide](IDE-JVM.md) for compiler requirements, supported refactorings and Maven examples.

### Save repeatable runs

Use **Run → Edit run configurations** to pick a target and inputs. Name it and click **Save locally**. Keep separate profiles for a small test case and a larger run. Loading a profile lets you check its settings before execution. If a Cradle signature changes, enter fresh inputs for that target. Saved settings and arguments are plain text on this device. Leave tokens and passwords out of them.

### Debug your first Java application

1. In the Mac app choose **Run → JDK, Kotlin and Gradle toolchains**. Confirm that Impulse found `java` and `javac`. This sample was tested with JDK 21.
2. Open the **Java** example and select `src/relay/Main.java`. Put a breakpoint on the line that calls `Momentum.transfer` with **F9**. Start debugging with **F5**. Authorize execution only for code you trust.
3. When the program stops, look for `incoming = 12.0` beside the source. Step into `transfer`, inspect the arguments, then step out and continue. The program prints `11.40 m/s` with a dot-decimal locale.
4. Choose **Run → Edit run configurations** and set program arguments to `["20"]`. Run again to see `19.00 m/s`. **Mod+Shift+Enter** runs the tests.
5. Try the same controls in the **Kotlin** starter with `kotlinc` installed. **Mod+Alt+J** opens **JVM tools and tasks**. This panel shows output and accepts standard input for running programs.

Direct runs compile local Java and Kotlin sources with debugging information. The direct test runner looks for runnable test entry points, such as the ones under `test/` in the examples. The debugger uses the JDK Debug Interface and launches a real process. It supports breakpoints, stepping, local variables, frames, watches and stopping. Direct mode does not import a Gradle dependency classpath.

When paused in a direct Java or Kotlin run, move the caret to an executable line in a loaded class and press **Alt+F9**. **Run to Cursor** uses temporary breakpoints. A regular breakpoint can stop the program first. If the target is ambiguous or has no executable code, the debugger stays paused. Restart debugging after changing the source.

To investigate a failure, press **Mod+Shift+U**, paste a JVM stack trace and open a matched frame. Check the source path and line in the preview. A frame without a unique local match stays unresolved.

### Use a Gradle project

Open a trusted project at its root. Select a source or build file, then **Run → Discover Gradle tasks**. Filter the list, select a task and inspect its output in **JVM tools and tasks**. A task can run arbitrary code. Review build files and any wrapper before trusting the folder.

Use the run configuration to choose the build system, a task such as `:app:run`, a test filter or offline mode. The Gradle wrapper is preferred when enabled and available. Offline mode needs locally available tools and dependencies. The bundled Gradle starter uses a Java application and a self-contained verification task. For builds that emit JUnit XML, Impulse also reads the test report. **Debug** uses the selected Gradle `JavaExec` task's main class and runtime classpath.

### Work with a large build

Open **JVM tools and tasks** to watch the first index build, pause it or resume it. Edits update the affected file in the local index. The compiler view needs a new sync after source changes. The local index stops at 50,000 files, 32 million UTF-16 code units or 2.5 million tokens. Check **Partial index** before relying on search or refactoring. A truncated folder listing also makes the index partial.

On the desktop, open **JVM index cache** and choose **Enable for this folder** to reuse saved symbols between visits. Enable this only for a trusted folder. The local database stores paths, symbol names, types, references, positions and file metadata. It excludes comments, literals and unsaved changes. The active file and files without matching disk metadata are read again. Refactoring and compiler analysis use live source. Records expire after 30 days of inactivity and are removed when the database is next opened. Choose **Turn off and clear** to remove a folder’s records immediately. The Windows implementation still needs a live Windows session to verify its file metadata checks.

**Find in Files** builds a separate index in memory as it reads files. Later literal searches can skip files that lack a required three-character sequence. Impulse verifies possible matches against the actual text. Regular expressions, short terms and ambiguous Unicode case matches fall back to scanning. The filter uses up to 24 MiB for its bit sets.

Press Shift twice and enter `@` followed by a name to search for symbols across the workspace, including unopened files. You can pause indexing and resume it in the search window. The list updates as matches arrive. Opening a result checks its location again. This navigation index recognizes declarations and plugin-defined symbols. Use compiler references before changing code. Files over 1 MiB are skipped and discovery stops at 256 MiB of input or 150,000 symbols.

To prepare a large project before searching, open **Edit → Manage search index**, optionally enter a file filter such as `*.java, *.kt, !build/` and choose **Build index**. Pause at any time. Choosing **Build index** again picks up the remaining files. Files outside the filter still appear in searches. **Refresh results** in Find in Files bypasses the index and rereads unopened files.

Indexing stays in memory by default. On desktop, choose **Save for this folder** to reuse the index across launches. Use it only for trusted folders. The local store keeps paths, sizes, file stamps and letter patterns that can reveal words. It excludes raw text, unsaved changes, search queries and replacements. Impulse skips entries with changed or missing stamps and checks the current editor buffer for open files. Entries expire after 30 days of inactivity. Choose **Turn off and clear** to remove this folder’s saved search index. The JVM symbol cache has its own switch.

In a `.sql` file, try **Database → Try sample**, inspect the requests table, then close the dialog. Type `SELECT * FROM requests AS r WHERE r.sta` and invoke completion to insert `status`. Choose **Forget schema hints** to remove the names. In `.http` and `.rest` files, completion suggests HTTP methods and headers. For Spring configuration it understands property keys and indented YAML.

On Mac, open the saved build root and choose **Gradle** in **Configure**. You can discover tasks, sync modules, compile, test, run and debug. Gradle reads its own source sets from disk, including files outside the editor index. Save changes before launching. Navigation, diagnostics and breakpoint locations can be incomplete for unindexed files.

For project renames, Java call resolution or direct JDK and Kotlin compilation, open a smaller source root with a complete index. If a file failed to load, check **Problems** and refresh the folder before trying to build again.

### Resolve Java overloads and debug across modules

1. Open the build root containing `settings.gradle` or `settings.gradle.kts`. In **Configure**, choose **Gradle** and enter a task path such as `:app:run`. A library without a runnable task can still sync.
2. Choose **Run → Sync JVM project**. Gradle builds the main and test outputs, then Impulse displays the modules, declared project links, source directories and resolved JAR names in **JVM tools and tasks**. Direct JDK projects can sync Java methods without Gradle.
3. Look for **javac · … methods linked to source**. At a call such as `Core.label(4)`, go to its definition or find usages. The JDK distinguishes it from `Core.label("4")`. The index includes Java method references. Editing a source discards the compiler result. Sync again for a fresh one.
4. Try **Rename symbol** or **Change signature** on a supported method. Check the before and after calls in the preview, including which overload the compiler resolved. Inspect reflection, public APIs, generated code and callers outside the workspace yourself. Build and test after applying. See the [JVM guide](IDE-JVM.md) for Kotlin and the current limitations.
5. Put a breakpoint in the library, then choose **Debug**. Impulse builds the selected task's classpath and starts its main class under the local JDK debugger. It passes the configured JSON list of program arguments from the project root. Gradle does not run the task's custom actions in this mode. Use **Run** for task-specific JVM options, environment, working directory and other Gradle launch behavior.

Sync analyzes the workspace's Java files together. Mixed Kotlin calls, Android variants, composite builds, different module language levels and duplicate fully qualified names can require a separate workflow. If Java analysis fails, the editor keeps its local source index. The build output explains the failure. The sync script lives in the application bundle and leaves the project's build scripts alone.

## Live values

1. In **Pendulum**, open `app/Motion.cradle`. Choose **Run → Live values** (**Mod+Shift+I**), then choose the run for `main`. Values appear alongside the corresponding source lines. They are editor annotations and never enter the file.
2. In `main`, change the first argument of `impulse(2, 2)` to `3`. The local `shared` changes from `1.92` to `2.88` and the return from `3.84` to `5.76`. Undo the edit to see the original calculation.
3. Pick a test that calls the same function twice. Step through **Previous visit** and **Next visit** to see the inputs to each call. Choose **Hide live values** to clear the annotations. A broken edit clears values for that revision so previous results cannot be mistaken for current ones.

## Live UI

Open the **Live UI** example or start in the browser (`IDE.html#live-ui`). **View → Live UI** (**Mod+Alt+U**) opens the right panel for the current workspace. The Deck player uses local example data. It lets you test interactions without audio or a server.

1. Choose **Record**, then press **Play** and **Next**. Watch the state change from Night Glass to Thin Air. Select **Player** to collapse or expand the fields. **Trace input** takes the latest event into the handler that changed the state.
2. Select a recorded step to inspect it. **Replay** returns to the end. **Make test** generates a Cradle test from the steps up to the selected point. It checks the resulting state and the properties returned by `view`. Inspect the change and run the tests.
3. Select **Compare** to pin the current code. In the colors list change `"coral"` to `"sky"`. Compare shows both screens and the four changed properties. Actions now go to both versions. Turn Compare off when finished.
4. With **Inspect** active, select the cover. Follow a property to the code that produced it. **Edit** changes a literal. **Override** replaces a computed expression with a fixed value. Review the proposed change before accepting.

A recording holds 64 actions. Clear it to start again. A compatible edit preserves the state or replays recorded input. If the checks fail, the last working screen remains visible until the source is fixed. See [the component definitions](../examples/UI/ui.cradle) for the contract.

## Website preview

Open Beacon (`IDE.html#website`) or choose the **Website** example and **View → Website preview**. In **Live** mode set Catalog’s budget in `Health.cradle` to `140`. Its 132 ms response now meets the budget. **Snapshot** shows the original values in `views/index.preview.json`. Change width to test the layout at 390, 768 or 1280 pixels.

For your own page, start the HTML with `<!-- cradle-preview: ../Health.cradle -->` and export a zero-argument `main` returning the data for the template. The preview uses local markup and styles inside a sandbox. Scripts, external requests and form submissions are disabled. See the [example](../examples/IDE/Website/README.md) for template details.

## Trace a ranked list

Create a separate project named **Charts** and replace `Main.cradle` with the following program.

```cradle
record Release { title: text, score: number }

const queue = (items: Release[]) -> Release[] ->
    items.filter(item -> item.score >= 80)
         .sortByDescending(item -> item.score)

const main = () -> Release[] -> queue([
    Release { title: "Night Glass", score: 82 },
    Release { title: "Daybreak", score: 76 },
    Release { title: "Thin Air", score: 94 }
])
export { main, queue }

test "top picks keep their order" {
    main().map(item -> item.title) == ["Thin Air", "Night Glass"]
}
```

1. Run `main`. **Thin Air** comes first at 94, followed by **Night Glass** at 82. **Daybreak** missed the threshold.
2. Click the **Thin Air** row, or focus it and press **Enter**. **Trace Impulse** shows the input record, the filter result `true` and the sort key `94`. Expand the calculations or use **Open source** to jump to the relevant expression.
3. Click **Add row test**, review the diff and choose **Apply changes** once the check passes. Run all tests and save. The new test checks `main()[0]` against the entire selected record. The original test checks only the title order.
4. Change `94` to `93`. The title test still passes, but the row test catches the score change. Undo to restore both tests.

Try a new input without editing the program. In **Run → Edit run configurations**, select `queue`, paste the following JSON into `items` and click **Run**. Only **Echo** qualifies. Use plain text for a `text` parameter and JSON for lists and records.

```json
[{"title":"Haze","score":79},{"title":"Echo","score":80}]
```

See [typed records and lists](SYNTAX.md#records-and-lists) for more operations.

## Explore the examples

Open **View → Cradle language guide → Example projects** to preview files before opening a copy.

| Example | Try this |
| --- | --- |
| Pendulum | Follow a call through a service, a library and their tests. |
| Live UI | Record controls, compare two versions and generate a test. |
| Website | Preview responsive HTML against a live record or a JSON fixture. |
| Hello | Change the gain and compare `main` with the exposed `multiply` tool. |
| Arrows | Trace a function, a callback and a match expression into the same result table. |
| Discovery | Inspect the filter and sort steps behind a release queue. |
| Objects | Follow a method through a class hierarchy and an interface. |
| Latch | In one REPL session, enter `award(2)`, `award(3)` and `total()`. Expect `5`. |
| Parallel | Find the two `async` calculations and their `join` point. |
| Momentum | Inspect gravity, damping and collision calculations. |
| Decisions | Compare `if` and `match` expressions. |
| Orbit | Read the five-body simulation and run its tests. |
| IDE core | Explore the Cradle modules used to build Impulse. Edits affect the example copy only. |

### REPL and terminal

Use **Shift+Enter** to evaluate a selection. In the REPL, **↑** and **↓** recall entries. In Pendulum enter `:ns motion`, type `imp` and press **Tab**. The completion offers the tested call `impulse(2, 2)`. Press **Enter** to run it.

- `:dir` lists names, `:test` runs tests and `:latches` shows shared state. See `:help` for the full list.
- REPL definitions live in the session. If they differ from the editor, `:reload` replaces them with editor code and retains compatible Latches, watches and recent values. Use `:reset` for a fresh start.
- **View → Terminal** opens the Cradle console in both editions. In Pendulum try `test cradle.json`, then `run motion.impulse 2 2`. Use JSON quotes around text inputs. Type `help` for commands and paths.

### Open a shell on Mac

Open a project folder on disk, then choose **Run → Open Mac shell** or **New shell** in Terminal. A shell runs with your user permissions in that folder. Each session has its own working directory and interactive zsh process. Switch tabs to keep up to six shells open. Use **Ctrl+C** to interrupt a command and `exit` to end a shell. Multiline pastes get a review step. Choose **Cradle** to return to the built-in console. Opening another workspace ends active local processes.

### Debug a recorded run

**F9** toggles a breakpoint on the cursor line. **F5** records a run or continues to the next breakpoint. The debugger replays a completed local calculation. Stepping backward changes which recorded values you see. It never reverses an external action.

| Key | Action |
| --- | --- |
| Alt+F9 | Advance to the next recorded visit to the line under the cursor |
| F10 / Shift+F10 | Step over / step back |
| F11 / Shift+F11 | Step into / step out |
| Shift+F5 | Stop the replay |

Use **Timeline** to jump to a recorded event, **Stack** to visit its callers and **Work** to compare operation counts. In **Breaks**, give a breakpoint a condition such as `speed > 1`. Watches support names, paths such as `args[0].score` or `$parent.mass` and simple comparisons. A value can be unavailable outside its frame.

Where **Edit** appears beside a scalar input or result, change the value and choose **Replay**. This is a temporary experiment. **Clear override** restores the original calculation. Edit the source to keep a change, then start a new trace.

Numeric traces retain up to 512 completed calls and 512 local updates. A clipped recording can omit a breakpoint or step even when the final value is complete. Try a smaller input. For list results, use **Rows** or the **Run** table to investigate individual records.

## Edit and navigate

| Task | Default keys |
| --- | --- |
| Open a file by name / find a symbol / go to a line | Mod+P / Mod+Alt+O / Ctrl+G |
| File structure / recent files / recent locations | Mod+F12 / Mod+E / Mod+Alt+E |
| Last edit / pin or unpin a tab / focus other group | Mod+Shift+Backspace / Mod+Alt+P / Alt+Backquote |
| Call hierarchy / affected tests / language guide at caret | Mod+Alt+K / Mod+Shift+Y / Shift+F1 |
| Expand / shrink selection / match bracket | Alt+Shift+Right / Alt+Shift+Left / Mod+Shift+Backslash |
| Live templates / surround with / change signature | Mod+Alt+L / Mod+Alt+W / Mod+F6 |
| Label local snapshot | Mod+Alt+B |
| Complete code / show parameter info | Ctrl+Space / Mod+Shift+Space |
| Open a definition / peek / find usages | Mod+B / Alt+F12 / Shift+F12 |
| Quick documentation / next problem / suggested actions | F1 / F8 / Alt+Enter |
| Rename / extract variable / extract function | F2 / Mod+Alt+V / Mod+Alt+M |
| Find / replace across files | Mod+Shift+F / Mod+Shift+H |
| Select next occurrence / all occurrences | Mod+D / Mod+Shift+L |
| Reformat / split editor | Alt+Shift+F / Mod+Backslash |
| Check project / run / run all tests | Mod+Shift+B / Mod+Enter / Mod+Shift+Enter |

Use **Code → Insert inferred types** to make inferred types explicit. Review multi-file edits in the diff before applying them. **Mod+Z** undoes a grouped change. Under **View → Preferences → Editor**, **Apply verified fixes** controls automatic repairs. These require a passing baseline, preserved tests and a successful recheck. Repairs update the editor buffer. Save explicitly to write the file.

### Search a large folder

Use **Mod+P** with the capital letters of a name or append a location such as `Motion.kt:42:8`. Navigate long lists with Home, End, Page Up and Page Down. For text, open **Mod+Shift+F**. Choose the project, current directory, open files or unsaved changes. A mask such as `*.java, *.kt, !generated/*` narrows the files. Results are paged in groups of 100.

Use **Mod+Shift+H** for a replacement. Check the file list for unreadable files, exclude unwanted paths and review the diff. Narrow it to 500 files and 25 million characters per review. A change since the search requires a fresh preview. Applying updates the buffers. Save after reviewing the result.

### Organize the editor

Pin a tab to keep it during bulk close actions. Choose **View → Split right** or **Split down** to compare two files. Use **Move tab to other group** to place the active tab in the other pane. **Recent locations** includes a source preview so you can return to a specific edit in a long file.

### Write a live template

Open **Code → Live templates**. Choose Cradle and add an abbreviation such as `twice`. Use this template body.

```text
const ${1:double} = (${2:x}: number) -> number -> $2 * 2$0
```

Save it, type the abbreviation in the editor and press **Tab**. Replace `double`, then press **Tab** again and type a parameter name. Both uses update together. **Shift+Tab** returns to the previous field. The last Tab takes you to `$0`. For a selection, **Code → Surround with** uses templates containing `$SELECTION`.

### Change parameters and recover an edit

Use **Mod+F6** on a Cradle function to rename or reorder existing parameters. Inspect the declaration and the updated calls before applying the checked change. Impulse declines edits where it cannot safely preserve argument evaluation. **Mod+Z** undoes the group.

Before a larger experiment, label the active file with **Mod+Alt+B**. Use **Project → Local history** to find that snapshot by label or code. Select only the changes you want back and choose **Restore in editor**. Review the result and save to update the file. Local history is useful for recovering edits on this device. Use Git and a separate backup for long-term storage.

## Connect files and tools

Open a folder containing `cradle.json` to work across modules. The [Pendulum manifest](../examples/IDE/Starter/cradle.json) maps module names to source files.

```json
{
  "projects": {
    "motion": "app/Motion.cradle",
    "steel": "lib/Steel.cradle",
    "checks": "tests/Collision.cradle"
  }
}
```

The IDE uses the nearest enclosing manifest that lists the active file. Other `.cradle` files run independently. Use 1–64 distinct relative file paths. In Pendulum, `use library steel` makes `steel.transfer(speed)` available. The test module uses `use service motion`. These links resolve inside the project.

- **View → Connected projects** follows links to their source. **Trace Impulse** shows the path taken by a run. Operation counts describe work, and source bytes describe context size. Neither gives per-line elapsed time or exact model token counts.
- **View → X-ray generated code** shows typed source and native lowering where supported. **View → Project documentation → Save Markdown** exports a reference for the current project.
- **AI context** includes the full connected source, links, signatures, callers and tests. Review it for private material before copying or exporting. Only declarations listed in `expose { … }` become callable program tools. `export { … }` alone does not grant that permission.
- To connect an MCP client, save the project on disk and have the client start `cradle mcp cradle.json` in that directory. See [agent tools](SYNTAX.md#agent-tools) for an example. The MCP client owns the process and its standard input and output.

## Save and build

| Where you opened the project | What Save does |
| --- | --- |
| New project or example | Stores the copy in this app or browser profile. Reopen it with **Project → Switch workspace**. Export before clearing site data or moving machines. |
| Browser file or folder | Writes the original if the browser granted direct access. If the picker opened a local copy, use **Save a copy** or **Export project ZIP** to take your work out. |
| Windows file or folder | Open the project folder to follow changes on disk. Save checks for outside edits. Files moved into Recovery live under `%LOCALAPPDATA%\Impulse\Recovery`. |
| Mac file or folder | Writes to disk. If another editor changed a file, compare versions before choosing which one to keep. |

Use **Mod+S** for one file or **Mod+Alt+S** for all. **Project → Export project ZIP** collects the supported text files in the workspace, up to 16 MB. Hidden directories, dependencies, binary media and Git history are outside that export. Keep a separate repository backup.

### Windows preview

Extract the x64 or ARM64 ZIP for your processor, keep its support files together and launch `Impulse.exe`. The Windows host uses Microsoft Edge WebView2 Runtime. Try **File → Open** or drop a file or folder onto the executable. Run the included `Welcome\Hello.cradle` tests from the editor, or use `.\cradle.exe test .\Welcome\Hello.cradle` from PowerShell in the extracted folder. The editor runs Cradle in a worker. Set `JAVA_HOME` to your JDK and follow the [Windows setup guide](../native/windows/README.txt) for JVM builds, debugging and profiling. The Windows integration has portable fixture coverage. It still needs a Windows desktop test. Use an external terminal for Git and Relay on Windows.

### Local Git on Mac

Open the repository root and choose **View → Source control**. Select a file to see its patch. The **+** and **−** controls stage and unstage saved changes. Choose **Review commit** to inspect the staged files together and write a local commit. If the index changed during review, start a fresh review.

- **Branch log** shows up to 40 recent commits. Select one to see its patch against the first parent. **Line authors** shows the active file at HEAD. Select a name to see the change behind that line.
- Select the branch name to compare local tips or create a branch at the current commit. Comparisons show committed changes. The edit and history views omit unsupported files.
- To switch, save buffers, commit or move aside all changes, stop running JVM jobs and close shells. Impulse checks the branch tips and working tree again. Ignored files are protected against overwrite. A switch triggers a rescan and clears project execution trust.

Choose **Git → Git repository** for the larger view. You can initialize a repository, stage a single hunk, amend a commit, search the graph or reflog, compare branch tips, work with tags and stashes, cherry-pick or revert changes, rebase, reset and bisect. Review the planned action and the exact revision before applying it. Operations that rewrite history merit a separate backup. Use the Mac shell for additional Git commands. The panel does not run external filters. Use the terminal for repositories that require them.

You can open a local Git worktree directly in **File → Open Folder…**. Impulse checks the links between the checkout and the main repository before it shows changes. [Run parallel agents from one Relay checkpoint](RELAY.md#work-on-a-checkpoint-in-parallel) to keep experimental changes separate from the repositories you started with.

#### Resolve conflicts

1. Select **Git → Resolve conflicts**. Select a conflicted text file and review the two versions alongside the editable result.
2. Choose a version per region, combine the changes or write your own result. During a rebase, check which branch each version came from.
3. Save and stage the resolution. Repeat for each remaining file, then continue the operation in **Git repository**. If the file changed on disk, reopen the comparison. Abort the operation if you want to return to the previous state.

#### Work with a remote

Use **Git → Remotes, fetch and push**. Check the destination before connecting. Enable automatic fetch only for a trusted project. Impulse fetches that approved remote immediately and every five minutes while the project is open. A failure stops automatic fetch. Pull separately to integrate new commits, choosing fast-forward, merge or rebase. A push preview shows the remote, source and destination branches, commits and expected tip. Refresh the preview if either tip moves.

In **Push preview**, choose **Check connected projects** to check the outgoing commit with the saved versions of your other Relay projects. Review changed test results, downstream paths, gaps and files outside the selection. If a connected project changes, run the check again to refresh the evidence. A failing test is a warning. The push still requires your confirmation.

**Git → GitHub pull requests** uses a local GitHub CLI session. In the Mac shell, run `gh auth status` and, if needed, `gh auth login`. Connect the GitHub remote, open a pull request and inspect files, checks and comments. Review the destination and head commit before submitting a review or an inline comment. The GitHub panel needs network access. Other Git hosts can still use the remote controls.

#### Connect repositories for AI

Open **Git → Impulse Relay** to connect saved source across service and library folders. Name a checkpoint, compare it with current files or export copies for parallel work. See the [Relay walkthrough](RELAY.md) for a runnable three-project example, agent access, SSE and storage limits.

### Build a module

**Run → Build WebAssembly** targets supported numeric programs. A local workspace or browser downloads a `.wasm` module. For Mac projects opened from disk, save first. The bundled compiler reports the output path. Records, lists and other features available in the evaluator may be outside the WebAssembly build target.

## Troubleshooting

- **The wrong function runs.** Check the selected target and saved arguments under **Run → Edit run configurations**. Reselect `main` after experimenting.
- **A breakpoint is skipped.** Pick an executed call or assignment, clear any condition and rerun after edits. Comments and untaken branches have no event.
- **Row tracing is unavailable.** Run again against the current source. A row test requires a supported trace and the same revision as the run.
- **A computation times out.** The compiler worker has a 20-second timeout. Choose **Run → Restart compiler worker** and retry with a smaller input. Restarting clears the live REPL session.
- **The offline file will not start.** Use a current browser with WebAssembly, workers, gzip decompression and IndexedDB enabled. Open `IDE.html` directly outside an attachment preview.

### Build the IDE from a checkout

See [Building Impulse](../README.md#build-from-source).
