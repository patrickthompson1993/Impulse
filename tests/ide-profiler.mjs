// SPDX-License-Identifier: Apache-2.0
// Exercise the shipped offline IDE. When the native fixture is available,
// replay its actual JFR aggregate across the host boundary as well.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

const url=pathToFileURL(resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))).href
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
const errors=[]
async function page(fixture){
  const p=await browser.newPage({offline:true,viewport:{width:1420,height:900},reducedMotion:'reduce'})
  p.setDefaultTimeout(10000)
  p.on('pageerror',err=>errors.push(err.message))
  if(fixture)await p.addInitScript(({path,source,report})=>{
    const file={path,text:source,version:'1'}
    window.requests=[]
    window.cradleIDE={capabilities:report?['jvm']:[],request:async(op,args={})=>{
      if(op==='workspace')return {root:'/fixture',name:'Profile',files:[{path,size:source.length}]}
      if(op==='read')return file
      if(op==='readBatch')return {files:[file]}
      if(op==='export'){window.saved=args.base64;return true}
      if(op==='jvmTools')return {java:'JDK21',javac:'ready'}
      if(op==='jvmStart'&&report){
        window.requests.push(args)
        const send=detail=>window.dispatchEvent(new CustomEvent('impulse-jvm',{detail:{...detail,id:args.id}}))
        setTimeout(()=>{
          if(args.profileSeconds){send({event:'ready'});send({event:'profile',report})}
          send({event:'end',code:0})
        },40)
        return true
      }
      return null
    }}
  },fixture)
  await p.goto(url)
  await p.waitForFunction(()=>window.cradleWorkbench?.ready)
  const el=s=>p.locator(s).first()
  const dialog=el('#dialog[open]')
  const btn=name=>dialog.getByRole('button',{name,exact:true}).first()
  const field=name=>dialog.getByLabel(name,{exact:true}).first()
  const profile=()=>p.evaluate(()=>window.cradleWorkbench.dispatch('profiler'))
  const read=()=>dialog.innerText()
  const editor=el('.pane.focused .ink')
  const selection=()=>editor.evaluate(x=>x.value.substring(x.selectionStart,x.selectionEnd))
  const record=async()=>{
    await btn('Record').click()
    await el('.prReport').waitFor()
  }
  const exportJSON=async()=>{
    if(fixture){
      await p.evaluate(()=>window.saved=null)
      await btn('Export recording as JSON').click()
      await p.waitForFunction(()=>window.saved)
      return JSON.parse(Buffer.from(await p.evaluate(()=>window.saved),'base64').toString('utf8'))
    }
    const download=p.waitForEvent('download')
    await btn('Export recording as JSON').click()
    return JSON.parse(await readFile(await (await download).path(),'utf8'))
  }
  const importJSON=async data=>{
    const chooser=p.waitForEvent('filechooser')
    await btn('Open JSON').click()
    const buffer=Buffer.from(typeof data==='string'?data:JSON.stringify(data))
    await (await chooser).setFiles({name:'recording.json',mimeType:'application/json',buffer})
  }
  return {p,el,dialog,btn,field,profile,read,record,editor,selection,exportJSON,importJSON}
}

