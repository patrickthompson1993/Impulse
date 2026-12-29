"""Run the Mac editor, JVM compilers, refactoring and JDI on disposable fixtures."""
from pathlib import Path
import os
import shlex
import shutil
import subprocess
import sys
import tempfile

def analysis(exe, root):
    for ext, src in {
        'java': '''package demo;
import java.time.Duration;
class Feature {
    String message() { return "ok".strip(); }
}
''',
        'kt': '''package demo
import java.time.Duration
data class Box(val title: String) {
    fun repeatTitle(times: Int): String = title.repeat(times)
}
fun show(box: Box): String = box.repeatTitle(3)
'''
    }.items():
        project = root / ('analysis-' + ext)
        project.mkdir()
        source = project / ('Feature.' + ext)
        original = (src + '// analyze-live\n').replace('\n', '\r\n').encode()
        source.write_bytes(original)
        utility = project / 'Utility.java'
        sibling = 'package other; public class Utility { public static String count(){return "3";} }'
        utility.write_text(sibling)
        result = subprocess.run([exe,'--check-window',source],capture_output=True,text=True,timeout=105)
        print(result.stdout.strip(), flush=True)
        if result.returncode or 'ANALYSIS PASS' not in result.stdout:
            raise RuntimeError(result.stderr[-800:] or ext + ' analysis failed.')
        assert source.read_bytes() == original
        assert utility.read_text() == sibling


def mixed_types(exe, root):
    # Use the installed SDK so this fixture can run offline, without Gradle
    # fetching a particular Kotlin plugin or a project dependency.
    sdk = Path(shutil.which('kotlinc') or Path.home() / 'Library/Application Support/Impulse/Toolchains/kotlinc/bin/kotlinc').resolve().parents[1]
    assert (sdk / 'lib/kotlin-stdlib.jar').is_file()
    files = {
        'settings.gradle': "rootProject.name = 'TypeGraph'\ninclude ':core', ':logic', ':app'\n// mixed-types\n",
        'build.gradle': "subprojects { apply plugin: 'java-library' }\n",
        'core/src/main/java/relay/Gauge.java': '''package relay;
public class Gauge {
    public Gauge(int n) {}
    public int read() { return 42; }
}
''',
        'core/src/main/java/other/Gauge.java': '''package other;
public class Gauge {}
''',
        'logic/build.gradle': """
sourceSets.main.java.srcDir 'src/main/kotlin'
dependencies { api project(':core'); api files('STDLIB') }
def buildKotlin = tasks.register('buildKotlin', Exec) {
    dependsOn ':core:classes', 'compileJava'
    commandLine 'kotlinc', 'src/main/kotlin/motion/Meter.kt', 'src/main/kotlin/other/Meter.kt',
        '-classpath', project(':core').file('build/classes/java/main').absolutePath,
        '-d', file('build/classes/java/main').absolutePath
}
classes.dependsOn buildKotlin
""".replace('STDLIB', str(sdk / 'lib/kotlin-stdlib.jar').replace("'", "\\'")),
        'logic/src/main/kotlin/other/Meter.kt': '''package other
class Meter
''',
        'logic/src/main/kotlin/motion/Meter.kt': '''package motion
import relay.Gauge
class Meter(val n: Int) {
    fun make(): Gauge = Gauge(n)
    fun readAll(values: List<Gauge>) = values.first().read()
    fun unrelated() = other.Gauge()
}
''',
        'app/build.gradle': "dependencies { implementation project(':logic') }\ncompileJava.dependsOn ':logic:classes'\n",
        'app/src/main/java/app/App.java': '''package app;
import motion.Meter;
public class App {
    static Meter create() { return new Meter(42); }
    static String name() { return Meter.class.getName(); }
    static other.Meter unrelated() { return new other.Meter(); }
}
'''
    }
    project = root / 'TypeGraph'
    for path, source in files.items():
        dest = project / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(source.replace('\n', '\r\n').encode())
    result = subprocess.run([exe,'--check-window',project / 'settings.gradle'],capture_output=True,text=True,timeout=150)
    print(result.stdout.strip(), flush=True)
    if result.returncode or 'TYPES PASS' not in result.stdout:
        raise RuntimeError(result.stderr[-800:] or 'Mixed Gradle navigation failed.')
    assert all((project / path).read_bytes() == text.replace('\n','\r\n').encode() for path,text in files.items())
    assert (project / 'app/build/classes/java/main/app/App.class').is_file()


