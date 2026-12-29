#!/bin/bash
# Package the offline editor and the same native compiler used by the CLI.
set -euo pipefail
cd "$(dirname "$0")/.."
export MACOSX_DEPLOYMENT_TARGET=14.0
export SDKROOT="${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"
exec python3 - "$@" <<'PY'
import ctypes
import json
import os
import pathlib
import plistlib
import shutil
import subprocess
import sys
import tempfile
import zipfile

Path = pathlib.Path
test = sys.argv[1:] == ['--test']
if not test and len(sys.argv) != 1:
    sys.exit('Usage: tools/build-ide-mac.sh [--test]')
if sys.platform != 'darwin':
    sys.exit('Build Impulse on macOS with the Xcode command line tools installed.')
dist = Path(os.getenv('CRADLE_DIST', 'dist')).resolve()
release = Path(os.getenv('CARGO_TARGET_DIR', 'target')) / 'release/cradle'
portable = Path('compiler/SHA256SUMS').is_file()
if portable:
    # Rebuild with the verified portable compiler so new native commands and
    # their editor handlers always ship together, even with a stale dist/.
    subprocess.run([sys.executable, '-B', 'tools/ide.py'], check=True,
                   env=dict(os.environ, CRADLE_DIST=str(dist)))
    compiler = Path('compiler/darwin-arm64/cradle').resolve()
else:
    compiler = Path(os.getenv('CRADLE_BIN', release if release.is_file() else dist / 'cradle')).absolute()
page = dist / 'IDE.html'
app = dist / 'Impulse.app'
archive = dist / f'Impulse-macOS-{os.uname().machine}.zip'
native = Path('native/ide')
jvm_assets = ('ImpulseAnalysis.java', 'ImpulseHeap.java', 'ImpulseModel.gradle', 'ImpulseProbe.java', 'ImpulseSymbols.java',
              'ImpulseKotlin.java', 'ImpulseMaven.java', 'ImpulseProfile.java', 'ImpulseNative.c')
if not page.is_file() or page.is_symlink():
    sys.exit(f'Build a self-contained {page} before packaging Impulse.')
if not compiler.is_file() or compiler.is_symlink() or not os.access(compiler, os.X_OK):
    sys.exit(f'Build the native Cradle compiler at {compiler} first.')
if app.is_symlink() or (app.exists() and not app.is_dir()):
    sys.exit(f'Cannot replace {app}. Move it aside first.')

def run(*args):
    try:
        subprocess.run(args, check=True)
    except subprocess.CalledProcessError as failure:
        sys.exit(f'{args[0]} failed (exit {failure.returncode}).')

def swift(*args):
    run('xcrun', 'swiftc', '-swift-version', '5', '-target',
        os.uname().machine + '-apple-macosx' + os.environ['MACOSX_DEPLOYMENT_TARGET'], *args)

def sign(binary):
    run('/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', binary)

def validate_existing_bundle():
    if app.is_symlink():
        sys.exit('Refusing to replace a linked app.')
    if app.exists():
        try:
            info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
        except Exception:
            sys.exit('Cannot identify the previous app. Move it aside first.')
        if info.get('CFBundleIdentifier') != 'dev.cradle.local.Impulse':
            sys.exit('A different app already occupies the destination.')
    if archive.is_symlink():
        sys.exit('Refusing to replace a linked archive.')
    if archive.exists():
        try:
            with zipfile.ZipFile(archive) as old:
                meta = old.getinfo('Impulse.app/Contents/Info.plist')
                if meta.file_size > 64 * 1024:
                    raise ValueError
                info = plistlib.loads(old.read(meta))
            if info.get('CFBundleIdentifier') != 'dev.cradle.local.Impulse':
                raise ValueError
        except Exception:
            sys.exit(f'Cannot identify the previous archive. Move {archive.name} aside first.')