async function numeric(){
  const {p,el,dialog,btn,field,profile,read,record,editor,selection,exportJSON,importJSON}=await page()
  await profile()
  await field('Profile target').selectOption('motion.impulse')
  await el('.prArguments input').fill('NaN')
  await btn('Record').click()
  assert.match(await el('.prError').textContent(),/valid JSON for speed/)
  await field('Profile target').selectOption('motion.main')
  // Cancel synchronously while the isolated compiler is starting.
  await btn('Record').evaluate(button=>{
    button.click()
    document.querySelector('.prSetupDialog .modalFoot button').click()
  })
  await dialog.waitFor({state:'hidden'})
  await profile()
  await field('Profile target').selectOption('motion.main')
  await record()
  assert.match(await read(),/Profiler.*WebAssembly/)
  assert.equal(await p.locator('.prItem').count(),4)
  assert.equal(await field('Compare recording').isDisabled(),true)
  assert.match(await el('.prIdentity').textContent(),/motion\.impulse/)
  const raw=await exportJSON()
  assert.equal(raw.format,'impulse.cradle.1')
  assert.equal(raw.entry,'motion.main')
  assert.equal(raw.route,'wasm')
  assert.ok(raw.iterations>0&&raw.series.length>0&&raw.series.every(ms=>ms>0))
  assert.ok(raw.moduleBytes>0&&raw.memoryAfter>0)
  const calls=raw.work.find(row=>row.symbol==='steel.transfer')
  assert.deepEqual(calls.path,['motion.main','motion.impulse','steel.transfer'])
  assert.ok(calls.operations>0)
  assert.equal('args' in raw,false)
  assert.equal('value' in calls,false)
  await el('.prLink').click()
  assert.match(await el('.prIdentity').textContent(),/motion\.main/)
  await el('[data-order="total"]').click()
  assert.match(await el('.prItem').textContent(),/motion\.main/)
  await field('Filter hotspots').fill('unavailable')
  await btn('Clear filters').click()
  await field('Filter hotspots').fill('steel.transfer')
  await p.waitForFunction(()=>document.querySelectorAll('.prItem').length===1)
  assert.match(await el('.prIdentity').textContent(),/steel\.transfer/)
  await btn('Calls').click()
  assert.equal(await field('Filter hotspots').inputValue(),'')
  await btn('Flame graph').click()
  assert.equal(await p.locator('.prFrame').count(),4)
  await p.locator('.prFrame').nth(1).click()
  assert.equal(await p.locator('.prCrumb').count(),2)
  assert.equal(await p.locator('.prFrame').count(),3)
  await btn('All stacks').click()
  await field('Stack direction').selectOption('reverse')
  assert.equal(await p.locator('.prCrumb').count(),0)
  assert.ok(await p.locator('.prFrame').count()>4)
  await btn('Call tree').click()
  await field('Stack direction').selectOption('forward')
  await btn('Collapse all').click()
  assert.equal(await p.locator('.prTreeItem').count(),1)
  await el('.prTreeItem').press('ArrowRight')
  assert.equal(await el('.prTreeItem').getAttribute('aria-expanded'),'true')
  await el('.prTreeItem').press('ArrowDown')
  assert.match(await el('.prIdentity').innerText(),/motion\.impulse/)
  await p.keyboard.press('ArrowLeft')
  assert.match(await el('.prIdentity').innerText(),/motion\.main/)
  await btn('Expand hottest path').click()
  assert.ok(await p.locator('.prTreeItem').count()>=3)
  assert.equal(await p.locator('.prTreeItem[aria-selected=true]').count(),1)
  await btn('Hotspots').click()
  await btn('Operations').click()
  const bars=el('.prBars')
  await bars.press('Home')
  assert.equal(await bars.getAttribute('aria-valuenow'),'1')
  await bars.press('Shift+ArrowRight')
  assert.equal(await bars.getAttribute('aria-valuetext'),'Batch 1 to Batch 2')
  await bars.press('Enter')
  assert.equal(await bars.getAttribute('aria-valuenow'),String(raw.series.length))
  const {x,y,width}=await bars.boundingBox()
  await p.mouse.move(x+.2*width,y+3)
  await p.mouse.down()
  await p.mouse.move(x+.7*width,y+3,{steps:6})
  await p.mouse.up()
  assert.ok(Number(await bars.getAttribute('aria-valuenow'))<raw.series.length)
  await btn('Reset filters').click()
  await btn('New recording').click()
  await record()
  await field('Compare recording').selectOption('1')
  assert.equal(await p.locator('.prGhost i').count(),raw.series.length)
  assert.ok(await p.locator('.prDelta').count()>=3)
  await el('[data-order="change"]').click()
  assert.match(await read(),/percentage points/)
  await btn('New recording').click()
  await field('Execution engine').selectOption('worker')
  await record()
  assert.match(await read(),/Compiler worker/)
  assert.equal(await field('Compare recording').isDisabled(),true)
  assert.equal((await exportJSON()).route,'worker')
  await importJSON('{"format":')
  await dialog.getByRole('alert').filter({hasText:/not valid JSON/}).waitFor()
  await importJSON(' '.repeat(4*1024*1024+1))
  await dialog.getByRole('alert').filter({hasText:/4 MiB/}).waitFor()
  await importJSON({...raw,work:[{...calls,path:[null]}]})
  await dialog.getByRole('alert').filter({hasText:/supported Impulse recording/}).waitFor()
  assert.equal(await field('Recording').inputValue(),'3')
  await importJSON({...raw,env:'private',work:raw.work.map(row=>({...row,args:[123]}))})
  await el('.prNotices').filter({hasText:/Opened from file/}).waitFor()
  assert.deepEqual(await exportJSON(),raw)
  await btn('Remove recording').click()
  await field('Recording').selectOption('2')
  await field('Filter hotspots').fill('steel.transfer')
  await p.waitForFunction(()=>document.querySelectorAll('.prItem').length===1)
  await btn('Go to source').click()
  assert.match(await selection(),/const transfer/)
  await editor.fill((await editor.inputValue())+'\n// revision\n')
  await profile()
  await el('.prNotices').filter({hasText:/Source changed/}).waitFor()
  assert.equal(await btn('Go to source').count(),0)
  await p.close()
  console.log('✓ Real Cradle WASM and compiler timings, trace, drill-down, comparison, cancellation, range and source navigation')
}

