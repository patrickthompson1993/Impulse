# Profiling in Impulse

Open **Run → CPU, memory and allocation profiler**. The first visit opens the recorder for the current editor. If a report is already open, choose **New recording**.

Cradle profiling and report viewing work offline. The Mac and Windows desktop editions use a local JDK 21 or newer for Java Flight Recorder (JFR), heap analysis and Java, Kotlin or Gradle launches. The Mac edition also supports native Cradle measurements with the bundled compiler and Apple Command Line Tools. All editions open the same exported reports.

## Time a Cradle function

Save these two functions in `Motion.cradle`.

```cradle
const transfer = (speed: number, rebound: number) -> number -> abs(speed) * rebound
const main = () -> number -> transfer(-8, 0.95)
export { transfer, main }
```

1. Open the checked project, select the **transfer** function, enter `-8` and `0.95`, then choose **Record**. Text arguments are literal. Numbers, lists and records accept JSON.
2. **Automatic** uses a direct WebAssembly export when the scalar call agrees with a reference invocation. Other calls run through the compiler worker. To measure dispatch explicitly, select **Compiler worker**. Direct WebAssembly mode shows an error for unsupported exports.
3. Change the calculation, record it again with the same inputs and choose the earlier run in **Compare recording**. Use the same engine for both runs. Impulse checks the entry point and engine. Inputs stay private, so matching workloads are up to you.

The browser engines use a fresh worker for each recording. The worker compiles the project, checks it, warms up, calibrates a batch size and times repeated calls. Functions with effects, including Latch mutations, cannot be repeated. Canceling terminates that isolated worker.

**Median**, **P95** and **throughput** describe warmed batches, including the call boundary. P95 is a percentile of batch means. Compiler memory measures the reserved WebAssembly memory of the compiler after timing. It says nothing about retained application objects.

**Operations** and **Calls** come from one separate interpreter trace. Data functions show expression hits. These counts help locate repeated work. They do not assign measured time to individual functions. The time selection changes the batch summary and leaves that separate trace intact. Truncated traces carry a warning.

### Check a performance budget

Add this line to `Motion.cradle`. Use `ns`, `us` or `ms` for the limit.

```cradle
budget transfer(-8, 0.95) < 1 us
```

Choose **New recording → Performance budget** and select the call. Impulse fills in the function and inputs. Editing them switches to **Custom inputs** unless they match another declared call. Repeating a declaration with the same inputs uses the strictest limit.

Choose **Record**. The budget compares the full run’s warmed median wall time per call with the declared limit, including the selected engine’s call overhead. A tie misses the strict `<` target. The count beside the median shows how many batch means reached or exceeded the limit. A run shorter than eight batches is inconclusive. Selecting a faster interval does not change the verdict.

Select **Open budget** to jump to the declaration. A miss is a local warning and never blocks saving. Repeat under comparable load before acting. A JSON export omits the budget and its inputs, so reopening the file does not produce a new verdict.

### Profile a native Cradle executable on a Mac

1. In **Execution engine**, select **Native executable · Apple Clang**. Choose an export such as `transfer` above. Enter `-8` and `0.95`, then choose **Record**. Eligible exports take up to 64 numbers or booleans and return one number or boolean. Keep the workload deterministic. Impulse rejects service calls, shared state and parallel effects. Simulation and host math are supported.
2. Confirm **Build and profile** for code you trust. Impulse sends a snapshot of the checked workspace, including unsaved edits, to its local compiler. The temporary executables run with your account’s permissions. Source input is limited to 64 projects and 1 MiB in total. The profiler accepts no executable path from the project.
3. Compare **Wall time** and **Process CPU time** in the batch chart. Drag across batches to inspect a period. **Peak resident** covers the whole release process, including the measurement loop. The release build time includes compiling the object and linking the executable. Preparation and the separate diagnostic build are excluded.
4. Under **CPU samples**, inspect individual functions. Choose **Expression sites** to see the exact recorded range when debug information is available. Use **Go to source** to select the expression in the editor. Nested expressions can start at the same column, so check their end positions and the highlighted snippet. A function name without a range means the location resolves only to its declaration.
5. Switch the batch chart to **Sample timeline**. Select an interval to filter the hotspots, caller paths, flame graph and editor heatmap together. Each bar counts diagnostic samples during 20 ms of elapsed time. The last bar can be shorter. An empty bar means no sample was captured for the current filters. Release timing tiles continue to show all batches. Switching back to wall or CPU time resets the interval.

