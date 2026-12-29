# Write an Impulse plugin in Cradle

Open **Tools → Manage Cradle plugins** or press Shift twice and type `plugin`. Try **Clean Lines → Review & install → Try it**. Enter a few lines with trailing spaces. Run **Inspect sample**. Only the sample is sent to this check.

Select **Overview** to review the tests and access. Choose **Install plugin**. Select two lines in any file, press Shift twice, and run **Count nonempty lines**. Try **Trim line endings** to see a diff. Choose **Apply changes** to update the buffer. Undo works before you save.

## Build a visual plugin

Choose **Tools → Visual Plugin Studio** or press Shift twice and search for `visual plugin`. The designer opens a working dashboard. Your active file stays separate. The preview runs on the sample at the bottom.

![A Cradle plugin with three connected nodes, a chart and a toggle](IDE-VISUAL-PLUGINS.png)

1. Click **Slider** or drag it into **Layout**. Set the label to `Limit`, its ID to `limit`, and its range to `0, 100, 30`. Move the slider and watch the event below the preview.
2. Select **Relay** in the layout. Drag its node in the preview. Add **Connector** and choose the two endpoints in Properties. Renaming a node updates its connectors.
3. Change the sample. Choose a bar to select its line. Try switching on **Trim spaces** and clicking **Output**. The line note shows the most recent event.
4. Choose **Source** to edit the Cradle directly. The starter's `bind` function resolves values such as `$lines` and `$widths`. Add your own calculations there. The design editor only changes the literal list between the two layout comments. Custom expressions inside that list keep working in Source mode. A failing edit pauses the last good preview.
5. Select **Capture test** to append and run a regression test for the sample and up to 16 interactions. It checks the final title, state, count, IDs and values for the first 12 widgets and last control, plus the length and endpoints of their data. Use **Download replay** for a full final-view comparison.
6. **Download** saves a normal `.cradle` file. **Open as project** takes it into the main editor. The studio draft lives in this session. Save the file before closing the IDE or replacing a draft.
7. Choose **Review & install**, check the source and permissions, then **Install plugin**. Press Shift twice and run **Explore file flow**. Change a line in the editor. The old snapshot stops accepting clicks and its line notes disappear. **Run on active file** reads the new version. Choose **Manage Cradle plugins → My Lens → Edit in studio** to revise the installed copy.

Keep sample text free of secrets. A captured test embeds that text in the plugin source. A replay includes the sample, event values and the full expected view, including state. Review them before sharing.

### Start from the command line

Run these commands from the Impulse repository with Node and the prebuilt Cradle runtime. The first command creates a file and refuses to replace an existing one.

```sh
node tools/plugin.cjs new-view ReleaseLens.cradle
node tools/plugin.cjs preview ReleaseLens.cradle --json
node tools/plugin.cjs check ReleaseLens.cradle
```

To open the generated file in Design mode, open it in the editor, then choose **Visual Plugin Studio → From editor**. For continuous integration, download the plugin and its replay from the same preview. Use the names of the saved files.

```sh
node tools/plugin.cjs replay my-lens.cradle my-lens.impulse-view.json --json
```

A changed result exits with a failure and names the first differing widget and field. To exercise a control directly, save `[{"id":"trim","value":"on"}]` as `events.json`. Run `node tools/plugin.cjs preview ReleaseLens.cradle sample.txt events.json`. Preview runs the first visual action. A replay identifies the action and language explicitly. Each command runs the plugin tests before invoking a view.

### Visual API

Declare an action with `kind: "view"` and export `manifest` and `view`. [Code Pulse](../examples/IDE/Plugins/CodePulse.cradle) builds a chart directly. [Flow Lens](../examples/IDE/Plugins/FlowLens.cradle) adds the editable layout, reusable bindings, a diagram and multiple independent controls.

```ts
record Widget {
    id: text, kind: text, label: text, value: text,
    tone: text, line: number, data: number[]
}
record View { title: text, state: text, widgets: Widget[] }

const view = (action: text, source: text, language: text,
              event: text, value: text, state: text) -> View -> {
    let mode = if event == "trim" { value } else { state }
    let rows = source.split("\n").take(128)
    let widths = rows.map(s -> if mode == "on" { s.trim().length } else { s.length })
    return View { title: "Widths", state: mode, widgets: [
        Widget { id: "trim", kind: "toggle", label: "Trim spaces",
                 value: if mode == "on" { "on" } else { "off" },
                 tone: "accent", line: 0, data: [] },
        Widget { id: "plot", kind: "chart", label: "Characters per line",
                 value: "", tone: "info", line: 1, data: widths }
    ] }
}
```