def hierarchies(exe, root, subset=None, change=False):
    java = {
        'Lens.java': '''package relay;
public interface Lens {
    int scale(int value);
    String scale(String text);
}
''',
        'Base.java': '''package relay;
public abstract class Base implements Lens {
    @Override public int scale(int value) { return value * 2; }
    @Override public String scale(String text) { return text; }
}
''',
        'Bright.java': '''package relay;
public final class Bright extends Base implements Runnable {
    @Override public int scale(int value) { return super.scale(value) + 1; }
    @Override public void run() { scale(5); }
}
''',
        'Reader.java': '''package relay;
public class Reader {
    public int read(Lens input, Bright output) { return input.scale(1) + output.scale(2); }
    public String readText(Lens input) { return input.scale("scale"); }
}
'''
    }
    kotlin = {
        'Lens.kt': '''package relay
interface Lens {
    fun scale(value: Int): Int
    fun scale(text: String): String
}
''',
        'Base.kt': '''package relay
abstract class Base : Lens {
    override fun scale(value: Int): Int = value * 2
    override fun scale(text: String): String = text
}
''',
        'Bright.kt': '''package relay
class Bright : Base(), Runnable {
    override fun scale(value: Int): Int = super.scale(value) + 1
    override fun run() { scale(5) }
}
''',
        'Reader.kt': '''package relay
fun read(input: Lens, output: Bright): Int = input.scale(1) + output.scale(2)
fun readText(input: Lens): String = input.scale("scale")
'''
    }
    for mode, sources in {
        'java': java, 'kotlin': kotlin,
        'java-base': {**java, 'Base.kt': kotlin['Base.kt']},
        'kotlin-base': {**kotlin, 'Base.java': java['Base.java']}
    }.items():
        if subset and mode != subset:
            continue
        sources = dict(sources)
        if mode.endswith('-base'):
            del sources['Base.java' if mode=='java-base' else 'Base.kt']
        folder = root / (('family-' if change else 'hierarchy-') + mode)
        folder.mkdir()
        primary = 'Lens.java' if 'Lens.java' in sources else 'Lens.kt'
        if change:
            sources[primary] += '// signature-family\n'
        sources[primary] += '// hierarchy-' + mode + '\n'
        originals = {path:body.replace('\n','\r\n').encode() for path,body in sources.items()}
        for path, raw in originals.items():
            (folder / path).write_bytes(raw)
        result = subprocess.run([exe,'--check-window',folder / primary],capture_output=True,text=True,timeout=125)
        print(result.stdout.strip(), flush=True)
        if result.returncode or ('FAMILY PASS' if change else 'HIERARCHY PASS') not in result.stdout:
            raise RuntimeError(result.stderr[-800:] or mode + ' hierarchy failed.')
        assert all((folder / path).read_bytes()==raw for path,raw in originals.items())