Impulse uses strict arithmetic and one lane. The release executable warms up, calibrates toward 6 ms batches and times up to 160 batches over a target of 650 ms. Each batch contains the same number of calls. The CPU measurement includes process time from the surrounding clock reads. Very fast functions can spend much of their time crossing the call boundary.

A separate optimized build preserves frame pointers and debug information. It records up to 2,048 samples over about one second. The operating system determines the actual sampling rate. Impulse checks that both builds returned the same bits on their last call and resolves compiler-generated positions against the same checked revision. Samples in system code, the measurement loop or unresolved instructions stay in the denominator. Batch selection changes timing statistics only.

The flame graph and tree combine live callers with inline calls reported by Apple's symbol reader. A sample can contain both kinds of calls. Impulse follows up to 32 stack frames per interruption and resolves up to 8,192 distinct instruction positions. It keeps at most 128 frames per combined path and 10,000 additional caller frames across the report. The sampled leaf takes priority when a limit is reached. Watch for incomplete paths. Compiler optimizations, interruptions during a call transition and missing debug information can hide callers even on a short path.

Open the same exported report offline to inspect timing and sample counts without compiling anything. Exports include function names, expression byte ranges and sample times relative to the start of the diagnostic run. They omit instruction addresses, binaries, arguments, results and source. Older reports with totals only still open without the sample timeline. Check the source revision before following a link from an imported report.

## Profile a JVM application

Open a Java or Kotlin file, choose **Configure** to check the main class and arguments, then open the profiler again. Choose a 3, 10, 30 or 60 second limit and **Start JFR**. A project must be trusted to run code. For Gradle, Impulse resolves the launch and builds the classpath first. Only the launched application JVM is sampled. Build time is excluded.

The target can exit normally. Long-running targets launched this way are stopped after the recording window and a short grace period. **Stop** discards the recording. For a short application, put enough real work in the measured run to collect several samples. A dash means a reading was unavailable.

| View | Reading |
| --- | --- |
| Java stacks | JFR execution samples, requested every 5 ms. A sample count is neither an invocation count nor elapsed time. |
| Native stacks | JVM frames sampled at native method boundaries. Native waits may also appear. |
| Allocation sites and Object types | JFR object allocation sample weights, requested at up to 300 samples per second. Bytes estimate allocation traffic. |
| Thread activity | Java and native samples, estimated allocation, completed waits and monitor contention grouped by thread ID and time bin. |
| Threads & locks | Completed monitor entries, monitor waits, parks and sleeps of at least 1 ms. The recorded duration is clipped to the selected interval. |
| File & socket I/O | Completed reads and writes with duration, byte count, thread and stack. Impulse asks JFR for operations lasting at least 1 ms. Imported or concurrent recordings may use a different threshold. |
| Memory & GC | JVM user and system CPU load across processors, resident memory, used heap before and after GC, collection counts and recorded GC pause durations. CPU and resident readings are requested every 200 ms. |

CPU load and memory are process-wide. The thread filter applies to stacks, waits and I/O. For more than 512 choices, type a thread ID or class name and press Enter. Clear the field to include all choices. Heap readings only occur at collections. Peak resident memory and heap refer to the highest recorded observations. The last after-GC value is a useful comparison when the same workload collects in both runs.

### Record an already running service

1. Set the recording duration. Choose **Attach to JVM** and select the process by PID and main class in the desktop window. Impulse lists local Java processes running under your account. The JDK must include `jps`, `jcmd` and JFR, and the target must allow attachment.
2. Confirm the recording and exercise the slow path. The existing application keeps running after collection. Canceling asks the JVM to stop just the recording started by Impulse. The viewer shows the span of observed events. A wait that began before attachment can extend this span.
3. Select **Object types**, choose a class, and click **View allocation sites**. **Allocated class** restricts the timeline, stacks, flame graph and call tree to samples of this exact type. **Reset filters** restores all classes and threads.

Use **Open JFR** to read an existing, complete local `.jfr` file up to 96 MiB with up to an hour of supported events. Impulse analyzes a private copy, keeping the original untouched. Long recordings use wider bins. The recording settings determine the available events, sampling periods and stack depths. Check that the code in your editor matches the recorded revision before following source links.