On first render `event`, `value` and `state` are empty strings. After an interaction the entry point receives the widget ID, action value and the previous view's state. The host owns rendering, focus, source navigation and event delivery. Labels are plain text. Plugins cannot supply HTML, styles or JavaScript.

| Kind | Data and behavior |
| --- | --- |
| `metric`, `text`, `section` | Display a label and value. A positive line links to source. |
| `bar`, `donut` | Supply one fraction from 0 to 1. |
| `chart`, `sparkline` | Supply 1–256 values. Use arrows, Home and End to inspect points. With a positive base line, point 0 opens that line. With line 0, the event value is a zero-based point index as text. |
| `button` | Send its value on click or set a positive line to navigate. |
| `toggle` | Set the value to `on` or `off`. Clicking sends the opposite value. |
| `slider` | Supply `[minimum, maximum, current]`. Releasing sends the selected number as text. |
| `node` | Supply `[x, y]` as percentages from 0 to 100. Clicking sends its value or follows a positive line. |
| `edge` | Use the starting node ID for the label and the ending node ID for the value. |
| `inline` | Set a positive line for an editor note tied to the current snapshot. |

Use unique IDs starting with a lowercase letter, followed by lowercase letters, digits or dashes, up to 40 characters total. Choose `neutral`, `accent`, `success`, `warning`, `danger`, `info` or `violet` for the tone. A single view supports 128 widgets, 48 nodes, 2,048 total numbers and 4 KiB of state. Each render runs in a fresh worker. Return the next state explicitly. [The integration test](../tests/ide-plugin-views.mjs) exercises authoring, replay, installation, source navigation and stale state.

## Share a tested plugin pack

In **Manage Cradle plugins**, choose **Export pack…**, select the enabled plugins to share and save the JSON file. Each entry contains its ID, version, Cradle source and a SHA-256 checksum. The file excludes your current project, previous plugin versions and session permissions. Inspect the sources before sharing, including any examples you put in your tests.

On another computer choose **Install from file…**. Impulse checks the entire pack offline, compiles each source, matches its declared ID and version and runs every plugin test before showing the list. If any entry fails, the installed copies stay intact. Review **Overview** and **Source**. For updates use **Changes** to compare with the installed source and look for new access. Only check entries you trust. Checksums detect a change relative to a known copy. They do not verify authorship.

**Install selected** writes all selected entries together. Identical sources are skipped. Disabled plugins remain disabled after an update. A changed source needs fresh permission for live checks and language help. To undo one update, select that plugin and choose **Roll back**. An update in a different window makes an older review stale.

### Run the same checks from a terminal

From the Impulse source checkout with Node 22.14 or newer, try these commands. The checker uses the included compiler and needs no package installation.

```sh
node tools/plugin.cjs check examples/IDE/Plugins/CleanLines.cradle
node tools/plugin.cjs pack team.impulse-plugins.json examples/IDE/Plugins/CleanLines.cradle examples/IDE/Plugins/TaskLens.cradle
node tools/plugin.cjs verify team.impulse-plugins.json --json
```

Use `--json` on check, pack or verify for a report with test counts, access and checksums. Failure returns a nonzero exit status. `pack` sorts by plugin ID and refuses to overwrite an existing file. A pack holds up to 16 distinct IDs, 64 KiB of UTF-8 per source and 3 MiB of JSON in total. The command line never installs or enables a plugin.

## Your first command

**New plugin** opens a separate, editable example. Replace its contents with this file. Use **Test plugin from editor** to run the tests and review the command. No build tool or remote registry is needed.

```typescript
record Action { id: text, title: text, kind: text }
record Plugin {
    api: number, id: text, name: text, version: text, description: text,
    language: text, actions: Action[]
}

const manifest = () -> Plugin -> Plugin {
    api: 1, id: "shout", name: "Shout", version: "1.0.0",
    description: "Count the lines in a selection.", language: "*",
    actions: [
        Action { id: "lines", title: "Count selected lines", kind: "report" }
    ]
}

const run = (action: text, input: text, language: text) -> text ->
    language + " · " + text(input.split("\n").length) + " lines"

export { manifest, run }

test "counts the selected lines" {
    run("lines", "north\nsouth", "Java") == "Java · 2 lines"
}
```

The command ID is `plugin.shout.lines`. The action receives the short ID `lines`. Use **Keyboard shortcuts** to bind the command. Set `language` to a file kind such as `Cradle`, `Kotlin` or `Java` to restrict it. Combine targets with `Java|Kotlin`. Plugin and action IDs must start with a lowercase letter and contain at most 40 lowercase letters, digits or hyphens. IDs within each list must be unique.