async function data(){
  const source='// UTF-8 · ⚡️\nconst greet = (name: text) -> text -> name + name\nexport { greet }\n'
  const {p,btn,el,field,profile,read,record,exportJSON,selection}=await page({path:'Main.cradle',source})
  await profile()
  await el('.prArguments input').fill('profile-argument-must-stay-private')
  await field('Execution engine').selectOption('wasm')
  await btn('Record').click()
  await btn('Change settings').waitFor()
  assert.match(await read(),/exported numeric function/)
  await btn('Change settings').click()
  await field('Execution engine').selectOption('auto')
  await el('.prArguments input').fill('profile-argument-must-stay-private')
  await record()
  const raw=await exportJSON()
  assert.equal(raw.data,true)
  assert.equal(raw.route,'worker')
  assert.equal(raw.work.length,3)
  assert.doesNotMatch(JSON.stringify(raw),/must-stay-private|name \+ name/)
  assert.equal(await btn('Flame graph').count(),0)
  assert.match(await el('.prIdentity').textContent(),/line 2/)
  await btn('Go to source').click()
  assert.match(await selection(),/^name( \+ name)?$/)
  await p.close()
  console.log('✓ Text expression sites, UTF-8 source mapping and value-free export')
}

async function sharedState(){
  const source='const score = latch(0)\nlet award = (n: number) -> number -> score.reset(n)\nexport { award }\n'
  const {p,profile,btn,read,field}=await page({path:'Main.cradle',source})
  await profile()
  await field('Profile target').selectOption('award')
  await btn('Record').click()
  await btn('Change settings').waitFor()
  assert.match(await read(),/Choose a pure function/)
  await p.close()
  console.log('✓ Refused to repeat a Latch mutation')
}

