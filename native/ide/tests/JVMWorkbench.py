"""Run the Mac editor, JVM compilers, refactoring and JDI on disposable fixtures."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def signatures(exe, root):
    fixtures = {
        'java': ("""package relay;
public class Motion {
    public static int scale(int x, int gain, int ignored) { return x * gain; }
    public static String scale(String value) { return value; }
    public static int combine(int left, int right) { return left - right; }
}
""", """package ui;
import static relay.Motion.scale;
import static relay.Motion.combine;
class Use {
    static int signatureExample() { return scale(2, 3, 44) + scale(4, 5, 1); }
    static String sibling() { return scale("test"); }
    static int state = 0;
    static int sideEffects() { return combine(++state, ++state); }
}
"""),
        'kt': ("""package relay
fun scale(x: Int, gain: Int, ignored: Int) = x * gain
fun scale(value: String) = value
""", """package ui
import relay.scale
var state = 0
fun bump(x: Int): Int { state += x; return state }
fun signatureExample() = scale(bump(2), bump(3), 44) + scale(gain = bump(4), x = bump(5), ignored = 1)
fun caption() = "Scaled = ${scale(1, 2, 3)}"
fun sibling() = scale("test")
""")
    }
    for extension, (motion, usage) in fixtures.items():
        project = root / ('Signature-' + extension)
        project.mkdir()
        source = project / ('Motion.' + extension)
        consumer = project / ('Use.' + extension)
        source.write_text(motion)
        consumer.write_text(usage)
        result = subprocess.run([exe,'--check-window',consumer],capture_output=True,text=True,timeout=45)
        print(result.stdout.strip())
        if result.returncode or 'SIGNATURE PASS' not in result.stdout:
            raise RuntimeError(result.stderr[-800:] or 'Change signature fixture failed.')
        assert source.read_text() == motion and consumer.read_text() == usage


def check(app):
    native = Path(__file__).resolve().parents[1]
    project = native.parents[1]
    with tempfile.TemporaryDirectory(prefix="jvm-editor-") as temp:
        root = Path(temp)
        bundle = root / 'Fixture.app'
        shutil.copytree(app, bundle, copy_function=shutil.copy)
        shell = bundle / 'Contents/Resources/IDE.html'
        page = shell.read_text()
        marker = 'window.cradleWorkbench=Object.freeze('
        assert page.count(marker) == 1, 'Build the IDE first.'
        # The editor updates its window title after rendering. An undo or a
        # delayed check can land between the test finishing and the bridge
        # reading the result. Use a separate value in the disposable app.
        driver = Path(__file__).with_suffix('.js').read_text().replace('document.title=', 'window.fixtureResult=')
        page = page.replace(marker, '''window.fixtureTruncate=()=>{
          S.space.truncated=true
          jvm.refreshListing()
          return checkProject()
        }
        window.fixtureRead=path=>S.space.docs.get(path)?.source
        window.fixtureUndo=()=>S.active.rewind()
        window.fixtureWorkbench=Object.freeze(''')
        shell.write_text(page.replace('</body>', '<script>'+driver+'</script></body>'))
        # Click the real modal permission button in this disposable fixture
        # only. No test environment variable or switch in the distributed app.
        for src in native.glob('*.swift'):
            data = src.read_text()
            if src.name == 'App.swift':
                assert data.count(' + document.title') == 1
                data = data.replace(' + document.title', ' + window.fixtureResult')
            if src.name == 'Bridge.swift':
                mark = '        prompt.beginSheetModal(for: window) { result in'
                assert data.count(mark) == 1
                data = data.replace(mark, '        DispatchQueue.main.asyncAfter(deadline: .now()+0.25) { prompt.buttons[1].performClick(nil) }\n' + mark)
            (root / src.name).write_text(data)
        exe = bundle / 'Contents/MacOS/Impulse'
        subprocess.run(['xcrun','swiftc','-swift-version','5','-parse-as-library',*sorted(root.glob('*.swift')),
                        '-framework','Cocoa','-framework','WebKit','-o',exe], check=True)
        subprocess.run(['/usr/bin/xattr', '-cr', bundle], check=True)
        subprocess.run(['/usr/bin/codesign','--force','--sign','-','--timestamp=none',bundle], check=True)
        if '--kotlin-only' not in sys.argv:
            signatures(exe, root)
            if '--signature-only' in sys.argv:
                return
        kotlin = root / 'Kotlin'
        kotlin.mkdir()
        motion = 'package relay\nfun tap(n: Int) = n * 2\nfun tap(n: Double) = n * 3\n'
        usage = '''package demo
import relay.tap
fun kotlinRelease() = tap(1.5)
fun caption() = "tap = ${tap(n = 3.5)}"
val launch: (Double) -> Double = ::tap
fun integerUse() = tap(1)
'''
        (kotlin / 'Motion.kt').write_text(motion)
        (kotlin / 'Use.kt').write_text(usage)
        result = subprocess.run([exe,'--check-window',kotlin/'Use.kt'],capture_output=True,text=True,timeout=45)
        print(result.stdout.strip())
        if result.returncode or 'K2 RENAME PASS' not in result.stdout:
            raise RuntimeError(result.stderr[-800:] or 'Kotlin workbench fixture failed.')
        assert (kotlin / 'Motion.kt').read_text() == motion
        assert (kotlin / 'Use.kt').read_text() == usage
        if '--kotlin-only' in sys.argv:
            return
        # Cross the former 1,800-file threshold with a reference to the last
        # file. Then emulate a truncated listing in the disposable page only.
        large = root / 'Large'
        large.mkdir()
        (large / "settings.gradle").write_text("rootProject.name = 'large'\n")
        (large / "build.gradle").write_text("""plugins { id 'application' }
application { mainClass = 'First' }
sourceSets.main.java { srcDirs = ['.']; exclude 'build/**' }
""")
        (large / 'First.java').write_text("""public class First {
    public static int onlyLarge() { return Last.value(); }
    public static void main(String[] args) { System.out.println("Whole build " + onlyLarge()); }
}
""")
        for i in range(2000):
            (large / f'Item{i}.java').write_text(f'class Item{i} {{}}\n')
        (large / 'Last.java').write_text("class Last { static int value() { return 2002; } }\n")
        result = subprocess.run([exe,'--check-window',large/'First.java'],capture_output=True,text=True,timeout=45)
        print(result.stdout.strip())
        if result.returncode or 'LARGE GRADLE PASS' not in result.stdout:
            raise RuntimeError(result.stderr[-800:] or 'Large Gradle fixture failed.')
        assert (large / 'build/classes/java/main/Last.class').is_file()
        assert not (large / 'First.class').exists()
        java = project / 'examples/IDE/JVM/Java'
        demo = root / 'Demo'
        shutil.copytree(java / 'src/relay', demo)
        shutil.copytree(java / 'test', demo / 'test')
        # Same name and arity. Only the double overload is used by Main.
        momentum = demo / 'Momentum.java'
        momentum.write_text(momentum.read_text().rstrip()[:-1] + """
    public static int transfer(int speed, int gain) { return speed * gain; }
    static int integerUse() { return transfer(1, 2); }
}
""")
        result = subprocess.run([exe,'--check-window',demo/'Momentum.java'], capture_output=True, text=True, timeout=45)
        print(result.stdout.strip())
        if result.returncode or 'JVM WORKBENCH PASS' not in result.stdout:
            raise RuntimeError(result.stderr[-800:] or 'Window checks failed.')


if __name__ == '__main__':
    check(Path(sys.argv[1] if len(sys.argv)>1 else 'dist/Impulse.app').resolve())
