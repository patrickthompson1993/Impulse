import Cocoa

// AppKit can treat Shift+Return as Return while matching menu key equivalents.
// Match the modifiers explicitly so Test cannot accidentally run the project.
final class WorkbenchMenu: NSMenu {
    // Keep the original equivalents so restoring defaults never needs to rebuild
    // the menu. Only entries routed to the editor participate. Quit, Copy and
    // other standard AppKit operations keep their normal system behavior.
    private struct Binding {
        let item: NSMenuItem
        let id: String
        let key: String
        let flags: NSEvent.ModifierFlags
        let chord: String
    }
    private lazy var bindings: [Binding] = items.compactMap(\.submenu).flatMap(\.items).compactMap { item in
        guard let id = item.representedObject as? String, !item.keyEquivalent.isEmpty else { return nil }
        let key = item.keyEquivalent
        let flags = item.keyEquivalentModifierMask
        var parts = [String]()
        if flags.contains(.command) { parts.append("Mod") }
        if flags.contains(.control) { parts.append("Ctrl") }
        if flags.contains(.option) { parts.append("Alt") }
        if flags.contains(.shift) { parts.append("Shift") }
        parts.append(key == "\r" ? "Enter" : key.uppercased())
        return Binding(item: item, id: id, key: key, flags: flags, chord: parts.joined(separator: " "))
    }

    func configureShortcuts(_ overrides: [String: String], recording: Bool) {
        let custom = Set(overrides.values)
        for binding in bindings {
            // WebKit receives custom keys and dispatches them through the same
            // registry as the browser. This also handles secondary keys like ⌘Y.
            let release = recording || overrides[binding.id] != nil || custom.contains(binding.chord)
            let next = release ? "" : binding.key
            if binding.item.keyEquivalent != next {
                binding.item.keyEquivalent = next
                binding.item.keyEquivalentModifierMask = binding.flags
            }
        }
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection([.command, .shift, .control, .option])
        if event.keyCode == 36, flags.contains(.command) {
            for group in items.compactMap(\.submenu) {
                if let entry = group.items.first(where: { $0.keyEquivalent == "\r" && $0.keyEquivalentModifierMask == flags }),
                   entry.isEnabled, let action = entry.action {
                    return NSApp.sendAction(action, to: entry.target, from: entry)
                }
            }
            return false
        }
        return super.performKeyEquivalent(with: event)
    }
}