async function longInput(){
  const source='const energy = (items: number[]) -> number -> items.map(x -> x * 2).sum()\nexport { energy }\n'
  const {p,profile,btn,el,field,dialog,read,record,exportJSON}=await page({path:'Main.cradle',source})
  const values=JSON.stringify(Array.from({length:20000},(_,i)=>200_000_001+i))
  await profile()
  await field('Profile target').selectOption('energy')
  await el('.prArguments input').fill(values)
  await btn('Record').click()
  // Exercise the visible control with a nontrivial invocation in flight.
  await btn('Cancel recording').click()
  await dialog.waitFor({state:'hidden'})
  await profile()
  await field('Profile target').selectOption('energy')
  await el('.prArguments input').fill(values)
  await record()
  assert.match(await read(),/Trace truncated/)
  const raw=await exportJSON()
  assert.equal(raw.truncated,true)
  assert.equal(raw.route,'worker')
  assert.ok(raw.work.some(item=>item.count>1))
  assert.doesNotMatch(JSON.stringify(raw),/200000001|200020000/)
  assert.equal(await field('Recording').inputValue(),'1')
  await p.close()
  console.log('✓ Large list cancellation, truncated trace and bounded, value-free report')
}

async function jvm(jsonPath){
  const fixture=await readFile(new URL('../native/ide/tests/ProfilerFixtures.swift',import.meta.url),'utf8')
  const source=fixture.match(/let source = """\n([\s\S]*?)\n    """/)[1].replace(/^    /gm,'')
  const path='pulses/Compute.java'
  const offline=await page({path,source})
  await offline.profile()
  assert.ok(await offline.btn('Start JFR').isDisabled())
  assert.match(await offline.read(),/requires Impulse for Mac/)
  await offline.importJSON({format:'impulse.jfr.1',entry:'main',bins:[[123]]})
  await offline.dialog.getByRole('alert').filter({hasText:/supported Impulse recording/}).waitFor()
  if(!jsonPath){
    await offline.p.close()
    console.log('✓ Offline JFR capability gate and malformed import. Set IMPULSE_PROFILE_JSON to replay a real recording.')
    return
  }
  const report=JSON.parse(await readFile(jsonPath,'utf8'))
  assert.ok(report.samples>0&&report.allocationEvents>0)
  await offline.importJSON(report)
  await offline.el('.prReport').waitFor()
  assert.deepEqual(await offline.exportJSON(),report)
  if(report.waits?.length){
    await offline.btn('Threads & locks').click()
    await offline.p.setViewportSize({width:390,height:760})
    assert.ok(await offline.el('.prContent').evaluate(node=>node.scrollWidth<=node.clientWidth+2))
    await offline.field('Wait category').selectOption('3')
    assert.ok(await offline.p.locator('.prThreadEvent').count()>0)
    await offline.el('.prWaitEvent').click()
    assert.match(await offline.el('.prWaitStack').innerText(),/exerciseThreads/)
  }
  await offline.p.close()
  const {p,el,btn,field,profile,read,exportJSON,importJSON,selection}=await page({path,source,report})
  await profile()
  await field('Recording limit').selectOption('3')
  await btn('Start JFR').click()
  await el('.prReport').waitFor()
  const request=await p.evaluate(()=>window.requests.find(req=>req.profileSeconds))
  assert.equal(request.entry,'pulses.Compute')
  assert.equal(request.profileSeconds,3)
  assert.match(await read(),/JDK Flight Recorder/)
  assert.deepEqual(await exportJSON(),report)
  await field('Project only').check()
  await field('Filter hotspots').fill('calculate')
  await el('.prIdentity').filter({hasText:/Compute\.calculate/}).waitFor()
  const tid=report.points.find(point=>point[1]===0)[2]
  await field('Sample thread').selectOption(String(tid))
  await btn('Reset filters').click()
  await btn('Native stacks').click()
  if(!report.nativeSamples)assert.match(await read(),/No native method stack/)
  await btn('Allocation sites').click()
  assert.match(await read(),/sample weights estimate allocated bytes/)
  await btn('Object types').click()
  assert.match(await read(),/byte\[\]/)
  await btn('Flame graph').click()
  assert.ok(await p.locator('.prFrame').count()>0)
  await field('Stack direction').selectOption('reverse')
  await el('.prFrame').click()
  assert.ok(await p.locator('.prCrumb').count()>0)
  await btn('Memory & GC').click()
  assert.ok(await p.locator('.prMemoryTable tbody tr').count()>=report.bins.length)
  assert.match(await read(),/longest pause/)
  for(const key of ['cpu','before','after','pause','longest','resident']){
    await field('Memory and CPU chart').selectOption(key)
    const selected=await field('Memory and CPU chart').evaluate(x=>x.selectedOptions[0].text)
    assert.equal(await el('.prChartLabel').innerText(),selected)
  }
  await el('.prBars').press('Home')
  assert.equal(await el('.prBars').getAttribute('aria-valuetext'),'0 ms to 250 ms')
  assert.equal(await p.locator('.prMemoryTable tbody tr').count(),1)
  await btn('Reset filters').click()
  const contention=report.waits?.find(w=>w[2]===0&&report.stacks[w[5]].some(i=>report.frames[i][1]==='acquireGate'))
  const inspectWait=async()=>{
    await btn('Threads & locks').click()
    await field('Order threads by').selectOption('entry')
    await field('Wait category').selectOption('0')
    await el('.prThread[data-thread="'+contention[3]+'"]').click()
    await el('.prWaitEvent').click()
    assert.match(await el('.prIdentity').innerText(),/Previous owner Thread/)
    assert.match(await el('.prWaitStack').innerText(),/acquireGate/)
  }
  if(report.waits?.length){
    assert.ok(contention)
    await inspectWait()
    await btn('Focus interval').click()
    assert.equal(await field('Sample thread').inputValue(),String(contention[3]))
    assert.match(await el('.prIdentity').innerText(),/acquireGate/)
    await btn('Reset filters').click()
    await btn('Threads').click()
    await field('Wait category').selectOption('1')
    const timeout=report.waits.find(w=>w[2]===1&&w[7]===1)
    await el('.prThread[data-thread="'+timeout[3]+'"]').click()
    assert.match(await el('.prWaitEvents').innerText(),/Timed out/)
    await btn('Filter to thread').click()
    assert.equal(await field('Sample thread').inputValue(),String(timeout[3]))
    await btn('Show all threads').click()
    assert.equal(await field('Sample thread').inputValue(),'all')
    await field('Wait category').selectOption('2')
    await btn('Flame graph').click()
    assert.ok(await p.locator('.prFrame').count()>0)
    await btn('Call tree').click()
    assert.ok(await p.locator('.prTreeItem').count()>1)
    await field('Stack direction').selectOption('reverse')
    assert.match(await el('.prTreeCols').innerText(),/Leaf → caller/)
    await btn('Reset filters').click()
    await importJSON({...report,waits:[[-1,1,1,1,-1,0,1,0]]})
    await el('.prNotices [role="alert"]').waitFor()
  }
  await importJSON({...report,points:[[0,0,1,report.stacks.length,-1,1,0]]})
  await el('.prNotices [role="alert"]').waitFor()
  await btn('Java stacks').click()
  await field('Filter hotspots').fill('calculate')
  await el('.prIdentity').filter({hasText:/Compute\.calculate/}).waitFor()
  await btn('Go to source').click()
  assert.match(await selection(),/for \(int i = 1|value = result|result = value|void calculate/)
  if(contention){
    await profile()
    await inspectWait()
    await btn('Go to source').click()
    assert.match(await selection(),/synchronized \(gate\)/)
  }
  await p.close()
  console.log('✓ Native JFR replay, thread filtering, allocation types, memory and GC, source jump and JSON round trip')
}

try{
  await numeric()
  await data()
  await longInput()
  await sharedState()
  await jvm(process.env.IMPULSE_PROFILE_JSON)
  assert.deepEqual(errors,[])
}finally{
  await browser.close()
}
