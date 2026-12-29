# Write an Impulse plugin in Cradle

Open **Tools → Manage Cradle plugins** or press Shift twice and type `plugin`. Try **Clean Lines → Review & install → Try it**. Enter a few lines with trailing spaces. Run **Inspect sample**. Only the sample is sent to this check.

Select **Overview** to review the tests and access. Choose **Install plugin**. Select two lines in any file, press Shift twice, and run **Count nonempty lines**. Try **Trim line endings** to see a diff. Choose **Apply changes** to update the buffer. Undo works before you save.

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

Try the complete [Relay Kit plugin](../examples/IDE/Plugins/RelayKit.cradle) or the [Clean Lines inspection](../examples/IDE/Plugins/CleanLines.cradle). Include all entry points you use in the file's `export` list. At least one test must pass and no test may fail. Each plugin must provide an action, inspection or template.

## Distribution and limits

Choose **Export** to share a single UTF-8 `.cradle` file. Recipients review it through **Install from file**. The editor never discovers or installs extensions from a project automatically. An existing ID opens an update review. **Roll back** reviews the previous installed source and reruns its tests. **Uninstall** removes both stored versions and leaves project files alone. Enabled copies are checked again on launch. Installation state stays in this edition’s local storage.

API 1 supports 16 installed plugins, 16 actions and 32 templates per plugin, 100 findings per inspection, and 64 KiB for a plugin file or a text input. Use short handlers. A fresh worker runs each request with a 3.5-second timer, bounded output and no file, network, shell or native bridge API. Only pure Cradle code is supported. Review source before installing. Tests demonstrate behavior on specific inputs and cannot establish trust.

See [the Cradle policies](../examples/IDE/Plugins.cradle), [the worker contract](../examples/IDE/host/plugin-worker.js) and [the browser tests](../tests/ide-plugins.mjs). This SDK targets Impulse. It cannot load IntelliJ Platform plug-ins or JAR files.