def structure(exe, root, action):
    fixtures = {
        'java': ("""package relay;
public final class Motion {
    /** A retired calculation. */
    private static int old(int value) { return value * 3; }
    private static double old(double value) { return value * 4; }
    public static int gain(int value, int factor) { return value * factor + 1; }
    static double drive() { return old(2.5) + gain(2, 5); }
}
""", """package relay;
public final class Signals {
    public static int result() { return Motion.gain(2, 3); }
}
"""),
        'kt': ("""package relay
/** A retired calculation. */
private fun old(value: Int): Int = value * 3
private fun old(value: Double): Double = value * 4
fun gain(value: Int, factor: Int): Int = value * factor + 1
fun drive() = old(2.5) + gain(2, 5)
""", """package relay
fun result() = gain(2, 3)
""")
    }
    for extension, (motion, usage) in fixtures.items():
        project = root / (action + '-' + extension)
        project.mkdir()
        if action == 'inline':
            if extension == 'java':
                motion = motion.replace('return value * factor + 1;', 'final int scale = 3; return value * scale + scale;')
            else:
                motion = motion.replace('= value * factor + 1', '{\n    val scale: Int = 3\n    return value * scale + scale\n}')
        if action == 'method':
            if extension == 'java':
                motion = motion.replace('    public static int gain', '''    private static int square(int a) { return a * a; }
    private static double square(double a) { return a + 7; }
    private static int unsafe(int a) { return a + 5; }
    static int probe(int x) { return unsafe(++x); }
    public static int gain''').replace('value * factor + 1', 'square(value) * factor + square(3)')
            else:
                motion = motion.replace('fun gain', '''private fun square(a: Int): Int = a * a
private fun square(a: Double): Double = a + 7
private fun unsafe(a: Int): Int = a + 5
fun probe(x: Int) = unsafe(gain(x, 4))
fun gain''').replace('value * factor + 1', 'square(value) * factor + square(a = 3)')
        source = project / ('Motion.' + extension)
        consumer = project / ('Signals.' + extension)
        original = (motion + '// structure-' + action + '\n').replace('\n', '\r\n').encode()
        source.write_bytes(original)
        consumer.write_text(usage)
        result = subprocess.run([exe,'--check-window',source],capture_output=True,text=True,timeout=82)
        print(result.stdout.strip(), flush=True)
        if result.returncode or action.upper() + ' PASS' not in result.stdout:
            raise RuntimeError(result.stderr[-800:] or action + ' failed.')
        assert source.read_bytes() == original
        assert consumer.read_text() == usage


def classes(exe, root):
    fixtures = {
        'java': ("""package relay;
public final class Motion {
    public Motion(int value) {}
    public Motion join(Motion other) { return new Motion(2); }
    public static int speed() { return 7; }
    String description() { return "Motion"; }
}
""", """package ui;
import relay.Motion;
import static relay.Motion.speed;
class Use {
    Motion typeExample() {
        var m = new Motion(2);
        System.out.println(Motion.class);
        return m.join(new Motion(speed()));
    }
}
"""),
        'kt': ("""package relay
class Motion(val energy: Int) {
    fun join(other: Motion): Motion = Motion(energy + other.energy)
    fun description() = "Motion"
}
""", """package ui
import relay.Motion
fun typeExample(input: Motion?): List<Motion> {
    val m = input ?: Motion(2)
    println(Motion::class)
    return listOf(m.join(Motion(1)))
}
""")
    }
    for extension, (motion, usage) in fixtures.items():
        project = root / ('Type-' + extension)
        project.mkdir()
        source = project / ('Motion.' + extension)
        consumer = project / ('Use.' + extension)
        source.write_bytes(motion.replace('\n', '\r\n').encode())
        consumer.write_text(usage)
        result = subprocess.run([exe,'--check-window',consumer],capture_output=True,text=True,timeout=45)
        print(result.stdout.strip(), flush=True)
        if result.returncode or 'TYPE PASS' not in result.stdout:
            raise RuntimeError(result.stderr[-800:] or 'Type and file rename failed.')
        assert source.read_bytes() == motion.replace('\n', '\r\n').encode()
        assert consumer.read_text() == usage and not (project / ('Velocity.' + extension)).exists()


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
fun nested() = scale(scale(6, 7, 8), bump(9), 10)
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


def mixed(exe, root):
    project = root / 'Mixed'
    project.mkdir()
    java = project / 'Motion.java'
    kotlin = project / 'Physics.kt'
    for action in ['rename', 'changeSignature']:
        motion = """package relay;
import static relay.PhysicsKt.scale;
public final class Motion {
    public static int shift(int x, int gain) { return x * gain; }
    public static double shift(double x, double gain) { return x * gain; }
    static int callKotlin() { return scale(2, 3) + scale(4, 5); }
    static int sibling() { return scale("test"); }
    static int local() { return shift(8, 9); }
}
// mixed-""" + action
        physics = """package relay
import relay.Motion.shift
fun scale(x: Int, gain: Int) = x * gain
fun scale(label: String) = label.length
fun callJava() = shift(2, 3) + shift(4, 5)
fun sibling() = shift(1.0, 2.0)
fun step() = 2
fun local() = scale(step(), step())
// mixed-""" + action
        java.write_text(motion)
        kotlin.write_text(physics)
        for path in [java, kotlin]:
            result = subprocess.run([exe, '--check-window', path], capture_output=True, text=True, timeout=48)
            print(result.stdout.strip(), flush=True)
            if result.returncode or 'MIXED PASS' not in result.stdout:
                raise RuntimeError(result.stderr[-800:] or 'Mixed project fixture failed.')
            assert java.read_text() == motion and kotlin.read_text() == physics


