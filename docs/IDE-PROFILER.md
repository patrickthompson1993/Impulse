# Profiling in Impulse

Open **Run → CPU, memory and allocation profiler**. The first visit opens the recorder for the current editor. If a report is already open, choose **New recording**.

Cradle profiling and report viewing run offline. On macOS, a local JDK 21 or newer adds Java Flight Recorder (JFR) for Java, Kotlin and Gradle applications. The Windows and browser editions can open the same exported reports.

## Time a Cradle function

Save these two functions in `Motion.cradle`.

```cradle
const transfer = (speed: number, rebound: number) -> number -> abs(speed) * rebound
const main = () -> number -> transfer(-8, 0.95)
```

1. Open the checked project, select the **transfer** function, enter `-8` and `0.95`, then choose **Record**. Text arguments are literal. Numbers, lists and records accept JSON.
2. **Automatic** uses a direct WebAssembly export when the scalar call agrees with a reference invocation. Other calls run through the compiler worker. To measure dispatch explicitly, select **Compiler worker**. Direct WebAssembly mode shows an error for unsupported exports.
3. Change the calculation, record it again with the same inputs and choose the earlier run in **Compare recording**. Use the same engine for both runs. Impulse checks the entry point and engine. Inputs stay private, so matching workloads are up to you.

Every measurement has a fresh worker. The worker compiles the project, checks it, warms up, calibrates a batch size and times repeated calls. Functions with effects, including Latch mutations, cannot be repeated. Canceling terminates that isolated worker.

**Median**, **P95** and **throughput** describe warmed batches, including the call boundary. P95 is a percentile of batch means. Compiler memory measures the reserved WebAssembly memory of the compiler after timing. It says nothing about retained application objects.

**Operations** and **Calls** come from one separate interpreter trace. Data functions show expression hits. These counts help locate repeated work. They do not assign measured time to individual functions. The time selection changes the batch summary and leaves that separate trace intact. Truncated traces carry a warning.

## Profile a JVM application

Open a Java or Kotlin file, choose **Configure** to check the main class and arguments, then open the profiler again. Choose a 3, 10, 30 or 60 second limit and **Start JFR**. A project must be trusted to run code. For Gradle, Impulse resolves the launch and builds the classpath first. Only the launched application JVM is sampled. Build time is excluded.

The target can exit normally. Long-running targets launched this way are stopped after the recording window and a short grace period. **Stop** discards the recording. For a short application, put enough real work in the measured run to collect several samples. A dash means a reading was unavailable.

| View | Reading |
| --- | --- |
| Java stacks | JFR execution samples, requested every 5 ms. A sample count is neither an invocation count nor elapsed time. |
| Native stacks | JVM frames sampled at native method boundaries. Native waits may also appear. |
| Allocation sites and Object types | JFR object allocation sample weights, requested at up to 300 samples per second. Bytes estimate allocation traffic. |
| Threads & locks | Completed monitor entries, monitor waits, parks and sleeps of at least 1 ms. The recorded duration is clipped to the selected interval. |
| Memory & GC | JVM user and system CPU load across processors, resident memory, used heap before and after GC, collection counts and recorded GC pause durations. CPU and resident readings are requested every 200 ms. |

CPU load and memory are process-wide. The thread filter applies to stacks and waits. Heap readings only occur at collections. Peak resident memory and heap refer to the highest recorded observations. The last after-GC value is a useful comparison when the same workload collects in both runs.

### Follow a stall

Select **Threads & locks**, choose **Monitor entry**, then sort by **Monitor contention**. Open a thread and select a wait. Its stack shows where it blocked. If JFR reported a previous owner or a notifier, follow the peer thread. **Focus interval** filters to the affected thread and time bins. Inspect its **Call tree** or switch to **Java stacks** for execution samples.

A park can be intentional. A timed-out monitor wait might be ordinary polling. Multiple threads can wait at once, so summed wait time can exceed wall time. Events still in progress when the recording ends may be missing.

## Explore a recording

- Drag across the timeline to isolate an interval. Use the arrow keys, Home or End to select a bin, Shift to extend the range and Enter to reset it. A comparison plots the complete baseline at normalized width.
- Sort **Hotspots** by self or inclusive weight. Self counts samples ending at a frame. Inclusive counts each stack containing the method once, including recursion. The change column compares self share in percentage points against the full baseline.
- In **Flame graph**, choose a frame to zoom. Width represents inclusive weight. Use the breadcrumbs to go back. Switch **From callers** to **From leaves** to trace a costly leaf back through its callers.
- **Call tree** preserves each level of recursion. **Branch** covers the whole subtree. **Ends here** counts stacks ending at that node in the chosen direction. Use left and right to collapse or expand, up and down to move. **Expand hottest path** follows the largest child at each level.
- Choose a method, an observed line or a caller in the inspector, then **Go to source**. Impulse refuses jumps into changed live source. Imported reports are matched against the current project, so verify the revision yourself. Ambiguous JVM package and file matches are skipped.

## Keep or share a report

Impulse keeps the latest six reports in memory until the workspace changes. **Export recording as JSON** writes a bounded summary. **Open JSON** accepts exported reports up to 4 MiB. Reports contain symbol and class names, stack paths, line numbers and aggregate measurements. Treat names as potentially private.

The profiler omits arguments, return values, locals, source, console output and thread names. A launched JVM records into a private temporary directory. Impulse removes those files after analysis, cancellation or a handled failure. The JFR reader accepts a limited set of event fields. Any dropped events or truncated paths reduce coverage.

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
"$work/check" --write-report "$work/recording.json"
IMPULSE_PROFILE_JSON="$work/recording.json" node tests/ide-profiler.mjs
```

The browser test opens that measured report offline and replays it through the Mac bridge contract. It exercises filtering, source navigation, comparison, range selection, malformed input and JSON export. Timing and sample counts vary on every run.
