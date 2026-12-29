// bash tools/test.sh tests/ide-refactor.mjs
// No generated IDE bundle or network access is needed. The same Wasm module
// as the browser runs the CRADLE refactor policy and checks accepted edits.
import assert from 'node:assert/strict'
import {existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {tmpdir} from 'node:os'
import {binary, run} from './helpers.mjs'

const read = p => readFileSync(join('examples/IDE',p),'utf8')
const runtime = [
  process.env.CRADLE_RUNTIME,join(dirname(binary),'compiler.wasm'),'target/wasm32-unknown-unknown/web/cradle.wasm'
].find(p=>p&&existsSync(p))
assert.ok(runtime,'Build the web runtime or set CRADLE_RUNTIME to the compiler Wasm file.')
const makeRuntime = new Function(read('host/bridge.js')+'\nreturn makeRuntime')()
const createRefactor = new Function(read('host/refactor.js')+'\nreturn createRefactor')()
const module = new WebAssembly.Module(readFileSync(runtime))
const policy = makeRuntime(module)
const preview = makeRuntime(module)
const check = (vm,files)=>{
  const result=vm.ask({method:'compile',files})
  assert.ok(result.report?.ok,JSON.stringify(result.error||result.report||result.diagnostics||result).slice(0,450))
  return result.report.passed
}
const policyTests=check(policy,{refactor:read('Refactor.cradle')})
const cr=(name,...args)=>{
  const result=policy.ask({method:'invoke',name,args})
  assert.ok(!result.error,name+' '+JSON.stringify(result.error))
  return result.value
}
const manifest=read('Starter/cradle.json')
const aliases=JSON.parse(manifest).projects
const {motion,steel,checks}=aliases
const starter=Object.freeze(Object.fromEntries(Object.values(aliases).map(path=>[path,read('Starter/'+path)])))
const ref=createRefactor(cr,aliases)
const sample='sample.cradle'
const standalone=source=>Object.freeze({[sample]:source})
const where=(files,path,selection,offset=0)=>{
  const start=files[path].indexOf(selection,offset)
  assert.notEqual(start,-1,'Missing fixture “'+selection+'”')
  return {path,start,end:start+selection.length}
}
const analyze=(files,path,selection,offset)=>ref.analyze(files,path,where(files,path,selection,offset).start)
const request=(files,path,kind,selection,name,offset)=>{
  const snapshot={...files}
  const result=ref.plan(files,{kind,...where(files,path,selection,offset),...(kind==='changeSignature'?{parameters:name}:{name})})
  assert.deepEqual(files,snapshot)
  assert.notEqual(result.files,files)
  return result
}
const temp=mkdtempSync(join(tmpdir(),'cradle-refactor-'))
const file=join(temp,'cradle.json')
writeFileSync(file,manifest)
let accepted=0, rejected=0, diskChecks=0, checkedTests=0
function accept(files,path,kind,selection,name,offset){
  const result=request(files,path,kind,selection,name,offset)
  assert.ok(result.ok,kind+' “'+selection+'” '+result.message)
  const proposed=result.files
  if(Object.hasOwn(proposed,sample)){
    checkedTests+=check(preview,{'':proposed[sample]})
  }else{
    const source=Object.fromEntries(Object.entries(aliases).map(([id,path])=>[id,proposed[path]]))
    checkedTests+=check(preview,source)
    for(const [path,source] of Object.entries(proposed)){
      const target=join(temp,path)
      mkdirSync(dirname(target),{recursive:true})
      writeFileSync(target,source)
    }
    // Also test the disk snapshot in a fresh compiler process. Reset reuse state
    // by writing every file, even when the refactor touched just one member.
    const report=run('test',file).report
    assert.ok(report.ok)
    assert.equal(report.passed,6)
    diskChecks++
  }
  accepted++
  return proposed
}
function reject(files,path,kind,selection,name,message,offset){
  const result=request(files,path,kind,selection,name,offset)
  assert.equal(result.ok,false,kind+' “'+selection+'” was accepted')
  assert.deepEqual(result.files,files)
  assert.deepEqual(result.edits,[])
  assert.match(result.message,message)
  rejected++
}

try{
  {
    const sig=ref.signature(starter,checks,where(starter,checks,'impulse').start)
    assert.equal(sig.name,'impulse')
    assert.equal(sig.path,motion)
    assert.equal(sig.uses,6)
    assert.equal(sig.files,2)
    assert.equal(sig.linked,true)
    assert.deepEqual(sig.parameters.map(p=>p.type),['number','number'])
    const reversed=[{index:1,name:'mass'},{index:0,name:'velocity'}]
    const swapped=accept(starter,checks,'changeSignature','impulse',reversed)
    assert.match(swapped[motion],/impulse = \(mass: number, velocity: number\)/)
    assert.match(swapped[motion],/steel\.transfer\(velocity\)/)
    assert.match(swapped[checks],/impulse\(2, -2\)/)
    assert.match(swapped[checks],/impulse\(0, 4\)/)
    assert.equal(swapped[steel],starter[steel])
    assert.deepEqual(accept(swapped,motion,'changeSignature','impulse',[{index:1,name:'speed'},{index:0,name:'mass'}]),starter)
    const two='const f = (x: number, y: number) -> number -> x - y\n'
    const order=[{index:1,name:'y'},{index:0,name:'x'}]
    const simple=standalone(two+'test "nested arithmetic" { f((1 + 2) × 3, 1) == 8 }\n')
    assert.match(accept(simple,sample,'changeSignature','f =',order)[sample],/f\(1, \(1 \+ 2\) × 3\)/)
    const named=accept(simple,sample,'changeSignature','f =',[{index:0,name:'y'},{index:1,name:'x'}])
    assert.match(named[sample],/\(y: number, x: number\) -> number -> y - x/)
    reject(simple,sample,'changeSignature','f =',[order[0],order[0]],/each original/)
    reject(simple,sample,'changeSignature','f =',[order[0],{index:0,name:'y'}],/unique/)
    reject(standalone(two+'const q = f(counter.read(), 2)'),sample,'changeSignature','f =',order,/evaluation order/)
    reject(standalone(two+'const q = f(1, // first\n 2)'),sample,'changeSignature','f =',order,/comment/)
    reject(standalone(two+'const q = f'),sample,'changeSignature','f =',order,/as a value/)
    reject(standalone('const rate = 1\n'+two.trimEnd()+' + rate'),sample,'changeSignature','f =',
      [order[0],{index:0,name:'rate'}],/capture/)
    reject(simple,sample,'changeSignature','f =',[order[0],{index:0,name:'for'}],/reserved/)
    assert.match(ref.signature(standalone('const x = 5'),sample,6).message,/function/)

  }
  const lib=analyze(starter,motion,'transfer')
  assert.equal(lib.kind,'function')
  assert.deepEqual(lib.definition,{path:steel,start:72,end:80,line:4,column:7})
  assert.equal(lib.usages.length,4)
  assert.deepEqual(lib.can,['rename'])
  const service=analyze(starter,checks,'impulse')
  assert.equal(service.usages.length,7)
  assert.equal(service.usages.filter(t=>t.path===checks).length,3)
  assert.equal(service.definition.path,motion)
  assert.equal(analyze(starter,motion,'gravity').can.includes('inlineConstant'),true)
  assert.equal(analyze(starter,motion,'tension').usages.length,1)
  assert.equal(analyze(starter,motion,'angle').kind,'parameter')
  assert.equal(analyze(starter,motion,'steel').kind,'project')
  assert.equal(analyze(starter,steel,'collision').ok,false)
  const kinetic=accept(starter,motion,'rename','transfer','kinetic')
  assert.match(kinetic[motion],/use library steel[\s\S]+steel\.kinetic\(speed\)/)
  assert.match(kinetic[steel],/export \{ kinetic \}/)
  assert.equal(kinetic[checks],starter[checks])
  const sent=accept(starter,checks,'rename','impulse','send')
  assert.equal((sent[checks].match(/motion\.send/g)||[]).length,3)
  assert.match(sent[motion],/expose \{ send \}/)
  assert.doesNotMatch(sent[motion],/\bimpulse\b/)
  const local=accept(starter,motion,'rename','speed','velocity')
  assert.match(local[motion],/steel\.transfer\(velocity\)/)
  assert.equal(local[steel],starter[steel])
  reject(starter,motion,'rename','steel','alloy',/manifest/)
  reject(starter,motion,'rename','gravity','length',/meaning/)
  reject(starter,motion,'rename','speed','mass',/meaning/)
  reject(starter,motion,'rename','impulse','if',/reserved/)
  reject(starter,motion,'rename','length','2fast',/letter/)
  reject(starter,motion,'rename','length','length',/different/)
  reject(starter,motion,'rename','length','',/name/)
  reject(starter,motion,'rename','length','bad\nname',/letter/)
  reject(starter,motion,'inlineConstant','impulse',undefined,/const value/)
  const flat=accept(starter,steel,'inlineConstant','rebound')
  assert.match(flat[steel],/abs\(speed\) \* 0\.96/)
  assert.doesNotMatch(flat[steel],/\brebound\b/)

  const helper=accept(starter,motion,'extractFunction','shared * mass','transferMass')
  assert.match(helper[motion],/const transferMass = \(shared: number, mass: number\) -> number -> shared \* mass/)
  assert.match(helper[motion],/if mass > 0 \{ transferMass\(shared, mass\) \}/)
  reject(starter,motion,'extractVariable','shared * mass','product',/branch/)
  const helper2=accept(starter,motion,'extractFunction','steel.transfer(speed)','retained')
  assert.match(helper2[motion],/const retained = \(speed: number\) -> number -> steel\.transfer\(speed\)/)
  const block=accept(starter,motion,'extractVariable','gravity / length','force')
  assert.match(block[motion],/    let force = gravity \/ length\n    let tension = force/)
  const arrow=accept(starter,steel,'extractVariable','abs(speed)','magnitude')
  assert.match(arrow[steel],/-> \{\n    let magnitude = abs\(speed\)\n    return magnitude \* rebound\n\}/)
  reject(starter,steel,'extractVariable','speed) * rebound','broken',/calculation/)
  reject(starter,steel,'extractFunction','abs(speed)','speed',/meaning/)
  reject(starter,motion,'extractVariable','grav','force',/whole tokens/)
  reject(starter,motion,'extractFunction','', 'incomplete',/Select/)
  assert.deepEqual(request(starter,motion,'format','').edits,[])

  // Sibling scope, nested parameters, and capture in both directions.
  const locals=standalone([
    'use data',
    'const rate = 10',
    'const same = (rate: number): number => rate + 1',
    'const twice = (n: number): number => { let sum = n + rate; return sum * 2 }',
    'const list = [1, 2].map(rate => rate * 3).map(n => n + rate)',
    'test "rate" { rate == 10 && same(3) == 4 && twice(3) == 26 && list[1] == 16 }'
  ].join('\n'))
  const global=accept(locals,sample,'rename','rate','base')
  assert.match(global[sample],/same = \(rate: number\): number => rate \+ 1/)
  assert.match(global[sample],/map\(rate => rate \* 3\)\.map\(n => n \+ base\)/)
  const lambda=accept(locals,sample,'rename','rate =>','size')
  assert.match(lambda[sample],/map\(size => size \* 3\)\.map\(n => n \+ rate\)/)
  reject(locals,sample,'rename','rate','n',/capture/)
  reject(locals,sample,'rename','n: number','rate',/capture/)
  const oneLine=accept(locals,sample,'extractVariable','n + rate','adjusted')
  assert.match(oneLine[sample],/\{ let adjusted = n \+ rate; let sum = adjusted;/)


  // Neither strings nor comments participate. A value shorthand may be
  // expanded but its public record key and all .field uses stay unchanged.
  const data=standalone([
    'use data',
    'record Pair { count: number, tag: text }',
    '// 🌕 count',
    'const count = 2 + 3',
    'const pair = Pair { count, tag: "🌙 count // # \\"count\\"" }',
    'const again = Pair { count: count * 2, tag: "x" }',
    'test "count" { pair.count == 5 && again.count == 10 }'
  ].join('\r\n'))
  const count=analyze(data,sample,'count = 2')
  assert.equal(count.usages.length,2)
  assert.equal(count.definition.line,4)
  assert.equal(count.definition.start,data[sample].indexOf('count = 2'))
  const named=accept(data,sample,'rename','count = 2','total')
  assert.match(named[sample],/Pair \{ count: total, tag:/)
  assert.match(named[sample],/count: total \* 2/)
  assert.ok(named[sample].includes('// 🌕 count\r\nconst total'))
  assert.ok(named[sample].includes('"🌙 count // # \\"count\\""'))
  assert.ok(named[sample].includes('test "count" { pair.count == 5'))
  const replaced=accept(data,sample,'inlineConstant','count = 2')
  assert.match(replaced[sample],/Pair \{ count: \(2 \+ 3\),/)
  assert.match(replaced[sample],/count: \(2 \+ 3\) \* 2/)
  reject(data,sample,'rename','count: number','bad',/Member|declaration/)
  const hidden=standalone('use data\nconst step = 2\nconst half = step / 2\nconst f = (step: number): number => half + step')
  reject(hidden,sample,'inlineConstant','half',undefined,/dependency/)
  const publicValue=standalone('use data\nconst scale = 4\nexport { scale }')
  reject(publicValue,sample,'inlineConstant','scale',undefined,/public/)
  const effect=standalone('const angle = sin(1)\nconst first = angle')
  reject(effect,sample,'inlineConstant','angle',undefined,/without calls/)
  const numeric=standalone('@rate 0.5 → rate\n@calc const scale = (x: number): number => rate × x\ntest "rate" { scale(4) == 2 }')
  const patched=accept(numeric,sample,'rename','rate\n','gain')
  assert.match(patched[sample],/^@rate 0.5 → gain\n@calc const scale/)
  assert.match(patched[sample],/gain × x/)
  reject(numeric,sample,'rename','rate 0.5','broken',/Member|declaration/)
  const policyNames=standalone(read('../Decisions.cradle'))
  const detector=accept(policyNames,sample,'rename','signal','detect')
  assert.match(detector[sample],/realtime \{ detect, light, fault \}/)
  assert.match(detector[sample],/expose \{ detect, light, fault \}/)
  const contextual=standalone('use data\nconst f = (x: number): number => { let next = x + 1; return next }\ntest "next" { f(1) == 2 }')
  const next=accept(contextual,sample,'rename','next','following')
  assert.match(next[sample],/let following = x \+ 1; return following/)
  const calls=standalone('const f = (): number => 1\nconst g = (): number => 2\nconst sum = (): number => f() + g()')
  reject(calls,sample,'extractVariable','g()','value',/order/,calls[sample].lastIndexOf('g()'))
  reject(starter,motion,'rename','gravity','sqrt',/reserved/)
  const arrowValue=standalone('2 → multiplier\nconst f = (a: number): number => a × multiplier\ntest "result" { f(2) == 4 }')
  const renamedArrow=accept(arrowValue,sample,'rename','multiplier','ratio')
  assert.match(renamedArrow[sample],/2 → ratio[\s\S]+a × ratio/)
  const state=standalone(read('../Spring.cradle'))
  const moving=accept(state,sample,'rename','x = position','positionNow')
  assert.match(moving[sample],/next positionNow = positionNow \+ dt × v/)
  const objects=standalone(read('../Objects.cradle'))
  const method=accept(objects,sample,'rename','ms: number','delay')
  assert.match(method[sample],/max\(0, delay\)/)
  assert.match(method[sample],/healthy = \(ms: number, online: bool\)/)
  const broken=standalone('const f = (x: number): number => (x + 1')
  reject(broken,sample,'rename','x','y',/bracket/)

  const messy=standalone([
    'use data',
    'const label="a  b // # 🌛"    //  keep  comment',
    'const twice=(n:number):number=>{',
    'let value=-n*2',
    '   return -value',
    '}',
    'test "works" {twice(2)==4}',
    ''
  ].join('\r\n'))
  const pretty=accept(messy,sample,'format','')
  assert.match(pretty[sample],/const label = "a  b \/\/ # 🌛" \/\/  keep  comment\r\n/)
  assert.match(pretty[sample],/const twice = \(n: number\): number => \{\r\n    let value = -n \* 2\r\n    return -value\r\n\}/)
  assert.deepEqual(request(pretty,sample,'format','').edits,[])
  assert.ok(pretty[sample].endsWith('\r\n'))

  const legacyText=standalone([
    'record Label { title: text }',
    'const words = (rows: List<Label>): text[] => rows.map(row => row.title)',
    'const double=(x:number):number=>match x { 0=>0, _=>x*2 }',
    'const kept = "λ ): text => →"',
    '// keep this unchanged ): number => →',
    'test "arrows => →" { double(5) == 10 && words([Label {title: kept}]) == [kept] }',
  ].join('\r\n'))
  const updated=accept(legacyText,sample,'arrows','')
  assert.equal(updated[sample],legacyText[sample]
    .replace('): text[] => rows.map(row =>',') -> text[] -> rows.map(row ->')
    .replace('):number=>match x { 0=>0, _=>x*2 }',') -> number -> match x { 0 -> 0, _ -> x*2 }'))
  assert.deepEqual(request(updated,sample,'arrows','').edits,[])
  const oldProject=Object.fromEntries(Object.entries(starter).map(([path,src])=>[path,src.replaceAll(') -> number ->','): number =>')]))
  assert.notDeepEqual(oldProject,starter)
  assert.deepEqual(accept(oldProject,motion,'arrows',''),starter)
  const clean=accept(standalone('const twice=(n:number)->number->n*2'),sample,'format','')
  assert.equal(clean[sample],'const twice = (n: number) -> number -> n * 2')

  console.log(JSON.stringify({policyTests,accepted,rejected,checkedTests,diskChecks,diskTests:diskChecks*6}))
}finally{
  rmSync(temp,{recursive:true,force:true})
}
