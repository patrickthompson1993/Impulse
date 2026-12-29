# Impulse for Cradle on macOS

Impulse opens the offline editor in a native Mac window. Double-click a `.cradle` file with Impulse to work in its containing folder. For a project with linked libraries or services, choose **File → Open Folder** and select the folder containing `cradle.json`. A single project stays open at a time.

Use the [build instructions](../../README.md#build-from-source) to generate the app and the browser file.

## Keyboard shortcuts

Press **⌘Return** to run, **⇧⌘Return** to test and **⇧⌘B** to check the project. Use **⌘K** to record a different shortcut. If it already belongs to another editor action, Impulse names the action before you reassign it. Press Escape to cancel. The editor remembers custom bindings on this Mac. System shortcuts such as **⌘Q** stay with macOS.

## Build and verify

Use an Apple silicon Mac running macOS 14 or later with the Xcode command line tools, Node.js and Python 3.

```sh
python3 -B tools/ide.py
bash tools/build-ide-mac.sh --test
```

On Apple silicon the outputs are `dist/Impulse.app` and `dist/Impulse-macOS-arm64.zip`. The ZIP includes the app and its compiler. For an existing checkout, open a particular file or folder directly.

```sh
dist/Impulse.app/Contents/MacOS/Impulse examples/Hello.cradle
dist/Impulse.app/Contents/MacOS/Impulse --project examples/IDE
```

Use `--check-window` for a startup check that exits on its own. Use `--snapshot /tmp/impulse.png` to capture the editor. Both options use temporary web storage and leave the saved project selection alone.

The build runs the IDE’s Cradle tests using the bundled compiler. The `--test` option also exercises AppKit shortcuts, local Git in a temporary repository, file watching, stale edits, the WebKit bridge, a tree rename and an external-write conflict. It opens a clean extraction of the ZIP as the last check.

## Signing and file-provider metadata

This local build uses an ad hoc signature. It has no Developer ID certificate or Apple notarization. Packaging signs the app outside the project folder and verifies the extracted ZIP with `codesign --verify --deep --strict`. A synced folder such as iCloud Drive can add `com.apple.FinderInfo` to an app after copying it. Strict verification then reports unexpected metadata. Use the ZIP in an ordinary local folder to verify the packaged bytes and executable permissions.

```sh
destination="$(mktemp -d)"
ditto -x -k dist/Impulse-macOS-arm64.zip "$destination"
codesign --verify --deep --strict "$destination/Impulse.app"
"$destination/Impulse.app/Contents/MacOS/Impulse" --check-window
```

## Editing safely

A clean editor reloads a file changed by another program. Unsaved changes stay in the editor. Choose the warning on the file tab to compare the two versions. **Keep editor** leaves the disk untouched until the next explicit save. **Load disk version** replaces the buffer and keeps its prior text in undo history.

Use **⌘9** to open Source Control. Arrow keys move between files, Enter opens a diff and Tab reaches the stage or unstage action. Review staged files before committing locally. The app does not push changes.

## JVM development

Check **Run → JDK, Kotlin and Gradle toolchains** for detected executables. Impulse looks for Java installations on the Mac, Homebrew tools, SDKMAN candidates, the process PATH and toolchains under `~/Library/Application Support/Impulse/Toolchains/`. To try specific versions, launch the app executable from a terminal with `JAVA_HOME`, `KOTLIN_HOME` and `GRADLE_HOME` set to the installation directories. Finder does not read your interactive shell startup files.

The integration fixtures use Java 21, Kotlin 2.2.21 and Gradle 8.14.3. Launching a Gradle build or running a program executes code with the access of your account. Inspect unfamiliar projects first. See [Java, Kotlin and Gradle](../../docs/IDE.md#java-kotlin-and-gradle) for a debugging walkthrough.