### Choose the smallest access you need

| Action kind | Input | Result |
| --- | --- | --- |
| `report` | Selected text, or the current line | A plain-text panel with Copy |
| `edit` | Selected text, or the current line | A proposed replacement of that range |
| `insert` | Always empty | Text to insert at the selection start |
| `format` | Entire active buffer | A proposed replacement of the file |
| `panel` | Entire active buffer | Filterable rows with optional meters and source links |

The editor rejects stale results if the selection, file or installation changes. Every edit goes through a diff. Cradle changes are compiled and tested in isolation. A failed compile, failing test or missing test blocks application. Other text changes need manual review. Run the relevant compiler or build afterward.

## Build a tool window

Open [Task Lens](../examples/IDE/Plugins/TaskLens.cradle) to see how an action with `kind: "panel"` works. Export `manifest` and `panel`. Only actions that produce text need `run`. Try this handler to show the first hundred lines containing a question.

```typescript
record PanelRow { label: text, value: text, line: number, progress: number }

const panel = (action: text, source: text, language: text) -> PanelRow[] ->
    source.split("\n").map((line, i) -> PanelRow {
        label: "Line " + text(i + 1), value: line.trim(),
        line: i + 1, progress: -1
    }).filter(row -> row.value.includes("?")).take(100)
```

Set `line` to 0 for a summary or to a one-based line number for a jump. Choose `progress` between 0 and 1 for a meter or −1 to hide it. Return up to 200 rows. Users can filter and copy results. A source edit makes old jump targets stale. Refresh to rerun. Impulse keeps up to eight panel snapshots in the open project session.

## Inspections

Export `inspect` alongside `manifest` to add **Inspect file with plugins**. Return a list of `Finding` values. Use one-based line numbers and the complete original line without its newline. When `before` and `after` are identical, the finding is informational. Otherwise **Review fix** opens a single-line diff.

```typescript
record Finding { line: number, message: text, before: text, after: text }

const inspect = (source: text, language: text) -> Finding[] ->
    source.split("\n").map((line, i) -> Finding {
        line: i + 1, message: "Outline this task", before: line, after: line
    }).filter(issue -> issue.before.includes("TODO")).take(100)
```

**Inspect the active file as I type** shares the active buffer with that inspection for the current project session. It starts off. Closing the project, reloading, disabling or updating the plugin revokes this choice. A failing automatic inspection pauses itself. Commands never grant continuing access.

### Inspect a whole project

1. Install **Clean Lines** and **JVM Hints**. The latter checks line patterns such as Kotlin's `!!`. Run a JVM compiler for type and overload checks.
2. Press Shift twice and choose **Inspect code…**. Set a scope and an optional mask such as `*.kt, *.java, !generated/*`. Pick an error level for each rule or turn it off. Name the profile and choose **Save profile** to reuse it locally.
3. Choose **Run inspections** to share matching buffers with the selected local checks for this run. This includes unsaved edits. Review skipped paths, including unreadable files and buffers above 64 KiB. Stop cancels the scan.
4. Filter the results. Select a finding to jump to it or select fixes and choose **Review fixes**. Deselect one of two fixes that disagree on the same line. A stale file requires a new run. Apply up to 250 files per diff and use one Undo for the group.

An incomplete list of findings disables batch application. Narrow the scope if the report reaches 5,000 findings. **Export report** produces local JSON with paths, locations and diagnostic messages. It omits the original and replacement fields. Review messages before sharing since a plugin can include source text.

See the [project inspection tests](../tests/ide-inspections.mjs) and the [JVM Hints example](../examples/IDE/Plugins/JvmHints.cradle).

## Completion templates

Export `snippets` to add static completions to Cradle, Java and Kotlin files. These run at install time with no buffer input. Use `${1:name}` for a field, `$1` to mirror it and `$0` for the final caret. Press Tab to advance between fields. Built-in templates retain their names.

```typescript
record Template { label: text, detail: text, body: text }

const snippets = () -> Template[] -> [
    Template { label: "scale", detail: "Double a number",
        body: "const ${1:double} = (${2:x}: number) -> number -> $2 * 2$0" }
]
```

Try the complete [Relay Kit plugin](../examples/IDE/Plugins/RelayKit.cradle) or the [Clean Lines inspection](../examples/IDE/Plugins/CleanLines.cradle). Include all entry points you use in the file's `export` list. At least one test must pass and no test may fail. Each plugin must provide an action, inspection, template or language helper.

## Add a language to the editor

