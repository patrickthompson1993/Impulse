import Cocoa

/// Compile alongside Menus.swift, in place of App.swift. Exercise AppKit's
/// actual key-equivalent matching without injecting any system key events.
@MainActor
final class IDEApplication: NSObject {
    var received: String?
    @objc func menuCommand(_ item: NSMenuItem) { received = item.representedObject as? String }
}

@main
struct MenuFixtures {
    @MainActor static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let target = IDEApplication()
        target.installMenus()
        let cmd: NSEvent.ModifierFlags = [.command]
        let shift: NSEvent.ModifierFlags = [.command, .shift]
        let option: NSEvent.ModifierFlags = [.command, .option]
        let probes: [(String, NSEvent.ModifierFlags, UInt16, String)] = [
            ("p", cmd, 35, "quick"), ("P", shift, 35, "actions"), (",", cmd, 43, "settings"),
            ("n", cmd, 45, "new"), ("o", cmd, 31, "openFile"), ("O", shift, 31, "openFolder"),
            ("s", cmd, 1, "save"), ("S", shift, 1, "saveAs"), ("s", option, 1, "saveAll"),
            ("w", cmd, 13, "close"), ("T", shift, 17, "reopen"),
            ("z", cmd, 6, "undo"), ("Z", shift, 6, "redo"), ("y", cmd, 16, "redo"),
            ("f", cmd, 3, "find"), ("F", shift, 3, "search"),
            ("f", option, 3, "replace"), ("H", shift, 4, "replaceAll"), ("o", option, 31, "symbol"),
            ("1", cmd, 18, "explorer"), ("9", cmd, 25, "git"), ("j", cmd, 38, "repl"),
            ("M", shift, 46, "problems"), ("i", option, 34, "inspector"), ("z", option, 6, "zen"),
            ("e", cmd, 14, "recents"), ("e", option, 14, "locations"), ("k", option, 40, "hierarchy"),
            ("p", option, 35, "pinTab"), ("b", option, 11, "snapshot"), ("l", option, 37, "liveTemplates"),
            ("w", option, 13, "surround"), ("Y", shift, 16, "affectedTests"), ("U", shift, 32, "jvmTrace"),
            ("4", cmd, 21, "output"), ("E", shift, 14, "toggleSidebar"), ("J", shift, 38, "toggleBottom"),
            ("\r", cmd, 36, "run"), ("\r", shift, 36, "test"), ("B", shift, 11, "check"), ("r", cmd, 15, "build")
        ]
        let menu = app.mainMenu as! WorkbenchMenu
        func probe(_ chars: String, _ mask: NSEvent.ModifierFlags, _ code: UInt16, expected: String?) {
            target.received = nil
            let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: mask,
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: 0, context: nil,
                characters: chars, charactersIgnoringModifiers: chars, isARepeat: false, keyCode: code)!
            guard menu.performKeyEquivalent(with: event) == (expected != nil), target.received == expected else {
                fputs("Shortcut \(expected ?? "reserved for editor") delivered \(target.received ?? "nothing").\n", stderr)
                exit(1)
            }
        }
        for (key, mask, code, id) in probes { probe(key, mask, code, expected: id) }
        probe("b", cmd, 11, expected: nil)
        probe("k", cmd, 40, expected: nil)
        menu.configureShortcuts([:], recording: true)
        for (key, mask, code, _) in probes { probe(key, mask, code, expected: nil) }
        menu.configureShortcuts(["save": "", "quick": "Mod R", "find": "Mod Shift P",
                                 "zen": "Mod Y", "run": "Mod Shift R"], recording: false)
        for (key, mask, code, id) in probes {
            let released = ["save", "quick", "find", "zen", "run", "build", "actions"].contains(id) || key == "y"
            probe(key, mask, code, expected: released ? nil : id)
        }
        menu.configureShortcuts([:], recording: false)
        for (key, mask, code, id) in probes { probe(key, mask, code, expected: id) }
        print("Keyboard • \(probes.count) AppKit shortcuts passed, including recording, custom bindings and reset.")
    }
}