def maven(exe, root, project):
    launcher = shutil.which('mvn')
    if not launcher:
        raise RuntimeError('Set PATH to a Maven 3.9 installation to run the Maven workbench fixture.')
    repo = Path(os.environ.get('IMPULSE_MAVEN_TEST_REPO', root / 'artifact cache')).resolve()
    dest = root / 'Two modules'
    shutil.copytree(project / 'examples/IDE/JVM/Maven', dest, ignore=shutil.ignore_patterns('target'))
    original = {p: p.read_bytes() for p in dest.rglob('*') if p.is_file()}
    # Force the test through the real project-wrapper path. Use a disposable
    # artifact cache unless an isolated test cache has been selected.
    (dest / 'mvnw').write_text('#!/bin/sh\nexec ' + shlex.quote(launcher) + ' ' +
                               shlex.quote('-Dmaven.repo.local=' + str(repo)) + ' "$@"\n')
    result = subprocess.run([exe, '--check-window', dest / 'pom.xml'], capture_output=True, text=True, timeout=200)
    print(result.stdout.strip(), flush=True)
    if result.returncode or 'MAVEN WORKBENCH PASS' not in result.stdout:
        raise RuntimeError(result.stderr[-800:] or 'Maven workbench fixture failed.')
    assert all(p.read_bytes() == before for p, before in original.items())
    assert (dest / 'app/target/app-1.0.jar').is_file()
    assert list((dest / 'app/target/surefire-reports').glob('TEST-*.xml'))


