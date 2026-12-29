"""Build and verify a portable Impulse for Windows ZIP from the public tree."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import struct
import subprocess
import sys
import tempfile
import zipfile

from verify import verify

ROOT = Path(__file__).resolve().parents[1]
WIN = ROOT / 'native/windows'
DIST = ROOT / 'dist'
CPUS = {'x86_64': ('x64', 0x8664), 'aarch64': ('arm64', 0xaa64)}
TARGETS = [cpu + '-pc-windows-' + abi for cpu in CPUS for abi in ('msvc', 'gnullvm')]
# Microsoft.Web.WebView2 1.0.3800.47 build/native/{arch}/WebView2Loader.dll
LOADERS = {
    'x64': '86545b66cdb0603bc26b626fb9ad610cb6e71f28d468f5ea66df23b03dda96d5',
    'arm64': 'a0de1844933a10c898f833771a85f0ab9a0e3c745d4715f63d2d9730f9416025',
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def check(condition, message):
    if not condition:
        raise ValueError(message)


def inspect_image(data, machine, name):
    """Check PE32+ headers, resources and imported DLLs without running the file."""
    word = lambda pos: struct.unpack_from('<H', data, pos)[0]
    dword = lambda pos: struct.unpack_from('<I', data, pos)[0]
    offset = dword(60)
    check(data[:2] == b'MZ' and data[offset:offset+4] == b'PE\0\0', 'Invalid PE file: ' + name)
    base = offset + 24
    check(word(offset+4) == machine and word(base) == 0x20b, 'Wrong CPU: ' + name)
    if name.endswith('.exe'):
        check(word(base+68) == (2 if name == 'Impulse.exe' else 3), 'Wrong subsystem: ' + name)
    check(bool(word(offset+22) & 0x2000) == name.endswith('.dll'), 'Wrong image type: ' + name)
    sections = []
    for index in range(word(offset+6)):
        entry = base + word(offset+20) + 40 * index
        sections.append((dword(entry+12), dword(entry+16), dword(entry+20)))

    def file_pos(rva):
        for address, size, pos in sections:
            if address <= rva < address + size:
                return pos + rva - address
        raise ValueError('Missing PE section: ' + name)

    if name == 'Impulse.exe':
        resource = file_pos(dword(base+128))
        types = {dword(resource+16+8*i) for i in range(word(resource+12)+word(resource+14))}
        check({3, 14, 16, 24} <= types, 'Expected icon, version and application manifest')
    imports = set()
    row = file_pos(dword(base+120))
    while dword(row+12):
        start = file_pos(dword(row+12))
        imports.add(data[start:data.index(b'\0', start)].decode('ascii').lower())
        row += 20
    check(not any(s.startswith(('libgcc', 'libwinpthread', 'libc++', 'libstdc++', 'msvcp140d',
                                'vcruntime140d', 'ucrtbased')) for s in imports), 'Missing runtime: ' + name)
    return imports


def host_notices(packages):
    notices = ['Impulse for Cradle — Windows dependencies',
               'The Cradle compiler and Rust standard library notices are in compiler/THIRD_PARTY_NOTICES.txt.']
    for pkg in sorted(packages, key=lambda p: (p['name'], p['version'])):
        name, version = pkg['name'], pkg['version']
        if name == 'impulse-windows':
            continue
        notices.append(f'--- {name} {version} ---\nhttps://crates.io/crates/{name}/{version}')
        source = Path(pkg['manifest_path']).parent
        licenses = [source / 'LICENSE-MIT']
        if name.startswith('webview2-com'):
            licenses = [WIN / 'licenses/webview2-rs.txt']
        if name == 'generic-array':
            licenses = [source / 'LICENSE']
        if name == 'unicode-ident':
            licenses.append(source / 'LICENSE-UNICODE')
        for path in licenses + sorted(source.glob('NOTICE*')):
            notices.append(path.read_text(encoding='utf-8').strip())
    for path in sorted((WIN / 'licenses').glob('WebView2-*.txt')):
        notices.append(path.name + '\n' + path.read_text(encoding='utf-8').strip())
    return ('\n\n'.join(notices) + '\n').encode()


def validate(path, cpu):
    arch, machine = CPUS[cpu]
    with zipfile.ZipFile(path) as package:
        names = package.namelist()
        check(not package.testzip(), 'ZIP CRC failure')
        check(len(set(names)) == len(names), 'Duplicate ZIP entry')
        check(all(not s.startswith('/') and '\\' not in s and ':' not in s and '..' not in s.split('/')
                  for s in names), 'Unexpected archive path')
        records = package.read('SHA256SUMS').decode().splitlines()
        expected = sorted(digest(package.read(s))+'  '+s for s in names if s != 'SHA256SUMS')
        check(sorted(records) == expected, 'ZIP checksum mismatch')
        for name in ['LICENSE', 'NOTICE', 'compiler/LICENSE', 'compiler/SHA256SUMS',
                     'compiler/THIRD_PARTY_NOTICES.txt', 'web/fonts/OFL.txt', 'web/icons/LICENSE', 'web/sqlite/LICENSE.md', 'web/sqlite/NOTICE.md']:
            check(package.read(name) == (ROOT / name).read_bytes(), 'Changed notices: ' + name)
        check(package.read('IDE.html') == (DIST / 'IDE.html').read_bytes(), 'Stale web edition')
        check(package.read('cradle.exe') == (ROOT / 'compiler' / ('windows-' + arch) / 'cradle.exe').read_bytes(),
              'Changed compiler')
        check(len(package.read('WINDOWS-NOTICES.txt')) > 10000, 'Missing Windows notices')
        inspect_image(package.read('cradle.exe'), machine, 'cradle.exe')
        gui = package.read('Impulse.exe')
        check((WIN / 'bridge.js').read_bytes() in gui, 'Missing desktop bridge')
        deps = inspect_image(gui, machine, 'Impulse.exe')
        check(('webview2loader.dll' in deps) == ('WebView2Loader.dll' in names), 'Wrong WebView2 loader bundle')
        if 'WebView2Loader.dll' in names:
            dll = package.read('WebView2Loader.dll')
            check(digest(dll) == LOADERS[arch], 'Unexpected WebView2 loader')
            inspect_image(dll, machine, 'WebView2Loader.dll')


def build(target):
    cpu = target.split('-')[0]
    arch, machine = CPUS[cpu]
    env = dict(os.environ, PYTHONUTF8='1', CRADLE_DIST=str(DIST))
    subprocess.run([sys.executable, '-X', 'utf8', '-B', 'tools/ide.py'], env=env, cwd=ROOT, check=True)
    subprocess.run(['cargo', 'build', '--release', '--locked', '--target', target, '--bin', 'Impulse'],
                   cwd=WIN, check=True)
    meta = json.loads(subprocess.check_output(['cargo', 'metadata', '--locked', '--offline', '--format-version',
                                              '1', '--filter-platform', target], cwd=WIN))
    release = Path(meta['target_directory']) / target / 'release'
    files = {name: (ROOT/name).read_bytes() for name in ['NOTICE', 'LICENSE', 'compiler/LICENSE',
             'compiler/THIRD_PARTY_NOTICES.txt', 'compiler/SHA256SUMS', 'web/fonts/OFL.txt', 'web/icons/LICENSE', 'web/sqlite/LICENSE.md', 'web/sqlite/NOTICE.md']}
    files['Impulse.exe'] = (release / 'Impulse.exe').read_bytes()
    files['cradle.exe'] = (ROOT / 'compiler' / ('windows-' + arch) / 'cradle.exe').read_bytes()
    files['IDE.html'] = (DIST / 'IDE.html').read_bytes()
    files['WINDOWS-NOTICES.txt'] = host_notices(meta['packages'])
    files['README.txt'] = (WIN / 'README.txt').read_bytes()
    files['SmokeTest.ps1'] = (WIN / 'SmokeTest.ps1').read_bytes()
    files['Welcome/Hello.cradle'] = (ROOT / 'examples/Arrows.cradle').read_bytes()
    if 'webview2loader.dll' in inspect_image(files['Impulse.exe'], machine, 'Impulse.exe'):
        sdk, = [Path(p['manifest_path']).parent for p in meta['packages'] if p['name'] == 'webview2-com-sys']
        files['WebView2Loader.dll'] = (sdk / arch / 'WebView2Loader.dll').read_bytes()
    files['SHA256SUMS'] = ''.join(digest(files[k])+'  '+k+'\n' for k in sorted(files)).encode()
    archive = DIST / ('Impulse-Windows-' + arch + '.zip')
    with tempfile.TemporaryDirectory(dir=DIST) as folder:
        temp = Path(folder) / archive.name
        with zipfile.ZipFile(temp, 'w') as out:
            for name, data in sorted(files.items()):
                entry = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0))
                entry.create_system = 0
                entry.external_attr = 32
                out.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
        validate(temp, cpu)
        os.replace(temp, archive)
    checksum = digest(archive.read_bytes())
    archive.with_suffix('.zip.sha256').write_bytes((checksum + '  ' + archive.name + '\n').encode())
    print('Verified', archive.name, archive.stat().st_size, 'bytes', checksum)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', choices=TARGETS, help='Defaults to the local Windows MSVC target')
    parser.add_argument('--verify-only', action='store_true', help='Check the existing ZIP against this build')
    args = parser.parse_args()
    if not args.target:
        cpu = {'amd64': 'x86_64', 'x86_64': 'x86_64', 'arm64': 'aarch64', 'aarch64': 'aarch64'}.get(
            platform.machine().lower())
        if sys.platform != 'win32' or not cpu:
            parser.error('Choose an explicit Windows target for a cross build.')
        args.target = cpu + '-pc-windows-msvc'
    verify(ROOT)
    if args.verify_only:
        cpu = args.target.split('-')[0]
        validate(DIST / ('Impulse-Windows-' + CPUS[cpu][0] + '.zip'), cpu)
        print('Verified archive and checksums.')
    else:
        build(args.target)
