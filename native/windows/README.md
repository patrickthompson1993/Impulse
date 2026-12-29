# Impulse on Windows

## Try the portable editor

Use the x64 archive for an Intel or AMD computer and the ARM64 archive on Windows on Arm. In PowerShell, compare the result of `Get-FileHash .\Impulse-Windows-x64.zip` (or the ARM64 filename) with the accompanying `.sha256` file from your trusted build. The preview is unsigned.

1. Extract the entire archive to a local folder you can write to. Keep the files together. Install [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/) if it is missing.
2. Open `Impulse.exe`. Open `Welcome\Hello.cradle`, choose **Test** and then **Run**. Try **Ctrl+Space** for suggestions, **Ctrl+Shift+P** for commands and **Ctrl+S** to save.
3. Drag a project folder onto `Impulse.exe` in Explorer to start a new window. Open a file outside Impulse, change it and save. Impulse refreshes clean documents and keeps a modified buffer available for comparison.
4. For a command-line launch, run `.\Impulse.exe .\Welcome` or `.\Impulse.exe .\Welcome\Hello.cradle` from the extracted folder. To open your current directory from elsewhere, run `& 'C:\path to Impulse\Impulse.exe' .` with the actual path. Impulse reports a missing or unsupported path and lets you choose another folder.
5. Use `.\cradle.exe test .\Welcome\Hello.cradle --json` from PowerShell in the extracted folder for the command-line result.

The native host manages files, folders, external changes, saving, recovery and export. The editor runs Cradle locally in a WebAssembly worker. Java, Kotlin and Gradle have editor support and command previews. Use a separate terminal for JVM execution, Git and Relay on Windows. `IDE.html` is the standalone browser edition.

Folder scans stop at 10,000 source files or 60,000 entries. Text files must be UTF-8 and at most 4 MiB. Hidden paths, build directories, link targets and Windows reparse points are excluded. Open a smaller folder if a scan is incomplete. Recovery copies are kept in `%LOCALAPPDATA%\Impulse\Recovery`. Review your saved files before clearing recovery data.

## Build and verify from an Impulse checkout

Open Developer PowerShell for Visual Studio with the C++ workload, Windows SDK and the appropriate target tools installed. Verify that `rc.exe`, `cargo` (stable Rust), `python` (3.10+), `node` (22.14+) and `npm` are on PATH. Run these commands at the repository root.

```powershell
npm run build:windows
python -X utf8 -B tools/build-windows.py --verify-only
npm ci --ignore-scripts
npm run test:windows
```

The build selects a local MSVC target. For a cross build pass `--target aarch64-pc-windows-msvc` or `--target x86_64-pc-windows-msvc` to the Python script after installing the Rust target and matching toolchain. GNU LLVM targets ending in `-pc-windows-gnullvm` use LLVM-MinGW, with its matching Clang linker configured in Cargo and architecture-specific windres on PATH.

The package check validates executable architecture, subsystem, resources, linked libraries, notices, compiler digests and archive contents. The test suite exercises file handling in Rust and drives the real editor in Chrome through a simulated WebView2 message channel. Set `CRADLE_CHROME=msedge` to use an installed Edge browser. This test does not launch Win32.

To check an actual Windows desktop, extract a fresh package and run `.\SmokeTest.ps1` in that directory if allowed by local policy. It checks the file hashes, runs the sample with the command-line compiler, waits for the native window to report the loaded document and requests a normal close. Run before editing the sample. If scripts are disabled, use the manual steps above.
