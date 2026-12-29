// Offline integration of the real browser compiler Worker, editor buffers,
// connected-file checker, terminal dispatcher, live session and Wasm build.
import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {runInNewContext} from 'node:vm'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

const read=path=>readFileSync(join('examples/IDE',path),'utf8')
// Validate the envelope sent to the Mac bridge without opening a workspace
// or creating an artifact on the user's disk.
for(const root of ['/tmp/One project','']){
  const requests=[]
  const bridge={
    performance,S:{space:{kind:'native',root},context:{path:'cradle.json',byPath:{}}},
    document:{querySelector(){return this},addEventListener(){}},
    window:{cradleIDE:{request:async(method,args)=>{
      requests.push([method,{...args}])
      return {code:0,artifact:'Pendulum.wasm'}
    }}},
    checkProject:async()=>true,dirty:()=>[],showPanel(){},
    pushOutput(title,value,kind){assert.equal(kind,'ok',value)}
  }
  await runInNewContext(read('host/dom.js')+'\n;\n'+read('host/console.js')+'\nbuildTarget()',bridge)
  assert.deepEqual(requests,[['build',root?{root,path:'cradle.json'}:{path:'cradle.json'}]])
}
const runtime=[process.env.CRADLE_RUNTIME,join(dirname(binary),'compiler.wasm'),'target/wasm32-unknown-unknown/web/cradle.wasm']
  .find(path=>path&&existsSync(path))
assert.ok(runtime,'Set CRADLE_RUNTIME to a browser compiler Wasm file.')
const starter=Object.fromEntries(['cradle.json',...Object.values(JSON.parse(read('Starter/cradle.json')).projects)]
  .map(path=>[path,read('Starter/'+path)]))