### Investigate heap growth

With the service running, choose **Heap histogram**, select its PID and confirm **Count objects**. Counting can pause the service. Repeat after exercising the workload and choose the first snapshot under **Compare recording**. Confirm you chose the same process each time. Reports are paired by displayed entry name, which multiple processes can share.

Sort by **Δ size** or **Δ objects** and choose **Grew in size**, **Shrank in size**, **Added classes** or **Removed classes**. Select a class to inspect its earlier count, shallow size and source declaration when available. **Project only** includes classes and arrays matched to an unambiguous source declaration. Choose **Swap snapshots** to examine the earlier snapshot while keeping the selected class in view.

The JDK histogram counts all objects, including unreachable objects awaiting collection. Each size covers the object itself and excludes its references. The report groups matching binary names across class loaders and omits object contents. Growth alone cannot establish a leak or identify which individual objects survived. On exceptionally large heaps the viewer keeps up to 16,000 of the largest classes, labels incomplete results and disables two-way comparison.

### Separate sustained growth from temporary spikes

1. Capture a snapshot after warmup. Repeat the same workload at least twice, taking a snapshot after each repetition. Use histograms for a first pass or heap dumps for retained objects. Open three to six snapshots of the same kind with matching entry names. Dumps must share the same ID width.
2. Choose **Investigate growth**. The times show when you opened the reports. Use the position menus or **Reverse order** to restore capture order. Uncheck any run you want to exclude.
3. Choose the measure, pattern and minimum change. **Every step** requires a strict increase each time. **Rises with plateaus** requires at least two increases and allows no decrease. **Net increase** compares endpoints. **Fell from peak** ranks classes by the drop from their largest observed value to the last capture.
4. Select a row. Each miniature chart scales to that class's peak. Check the actual values and step changes in the inspector. **Compare endpoints** opens the first and last complete snapshots. **Inspect peak** or a snapshot row opens a single class. For dumps, inspect its surviving objects and root paths. Follow **View allocation sites** if a matching JFR recording is open.

An absent class counts as zero only in a complete class list. The growth view omits ambiguous names and any class missing from a partial report. A complete list can still merge classes loaded by different class loaders. Retained payload totals can overlap between classes. Use repeated measurements after comparable collection cycles to distinguish a growing live population from temporary allocation.

### Find what keeps an object alive

On desktop, choose **Open HPROF** and select an existing, uncompressed HotSpot `.hprof` dump. Impulse reads a private temporary copy. Heap dumps can contain credentials and complete application data. Keep the original local and open only files you trust.

1. In **Dominators**, filter by class name or report row number. Select an object to inspect how much it holds directly and how much depends on it. Select **Project only** for types matched to your project.
2. Follow the immediate dominator to see the closest object every recorded route from a garbage collection (GC) root must cross. An object can have several direct references yet only one immediate dominator. Inspect its largest dominated children to see what would lose its path to the roots if that object disappeared.
3. Follow **Shortest path toward a GC root** to inspect one concrete chain of references, including static fields and array elements. Other paths may exist. **Back to previous selection** retraces the inspection. **Go to source** opens a matching class declaration.
4. In **Classes**, compare two dumps of the same workload. Both reports need complete class lists and matching ID widths. Class names combine loaders. Rows such as `#2` identify objects only within one report. The comparison uses class names, so it cannot establish that a particular object survived.
5. Choose a change measure. **Retained** ranks changes in payload held by each class, **Own** counts its serialized fields or elements, **Instances** counts all of its objects, **Reachable** counts those with root paths and **Covered** includes dominated objects of other classes. Filter by increase, decrease, newly present or removed classes. The inspector shows before, after and change for all five measures. **Swap snapshots** opens the other side, including its own largest retaining instance and root path when available.

**Reading the sizes.** Own payload counts the serialized instance fields or array elements, using the dump's four- or eight-byte ID width for references. Class objects contribute zero own payload. Actual heap sizes can differ because of compressed references, JVM headers and alignment. [OpenJDK heap dump format](https://github.com/openjdk/jdk21u/blob/master/src/hotspot/share/services/heapDumper.cpp)

