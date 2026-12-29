"""Build one self-contained, offline Cradle IDE for browsers, macOS and Windows."""
import base64
import gzip
import hashlib
import json
import os
import re
from pathlib import Path
import subprocess
import tempfile


def build(root, dist, cli, compiler=None):
    source = root / 'examples' / 'IDE'
    host = source / 'host'
    examples = root / 'examples'
    web = root / 'web'

    portable = (root / 'compiler' / 'SHA256SUMS').is_file()
    if portable:
        from verify import verify
        verify(root)
    command = ['node', root / 'tools/compiler.cjs'] if portable else [cli]

    def run(*args):
        out = subprocess.run([*command, *args, '--json'], capture_output=True, text=True, encoding='utf-8', cwd=root)
        if out.returncode:
            # The first kilobytes of a large test report usually contain only passes.
            message = out.stdout
            try:
                report = json.loads(out.stdout)
            except ValueError:
                report = None
            if isinstance(report, dict) and isinstance(report.get('report'), dict):
                failures = [item for item in report['report'].get('tests', [])
                            if isinstance(item, dict) and item.get('passed') is False]
                if failures:
                    message = 'Failed Cradle tests: ' + json.dumps(failures, ensure_ascii=False)
            raise RuntimeError((out.stderr + message)[:2200])
        return json.loads(out.stdout)

    def b64(binary):
        return base64.b64encode(binary).decode('ascii')

    def pack(obj):
        return json.dumps(obj, ensure_ascii=False, separators=(',', ':')).replace('<', r'\u003c')

    def read(folder, suffix):
        return {p.relative_to(folder).as_posix(): p.read_text(encoding='utf-8')
                for p in sorted(folder.rglob('*')) if p.suffix in suffix
                and not any(s.startswith('.') for s in p.relative_to(folder).parts)}

    files = json.loads((source / 'cradle.json').read_text(encoding='utf-8'))['projects']
    modules = {name: (source / path).read_text(encoding='utf-8') for name, path in files.items()}
    core = source / 'Kernel.cradle'
    initial = source / 'Starter'
    total = 0
    for path in [core, source / 'cradle.json', initial / 'cradle.json', examples / 'Arrows.cradle']:
        report = run('test', path)['report']
        if not report['ok'] or not report['passed']:
            raise ValueError(f'Test {path.name} before building the IDE.')
        total += report['passed']

    target = Path(os.environ.get('CARGO_TARGET_DIR', root / 'target'))
    if portable:
        binary = (root / 'compiler/compiler.wasm').read_bytes()
    else:
        binary = base64.b64decode(compiler) if compiler else (target / 'wasm32-unknown-unknown/web/cradle.wasm').read_bytes()
    relay = root / 'tools' / 'relay'
    evidence = (relay / 'impact.mjs').read_text(encoding='utf-8').replace('export function ', 'function ')
    relay_worker = ((host / 'bridge.js').read_text(encoding='utf-8') + '\n' +
                    (relay / 'analyze.mjs').read_text(encoding='utf-8').replace('export function ', 'function ') +
                    '\nself.onmessage=({data})=>self.postMessage(analyze(data.projects,r=>makeRuntime(data.module).ask(r)))')
    worker = (host / 'bridge.js').read_text(encoding='utf-8') + '\n' + (host / 'worker.js').read_text(encoding='utf-8')
    plugin_worker = (host / 'bridge.js').read_text(encoding='utf-8') + '\n' + (host / 'plugin-worker.js').read_text(encoding='utf-8')
    plugins = read(source / 'Plugins', {'.cradle'})
    for name in plugins:
        report = run('test', source / 'Plugins' / name)['report']
        if not report['ok'] or not report['passed']:
            raise ValueError('Fix plugin tests in ' + name)
        total += report['passed']
    starters = {'Pendulum': read(initial, {'.cradle', '.md', '.json'})}
    for name in ['Hello', 'Arrows', 'Discovery', 'Objects', 'Latch', 'Parallel', 'Momentum', 'Decisions', 'Orbit']:
        p = examples / (name + '.cradle')
        starters[name] = {p.name: p.read_text(encoding='utf-8')}
    for project in ('Java', 'Kotlin', 'Gradle', 'Maven'):
        starters[project] = read(source / 'JVM' / project, {'.java', '.kt', '.gradle', '.kts', '.xml'})
    ui = examples / 'UI'
    assets = ui / 'assets'
    components = {name: path for name, path in json.loads((ui / 'cradle.json').read_text(encoding='utf-8'))['projects'].items()
                  if path.startswith('components/')}
    kit = {'deck': 'Deck.cradle', 'ui': 'ui.cradle', **components}
    starters['Live UI'] = {'cradle.json': json.dumps({'projects': kit}, indent=2) + '\n',
                           **{p: (ui / p).read_text(encoding='utf-8') for p in kit.values()}}
    shapes = {name: [field.strip().split(': ') for field in fields.split(',')]
              for name, fields in re.findall(r'^record (\w+) \{ ([^{}]+) \}$', starters['Live UI']['ui.cradle'], re.M)}
    if len(shapes) != len(components) or any(len(pair) != 2 for fields in shapes.values() for pair in fields):
        raise ValueError('Check the component definitions in ui.cradle.')
    gallery = (assets / 'gallery.js').read_text(encoding='utf-8').split('function gallery(){')[0]
    shared = [assets / (p + '.js') for p in ('controls', 'displays', 'audio-controls', 'music', 'dynamics')]
    surfaces = '\n'.join([gallery, *(p.read_text(encoding='utf-8') for p in shared)])
    base = (assets / 'gallery.css').read_text(encoding='utf-8').splitlines()
    sheet = '\n'.join([*(line.replace('body', '.sheet').replace('min-height:100vh;', '').replace('min-width:310px;', '')
                        for line in base if line.startswith(('*{', '[hidden]', 'body{', 'body.light{', 'button', '.render{',
                                                               '.kineticStage', '.spring', '.sr,', 'h1,'))),
                        *(p.with_suffix('.css').read_text(encoding='utf-8') for p in shared if p.stem != 'dynamics')])
    website = read(source / 'Website', {'.html', '.css', '.svg', '.json', '.cradle'})
    starters['Website'] = website
    starters['IDE core'] = {'cradle.json': (source / 'cradle.json').read_text(encoding='utf-8'),
                            **{p: modules[key] for key, p in files.items()}, 'Kernel.cradle': core.read_text(encoding='utf-8')}

    with tempfile.TemporaryDirectory(prefix='cradle-ide-') as temp:
        temp_manifest = Path(temp) / 'cradle.json'
        temp_manifest.write_text(starters['Live UI']['cradle.json'], encoding='utf-8')
        for path in kit.values():
            dst = Path(temp) / path
            dst.parent.mkdir(exist_ok=True)
            dst.write_text(starters['Live UI'][path], encoding='utf-8')
        report = run('test', temp_manifest)['report']
        if not report['ok']:
            raise ValueError('Fix the live UI starter before building.')
        total += report['passed']
        dynamics = Path(temp) / 'dynamics.wasm'
        run('build', ui / 'Dynamics.cradle', '--emit', 'wasm', '-o', dynamics)
        kernel = Path(temp) / 'kernel.wasm'
        run('build', core, '--emit', 'wasm', '-o', kernel)
        relay = Path(temp) / 'relay.wasm'
        run('build', source / 'Relay.cradle', '--emit', 'wasm', '-o', relay)
        report = run('test', source / 'Relay.cradle')['report']
        if not report['ok']:
            raise ValueError('Fix the pendulum kernel before building.')
        total += report['passed']
        data = {'relay': b64(relay.read_bytes()), 'compiler': b64(gzip.compress(binary, compresslevel=6, mtime=0)),
                'kernel': b64(kernel.read_bytes()), 'modules': modules,
                'starters': starters, 'worker': worker, 'relayWorker': relay_worker, 'sheet': sheet,
                'plugins': plugins, 'pluginWorker': plugin_worker,
                'dynamics': b64(dynamics.read_bytes()), 'shapes': shapes,
                'guide': (root / 'docs' / 'SYNTAX.md').read_text(encoding='utf-8')}
    data['sqlite'] = {}
    for key, name, digest in [
        ('module', 'sqlite3.mjs', '95029f9310456109eb7bc51e62ff1321ec712b35cd992b5322d0f543e978edd9'),
        ('wasm', 'sqlite3.wasm', '179b9ead9276152427a51ff88a9e670fb35a13ff432713f9fdf0a4788ecdb3b5')
    ]:
        raw = (web / 'sqlite' / name).read_bytes()
        if hashlib.sha256(raw).hexdigest() != digest:
            raise ValueError('Check pinned SQLite distribution: ' + name)
        data['sqlite'][key] = b64(gzip.compress(raw, compresslevel=9, mtime=0))
    if portable:
        licenses = ['NOTICE', 'LICENSE', 'compiler/LICENSE', 'compiler/SHA256SUMS',
                    'compiler/THIRD_PARTY_NOTICES.txt', 'web/fonts/OFL.txt', 'web/icons/LICENSE']
        licenses.extend(['web/sqlite/LICENSE.md', 'web/sqlite/NOTICE.md'])
        data['notices'] = {name: b64(gzip.compress((root / name).read_bytes(), compresslevel=9, mtime=0))
                           for name in licenses}
    data['fileIcons'] = json.loads((web / 'icons/files.json').read_text(encoding='utf-8'))
    css = '\n'.join(p.read_text(encoding='utf-8') for p in sorted(host.glob('*.css')))
    css = css.replace('__FONT__', b64((web / 'fonts/SpaceGrotesk.ttf').read_bytes()))
    scripts = ['bridge', 'dom', 'glyphs', 'runtime', 'documents', 'highlighter', 'data-editor', 'buffer',
               'editor', 'completion', 'templates', 'refactor', 'debug', 'relay', 'diff', 'files', 'panels',
               'local-index', 'text-index', 'search-cache', 'symbol-index', 'search', 'navigation', 'hierarchy', 'code', 'profiles', 'runner', 'values', 'merge', 'version', 'conflict', 'repository', 'remotes', 'github', 'relay-local', 'connections', 'console', 'themes', 'preferences',
               'preview', 'site', 'jvm-index', 'jvm-cache', 'jvm', 'terminal-buffer', 'terminal',
               'services', 'profiler', 'inspections', 'plugin-sdk', 'plugin-languages', 'plugin-views', 'plugin-designer', 'plugins', 'start']
    js = '\n;\n'.join(['"use strict";', 'const EMBED=' + pack(data), (web / 'zip.js').read_text(encoding='utf-8'),
                        'const relayEvidence=(()=>{\n' + evidence + '\nreturn {summary,impact,comparison}})()',
                        'const renderKit = (() => {\n' + surfaces +
                        '\nreturn {mountMusic, mountControl, mountDisplay, kineticRenderer, validate, colorFor}})()',
                        (web / 'portable.mjs').read_text(encoding='utf-8').replace('export const {packageCradle', 'const {packageCradle'),
                        *((host / (name + '.js')).read_text(encoding='utf-8') for name in scripts)])
    assert '</script' not in js.lower() and '</style' not in css.lower()
    html = (source / 'index.html').read_text(encoding='utf-8').replace('__STYLE__', css).replace('__SCRIPT__', '(()=>{\n' + js + '\n})();')
    icon_notice = (web / 'icons/LICENSE').read_text(encoding='utf-8')
    html = html.replace('</html>', '<!-- Material Icon Theme 5.41.0\n' + icon_notice + ' -->\n</html>')
    # Parse exactly the script that the browser will load. Fail before replacing
    # the last known-good app if any host module contains invalid JavaScript.
    for label, script in [('workbench', '(()=>{\n' + js + '\n})();'), ('worker', worker),
                          ('relay worker', relay_worker), ('plugin worker', plugin_worker)]:
        syntax = subprocess.run(['node', '--check'], input=script, text=True, encoding='utf-8', capture_output=True)
        if syntax.returncode:
            raise ValueError(f'Invalid Impulse {label} script.\n' + syntax.stderr[:1400])
    dist.mkdir(parents=True, exist_ok=True)
    dest = dist / 'IDE.html'
    if dest.is_symlink():
        raise ValueError('Refusing to replace a symlink.')
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', newline='\n', dir=dist, delete=False) as out:
        out.write(html)
    os.chmod(out.name, 0o644)
    os.replace(out.name, dest)
    print(f'IDE • {total} Cradle tests • {len(html.encode()):,} bytes • {dest.name}')


if __name__ == '__main__':
    root = Path(__file__).resolve().parents[1]
    build(root, Path(os.environ.get('CRADLE_DIST', root / 'dist')),
          Path(os.environ.get('CRADLE_BIN', root / 'target/release/cradle')).resolve())