def package(staged, output):
    # Record file bytes and POSIX executable modes only. File providers can
    # regenerate FinderInfo on .app folders as soon as they appear in dist.
    with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as packed:
        for path in sorted(staged.rglob('*')):
            if path.is_symlink():
                sys.exit(f'Unexpected symlink in the application: {path.name}')
            if path.is_file():
                packed.write(path, path.relative_to(staged.parent))
    with tempfile.TemporaryDirectory(prefix='impulse-archive-') as temp:
        extracted = Path(temp) / staged.name
        run('/usr/bin/ditto', '-x', '-k', output, temp)
        metadata = subprocess.check_output(['/usr/bin/xattr', '-r', extracted])
        if b'com.apple.FinderInfo' in metadata or b'com.apple.ResourceFork' in metadata:
            sys.exit('Unexpected Finder metadata after extracting Impulse.')
        for path in ('Contents/MacOS/Impulse', 'Contents/Helpers/cradle'):
            if not os.access(extracted / path, os.X_OK):
                sys.exit(f'Archive lost executable permissions for {path}.')
        for source in [page, *(native / name for name in jvm_assets)]:
            if (extracted / 'Contents/Resources' / source.name).read_bytes() != source.read_bytes():
                sys.exit(f'Stale or inconsistent Mac bundle resource: {source.name}')
        run('/usr/bin/codesign', '--verify', '--deep', '--strict', extracted)
        if test:
            run(extracted / 'Contents/MacOS/Impulse', '--check-window')
        print('Archive • metadata, permissions and deep signature verified after extraction.')