Retained payload adds the reachable objects dominated by a row, including the row itself. For example, if two holders share an array and one owner dominates both, the owner retains the shared array once. Neither holder retains the shared array individually. A class total combines its instances' dominated subtrees, counting overlaps within that class only once. Different classes can cover the same objects, so adding class totals double-counts some memory.

**Graph details** reports unresolved references, skipped links and truncated paths. The analysis models runtime class and loader links, excludes `java.lang.ref.Reference.referent`, and ignores unresolved targets. Unrecorded or excluded references can change ownership. Unreachable objects contribute only to class counts and own payload.

The reader accepts a single unsegmented or segmented HPROF 1.0.1 or 1.0.2 dump up to 256 MiB. It rejects graphs above 1.5 million objects, 8 million links, 500,000 roots, 65,536 classes or 1.5 million fields. It calculates dominance on the full accepted graph. The shareable summary keeps up to 2,000 largest reachable objects, 3,000 class groups and 18,000 linked inspection rows, including up to 12 leading children per primary object. A warning identifies missing paths. Object contents, original object IDs, field names and file paths stay out of the summary.

### Connect allocation sites to retained objects

Keep the JFR recording, histogram and dump summary in the same Profiler session. For example, to investigate a growing population of byte arrays, follow these steps.

1. Select **Object types** in JFR and choose `byte[]`. The inspector lists matching histogram and dump entries across the six most recent recordings. Confirm each recording number and workload before using it. Impulse can match class names across unrelated JVMs and loaders.
2. Choose **View heap counts** to check the exact shallow count at a snapshot. If two complete histograms match, select the earlier one under **Compare recording**.
3. Choose **View retained objects** to inspect the matching class in a dump. If you started from a class list instead, select **Focus class**. **Exact name** separates the selected class from similarly named inner classes and higher-dimensional arrays.
4. In **Class history**, choose a measure and select a snapshot bar as the baseline. Bars show the selected measure relative to its largest value across compatible snapshots. The order and time reflect when you opened each recording. Check the capture order before interpreting growth. Only complete class lists can participate. **Absent** means the class does not appear in that list.
5. In **Instances in report**, select a specific object to see its owner and root path. The heading counts the reachable instances present in this summary and the total reachable in the dump. Use **More instances** for the next 20 included objects. **Back to previous selection** returns to the class.
6. Choose **View allocation sites** to return to the sampled stacks that allocated that type. With multiple recordings, select a number first. The summary reflects the entire selected recording, including samples outside earlier thread and time filters.

JFR estimates allocation during a time interval. A histogram counts objects at an instant. A dump records an object graph and its serialized payload. The links use the class name only. They cannot tell which allocation produced a specific surviving object. Missing samples or truncated summaries can leave a class without a link.

### Compare activity across threads

1. Open **Thread activity**. Select **Allocation** to rank threads by estimated allocated bytes, or **Entry** for time waiting to enter a synchronized section. The upper timeline follows the selected signal.
2. Hover a strip to see each observation in that time bin. The five colors have separate scales, each shared by every visible thread. A blank interval means JFR captured no relevant event. The thread could still be running. Entry time already contributes to total wait.
3. Select a thread and use **Focus peak bin** to isolate its busiest interval for the selected signal. Choose a measure in the right pane to inspect that thread's stacks, or a leaf frame to follow its callers. **Thread activity** brings you back to the earlier thread filter. The comparison trace covers all baseline threads because thread IDs may differ between runs.

### Follow a stall

Select **Threads & locks**, choose **Monitor entry**, then sort by **Monitor contention**. Open a thread and select a wait. Its stack shows where it blocked. If JFR reported a previous owner or a notifier, follow the peer thread. **Focus interval** filters to the affected thread and time bins. Inspect its **Call tree** or switch to **Java stacks** for execution samples.

A park can be intentional. A timed-out monitor wait might be ordinary polling. Multiple threads can wait at once, so summed wait time can exceed wall time. Events still in progress when the recording ends may be missing.

## Follow a slow read back to the caller

1. Open **File & socket I/O**, select **Socket read** and order events by **Longest first**. The right pane shows the thread, start and finish times, byte count and call stack. An EOF marker indicates the end of a file or stream.
2. Choose **Focus interval** to select the thread, operation and time bins containing the event. **Go to source** opens the nearest matching project frame. **View callers** follows recorded paths through that method.
3. Choose **Bytes transferred** or **I/O operations** to compare traffic with latency. Open **Hotspots**, **Flame graph** or **Call tree** to group these events by stack. A zero-byte read still counts as an operation.

