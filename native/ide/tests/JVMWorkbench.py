"""Run the Mac editor and JDI together. Uses a fresh, local Java fixture."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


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
        driver = Path(__file__).with_suffix('.js').read_text()
        page = page.replace(marker, 'window.fixtureWorkbench=Object.freeze(')
        shell.write_text(page.replace('</body>', '<script>'+driver+'</script></body>'))
        # Click the real modal permission button in this disposable fixture
        # only. No test environment variable or switch in the distributed app.
        for src in native.glob('*.swift'):
            data = src.read_text()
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