Choose **Manage Cradle plugins → Python Lens → Review & install → Try it**. Enter `class Pendulum:` in the sample. Install the plugin, open a Python file and type `pydef` on a blank line. Press Tab, name the function, press Tab to name its parameter and Tab again to leave the template. Use **File structure** to see the declarations, **Go to definition** to jump to a name and **Find usages** to list matching names. **Rust Lens** adds the same tools to Rust files, with `rsfn` and `rstest` templates.

Start with [Python Lens](../examples/IDE/Plugins/PythonLens.cradle) or [Rust Lens](../examples/IDE/Plugins/RustLens.cradle). Set a unique manifest ID, one language and an empty `actions` list. Export `manifest`, `syntax` and optionally `snippets`. The syntax table is evaluated once on validation. The editor applies its rules locally. A syntax table has no access to your files, clipboard or terminal.

```cradle
record Syntax {
    keywords: text[], types: text[], literals: text[], functions: text[], classes: text[],
    comment: text, blockOpen: text, blockClose: text, quotes: text
}

const syntax = () -> Syntax -> Syntax {
    keywords: ["return", "if", "else"], types: ["float", "str"],
    literals: ["True", "False", "None"], functions: ["def"], classes: ["class"],
    comment: "#", blockOpen: "", blockClose: "", quotes: "'\""
}

test "recognizes class headers" { syntax().classes.includes("class") }
```

The word after a function or class keyword becomes a declaration. The editor uses the table for colors, bracket matching, completion, hover and navigation. It rescans a changed line and continues while a multiline comment or quote changes the following line. Try hiding a function in a Python triple-quoted string or a Rust nested block comment, then undo the edit. Declaration names should leave and return to the outline.

- Choose one language from [the supported extensions](../examples/IDE/Plugins.cradle). Built-in Cradle, JVM and service analyzers are reserved. Only one syntax table can be active for an extension.
- Use at most 256 distinct names per list and 512 total. Names are case-sensitive ASCII identifiers. Markers are at most four punctuation characters. Provide both block delimiters or leave both empty.
- Navigation matches names in the active file and ignores recognized comments and strings. If a name has multiple declarations, choose one. Semantic types, scopes, macros and project-wide resolution require a language analyzer.
- Installing a plugin with separate commands, inspections or dynamic language help can grant additional access. Review **Overview** before installing it. Disabling the plugin removes its contributions immediately.

## Context-aware completions and hover help

Open **Manage Cradle plugins → Motion Hints → Review & install → Try it**. Click **Complete sample** to see a rebound formula. Replace the sample with `latch` and click **Hover sample**. After installation, enable **Allow language help in this session**. Type the line below in a Cradle file, trigger completion and accept `bounceSpeed`. Use Tab to edit the speed and rebound. Hover over `speed` for help.

```cradle
const impact = (speed: number) -> number -> boun
```

The [example](../examples/IDE/Plugins/MotionHints.cradle) exports two optional pure functions.

- `complete(prefix: text, before: text, expected: text, language: text) -> Template[]` receives the typed prefix, up to 512 preceding characters on the same line, the expected type if known and the language name. Offer up to 16 unique identifiers starting with the prefix. Use regular template fields. Selection expansion is unavailable.
- `hover(word: text, language: text) -> text` receives the identifier and language. Return a single printable line up to 1,600 characters or an empty string for no help.

Target Cradle, Java, Kotlin, a pipe-separated combination or `*`. A syntax provider may also target its own language. A helper receives no file path. Neither function runs on the editor until you opt in for that workspace session. Closing or reloading clears consent. Existing compiler suggestions keep their order and take priority over identical labels. Impulse cancels stale requests and pauses helpers that return invalid output. See the [offline checks](../tests/ide-providers.mjs).

## Distribution and limits

Choose **Export** to share a single UTF-8 `.cradle` file. Recipients review it through **Install from file**. The editor never discovers or installs extensions from a project automatically. An existing ID opens an update review. **Roll back** reviews the previous installed source and reruns its tests. **Uninstall** removes both stored versions and leaves project files alone. Enabled copies are checked again on launch. Installation state stays in this edition’s local storage.

API 1 supports 16 installed plugins, 16 actions and 32 templates per plugin, 100 findings per inspection, and 64 KiB for a plugin file or a text input. Use short handlers. A fresh worker runs each request with a 3.5-second timer, bounded output and no file, network, shell or native bridge API. Only pure Cradle code is supported. Review source before installing. Tests demonstrate behavior on specific inputs and cannot establish trust.

See [the Cradle policies](../examples/IDE/Plugins.cradle), [the worker contract](../examples/IDE/host/plugin-worker.js) and [the browser tests](../tests/ide-plugins.mjs). This SDK targets Impulse. It cannot load IntelliJ Platform plug-ins or JAR files.