Impulse assigns the entire operation to its finish time. A read that ends just inside a selection contributes its full duration, even if it began earlier. Concurrent operations can overlap. Only the operations JFR captured are visible, so the byte count can be lower than total application traffic. A long socket read can reflect time spent waiting for the sender.

## Explore a recording

- Drag across the timeline to isolate an interval. Use the arrow keys, Home or End to select a bin, Shift to extend the range and Enter to reset it. **Zoom selection** enlarges the interval. **Earlier** and **Later** move it by half a window. **Full timeline** preserves your selection as it zooms out. Comparing two recordings aligns runs by relative progress.
- Sort **Hotspots** by self or inclusive weight. Self counts samples ending at a frame. Inclusive counts each stack containing the method once, including recursion. The change column compares self share in percentage points against the selected baseline.
- In **Flame graph**, choose a frame to zoom. Width represents inclusive weight. Use the breadcrumbs to go back. Switch **From callers** to **From leaves** to trace a costly leaf back through its callers.
- **Call tree** preserves each level of recursion. **Branch** covers the whole subtree. **Ends here** counts stacks ending at that node in the chosen direction. Use left and right to collapse or expand, up and down to move. **Expand hottest path** follows the largest child at each level.
- In the inspector, choose **View callers** or **View callees** to start the tree at that method. JVM matches use the class, method and signature, so overloads stay separate. Each stack contributes once, starting at the innermost matching frame. **Self only** keeps stacks that end there. Hotspots show all frames on matching stacks. **All methods** removes the method filter. Cradle stack filters apply to the separate trace, and the timing chart continues to measure whole calls.
- Choose a method, an observed line or a caller in the inspector, then **Go to source**. Impulse refuses jumps into changed live source. Imported reports are matched against the current project, so verify the revision yourself. Ambiguous JVM package and file matches are skipped.

### Find a costly source line

1. Choose a JVM method in **Hotspots**. The line table in the inspector ranks its observed lines by self weight, with a bar for inclusive weight. A single recursive sample can touch two different lines. Each line counts once even if the same stack visits it repeatedly.
2. Choose a row, or change **Methods** to **Source lines**. This groups stacks by class, method signature and line number. Missing line information stays in its own group. Changing the grouping clears the current path filter.
3. Use **View callers** to trace just that line through its callers. **Self only** narrows the tree to stacks ending on the selected line. Choose **Show whole method** to return to the method and see the other observed lines.

### Find the project code behind a library call

In a JVM recording, select an external method in **Hotspots** and choose **Find project code**. This keeps only stacks passing through that method. Use **Self only** to require the method at the end of a stack. To start with all measured stacks instead, choose **Project code** directly.

- Each stack contributes once to its deepest matched source line. **At line** counts work ending there. **In callees** counts work ending farther down the stack, for example in a library. Their sum is **Attributed**. A recursive stack still counts once.
- The coverage bar includes stacks with no matching source in the denominator. Unresolved frames may reflect missing line numbers, unloaded source, duplicate names across modules, compiler transformations or files outside this workspace. A Java file can declare multiple classes. The same index used by the editor also recognizes nested classes and Kotlin file facades.
- Choose a callee in the inspector or **All paths through line** to investigate all stacks through that source location. This replaces the previous method filter. A stack can pass through this line yet be attributed to a deeper project line.
- With a baseline, **Δ pp** compares the share attributed to matching method signatures and lines. Compare the coverage of both recordings before drawing conclusions. The regular **Project only** checkbox just hides unmapped hotspots and preserves the original self and inclusive measurements.

When the JVM index cache is enabled, a match can exist before its source has been read. Choose **Load matched sources** in a recording, heap histogram or heap dump. Each click reads up to 64 unambiguous Java or Kotlin files with a combined listed size of up to 4 MiB. Impulse verifies the disk stamps, refreshes source links and keeps your filters. Repeat to load the next batch. Opening a report alone never reads extra files. A report cannot supply a path for this action.

### Show costs directly in the editor

