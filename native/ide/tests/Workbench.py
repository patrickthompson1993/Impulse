"""Open a disposable copy of the actual app while a second process changes disk files."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time


def check(app):
    with tempfile.TemporaryDirectory(prefix='workbench-') as temp:
        root = Path(temp)
        bundle = root / 'Fixture.app'
        shutil.copytree(app, bundle, copy_function=shutil.copy)
        shell = bundle / 'Contents/Resources/IDE.html'
        page = shell.read_text()
        marker = 'window.cradleWorkbench=Object.freeze('
        if page.count(marker) != 1:
            raise RuntimeError('Build dist/IDE.html with tools/ide.py before running the workbench fixture.')
        driver = Path(__file__).with_suffix('.js').read_text()
        page = page.replace(marker, 'window.fixtureWorkbench=Object.freeze(')
        # Observe completed menu updates without replacing the real Swift bridge.
        host = 'const host = window.cradleIDE?.request ? window.cradleIDE : null'
        if page.count(host) != 1:
            raise RuntimeError('Update the test host wrapper to match the IDE bootstrap.')
        page = page.replace(host, """
            window.fixtureBindings = []
            const host = { async request(op,args){
                const reply = await window.cradleIDE.request(op,args)
                if(op==='shortcuts') window.fixtureBindings.push(args)
                return reply
            }}
        """)
        shell.write_text(page.replace('</body>', '<script>'+driver+'</script></body>'))
        subprocess.run(['/usr/bin/xattr', '-cr', bundle], check=True)
        subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', bundle], check=True)

        project = root / 'Example'
        project.mkdir()
        selected = project / 'Demo.cradle'
        moved = project / 'Shifted.cradle'
        source = 'const double = (x: number) -> number -> x * 2\nexport { double }\ntest "double" { double(2) == 4 }\n'
        selected.write_text(source)
        executable = bundle / 'Contents/MacOS/Impulse'
        with subprocess.Popen([executable, '--check-window', selected], stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True) as proc:
            step = 0
            deadline = time.monotonic()+28
            while proc.poll() is None:
                if time.monotonic() > deadline:
                    proc.kill()
                    break
                if step == 0 and moved.is_file():
                    time.sleep(.4)
                    moved.write_text(source.replace('x * 2', 'x * 3').replace('== 4', '== 6'))
                    step = 1
                if step == 1 and (project / 'editing.txt').exists():
                    moved.write_text(source.replace('x * 2', 'x * 4').replace('== 4', '== 8'))
                    step = 2
                time.sleep(.04)
            stdout, stderr = proc.communicate()
        if proc.returncode or 'WORKBENCH PASS' not in stdout or step != 2:
            sys.exit('Workbench failed at external step '+str(step)+'\n'+stdout[:900]+stderr[-450:])
        if selected.exists() or 'x * 4' not in moved.read_text() or 'retained edit' in moved.read_text():
            sys.exit('The comparison must not write changes to disk.')
        missing = subprocess.run([executable, '--check-window', selected], capture_output=True, text=True, timeout=30)
        if missing.returncode != 1 or 'Cannot open Demo.cradle' not in missing.stderr or selected.exists():
            sys.exit('Opening a missing document must fail cleanly without creating it.')
        print('Workbench • shortcut recorder, document open, Git focus, tree rename, clean reload, external conflict, keep-editor and missing file passed.')


if __name__ == '__main__':
    check(Path(sys.argv[1]).resolve())
