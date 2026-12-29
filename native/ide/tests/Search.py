"""End-to-end Mac search in an isolated, disposable repository. Set IMPULSE_HUGE=1 for 50,000 files."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def check(app, source=None):
    with tempfile.TemporaryDirectory(prefix='impulse-search-') as temp:
        root = Path(temp)
        bundle = root / 'Search.app'
        shutil.copytree(app, bundle, copy_function=shutil.copy)
        shell = bundle / 'Contents/Resources/IDE.html'
        html = (source or shell).read_text()
        marker = 'window.cradleWorkbench=Object.freeze('
        if html.count(marker) != 1:
            raise RuntimeError('Build the current IDE before running Search.py.')
        driver = Path(__file__).with_suffix('.js').read_text()
        count = 50000 if os.environ.get('IMPULSE_HUGE') == '1' else 10000
        padding = 300 if count == 50000 else 1800
        driver = f'window.searchFixture={{count:{count},padding:{padding}}};\n' + driver
        html = html.replace(marker, 'window.fixtureWorkbench=Object.freeze(')
        shell.write_text(html.replace('</body>', '<script>' + driver + '</script></body>'))
        subprocess.run(['/usr/bin/xattr', '-cr', bundle], check=True)
        subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', bundle], check=True)

        folder = root / 'Search'
        folder.mkdir()
        for index in range(count):
            (folder / f'Relay{index:04}.txt').write_text('x' * padding + f'\r\nPush {index:04}\n')
        exe = bundle / 'Contents/MacOS/Impulse'
        result = subprocess.run([exe, '--check-window', folder / 'Relay0000.txt'],
                                capture_output=True, text=True, timeout=45)
        if result.returncode or 'SEARCH PASS' not in result.stdout:
            sys.exit('Mac project search failed\n' + result.stdout[:700] + result.stderr[-600:])
        print(result.stdout.strip())


if __name__ == '__main__':
    check(Path(sys.argv[1]), Path(sys.argv[2]) if len(sys.argv) > 2 else None)