Choose a hotspot with a source location, then **Show editor heatmap**. Impulse jumps to that code and adds badges beside measured lines across matching files. Hover over a badge to see the inclusive share, raw amount and work ending on the line. Click to reopen the hotspot with the original measurement filters. When several sites share a line, the badge opens the busiest one.

The denominator includes all stacks in the selected metric, thread, time range and call filter, even stacks without a source match. Each line counts once per stack. A caller and its callee may both show 100%. A heatmap opened from **Project code** shows attributed shares instead. A Cradle trace counts work in one traced invocation. Native Cradle and JVM CPU percentages count samples. Allocation percentages use estimated bytes.

Right-click a badge or choose **Remove editor heatmap** in the profiler toolbar to clear it. Impulse also clears badges when a marked document changes, the workspace closes or the recording leaves history. For attached sessions and imported files, check that the source revision matches before relying on a line number.

### Check what changed

Record the same entry point with the same inputs and engine twice. Open the later recording, select the earlier one under **Compare recording**, and choose **Changes**. Impulse stores no argument values, so verify comparable inputs yourself. For imported files, check the application and event settings too.

- Select **Self** for work ending at a method or **Inclusive** for work anywhere below it. Each side shows the raw amount and its share of that run's total. The bars point left for decreases and right for increases. The default order puts the largest share movements first.
- Select **Increases** and **≥ 5 pp** to find rises of at least five percentage points. If a method went from 20 of 100 samples to 30 of 120, its share increased from 20% to 25%, a five-point rise. The method could have stayed equally fast while another method got faster. Repeat before drawing a conclusion.
- **Only current** and **Only baseline** mean the frame appeared in just one recording. Sampling may miss infrequent work. A line comparison needs matching line numbers across revisions. Compare methods when edits shifted code.
- For two recordings, an interval or thread filter narrows the current run only. The baseline uses the whole run across all threads. Category, class and path filters apply on both sides. If either total is zero, the view explains why there is no comparable share.
- For warmed Cradle calls, **Review at** sets a separate threshold for the median time change. Impulse flags a possible slowdown or speedup only with at least eight timed batches on each side, a median change meeting the threshold, and disjoint middle halves of the batch means. These are exploratory signals. Recheck with the same workload and system load.

Choose **Flame graph** to see *which callers* account for a change. Each branch compares the same chain of calls in both runs. Two calls to the same method through different callers stay separate, including recursive calls. An up arrow marks an increased share and a down arrow marks a decrease. Select a branch for both raw amounts and the change in percentage points. The method totals below it also include calls from other branches.

**Mean share** gives new and vanished paths room in the same chart by averaging each path’s share of its run. **Current share** or **Baseline share** uses just one side for width, so calls missing on that side disappear. **Current · no diff** shows the ordinary flame graph. If either tree reaches 50,000 branches, narrow the selection to compare paths.

### Compare two periods without restarting

1. In one recording, select a quiet period on the timeline. Choose **Pin interval**. A violet band marks the baseline. Impulse selects an adjacent interval of the same width when possible.
2. Drag over a slow period. **Changes** compares stacks as shares of their own intervals. Thread, class, event category and call filters apply to both periods. The label above the bars shows the pinned measurement. Use **Swap intervals** to inspect the other period, **Replace interval** to pin the current selection or **Clear interval** to stop. Choosing a recording to compare also replaces the pinned interval.
3. Check the interval lengths. A longer interval may include more pauses, samples or bytes simply because it spans more time. Overlap is flagged. Release batch timing reviews require disjoint selections.

In JFR, the JVM summary compares process readings from those periods across all threads. For Cradle, the **Sample timeline** compares diagnostic stacks. **Wall time** and **Process CPU time** compare warmed batches, leaving diagnostic and trace counts untouched. Switching between diagnostic and batch charts clears the pin because those measurements came from different processes.

## Keep or share a report

Impulse keeps the latest six reports in memory until the workspace changes. **Export recording as JSON** writes a bounded summary. **Open JSON** accepts exported reports up to 4 MiB. Reports contain symbol and class names, stack paths, line numbers and aggregate measurements. Treat names as potentially private.