extension IDEApplication {
    func installMenus() {
        let main = WorkbenchMenu()
        func group(_ title: String) -> NSMenu {
            let top = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            main.addItem(top)
            let list = NSMenu(title: title)
            top.submenu = list
            return list
        }
        func item(_ list: NSMenu, _ label: String, _ key: String, _ action: Selector,
                  _ flags: NSEvent.ModifierFlags = [.command]) {
            let equivalent = flags.contains(.shift) ? key.uppercased() : key
            let entry = list.addItem(withTitle: label, action: action, keyEquivalent: equivalent)
            entry.keyEquivalentModifierMask = flags
        }
        func command(_ list: NSMenu, _ label: String, _ op: String, _ key: String,
                     _ flags: NSEvent.ModifierFlags = [.command]) {
            let equivalent = flags.contains(.shift) ? key.uppercased() : key
            let entry = list.addItem(withTitle: label, action: #selector(menuCommand(_:)), keyEquivalent: equivalent)
            entry.keyEquivalentModifierMask = flags
            entry.representedObject = op
            entry.target = self
        }

        let app = group("Impulse")
        item(app, "About Impulse", "", #selector(NSApplication.orderFrontStandardAboutPanel(_:)))
        command(app, "Settings…", "settings", ",")
        app.addItem(.separator())
        item(app, "Hide Impulse", "h", #selector(NSApplication.hide(_:)))
        item(app, "Hide Others", "h", #selector(NSApplication.hideOtherApplications(_:)), [.command, .option])
        item(app, "Show All", "", #selector(NSApplication.unhideAllApplications(_:)))
        app.addItem(.separator())
        item(app, "Quit Impulse", "q", #selector(NSApplication.terminate(_:)))

        let file = group("File")
        command(file, "New Cradle Project…", "newProject", "")
        command(file, "New File", "new", "n")
        command(file, "Open File…", "openFile", "o")
        command(file, "Open Folder…", "openFolder", "o", [.command, .shift])
        file.addItem(.separator())
        command(file, "Save", "save", "s")
        command(file, "Save a Copy…", "saveAs", "s", [.command, .shift])
        command(file, "Save All", "saveAll", "s", [.command, .option])
        file.addItem(.separator())
        command(file, "Pin or Unpin Tab", "pinTab", "p", [.command, .option])
        command(file, "Close Unpinned Tabs", "closeUnpinned", "")
        command(file, "Close Tab", "close", "w")
        command(file, "Reopen Closed Tab", "reopen", "t", [.command, .shift])
        item(file, "Close Window", "w", #selector(NSWindow.performClose(_:)), [.command, .shift])

        let edit = group("Edit")
        command(edit, "Undo", "undo", "z")
        command(edit, "Redo", "redo", "z", [.command, .shift])
        let redo = edit.addItem(withTitle: "Redo", action: #selector(menuCommand(_:)), keyEquivalent: "y")
        redo.target = self; redo.representedObject = "redo"
        redo.isHidden = true; redo.allowsKeyEquivalentWhenHidden = true
        edit.addItem(.separator())
        item(edit, "Cut", "x", #selector(NSText.cut(_:)))
        item(edit, "Copy", "c", #selector(NSText.copy(_:)))
        item(edit, "Paste", "v", #selector(NSText.paste(_:)))
        item(edit, "Select All", "a", #selector(NSText.selectAll(_:)))
        edit.addItem(.separator())
        command(edit, "Find…", "find", "f")
        command(edit, "Replace…", "replace", "f", [.command, .option])
        command(edit, "Find in Files…", "search", "f", [.command, .shift])
        command(edit, "Manage Search Index…", "searchIndex", "")
        command(edit, "Replace in Files…", "replaceAll", "h", [.command, .shift])

        edit.addItem(.separator())
        command(edit, "Expand Selection", "expandSelection", "")
        command(edit, "Shrink Selection", "shrinkSelection", "")
        command(edit, "Live Templates…", "liveTemplates", "l", [.command, .option])
        command(edit, "Surround With…", "surround", "w", [.command, .option])

        let view = group("View")
        command(view, "Project Files", "explorer", "1")
        command(view, "Source Control", "git", "9")
        command(view, "Problems", "problems", "m", [.command, .shift])
        command(view, "Open REPL", "repl", "j")
        command(view, "Run Output", "output", "4")
        command(view, "Toggle Inspector", "inspector", "i", [.command, .option])
        command(view, "Toggle Sidebar", "toggleSidebar", "e", [.command, .shift])
        command(view, "Toggle Bottom Panel", "toggleBottom", "j", [.command, .shift])
        command(view, "Distraction-Free Mode", "zen", "z", [.command, .option])
        view.addItem(.separator())
        command(view, "Split Right", "splitRight", "")
        command(view, "Split Down", "splitDown", "")
        command(view, "Move Tab to Other Group", "moveToSplit", "")
        command(view, "Focus Other Group", "nextGroup", "")
        command(view, "Toggle Split Editor", "split", "")
        view.addItem(.separator())
        command(view, "Cradle Language Guide", "guide", "")
        command(view, "Language Guide at Caret", "contextGuide", "")
        item(view, "Enter Full Screen", "f", #selector(NSWindow.toggleFullScreen(_:)), [.control, .command])

        let git = group("Git")
        command(git, "Repository…", "repository", "")
        command(git, "Remotes, Fetch and Push…", "remotes", "")
        command(git, "GitHub Pull Requests…", "github", "")
        command(git, "Resolve Conflicts…", "conflicts", "")
        command(git, "Impulse Relay…", "connections", "")

        let navigate = group("Navigate")
        command(navigate, "Find Action…", "actions", "p", [.command, .shift])
        command(navigate, "Go to File…", "quick", "p")
        command(navigate, "Go to JVM Class…", "jvmClasses", "")
        command(navigate, "Go to JVM Method…", "jvmMethods", "")
        command(navigate, "Go to Symbol…", "symbol", "o", [.command, .option])

        command(navigate, "Recent Files…", "recents", "e")
        command(navigate, "Recent Locations…", "locations", "e", [.command, .option])
        command(navigate, "Last Edit Location", "lastEdit", "")
        command(navigate, "File Structure…", "structure", "")
        command(navigate, "Go to Matching Bracket", "matchingBrace", "")
        navigate.addItem(.separator())
        command(navigate, "Go to Definition", "definition", "")
        command(navigate, "Find References", "references", "")
        command(navigate, "Call Hierarchy…", "hierarchy", "k", [.command, .option])
        command(navigate, "JVM Type Hierarchy…", "jvmHierarchy", "")
        command(navigate, "Go to JVM Implementations…", "jvmImplementations", "")
        command(navigate, "Find Affected Tests…", "affectedTests", "y", [.command, .shift])

        let refactor = group("Refactor")
        command(refactor, "Rename…", "rename", "")
        command(refactor, "Change Signature…", "changeSignature", "")
        command(refactor, "Extract Variable…", "extractVariable", "v", [.command, .option])
        command(refactor, "Extract Function…", "extractFunction", "m", [.command, .option])
        command(refactor, "Move JVM Declaration…", "jvmMove", "")
        command(refactor, "Safe Delete JVM Declaration…", "jvmSafeDelete", "")
        command(refactor, "Inline JVM Method…", "jvmInline", "")
        command(refactor, "Inline Constant…", "inlineConstant", "n", [.command, .option])
        command(refactor, "Show Intention Actions", "quickFix", "")
        command(refactor, "Reformat Code", "format", "")

        let project = group("Project")
        command(project, "Edit Run Configurations…", "configure", "")
        command(project, "Check Project", "check", "b", [.command, .shift])
        command(project, "Run Configuration", "run", "\r")
        command(project, "Run All Tests", "test", "\r", [.command, .shift])
        command(project, "Build WebAssembly", "build", "r")

        project.addItem(.separator())
        command(project, "JVM Tools and Tasks", "jvm", "j", [.command, .option])
        command(project, "Pause JVM Program", "jvmPause", "")
        command(project, "Evaluate Expression…", "jvmEvaluate", "")
        command(project, "Attach to Local JVM…", "jvmAttach", "")
        command(project, "Sync JVM Project", "jvmSync", "")
        command(project, "Toggle Live JVM Analysis", "jvmAnalyze", "")
        command(project, "Optimize Imports", "jvmImports", "")
        command(project, "JVM Index Cache…", "jvmCache", "")
        command(project, "Discover Gradle Tasks or Maven Phases", "jvmTasks", "")
        command(project, "Analyze JVM Stack Trace…", "jvmTrace", "u", [.command, .shift])
        command(project, "JVM Toolchains…", "jvmSetup", "")
        project.addItem(.separator())
        command(project, "Label Local Snapshot…", "snapshot", "b", [.command, .option])
        command(project, "Local History…", "history", "")

        let debug = group("Debug")
        command(debug, "Debug or Resume", "debug", "")
        command(debug, "Stop", "stop", "")
        command(debug, "Toggle Breakpoint", "breakpoint", "")
        debug.addItem(.separator())
        command(debug, "Run to Cursor", "runToCursor", "")
        command(debug, "Step Over", "stepOver", "")
        command(debug, "Step Into", "stepInto", "")
        command(debug, "Step Out", "stepOut", "")
        command(debug, "Step Back", "stepBack", "")
        debug.addItem(.separator())
        command(debug, "CPU, Memory and Allocation Profiler…", "profiler", "")

        let tools = group("Tools")
        command(tools, "Spring Boot Endpoints and Beans…", "services", "")
        command(tools, "HTTP Client · Local Requests…", "httpClient", "")
        command(tools, "Database Explorer and SQL Console…", "database", "")
        tools.addItem(.separator())
        command(tools, "Manage Cradle Plugins…", "plugins", "")
        command(tools, "Visual Plugin Studio…", "visualStudio", "")
        command(tools, "New Cradle Plugin…", "newPlugin", "")
        command(tools, "Test Plugin from Editor", "tryPlugin", "")
        command(tools, "Inspect Code…", "inspectProject", "")
        command(tools, "Inspect File with Plugins", "inspectPlugin", "")

        let window = group("Window")
        item(window, "Minimize", "m", #selector(NSWindow.performMiniaturize(_:)))
        item(window, "Zoom", "", #selector(NSWindow.performZoom(_:)))
        window.addItem(.separator())
        item(window, "Bring All to Front", "", #selector(NSApplication.arrangeInFront(_:)))
        NSApp.windowsMenu = window
        NSApp.mainMenu = main
    }
}
