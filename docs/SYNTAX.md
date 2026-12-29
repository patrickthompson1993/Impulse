# Cradle syntax

Start with [your first function](#your-first-function). Then jump to [types](#types-and-completion), [conditions](#values-and-conditions), [loops](#bounded-loops), [text](#text-and-tags), [records and lists](#records-and-lists), [Latch](#shared-state-with-a-latch), [classes](#classes-and-interfaces), [tests and diagnostics](#tests-and-diagnostics), [connections](#connections), [async and batch](#async-and-batch), [REPL](#repl-and-program-as-data), [MCP](#agent-tools), [timing](#timing-and-simulations), [live docs](#live-docs) or [the web runtime](#web-handlers).

Open **View → Cradle language guide** in Impulse to edit the examples offline. Terminal commands assume `cradle` is on your PATH. On Apple silicon run `export PATH="$PWD/compiler/darwin-arm64:$PATH"` in your terminal at the repository root. On Windows use the `cradle.exe` beside Impulse or under `compiler/windows-x64/` or `compiler/windows-arm64/` for your processor.

## Your first function

Save this as `Double.cradle`. In Impulse, place the cursor on a keyword and press **Shift+F1** to jump to its chapter. Choose **Edit** on a Cradle example and press **⌘Enter** on Mac or **Ctrl+Enter** on Windows to test a change. Your draft stays in the guide until you close it. Choose **Open example** to keep working in a separate project.

```cradle
const double = (x: number) -> number -> x * 2

const main = () -> number -> double(21)
export { main, double }

test "positive" { double(21) == 42 }
test "negative" { double(-3) == -6 }
```

Read the first line from left to right. `const double` names the function. `(x: number)` declares its input. The first `->` introduces the return type. The second `->` introduces the expression or block that computes it.

Use the same arrow for a callback such as `values.map(x -> x * 2)` and a match arm such as `0 -> false`. For an explicit callback signature, use `values.map((x: number) -> number -> x * 2)`. Input parameters and record fields keep their colons. Try all three in Arrows (`IDE.html#arrows`) and run `main` to see a table of four Relays. In a draft with an inferred result, `(x) -> x * 2` has one arrow. Use **Fill inferred types** to expand it.

Existing `(x: number): number => x * 2` files still run. To migrate a workspace, run **Convert project to -> arrows** in Impulse, review the diff and apply it. Strings and comments keep their original text.

```sh
cradle check Double.cradle
cradle test Double.cradle
cradle run Double.cradle
cradle run Double.cradle double -3
```

Expect two passing tests, then `42` and `-6`. The default call runs `main()`. Each named test ends with a boolean expression. Change `x * 2` to `x + 2` and run the tests again. Both inputs expose the mistake. Replacing the expression with `x + x` satisfies both checks.

To build a module, choose a fresh output filename.

```sh
cradle build Double.cradle --emit wasm -o Double.wasm
```

For a native executable, run `cradle build Double.cradle --cc gcc -o double` and then `./double`. See [building with GCC](GCC.md) for C, C++ and mixed builds.

## Types and completion

Write explicit return types for examples and public signatures. When you leave annotations out, the compiler uses operators, callers and tests to infer them. Save this as `Types.cradle`.

```cradle
const double = (x) -> x * 2
const positive = (x) -> x > 0

export { double, positive }

test "twice" { double(5) == 10 }
test "sign" { !positive(-2) && positive(2) }
```

```sh
cradle types Types.cradle
cradle check Types.cradle --json
```

`types` prints a copy with the inferred annotations. Both functions take `number`. The first returns `number` and the second returns `bool`. The original file stays unchanged.

An unused `(x) -> x` could pass through either type. Resolve an `E_INFER` diagnostic with an annotation, a typed use or a concrete test. If a declaration promises a boolean and returns a number, the checker reports `E_RESULT`.

In Impulse, type `const answer = dou` on a new line. Press **Ctrl+Space**, choose `double` and press **Tab**. A passing test can supply an editable example argument. Use **Esc** to dismiss suggestions.

## Values and conditions

Save this example as `Gate.cradle`. The gate ignores small signals and caps the output at one.

```cradle
const threshold = 1
const enabled: bool = true

const gate = (speed: number) -> number -> {
    let amount = abs(speed)
    if (enabled && amount >= threshold) {
        return min(1, amount / 4)
    } else {
        return 0
    }
}

export { gate }
test "quiet" { gate(0.5) == 0 }
test "open" { gate(-2) == 0.5 }
test "limit" { gate(6) == 1 }
```

A numeric node can omit its type. Declare a boolean node with `: bool`. Inside a block, `let` names an intermediate value. Both branches of `if` produce the same type. The condition must be a boolean.

| Expression | Meaning |
| --- | --- |
| `+`, `-`, `*`, `/` | Arithmetic on double-precision numbers |
| `<`, `<=`, `>`, `>=` | Numeric comparisons |
| `==`, `!=` | Equality or inequality between values of the same type |
| `!`, `&&`, `\|\|` | Boolean negation, conjunction and disjunction |
| `abs`, `sqrt`, `floor`, `ceil` | Numeric functions of one argument |
| `min`, `max` | Choose between two numbers |
| `sin`, `cos` | Trigonometry in radians |
| `pi` | The mathematical constant π |
| `//` | Comment to the end of the line |

At the threshold, `gate(1)` should be `0.25`. Add a test for that input, then try changing `>=` to `>`. For floating-point calculations that can round, use a tolerance such as `abs(actual - expected) < 1e-9`.

### Match more than two cases

Use `if` for a yes/no decision. Use `match` to choose among distinct patterns.

```cradle
const level = (status: number) -> number -> match status {
    200..=299 -> 1,
    304 -> 0.75,
    404 | 410 -> 0.25,
    500..600 -> 0.1,
    _ -> 0,
}

export { level }
test "both endpoints" { level(200) == 1 && level(299) == 1 }
test "missing" { level(404) == level(410) }
test "excluded endpoint" { level(600) == 0 }
```

- `..` excludes the upper endpoint. `..=` includes it. `|` accepts alternatives.
- End a numeric match with `_`. A boolean match may list `true` and `false` instead. All case results use one type. Overlap is a compile error. Each match accepts up to 32 arms and 32 specific patterns.
- The selector is computed once. The compiler can compute the values for all branches before selecting a result. Keep shared writes outside conditionals. Perform the update on the chosen result.
- The form for `match n { 1 | 2 -> true, _ -> false }` is `["match","n",["|",1,2],true,"_",false]`. Operand 0 selects the input, 2 the first result and 4 the fallback. Replace the whole form to change the patterns.

Try [Decisions.cradle](../examples/Decisions.cradle) for a full example with a separate online check, a fault signal and seven tests.

### Symbolic spelling

Use familiar names and operators by default. You can also send a value to a name with `0.96 → rebound` and multiply with `×`. An optional anchor such as `@hit` gives a calculation a stable identity across renames. Inspect [the named source](../examples/Transfer.cradle) and [the symbolic source](../tests/fixtures/TransferSymbolic.cradle).

## Bounded loops

`state` initializes a value for one call. `repeat` gives an upper bound and `while` checks the condition before each step. All `next` expressions read the current state, then the updates take effect together.

```cradle
const decay = (initial: number) -> number -> {
    state value = initial
    repeat 4 while value > 1 {
        next value = value / 2
    }
    return value
}

export { decay }
test "already quiet" { decay(0.5) == 0.5 }
test "early exit" { decay(8) == 1 }
test "four steps" { decay(32) == 2 }
```

`decay(8)` stops after three steps. `decay(32)` reaches the four-step cap first. The compiler checks both the explicit bound and the total amount of work.

## Text and tags

Save this as `Tags.cradle`. The function `tags` returns a list of text values. The function `label` turns that list into one readable line.

```cradle
use data

const tags = (raw: text) -> text[] -> raw
    .split(",")
    .map(tag -> tag.trim().lower())
    .filter(tag -> tag != "")

const label = (raw: text) -> text ->
    tags(raw).join(" · ")

export { tags, label }

test "mixed case" { label(" ÉCHO, , Bass ") == "écho · bass" }
test "no tags" { tags(" , ") == [] }
```

```sh
cradle test Tags.cradle
cradle run Tags.cradle tags ' ÉCHO, , Bass '
cradle run Tags.cradle label ' ÉCHO, , Bass '
```

Use `use data` to select the checked runtime for structured values. Double quotes delimit text in Cradle. The shell quotes above keep the whole search in one argument. Follow the value through each call.

| Expression | Result |
| --- | --- |
| `raw.split(",")` | `[" ÉCHO", " ", " Bass "]` |
| `.map(tag -> tag.trim().lower())` | `["écho", "", "bass"]` |
| `.filter(tag -> tag != "")` | `["écho", "bass"]` |
| `.join(" · ")` | `"écho · bass"` |

Inside `map`, the name `tag` refers to one item. Every input produces one output. The condition in `filter` decides which items to keep. Trimming before filtering makes a string of spaces count as empty.

**Try it.** Remove `.lower()` and run the tests. The mixed case test now reports `ÉCHO · Bass`. Restore the call and try `",,,"`. The tags are `[]` and the label is `""`. To get the first tag safely, use `tags(raw).at(0, "untagged")`. The second argument supplies the result when there is no item at index zero.

## Records and lists

A `record` groups related fields under a type name. A `Track` has a text title and a numeric energy rating. `Track[]` means every element in the list must be a `Track`. Save this as `Tracks.cradle`.

```cradle
use data

record Track {
    title: text
    energy: number
}

const tracks: Track[] = [
    Track { title: "Dawn", energy: 6 },
    Track { title: "Surge", energy: 9 },
    Track { title: "Drift", energy: 6 }
]

const rank = (rows: Track[], minimum: number) -> Track[] -> rows
    .filter(song -> song.energy >= minimum)
    .sortByDescending(song -> song.energy)

const picks = (minimum: number) -> Track[] -> rank(tracks, minimum)
export { rank, picks }

test "ties keep input order" {
    picks(6).map(song -> song.title) == ["Surge", "Dawn", "Drift"]
}
test "empty queue" { picks(10) == [] }
```

```sh
cradle test Tracks.cradle
cradle run Tracks.cradle picks 6
cradle run Tracks.cradle rank '[{"title":"Nova","energy":7}]' 6
```

- `picks(6)` calls `rank` with the built-in list. The result begins with Surge at 9. Dawn and Drift both have 6. The sort is stable, so Dawn stays ahead of Drift.
- `rank` also accepts a caller’s JSON list. The last command returns one record for Nova. Use a number for `energy`. A quoted `"7"` is text and fails the type check.
- Both `filter` and `sortByDescending` return lists. The input order in `tracks` stays intact. The first test maps each record to its title to check the order directly.

**Try it.** Raise the minimum to 7. Only Surge remains. Return to 6, replace `>=` with `>` and run again. The first test catches both missing tracks. Restore `>=` and try 10 to see the empty list.

For a larger example, open the **Discovery** example in Impulse. Choose Night Glass to trace the row from the original [catalog](../examples/Discovery.cradle) through filtering, mapping and sorting. The browser runs structured calls in its bundled Rust evaluator. The scalar WebAssembly export example at the top of this page applies to numeric programs.

## Shared state with a Latch

A Latch holds a number or boolean across calls in a running instance. Declare a reading function with `const`. Use a `let` arrow for a writer, including a function that calls another writer.

```cradle
const score = latch(0, valid)
const valid = (n: number) -> bool -> n >= 0
const add = (old: number, n: number) -> number -> old + n

let award = (n: number) -> number -> score.swap(add, n)
const total = () -> number -> score.read()

export { award, total }

test "reject an invalid total" {
    let first = award(3)
    let kept = award(-10)
    first == 3 && kept == 3 && total() == 3
}
```

`swap` passes the current value to `add` before the extra arguments. That updater must be pure because a concurrent write can force a retry. `reset` proposes a replacement directly. `compareAndSet` returns a boolean and checks the expected value before replacing it. Each test starts from the declared initial values.

Open [Latch.cradle](../examples/Latch.cradle) with `cradle repl examples/Latch.cradle`. Enter these lines at the prompt.

```text
:watch score
award(3)
award(-10)
score.read()
score.reset(0)
```

The third line keeps the total at 3. The final line clears it. Inside a loop, batch, simulation or parallel group, work on an input snapshot taken before the operation.

## Classes and interfaces

Write constructor inputs after the class name. Adding `private` stores the value on the instance. A `mut` method may change fields. A local `let` owner can call that method. A read-only view can follow the owner’s updates or keep a snapshot.

```cradle
interface Probe {
    latency = () -> number
}

class Monitor(private elapsed: number) implements Probe {
    mut record = (ms: number) -> void -> { this.elapsed = max(0, ms) }
    latency = () -> number -> this.elapsed
}

const difference = (ms: number) -> number -> {
    let owner = new Monitor(4)
    const live: Probe = share owner
    const snapshot = owner
    owner.record(ms)
    return live.latency() - snapshot.latency()
}

export { difference }
test "two views" { difference(15) == 11 }
```

`live` sees 15. The copy retains 4. These objects stay local to a calculation. The exported function returns a number.

In [Objects.cradle](../examples/Objects.cradle), the input `limit` flows to the parent. Only `online` becomes a private field of the child. Short methods use the same typed arrows as functions.

```text
class Remote(limit: number, private online: bool) extends Monitor(limit) {
    override healthy = () -> bool -> this.online && this.withinLimit()
}
```

The inherited `withinLimit` query checks duration. The override adds the connectivity check. The `choose` function selects a `Probe` implementation at runtime. Run the full example.

```sh
cradle test examples/Objects.cradle
cradle run examples/Objects.cradle healthy 15 false
cradle run examples/Objects.cradle difference 15
```

## Tests and diagnostics

A test has a name and a boolean result. Include an input on either side of a decision and one exactly on the boundary.

Save this example as `Limit.cradle`.

```cradle
const withinLimit = (ms: number) -> bool -> ms <= 20
export { withinLimit }

test "below" { withinLimit(19) }
test "at the limit" { withinLimit(20) }
test "above" { withinLimit(21) == false }
```

Run `cradle test Limit.cradle` or choose **Test**. The three checks pass.

1. Change `<=` to `<`. Only “at the limit” fails. The compiler reports `E_TEST` because the program ran and the test returned `false`.
2. Change the entire expression `ms < 20` to `ms`. The compiler reports `E_RESULT` before running the tests. The function promises a `bool` but returns a `number`. You may see the internal name `f64` for `number`.
3. In the guide, select the error code to jump to the reported expression. Restore `ms <= 20` and test again. **Reset** also restores the original example.

The editor and AI tools can use the same diagnostic fields. `code` identifies the problem, `message` explains it and `hint` suggests the next step. `line` and `column` start at 1. When a `span` is present it uses byte offsets into the UTF-8 source, starting at zero and excluding the end. Convert these offsets before selecting text in an editor that counts UTF-16 units.

## Connections

The [workspace manifest](../examples/connected/cradle.json) maps project names to files. The example follows a single input through three calculations.

1. [Material](../examples/connected/material/steel.cradle) lists `transfer` in `export`. Its internal coefficient stays private.
2. [Motion](../examples/connected/motion/collision.cradle) declares `use library material`, calls `material.transfer` and lists `collision` in `expose`.
3. [Stage](../examples/connected/stage/lights.cradle) declares `use service motion` and calls `motion.collision`.

```sh
cradle map examples/connected
cradle run examples/connected stage.light -2
cradle trace examples/connected stage.light -2
```

The stage returns 0.96. Change the material’s rebound from 0.96 to 0.85. The new stage result is 0.85. The workspace runs locally.

## Async and batch

Use `async` for independent calculations at an exported entry point. Each branch can read the original inputs. A sibling’s result becomes available at `join`.

```cradle
const combined = (speed: number) -> number -> {
    async motion = abs(speed) * 0.84
    async light = min(1, abs(speed) * 0.5)
    join motion + light
}

expose { combined }
test "join both" { abs(combined(-2) - 2.68) < 1e-9 }
```

The full [Parallel.cradle](../examples/Parallel.cradle) separates the branches into named functions. A direct CLI run schedules worker threads. Inspect the reported branch times and join point with `--json`. Tests and traces follow a deterministic order.

```sh
cradle run examples/Parallel.cradle combined -2 --json
```

Use a batch when each element of a buffer needs the same calculation.

```cradle
const amplify = (x: number) -> number -> x * 1.6
const clip = (x: number) -> number -> min(1, max(-1, x))

batch process(samples) {
    samples -> map(amplify) -> map(clip) -> output
}

test "small signal" { process(0.25) == 0.4 }
test "limited" { process(3) == 1 }
```

[Stream.cradle](../examples/Stream.cradle) also expresses the pipeline as a loop. Pass the JSON array as one argument.

```sh
cradle run examples/Stream.cradle process '[-2,-0.25,0.25,2]'
```

The result is `[-1, -0.4, 0.4, 1]`.

## REPL and program as data

Run `cradle repl examples/Transfer.cradle`. Enter each command separately.

```text
:form transfer
:replace transfer [1] 0.5
transfer(-2)
:test
:undo
:test
```

The first command returns `["*",["abs","speed"],"rebound"]`. Each list starts with an operation. Operand paths count from zero and skip the operator, so `[1]` selects `rebound`. The edit changes the result to 1 and causes the original left-side test to fail. Undo restores both passing tests.

| Prompt | Purpose |
| --- | --- |
| `:dir` and `:doc transfer` | List names and inspect a definition |
| `:source transfer` | Read the current declaration |
| `:trace transfer [-2]` | Trace one call with JSON arguments |
| `:types` and `:fill` | Inspect inference and add the annotations to this session |
| `*1`, `*2`, `*3` and `*e` | Recall recent results or the most recent error |
| `:changes` and `:reset` | Inspect the working copy or restore the starting snapshot |
| `:reload` and `:quit` | Reload from the host or exit the terminal REPL |

For machine-readable forms outside the prompt, use `cradle forms examples/Transfer.cradle transfer`.

## Agent tools

In [Hello.cradle](../examples/Hello.cradle), `export { main }` makes `main` available to the host. `expose { multiply }` also makes `multiply` an application tool. Change the export to inspect the difference.

Configure an MCP client to launch the local stdio server with this command.

```sh
cradle mcp examples/Hello.cradle --read-only
```

Use `tools/list` to discover available tools. Calling `multiply` with `{"value":6}` returns 42 for this file. The read-only server omits save operations and application tools that write shared state.

For a proposed edit, read `cradle_context`, inspect callers with `cradle_inspect` and send `cradle_preview` the base revision and replacement. In a writable session `cradle_save` checks the revision and runs the tests before saving.

## Timing and simulations

[Momentum.cradle](../examples/Momentum.cradle) declares `realtime { impulse, brightness }`. The compiler checks the marked call paths for unsupported work such as shared state, service calls and host trigonometry. Separately, `budget impulse(2, 2) < 1 us` gives a local timing target. A miss produces a warning. The supported units are `ns`, `us` and `ms`.

Inspect the work bound with `cradle xray examples/Momentum.cradle impulse`. A measured time depends on the machine, host and workload.

[Orbit.cradle](../examples/Orbit.cradle) uses fixed arrays and a `step` block. A range such as `0..5` visits indices 0 through 4. The `result` expression reads the final state. Compare the initial energy with 100 steps in the **Orbit** example.

## Live docs

For the `Double.cradle` file created earlier, generate a local reference, check freshness or follow edits.

```sh
cradle docs Double.cradle
cradle docs Double.cradle --check
cradle docs Double.cradle --watch
```

The CLI prints the destination. `--watch` runs until Ctrl + C. `--check` reports stale output without regenerating it. `--shared` accepts an additional output folder.

The generated Markdown and JSON distinguish declared links from observed calls. MCP clients can query `cradle_docs`. A paragraph proposed with `cradle_explain` is an unverified draft pending human review.

## Web handlers

A web module starts with `web` and a name. A handler takes a `Request` and returns a `Response`. The following endpoint echoes a JSON body. Read the last two lines from the inside out. `jsonBody` decodes the request, `echo` returns the response, and `jsonResponse` encodes it. `post` registers the handler at `/echo`.

```web
web "Relay echo"
use http headers tracing actuator

const echo = (req: Request) -> Response -> {
    return { status: 200, body: req.body }
}

let app = jsonResponse(jsonBody(echo))
post("/echo", app)
```

For example, send `{"speed":-2}` to `POST /echo` with a JSON content type. Expect status `200` and the same JSON object. Running these routes requires the separate native web runtime. Impulse's offline compiler checks standalone language examples.