The profiler omits arguments, return values, locals, source, console output and thread names. I/O reports exclude file paths, socket hosts, addresses, ports and payloads. Raw JFR files can include paths and network metadata, including in other recordings running on the same JVM. Impulse uses a private temporary directory and removes its own files after analysis, cancellation or a handled failure. The reader accepts a limited set of event fields and keeps up to 6,000 waits and 6,000 I/O events. Any dropped events or truncated paths reduce coverage.

### Keep a project baseline

1. In a recording toolbar, click the **Project baselines** bookmark. Name the report, then choose **Save baseline**. Saving is optional.
2. To group results by Git branch, choose **Use current branch** before saving. Impulse looks up the branch only when requested. Check that the label matches the recording. It records the branch at save time and cannot verify the recorded commit, uncommitted changes or inputs.
3. Record the same workload again. Open **Project baselines**, filter by group and click **Use as baseline** for a compatible target and engine. For unrelated recordings choose **Open**. The bookmark in **New recording** can also reopen saved results. Opening a saved report adds it to the six-recording session.
4. Remove a saved copy with its trash button and **Delete baseline**. Open recordings stay in memory until evicted or the workspace changes.

Stored reports use the same reduced data as JSON export. Labels and optional branch names are separate local metadata. Use neutral labels without secrets. Impulse groups the reports by a hash of the project ID and does not add the project folder path. Renaming or moving a project can change its ID. Device storage is unencrypted by Impulse and can be cleared or evicted. Keep JSON copies for durable comparisons or when using a browser picker without a stable project ID. Each project supports up to 12 saved reports and 16 MiB total, with a 4 MiB limit per report.

## Verify locally

From the repository root, build the editor and run the offline browser suite with Playwright and Chrome installed.

```sh
python3 -B tools/ide.py
node tests/ide-profiler.mjs
```

For a macOS round trip, run the native fixture with a local JDK 21 or newer. It launches a Java workload with computations, allocations, a forced collection and four types of waits. It also checks cancellation and cleanup. Kotlin and Gradle checks run when the matching tools are available.

```sh
work="$(mktemp -d)"
xcrun swiftc -swift-version 5 -parse-as-library \
  native/ide/Workspace.swift native/ide/JVMTools.swift native/ide/Profiler.swift \
  native/ide/tests/ProfilerFixtures.swift -o "$work/check"
export IMPULSE_PROFILE_EXTRA_DIR="$work/external"
"$work/check" --write-report "$work/recording.json"
IMPULSE_PROFILE_JSON="$work/recording.json" node tests/ide-profiler.mjs
```

To include native Cradle during that run, export `IMPULSE_PROFILE_COMPILER` with the absolute path of a trusted local compiler before running the fixture. To verify only the native Cradle integration, use the same Swift build and run these commands instead.

```sh
export IMPULSE_PROFILE_COMPILER="/absolute/path/to/cradle"
export IMPULSE_PROFILE_NATIVE_DIR="$work/native"
"$work/check" --write-native "$IMPULSE_PROFILE_NATIVE_DIR"
unset IMPULSE_PROFILE_EXTRA_DIR IMPULSE_PROFILE_JSON
node tests/ide-profiler.mjs
```

The native fixture compiles two simulations and a connected boolean export. It checks timing, CPU sampling across a non-inlined call, expression mapping, privacy, cancellation and malformed inputs. The browser test follows the sampled caller and verifies that selecting a sample highlights the corresponding UTF-8 source expression.

The external fixture attaches only to a test JVM it starts itself. It waits for a controlled change from 2,048 to 6,144 instances, checks the shallow byte increase, verifies the target survives cancellation and imports a saved recording. The I/O checks write and read 11 bytes through a temporary file and a loopback socket. The exported report must contain the observed counts and omit the private fixture path and payload. Leave `IMPULSE_PROFILE_EXTRA_DIR` unset to skip external tests.

The heap fixture checks graph dominance against a separate reachability calculation on 18,000 seeded graphs and a chain of 1.5 million objects. It then reads a real JDK heap dump containing a cycle, inherited fields, shared and exclusive arrays, and a weak reference. The browser test verifies the owner's expected payload and opens its declaration from the shortest path.

The browser test opens the measured reports offline and replays them through the desktop bridge contract. It follows an array class from JFR into the heap dump and histogram. Additional controlled reports test class history, baseline changes, object selection and recording eviction. It also exercises filtering, source navigation, range selection, malformed input and JSON export. Timing and sample counts vary on every run.