validate_existing_bundle()
# Perform signing and strict checks outside synced project folders. Some file
# providers add FinderInfo to new bundles while codesign is still running.
with tempfile.TemporaryDirectory(prefix='build-impulse-') as temp:
    work = Path(temp)
    staged = work / app.name
    contents = staged / 'Contents'
    resources = contents / 'Resources'
    helpers = contents / 'Helpers'
    executable = contents / 'MacOS/Impulse'
    icons = work / 'Impulse.iconset'
    for folder in (resources, helpers, executable.parent, icons):
        folder.mkdir(parents=True)
    shutil.copyfile(page, resources / 'IDE.html')
    for asset in jvm_assets:
        shutil.copyfile(native / asset, resources / asset)
    relay = resources / 'Relay'
    relay.mkdir()
    for module in ('relay', 'store', 'files', 'check', 'analyze', 'impact', 'transport'):
        shutil.copyfile(Path('tools/relay') / (module + '.mjs'), relay / (module + '.mjs'))
    for module in ('bridge', 'merge'):
        shutil.copyfile(Path('examples/IDE/host') / (module + '.js'), relay / (module + '.cjs'))
    shutil.copyfile(native / 'Info.plist', contents / 'Info.plist')
    shutil.copyfile(compiler, helpers / 'cradle')
    (helpers / 'cradle').chmod(0o755)
    runtime = Path('compiler/compiler.wasm') if portable else dist / 'compiler.wasm'
    if runtime.is_file():
        shutil.copyfile(runtime, resources / 'compiler.wasm')
    if portable:
        for item in ('NOTICE', 'LICENSE', 'compiler/LICENSE', 'compiler/SHA256SUMS',
                     'compiler/THIRD_PARTY_NOTICES.txt', 'web/fonts/OFL.txt', 'web/icons/LICENSE',
                     'web/sqlite/LICENSE.md', 'web/sqlite/NOTICE.md'):
            path = resources / 'Notices' / item
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(item, path)
    run('/usr/bin/plutil', '-lint', contents / 'Info.plist')
    swift(native / 'art/Icon.swift', '-o', work / 'icon')
    run(work / 'icon', icons)
    run('/usr/bin/iconutil', '-c', 'icns', icons, '-o', resources / 'Impulse.icns')
    swift('-parse-as-library', '-O', *sorted(native.glob('*.swift')),
          '-framework', 'Cocoa', '-framework', 'WebKit', '-o', executable)
    # Cloud-synced build directories can attach Finder metadata before signing.
    # Clear it on the new, private staging bundle only.
    run('/usr/bin/xattr', '-cr', staged)
    if portable:
        run('/usr/bin/codesign', '--verify', '--strict', helpers / 'cradle')
        if compiler.read_bytes() != (helpers / 'cradle').read_bytes():
            sys.exit('The bundled compiler must match the licensed binary.')
    else:
        sign(helpers / 'cradle')
    sign(staged)
    run('/usr/bin/codesign', '--verify', '--deep', '--strict', staged)
    checked = subprocess.run([helpers / 'cradle', 'test', 'examples/IDE/cradle.json', '--json'],
                             text=True, capture_output=True)
    if checked.returncode:
        sys.exit('The selected compiler cannot run this version of Impulse. Rebuild Cradle or set CRADLE_BIN.\n'
                 + (checked.stdout + checked.stderr)[:600])
    report = json.loads(checked.stdout)['report']
    if not report.get('ok') or not report.get('passed'):
        sys.exit('The app’s bundled compiler failed its IDE project tests.')
    print(f'Compiler • {report["passed"]} IDE tests passed with {compiler}.')
    if test:
        swift('-parse-as-library', native / 'Menus.swift', native / 'tests/MenuFixtures.swift',
              '-framework', 'Cocoa', '-o', work / 'menus')
        run(work / 'menus')
        fixtures = work / 'fixtures'
        swift('-parse-as-library', native / 'Workspace.swift', native / 'Watcher.swift', native / 'LocalTools.swift',
              *sorted(native.glob('Git*.swift')),
              native / 'tests/Fixtures.swift', '-o', fixtures)
        run(fixtures, helpers / 'cradle')
        swift('-parse-as-library', native / 'Workspace.swift', native / 'Services.swift',
              native / 'tests/ServicesFixtures.swift', '-o', work / 'services-check')
        run(work / 'services-check')
        swift('-parse-as-library', native / 'Workspace.swift', native / 'JVMTools.swift', native / 'Profiler.swift',
              native / 'tests/ProfilerFixtures.swift', '-o', work / 'profile-check')
        recording = work / 'profiling.json'
        profile_dir = work / 'extra-profiles'
        profile_dir.mkdir()
        profile_env = dict(os.environ, IMPULSE_PROFILE_EXTRA_DIR=str(profile_dir),
                           IMPULSE_PROFILE_COMPILER=str((helpers / 'cradle').resolve()))
        subprocess.run([work / 'profile-check', '--write-if-available', recording], check=True,
                       env=profile_env)
        if recording.exists():
            subprocess.run(['node', 'tests/ide-profiler.mjs'], check=True,
                           env=dict(profile_env, IMPULSE_PROFILE_JSON=str(recording), CRADLE_IDE=str(page)))
        swift('-parse-as-library', native / 'Workspace.swift', native / 'JVMTools.swift', native / 'Profiler.swift',
              native / 'Terminal.swift', native / 'tests/TerminalFixtures.swift',
              '-o', work / 'terminal')
        run(work / 'terminal')
        swift('-parse-as-library', native / 'Workspace.swift', native / 'RelaySession.swift',
              native / 'tests/RelayFixtures.swift', '-o', work / 'relay-check')
        run(work / 'relay-check', relay / 'relay.mjs', shutil.which('node'))
        sample = work / 'Sample'
        sample.mkdir()
        selected = sample / 'Demo.cradle'
        selected.write_text('const double = (x: number) -> number -> x * 2\nexport { double }\ntest "double" { double(2) == 4 }\n')
        run(executable, '--check-window', '--project', selected)
        screenshot = work / 'preview.png'
        run(executable, '--snapshot', screenshot, '--project', sample)
        if not screenshot.read_bytes().startswith(b'\x89PNG\r\n\x1a\n'):
            sys.exit('Impulse could not capture its window.')
        # Exercise WKScriptMessageHandlerWithReply end-to-end in a throwaway
        # copy. The shipped app contains neither test markup nor test commands.
        smoke = work / 'Bridge.app'
        shutil.copytree(staged, smoke, copy_function=shutil.copy)
        shutil.copyfile(native / 'tests/Bridge.html', smoke / 'Contents/Resources/IDE.html')
        run('/usr/bin/xattr', '-cr', smoke)
        sign(smoke)
        run(smoke / 'Contents/MacOS/Impulse', '--check-window', '--project', selected)
        run(sys.executable, native / 'tests/Workbench.py', staged)
        run(sys.executable, native / 'tests/Search.py', staged)
        run(sys.executable, native / 'tests/IndexCache.py', staged)
        run(sys.executable, native / 'tests/ServicesWorkbench.py', staged)
    package(staged, work / archive.name)
    # Swap the validated copy on the destination volume. Only this copy may
    # acquire Finder metadata. The ZIP always comes from the clean staging area.
    with tempfile.TemporaryDirectory(dir=dist, prefix='.publish-impulse-') as folder:
        local = Path(folder) / app.name
        packed = Path(folder) / archive.name
        shutil.copytree(staged, local, copy_function=shutil.copy)
        shutil.copyfile(work / archive.name, packed)
        run('/usr/bin/codesign', '--verify', '--deep', local)
        validate_existing_bundle()
        rename = ctypes.CDLL(None, use_errno=True).renamex_np
        rename.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        rename.restype = ctypes.c_int
        flags = 0x2 if app.exists() else 0x4  # RENAME_SWAP or RENAME_EXCL
        if rename(os.fsencode(local), os.fsencode(app), flags) != 0:
            sys.exit(f'Could not install Impulse: {os.strerror(ctypes.get_errno())}.')
        os.replace(packed, archive)
print(f'Built {app}')
print(f'Built {archive}')
PY
