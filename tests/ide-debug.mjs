// Exercise the actual offline Wasm compiler and debugger at normal dock size.
// Run node tests/ide-debug.mjs after building the browser compiler.
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'
import {join, dirname} from 'node:path'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

const read=path=>readFileSync(join('examples/IDE',path),'utf8')
const runtime=[process.env.CRADLE_RUNTIME,join(process.env.CARGO_TARGET_DIR||'target','wasm32-unknown-unknown/web/cradle.wasm'),join(dirname(binary),'compiler.wasm')]
  .find(p=>p&&existsSync(p))
assert.ok(runtime,'Set CRADLE_RUNTIME to the compiler Wasm file or build the browser compiler.')
const aliases=JSON.parse(read('Starter/cradle.json')).projects
const starter=Object.fromEntries(Object.entries(aliases).map(([name,path])=>[name,[path,read('Starter/'+path)]]))
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
try {
  const page=await browser.newPage({offline:true,viewport:{width:900,height:220}})
  page.setDefaultTimeout(3500)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  const click=name=>page.getByRole('button',{name,exact:true}).click()
  const field=name=>page.getByLabel(name,{exact:true})
  const enter=async(name,text)=>{
    const control=field(name)
    await control.fill(text)
    await control.press('Enter')
  }
  const inspect=()=>page.evaluate(()=>ctx.debug.current)
  const source=()=>page.evaluate(()=>{
    const {path,start,end}=ctx.locations.at(-1)
    return ctx.workspace.files[path].slice(start,end)
  })
  const content=selector=>page.locator(selector).textContent()
  const shot=async name=>{
    if(process.env.DEBUG_SHOTS)await page.screenshot({path:join(process.env.DEBUG_SHOTS,name+'.png')})
  }

  await page.setContent('<div id="dock"></div>')
  await page.addStyleTag({content:':root{--bg:#0b0f16;--panel:#131922;--raised:#273240;--line:#2b3543;--ink:#e5eaf3;--muted:#9caabf;--accent:#62e4c1;--accent-bg:#163233;--red:#fa817f;--gold:#fbc785;--violet:#d2a6ff;--mono:ui-monospace,monospace}body{margin:0;font:13px system-ui}#dock{width:100vw;height:100vh}'+read('host/debug.css')})
  for(const path of ['host/bridge.js','host/debug.js'])await page.addScriptTag({content:read(path)})
  const passing=await page.evaluate(async({bytes,policy,starter})=>{
    const module=await WebAssembly.compile(Uint8Array.from(atob(bytes),c=>c.charCodeAt(0)))
    const rules=makeRuntime(module)
    const compiler=makeRuntime(module)
    const checked=rules.ask({method:'compile',files:{debug:policy}})
    if(!checked.report?.ok)throw Error(JSON.stringify(checked).slice(0,400))
    const ctx=window.ctx={markers:[],requests:[],locations:[],compiler}
    ctx.debug=createDebugger({
      host:document.querySelector('#dock'),
      async ask(request){
        ctx.requests.push(request)
        const reply=compiler.ask(request)
        if(ctx.delay)await new Promise(resolve=>ctx.release=resolve)
        return reply
      },
      cr(name,...args){
        const reply=rules.ask({method:'invoke',name,args})
        if(reply.error)throw Error(JSON.stringify(reply.error))
        return reply.value
      },
      navigate:site=>ctx.locations.push(site),
      onLocation:site=>ctx.paused=site,
      breakpoints:()=>ctx.markers,
      toggleBreakpoint(path,line,condition,enabled=true){
        ctx.markers=ctx.markers.filter(m=>m.path!==path||m.line!==line)
        if(condition!=null)ctx.markers.push({path,line,condition,enabled})
      }
    })
    ctx.open=catalog=>{
      const files=Object.fromEntries(Object.values(catalog))
      const projects=Object.fromEntries(Object.entries(catalog).map(([name,[,source]])=>[name,source]))
      const result=compiler.ask({method:'compile',files:projects})
      if(!result.report?.ok)throw Error(JSON.stringify(result).slice(0,400))
      const symbols=[...result.definitions,...result.dataDefinitions].map(def=>{
        const [path,source]=catalog[def.project]
        const line=new TextDecoder().decode(new TextEncoder().encode(source).slice(0,def.span.start)).split('\n').length
        return {...def,path,line,params:def.inputs.map(([name,type])=>({name,type}))}
      })
      ctx.workspace={files,symbols,revision:result.revision}
      ctx.debug.sync(ctx.workspace)
      return result.report.passed
    }
    return [checked.report.passed,ctx.open(starter)]
  },{bytes:readFileSync(runtime).toString('base64'),policy:read('Debugger.cradle'),starter})
  assert.ok(passing[0]>=5)
  assert.ok(passing[1]>=6)
  assert.equal(await field('Debug target').inputValue(),'motion.main')
  await click('Start trace')
  assert.equal((await inspect()).total,10)
  assert.equal(await page.evaluate(()=>ctx.requests.at(-1).debug),true)
  assert.equal(await source(),'main')
  assert.equal(await content('.pd-result'),'3.84')
  assert.equal(await page.evaluate(()=>ctx.debug.runToCursor('lib/Steel.cradle',3)),false)
  assert.equal((await inspect()).index,0)
  assert.equal(await page.evaluate(()=>ctx.debug.runToCursor('lib/Steel.cradle',4)),true)
  assert.equal((await inspect()).symbol,'steel.transfer')
  assert.equal(await source(),'transfer')
  while((await inspect()).index>0)await click('Step back')
  await click('Step into')
  const impulse=await inspect()
  assert.equal(impulse.symbol,'motion.impulse')
  assert.equal(await source(),'impulse')
  await click('Watch speed')
  await enter('Watch expression','mass >= speed')
  assert.deepEqual(await page.locator('.pd-tools .pd-value').allTextContents(),['2','true'])
  await click('Step into')
  assert.equal((await inspect()).phase,'call')
  assert.equal(await source(),'steel.transfer(speed)')
  assert.deepEqual(await page.evaluate(()=>ctx.paused),(await inspect()).site)
  assert.deepEqual(await page.locator('.pd-tools .pd-value').allTextContents(),['2','true'])
  await click('Step into')
  assert.equal(await source(),'transfer')
  await enter('Watch expression','$parent.mass')
  assert.deepEqual(await page.locator('.pd-tools .pd-value').allTextContents(),['2','—','2'])
  await shot('debug')
  await click('Stack')
  assert.deepEqual(await page.locator('.pd-stack .pd-cut').allTextContents(),['steel.transfer','motion.impulse','motion.main'])
  await click('Step over')
  assert.equal((await inspect()).value,1.92)
  await click('Step out')
  assert.equal((await inspect()).phase,'bind')
  assert.equal((await inspect()).value,1.92)
  assert.match(await content('.pd-values'),/shared1.92/)
  await click('Step into')
  assert.equal((await inspect()).value,3.84)
  assert.match(await content('.pd-values'),/shared1.92/)
  await click('Step back')
  assert.equal((await inspect()).index,7)
  await click('Work')
  assert.equal(await content('.pd-cost:first-of-type .pd-value'),'10')
  await click('Inspect work in motion.impulse')
  assert.equal((await inspect()).index,1)
  assert.equal(await page.evaluate(()=>ctx.requests.length),1,'stepping must reuse a trace')
  await enter('Watch expression','window.alert(1)')
  assert.match(await content('.pd-message'),/Use a name/)
  await click('Dismiss message')

  // A line can stop on arguments at entry or on a computed return.
  const label='Motion.cradle:'+impulse.site.line
  await click('Add breakpoint at '+label)
  await enter('Condition for '+label,'speed > 1')
  await click('Start trace')
  assert.equal((await inspect()).index,1)
  await click('Continue to breakpoint')
  assert.equal((await inspect()).index,9)
  await click('Previous breakpoint')
  assert.equal((await inspect()).index,1)
  await click('Breaks')
  await enter('Condition for '+label,'result > 3')
  await click('Visit next hit at '+label)
  assert.equal((await inspect()).index,8)
  await field('Enable '+label).uncheck()
  await click('Start trace')
  assert.equal((await inspect()).index,0)
  await click('Breaks')
  await click('Remove '+label)
  assert.deepEqual(await page.evaluate(()=>ctx.markers),[])
  await click('Timeline')
  await click('Step into')
  await click('Override speed')
  await enter('Replacement for speed','4')
  assert.deepEqual(await page.evaluate(()=>ctx.requests.at(-1).replaceInput),[1,0,4])
  assert.equal(await content('.pd-result'),'3.84 → 7.68')
  await click('Clear override')
  await click('Step 7 · return steel.transfer')
  await click('Override result')
  await enter('Replacement for result','5')
  assert.equal(await content('.pd-result'),'3.84 → 10')
  assert.match(await content('.pd-values'),/computed1.92/)
  await shot('debug-override')
  await click('Clear override')
  assert.equal(await content('.pd-result'),'3.84')
  await click('Stop trace')
  assert.equal(await page.evaluate(()=>ctx.debug.active),false)
  assert.equal(await page.evaluate(()=>ctx.paused),null)
  await field('Debug target').selectOption('motion.impulse')
  await field('Input speed').fill('NaN')
  await field('Input mass').fill('4')
  await click('Run with inputs')
  assert.match(await content('.pd-message'),/finite number/)
  await field('Input speed').fill('2')
  await click('Run with inputs')
  assert.equal(await content('.pd-result'),'7.68')
  assert.equal(await source(),'impulse')

  // Two calls to the same function have distinct source ranges. Writes
  // occur after the nested call and before the next one sees its result.
  const calculations=[
    'const twice = (x: number): number => x * 2',
    'const main = (speed: number): number => {',
    '    let raw = speed + 1',
    '    let a = twice(raw)',
    '    let b = twice(a)',
    '    return a + b',
    '}',
    'export { main }'
  ].join('\n')
  await page.evaluate(code=>{
    ctx.open({math:['lib/Count.cradle',code]})
    ctx.markers=[['raw == 4',3],['a == 8',4],['',5]].map(([condition,line])=>({path:'lib/Count.cradle',condition,line}))
    return ctx.debug.start('math.main',[3])
  },calculations)
  assert.equal(await source(),'speed + 1')
  assert.equal((await inspect()).value,4)
  assert.doesNotMatch(await content('.pd-values'),/a8let/)
  await click('Continue to breakpoint')
  assert.equal(await source(),'twice(raw)')
  assert.equal((await inspect()).value,8)
  assert.equal((await inspect()).phase,'bind')
  await click('Continue to breakpoint')
  assert.equal(await source(),'twice(a)')
  assert.equal((await inspect()).phase,'call')
  assert.match(await content('.pd-values'),/a8let/)
  await click('Step into')
  assert.equal(await source(),'twice')
  await enter('Watch expression','$parent.a')
  assert.equal(await content('.pd-tools .pd-variable:last-child .pd-value'),'8')
  await click('Jump to final result')
  assert.equal((await inspect()).value,24)
  assert.match(await content('.pd-values'),/b16let/)

  const counter=[
    'const main = (): number => {',
    '    state tick = 0',
    '    repeat 600 while true {',
    '        next tick = tick + 1',
    '    }',
    '    return tick',
    '}',
    'export { main }'
  ].join('\n')
  await page.evaluate(code=>{
    ctx.open({loop:['Counter.cradle',code]})
    ctx.markers=[{path:'Counter.cradle',line:4,condition:'tick == 11'}]
    return ctx.debug.start('loop.main',[])
  },counter)
  assert.equal(await source(),'tick + 1')
  assert.equal((await inspect()).value,11)
  await click('Step back')
  assert.equal((await inspect()).value,10)
  await click('Continue to breakpoint')
  assert.equal((await inspect()).value,11)
  assert.match(await content('.pd-message'),/512 variable updates/)
  await click('Jump to final result')
  assert.equal((await inspect()).value,600)
  assert.doesNotMatch(await content('.pd-values'),/tick511/,'a capped trace cannot report an old value as final')

  // A condition on the assigned variable must inspect the new value once.
  // The next call's inputs still contain the old value, which is not a hit.
  const counted='const advance = (x: number): number => x + 1\n'+
    counter.replace('repeat 600','repeat 12').replace('tick + 1','advance(tick)')
  await page.evaluate(code=>{
    ctx.open({loop:['Counter.cradle',code]})
    ctx.markers=[{path:'Counter.cradle',line:5,condition:'tick == 11'}]
    return ctx.debug.start('loop.main',[])
  },counted)
  assert.equal(await source(),'advance(tick)')
  assert.equal((await inspect()).phase,'bind')
  assert.equal((await inspect()).value,11)
  await click('Breaks')
  assert.equal(await page.getByRole('button',{name:'Visit next hit at Counter.cradle:5'}).textContent(),'1 hit')
  assert.match(await content('.pd-values'),/tick11state/)
  await click('Continue to breakpoint')
  assert.equal((await inspect()).value,12)
  assert.equal((await inspect()).phase,'return')
  await page.evaluate(()=>ctx.markers=[])

  // The satellite before the program makes byte offsets diverge from UTF-16.
  const album=[
    '// 🛰 A non-ASCII source prefix',
    'record Track { title: text, score: number }',
    'const uplift = (a: Track): Track => Track { title: a.title, score: a.score + 2 }',
    'const loud = (songs: Track[]): Track[] => songs.filter(s => s.score > 0).map(s => uplift(s))',
    'export { loud }'
  ].join('\n')
  await page.evaluate(code=>ctx.open({album:['lib/Album.cradle',code]}),album)
  assert.equal(await inspect(),null)
  const rows=[{title:'One',score:0},{title:'Two',score:8}]
  assert.ok(await page.evaluate(rows=>ctx.debug.start('album.loud',[rows]),rows))
  assert.equal(await page.evaluate(()=>ctx.requests.at(-1).method),'dataTrace')
  await page.getByText('Inspect songs · 2 items',{exact:true}).click()
  await page.getByText('Inspect songs[1] · 2 fields',{exact:true}).click()
  await click('Watch songs[1].title')
  assert.equal(await content('.pd-tools .pd-variable:last-child .pd-value'),'"Two"')
  await field('Watch expression').fill('songs[0]')
  await click('Step into')
  assert.equal(await field('Watch expression').inputValue(),'songs[0]')
  await click('Rows')
  await click('Explain row 1')
  assert.equal(await page.evaluate(()=>ctx.requests.at(-1).method),'explainRow')
  assert.match(await content('.pd-json'),/"score":10/)
  await click('Reveal filter #2 → #1')
  assert.equal(await source(),'s.score > 0')
  await shot('debug-data')
  await click('Back to results')
  await click('Jump to final result')
  assert.deepEqual((await inspect()).value,[{title:'Two',score:10}])
  await click('Watch')
  await enter('Watch expression','songs[1].score')
  assert.equal(await content('.pd-tools .pd-variable:last-child .pd-value'),'8')
  await click('Inputs')
  await field('Input songs').fill('[]')
  await click('Step back')
  assert.equal(await field('Input songs').inputValue(),'[]')
  await click('Start trace')
  assert.match(await content('.pd-tools'),/result list is empty/)

  assert.equal(await page.evaluate(async()=>{
    ctx.delay=true
    const pending=ctx.debug.start('album.loud',[[]])
    ctx.debug.stop()
    ctx.release()
    return pending
  }),false,'an old reply cannot resume a stopped session')
  assert.equal(await inspect(),null)
  await page.evaluate(()=>ctx.debug.destroy())
  assert.equal(await page.locator('.pd').count(),0)
  assert.deepEqual(errors,[])
  console.log('IDE debugger passed in Chrome '+browser.version()+' · '+passing.join(' + ')+' CRADLE tests · exact calls and assignments, bounded loop state, stepping, conditions, replay, watches, row provenance and cancellation')
}finally{
  await browser.close()
}
