Impulse for Cradle | Windows preview

Extract the whole ZIP to a writable local folder. Open Impulse.exe.
Open Welcome\Hello.cradle and choose Test, then Run. Press Ctrl+Space
for completions, Ctrl+S to save or Ctrl+Shift+P for the command palette.

Use the build matching your processor. This portable preview is unsigned.
It needs Windows 10 or 11 and Microsoft Edge WebView2 Runtime.
https://developer.microsoft.com/microsoft-edge/webview2/
Keep the support files together. For the separate offline browser edition
open IDE.html in a current browser.

The desktop editor uses local files and runs Cradle inside a WebAssembly
worker. Open a project from the File menu, or drop a folder or file onto
Impulse.exe in Explorer. Files moved into Recovery are stored under
%LOCALAPPDATA%\Impulse\Recovery. Undo immediately after moving a file there.
The editor keeps its user data locally. Save your changes before closing.
The Windows command-line compiler is beside the app. In PowerShell, run
.\cradle.exe test .\Welcome\Hello.cradle

From the extracted folder, open a project from PowerShell with
.\Impulse.exe .\Welcome or open .\Impulse.exe .\Welcome\Hello.cradle.

For Java and Kotlin, set JAVA_HOME to a JDK 21 installation. For Kotlin
set KOTLIN_HOME to the compiler distribution with bin and lib folders.
Set GRADLE_HOME or MAVEN_HOME for your build tool or use an existing
project wrapper JAR. Reopen Impulse after changing environment variables.
From a Java or Kotlin file, choose Sync project, then Run, Test or Debug.
The native host asks for permission before it runs code. Build scripts,
plugins, project wrappers and tests can execute arbitrary project code.
Only grant access for projects you trust. Changing folders drops the grant.

For JVM profiling, use a full JDK with jcmd, jfr and java. Choose the
Profiler to record a run, select a local JVM you own or open a saved
.jfr or .hprof file. Check the process details before attaching. Heap
collection may briefly pause the application and include private data.
Stopping an attachment leaves the target process running.

For Git, Relay and terminal sessions on Windows, use your terminal.

Before changing the sample, run .\SmokeTest.ps1 from PowerShell if the local
script policy allows it. This checks the extracted files, runs the Cradle
tests and opens and closes only the sample window. It never changes policy.

The IDE is Apache-2.0. The Cradle binaries have their own terms in
compiler\LICENSE. See NOTICE and WINDOWS-NOTICES.txt for attributions.
