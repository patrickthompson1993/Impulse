// Run from the checkout root. CRADLE_TEST_GCC makes GNU GCC mandatory.
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {delimiter, dirname, join, resolve} from 'node:path'
import {binary as defaultBinary} from './helpers.mjs'

const binary = resolve(process.env.CRADLE_BIN || defaultBinary)
const tmp = mkdtempSync(join(tmpdir(), 'cradle gcc '))
const at = name => join(tmp, name)
const env = {...process.env, PATH: dirname(binary) + delimiter + process.env.PATH}
delete env.CRADLE_CC
delete env.CC
delete env.CRADLE_DOCS_ROOT
const hello = at('hello world.cradle')
const stream = resolve('examples/Stream.cradle')
const missing = at('not a compiler')
const candidate = process.env.CRADLE_TEST_GCC || 'gcc'
const exec = (path, args = []) => execFileSync(path, args, {env, cwd: tmp, timeout: 60000})
const build = (file, target, name, opts = [], settings = {}, failure) => {
  const result = spawnSync(binary, ['build', file, '--emit', target, '-o', at(name), ...opts, '--json'],
    {env: {...env, ...settings}, encoding: 'utf8', timeout: 60000})
  if (result.error) throw result.error
  const info = JSON.parse(result.stdout || result.stderr)
  if (failure) {
    assert.ok(result.status > 0)
    assert.equal(info.ok, false)
    assert.match(info.message, failure)
  } else {
    assert.equal(result.status, 0, info.message)
    assert.equal(info.target, target)
    assert.equal(info.built, at(name))
  }
  return info
}

function check() {
  copyFileSync('examples/Hello.cradle', hello)
  const noCC = {CRADLE_CC: missing, CC: missing}
  for (const target of ['c', 'wasm', 'header'])
    assert.equal(build(hello, target, 'raw.' + target, [], noCC).compiler, null)
  build(hello, 'native', 'bad', [], noCC, /single executable/)
  build(hello, 'native', 'bad', ['--cc'], {}, /after --cc/)
  build(hello, 'native', 'bad', ['--cc=gcc', '--cc=clang'], {}, /one C compiler/)
  const hasClang = spawnSync('clang', ['--version'], {env}).status === 0
  if (hasClang) {
    assert.equal(build(hello, 'llvm', 'demo.ll', ['--cc=clang'], noCC).compiler.family, 'clang')
    assert.match(readFileSync(at('demo.ll'), 'utf8'), /cradle_main/)
  }
  const probe = spawnSync(binary, ['build', hello, '--cc', candidate, '-o', at('hello'), '--json'],
    {env, encoding:'utf8', timeout:60000})
  if (probe.error) throw probe.error
  const meta = JSON.parse(probe.stdout || probe.stderr)
  if (probe.status && !process.env.CRADLE_TEST_GCC &&
      /gcc command here runs Clang|Could not use C compiler "gcc". No such file/.test(meta.message)) {
    console.log('SKIP • GNU GCC unavailable. Set CRADLE_TEST_GCC to require it.')
    return
  }
  assert.equal(probe.status, 0, meta.message)
  assert.equal(meta.compiler.family, 'gcc')
  assert.ok(meta.compiler.version)
  const cc = meta.compiler.executable
  const selected = ['--cc', cc]
  const gcc = args => exec(cc, args)
  assert.equal(exec(at('hello')).toString(), '42\n')
  assert.equal(build(hello, 'asm', 'demo.s', [], {CC:cc}).compiler.family, 'gcc')
  assert.equal(build(hello, 'object', 'demo.o', [], {CC:missing, CRADLE_CC:cc}).compiler.family, 'gcc')
  build(hello, 'llvm', 'bad.ll', selected, {}, /--cc clang.*--emit asm/)
  assert.equal(build(hello, 'object', 'fast.o', [...selected, '--fma'], noCC).allowFma, true)
  for (const file of ['Latch', 'Parallel'])
    build('examples/' + file + '.cradle', 'library', file + '.lib', selected)

  const specs = '-specs=' + resolve('tools/cradle.specs')
  const direct = (...args) => gcc([specs, '-O3', ...args])
  assert.equal(direct('-fsyntax-only', hello).length, 0)
  assert.match(direct('-E', hello).toString(), /int main\(void\)/)
  direct('-S', stream, '-o', 'stream.s')
  assert.match(readFileSync(at('stream.s'), 'utf8'), /cr_batch_process/)
  direct('-c', stream, '-o', 'stream.o')
  direct(hello, '-lm', '-o', 'from gcc')
  assert.equal(exec(at('from gcc')).toString(), '42\n')
  const boolean = at('boolean.cradle')
  writeFileSync(boolean, 'const main = () -> bool -> 4 > 1\nexport { main }\n')
  direct(boolean, '-lm', '-o', 'bool')
  assert.equal(exec(at('bool')).toString(), 'true\n')
  writeFileSync(at('own.c'), '#include "raw.header"\nint main(void){return cradle_main()!=42;}\n')
  for (const [i, args] of [['raw.c'], ['-DCRADLE_NO_MAIN', hello]].entries()) {
    direct('own.c', ...args, '-lm', '-o', 'own' + i)
    exec(at('own' + i))
  }

  build(stream, 'header', 'stream.h')
  writeFileSync(at('client.c'), `#include "stream.h"
int main(void) {
  double values[40];
  for (int count=0; count<=37; ++count) {
    for (int i=0; i<40; ++i) values[i] = (i-20)*0.0625;
    cr_batch_process(values+1, count);
    for (int i=0; i<40; ++i) {
      double original=(i-20)*0.0625, value=original*1.6;
      double expected=value>1 ? 1 : (value< -1 ? -1 : value);
      if (values[i] != ((i>0 && i<=count) ? expected : original)) return 1;
      if (cradle_process(original) != expected) return 2;
    }
  }
  return 0;
}
`)
  direct('client.c', stream, '-lm', '-o', 'mixed')
  exec(at('mixed'))
  let reference
  for (const lanes of ['1','2','4','8']) {
    build(stream, 'object', 'vector.o', [...selected, '--lanes', lanes])
    gcc(['client.c', 'vector.o', '-lm', '-o', 'batch'])
    exec(at('batch'))
    for (const driver of hasClang ? [cc, 'clang'] : [cc]) {
      build('examples/Field.cradle', 'bitmap', 'field', ['--cc', driver, '--lanes', lanes])
      const image = exec(at('field'), ['509'])
      assert.equal(image.length, Buffer.byteLength('P4\n509 509\n') + 64*509)
      reference ??= image
      assert.ok(image.equals(reference), driver + ' pixels differ at width ' + lanes)
    }
  }
  for (const driver of hasClang ? [cc, 'clang'] : [cc]) {
    build('examples/Orbit.cradle', 'series', 'orbit', ['--cc', driver])
    assert.equal(exec(at('orbit'), ['5000000']).toString().trim(), '-0.169075164\n-0.169083134')
  }
  console.log('PASS • GCC ' + meta.compiler.version + ' CLI, direct driver, C ABI, vectors, odd-size image and 5M orbit steps' +
    (hasClang ? ' with Clang comparison' : ''))
}
try { check() } finally { rmSync(tmp, {recursive:true, force:true}) }