def attach(exe,root):
    demo = root / 'Attach'
    demo.mkdir()
    source = demo / 'Local.java'
    body = """public class Local {
    public static void main(String[] args) {
        int offset = 7;
        System.out.println("completed "+(offset * 3));
    }
}
"""
    source.write_text(body)
    subprocess.run(['javac','-g','-d',root,source], check=True, timeout=20)
    child = subprocess.Popen(['java','-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:0',
                              '-cp',root,'Local'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        message = child.stdout.readline()
        port = int(message.strip().split(' ')[-1])
        before = body + '// debug-attach %d\n' % port
        source.write_text(before)
        result = subprocess.run([exe,'--check-window',source], capture_output=True, text=True, timeout=50)
        print(result.stdout.strip())
        if result.returncode or 'ATTACH PASS' not in result.stdout:
            raise RuntimeError(result.stderr[-800:] or 'Attach workbench failed.')
        output,_ = child.communicate(timeout=5)
        assert child.returncode == 0 and 'completed 21' in output
        assert source.read_text() == before
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=5)


def threads(exe,root):
    demo = root / 'Threads'
    demo.mkdir()
    source = demo / 'Main.java'
    before = """// debug-threads
import java.util.concurrent.CountDownLatch;
public class Main {
    static volatile int sink;
    static final CountDownLatch ready = new CountDownLatch(1);
    static void work() {
        int sample = 21;
        ready.countDown();
        while (true) {
            sink = sample;
            try { Thread.sleep(5); } catch (InterruptedException e) { return; }
        }
    }
    public static void main(String[] args) throws Exception {
        var worker = new Thread(Main::work, "my-worker");
        worker.setDaemon(true);
        worker.start();
        ready.await();
        try { throw new IllegalStateException("check me"); }
        catch (IllegalStateException ex) { System.out.println("caught"); }
        try { throw new ArithmeticException("should skip"); }
        catch (ArithmeticException ex) { System.out.println("[ready]"); }
        for (int i=0; i<1600 && System.in.available()==0; i++) Thread.sleep(10);
        if (System.in.available()==0) throw new AssertionError("Input expected");
        System.out.println("finished");
    }
}
"""
    source.write_text(before)
    result = subprocess.run([exe,'--check-window',source], capture_output=True, text=True, timeout=65)
    print(result.stdout.strip())
    if result.returncode or 'THREADS PASS' not in result.stdout:
        raise RuntimeError(result.stderr[-800:] or 'Thread workbench failed.')
    assert source.read_text() == before


def debugger(exe,root):
    demo = root / 'JDI'
    demo.mkdir()
    source = demo / 'Main.java'
    before = """// debug-evaluator
public class Main {
    public static void main(String[] args) {
        int offset = 7;
        compute(offset);
    }
    static void compute(int bias) {
        int[] values = {2,4,8};
        for (int i=1;i<=4;i++) {
            int next = i + bias;
            System.out.println(next);
        }
    }
}
"""
    source.write_text(before)
    result = subprocess.run([exe,'--check-window',source], capture_output=True, text=True, timeout=65)
    print(result.stdout.strip())
    if result.returncode or 'DEBUG PASS' not in result.stdout:
        raise RuntimeError(result.stderr[-800:] or 'Debugger workbench failed.')
    assert source.read_text() == before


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
        window.fixtureUsages=()=>S.usages
        window.fixtureOpen=path=>openDoc(path)
        window.fixtureAnalysis=()=>jvm.liveStatus
        window.fixtureProblems=()=>S.problems
        window.fixtureComplete=at=>jvm.complete(current(),at)
        window.fixtureFix=issue=>quickFix(issue)
        window.fixtureEdit=(a,b)=>applyBatch([{path:activePath(),doc:current(),before:current().source,
          after:current().source.replace(a,b)}],'Fixture edit')
        window.fixtureUndo=redo=>S.active.rewind(redo)
        window.fixtureDisk=async path=>nativeRequest(S.space,'read',{path})
        window.fixtureVersion=path=>S.space.docs.get(path)?.version
        window.fixtureMoving=()=>!!S.space.editing
        window.fixtureWorkbench=Object.freeze(''')
        shell.write_text(page.replace('</body>', '<script>'+driver+'</script></body>'))
        # Click the real modal permission button in this disposable fixture
        # only. No test environment variable or switch in the distributed app.
        for src in native.glob('*.swift'):
            data = src.read_text()
            if src.name == 'App.swift':
                assert data.count(' + document.title') == 1
                data = data.replace(' + document.title', ' + window.fixtureResult')
                # Bound actual compile and preview phases in the JavaScript driver.
                # A cold Maven cache or loading two compilers can take over 25s.
                data = data.replace('addingTimeInterval(25)', 'addingTimeInterval(185)').replace('.now() + 26', '.now() + 186')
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
        if '--analysis-only' in sys.argv:
            analysis(exe, root)
            return
        if '--debug-only' in sys.argv:
            debugger(exe,root)
            return
        if '--threads-only' in sys.argv:
            threads(exe,root)
            return
        if '--attach-only' in sys.argv:
            attach(exe,root)
            return
        if '--maven-only' in sys.argv:
            maven(exe, root, project)
            return
        if '--mixed-only' in sys.argv:
            mixed(exe, root)
            return
        if '--classes-only' in sys.argv:
            classes(exe, root)
            return
        if '--types-only' in sys.argv:
            mixed_types(exe, root)
            return
        if '--hierarchy-only' in sys.argv:
            hierarchies(exe, root, os.environ.get('IMPULSE_HIERARCHY_ONLY'))
            return
        if '--family-only' in sys.argv:
            hierarchies(exe, root, os.environ.get('IMPULSE_HIERARCHY_ONLY'), True)
            return
        structures = ['delete', 'move', 'extract', 'local', 'inline', 'method']
        for action in structures:
            if '--' + action + '-only' in sys.argv:
                structure(exe, root, action)
                return
        if '--kotlin-only' not in sys.argv:
            signatures(exe, root)
            if '--signature-only' in sys.argv:
                return
            mixed(exe, root)
            classes(exe, root)
            hierarchies(exe, root)
            hierarchies(exe, root, change=True)
            for action in structures:
                structure(exe, root, action)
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