starter['Sample One.cradle']='const points = latch(0)\nconst main = () -> number -> points.read() + 2\n'
starter['Sample Two.cradle']=starter['Sample One.cradle']
starter['Broken.cradle']='const main = () -> number -> missing(0)'
starter['BadTest.cradle']='const main = () -> number -> 1\ntest "expected two" { main() == 2 }'
const worker=read('host/bridge.js')+'\n'+read('host/worker.js')
const modules=['bridge','dom','runtime','navigation','buffer','completion','editor','documents','values','runner','console','jvm-index','jvm','plugin-sdk','plugin-languages','plugins']
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
try{
  const page=await browser.newPage({offline:true,viewport:{width:900,height:202},acceptDownloads:true})
  page.setDefaultTimeout(4500)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  const shot=async name=>{
    if(process.env.DEBUG_SHOTS)await page.screenshot({path:join(process.env.DEBUG_SHOTS,name+'.png')})
  }
  const fail=async e=>{
    console.error(errors,await page.locator('#dockBody').innerText())
    throw e
  }
  await page.setContent('<div id="menus" hidden></div><dialog id="dialog"></dialog><div id="dockBody"></div>')
  await page.addStyleTag({content:':root{--bg:#101216;--panel:#181b21;--raised:#273240;--line:#2b3543;--ink:#e5eaf3;--muted:#9caabf;--accent:#62e4c1;--accent-bg:#163233;--red:#fa817f;--gold:#fbc785;--violet:#d2a6ff;--mono:ui-monospace,monospace}body{margin:0;font:13px system-ui}#dockBody{width:100vw;height:100vh}'+read('host/console.css')})
  await page.addScriptTag({content:'const EMBED='+JSON.stringify({worker})+';\n'+modules.map(m=>read('host/'+m+'.js')).join('\n;\n')})
  // A queued native close event for the previous prompt must leave the new one alive.
  await page.evaluate(()=>{
    window.firstDialog=promptDialog('Rename','Name')
    window.nextDialog=confirmDialog('Apply','Use these changes?')
  })
  assert.equal(await page.evaluate(()=>firstDialog),null)
  await page.locator('#dialog .primary').click()
  assert.equal(await page.evaluate(()=>nextDialog),true)
  await page.evaluate(async({bytes,policies,starter})=>{
    const mod=await WebAssembly.compile(Uint8Array.from(atob(bytes),c=>c.charCodeAt(0)))
    wasmEngine=mod
    compiler=new Compiler(mod)
    await compiler.ready
    program=makeRuntime(mod)
    const hot=program.ask({method:'compile',files:{'':policies.kernel}})
    if(!hot.report?.ok)throw Error(JSON.stringify(hot.error||hot.report))
    kernel=new WebAssembly.Instance(new WebAssembly.Module(program.binary()),{math:Math}).exports
    delete policies.kernel
    const checked=program.ask({method:'compile',files:policies})
    if(!checked.report?.ok)throw Error(JSON.stringify(checked.error||checked.report))
    // Stub only views outside the console. The parser, path resolution, run
    // selection, test reporting and export are the same as in the IDE.
    for(const key of ['renderBar','renderSide','renderRight','renderTabs','statusBar','renderDock','remember'])
      window[key]=()=>{}
    S.layout={bottom:'terminal'}
    S.space=sampleSpace('Pendulum',starter)
    S.active={tabs:[],mount(d){this.doc=d},refresh(){},range(){return this.loc||{start:0,end:0}}}
    S.panes=[S.active]
    S.debugger={sync(){}}
    window.showPanel=(_,key)=>{
      S.layout.bottom=key
      if(key==='repl'||key==='terminal'){
        const root=consolePanel(key)
        $('#dockBody').replaceChildren(root)
        root.querySelector('input').focus()
      }
    }
    await openDoc('app/Motion.cradle')
    showPanel('bottom','terminal')
  },{bytes:readFileSync(runtime).toString('base64'),policies:{kernel:read('Kernel.cradle'),language:read('Language.cradle'),workbench:read('Workbench.cradle')},starter}).catch(fail)

  const input=page.locator('.ccLine input')
  const last=()=>page.locator('.ccEntry pre').last().innerText()
  const ready=()=>page.locator('.ccConsole[aria-busy=false]').waitFor().catch(fail)
  const submit=async(text,expected)=>{
    await input.fill(text)
    await input.press('Enter')
    await ready()
    const actual=await last()
    if(expected)assert.match(actual,expected,'After '+text+' got '+actual)
  }
  const toggle=key=>page.evaluate(k=>showPanel('bottom',k,true),key)
  const edit=(from,to)=>page.evaluate(async({from,to})=>{
    const doc=current(),start=doc.source.indexOf(from)
    if(start<0)throw Error('Missing edit anchor')
    doc.mutate(start,start+from.length,to)
    S.generation++
    await checkProject(true)
  },{from,to})
  await submit('ls app',/app\/Motion.cradle/)
  await submit('open ../outside.cradle',/Unknown workspace file/)
  await submit('rm local',/System shell commands are disabled/)
  await submit('cradle check cradle.json',/Checked cradle.json/)
  await submit('test app/Motion.cradle',/6 passed · 0 failed/)
  await submit('run motion.main()',/^3.84$/)
  await submit('run impulse 2 2',/^3.84$/)
  await submit('run lib/Steel.cradle motion.impulse [2,2]',/^3.84$/)
  await submit('run motion.impulse 2',/Expected impulse/)
  await submit('run motion.impulse(2, 2)',/^3.84$/)
  assert.equal(await page.evaluate(()=>S.result.value),3.84)
  await shot('console')
  const grab=page.waitForEvent('download')
  await submit('build app/Motion.cradle',/Built Pendulum.wasm/)
  const download=await grab
  assert.equal(download.suggestedFilename(),'Pendulum.wasm')
  const exports=(await WebAssembly.instantiate(readFileSync(await download.path()),{math:Math})).instance.exports
  assert.equal(exports['motion.main'](),3.84)
  await submit('repl')
  await input.fill('imp')
  await input.press('Tab')
  await ready()
  assert.equal(await input.inputValue(),'impulse(2, 2)')
  assert.deepEqual(await input.evaluate(n=>[n.selectionStart,n.selectionEnd]),[8,9])
  await input.press('Tab')
  assert.deepEqual(await input.evaluate(n=>[n.selectionStart,n.selectionEnd]),[11,12])
  await input.press('Enter')
  await ready()
  assert.equal(await last(),'3.84')
  await submit('*1',/^3.84$/)
  await submit('const double = (x: number',/const double/)
  await submit(') -> number -> x * 2',/Defined motion.double/)
  await submit('double(7)',/^14$/)
  await submit('const count = latch(0)',/Defined motion.count/)
  await submit(':watch count',/Watching motion.count/)
  await submit('count.reset(8)',/motion.count · 0 → 8/)
  await shot('repl')
  await submit(':test',/6 passed/)
  await submit(':ns steel',/steel/)
  await submit('transfer(2)',/^1.92$/)
  await submit(':ns motion',/motion/)
  await submit('const x = (',/const x/)
  await input.press('Escape')
  await submit('count.read()',/^8$/)
  await input.fill('unfinished')
  await input.press('ArrowUp')
  assert.equal(await input.inputValue(),'count.read()')
  await input.press('ArrowDown')
  assert.equal(await input.inputValue(),'unfinished')
  await page.evaluate(async()=>{
    const start=current().source.indexOf('impulse(2, 2)')
    S.active.loc={start,end:start+13}
    await evaluateSelection()
  })
  assert.equal(await last(),'3.84')
  await toggle('terminal')
  await submit('check Broken.cradle',/E_UNKNOWN.*missing/)
  await submit('test BadTest.cradle',/0 passed · 1 failed/)
  await submit('repl "Sample One.cradle"')
  await submit(':watch points',/Watching points/)
  await submit('points.reset(4)',/0 → 4/)
  await edit('+ 2','+ 3')
  await submit('main()',/^7$/)
  await submit('points.reset(5)',/4 → 5/)
  await submit('const probe = 12',/Defined probe/)
  await edit('+ 3','+ 4')
  await submit('probe',/^12$/)
  await submit(':reload',/Reloaded editor/)
  await submit('main()',/^9$/)
  await submit('points.read()',/^5$/)
  await toggle('terminal')
  await submit('repl "Sample Two.cradle"')
  await submit('points.read()',/^0$/)
  await submit('points.reset(9)',/^9$/)
  await page.evaluate(()=>compiler.dispose('Simulated timeout'))
  await page.evaluate(()=>restartRepl())
  await submit('points.read()',/^0$/)
  await page.setViewportSize({width:328,height:138})
  await submit(':latches',/points/)
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),328)
  await page.evaluate(()=>compiler.dispose())
  assert.deepEqual(errors,[])
  console.log('IDE console passed · real compiler Worker, paths, isolation, live reload, watched latches, completions, test failures and instantiated Wasm download')
}finally{await browser.close()}
