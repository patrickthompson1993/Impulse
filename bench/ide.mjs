// End-to-end offline bundle benchmark, including trusted input, rendering
// and automatic compiler feedback. Use a separate profile for each visit.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'
import os from 'node:os'
import {chromium} from 'playwright'
const {values:opts}=parseArgs({options:{
  file:{type:'string',default:'dist/IDE.html'},output:{type:'string'},
  visits:{type:'string',default:'16'},reps:{type:'string',default:'24'},
  warmups:{type:'string',default:'3'},large:{type:'string',default:'512'}
}})
const file=resolve(opts.file),url=pathToFileURL(file).href
const visits=+opts.visits,count=+opts.reps,warmups=+opts.warmups,n=+opts.large
for(const k of [visits,count,n,warmups+1])assert.ok(Number.isSafeInteger(k)&&k>=1&&k<=1500)
const round=x=>+x.toFixed(3)
const summary=values=>{
  const sorted=[...values].sort((a,b)=>a-b)
  const at=q=>round(sorted[Math.max(0,Math.ceil(q*sorted.length)-1)])
  return {n:sorted.length,median:at(.5),p95:at(.95),max:at(1)}
}
const group=trials=>Object.fromEntries(Object.keys(trials[0]).map(key=>[key,summary(trials.map(t=>t[key]))]))
const channel=process.env.CRADLE_CHROME||'chrome'
const browser=await chromium.launch({channel,args:['--mute-audio']})
const errors=[]
const data={
  time:new Date().toISOString(),
  host:{system:os.platform(),arch:os.arch(),release:os.release(),cpu:os.cpus()[0].model,chrome:browser.version()},
  input:{visits,count,warmups,n,bytes:readFileSync(file).length,sha256:createHash('sha256').update(readFileSync(file)).digest('hex')},
  method:'Headless Chrome, offline file URL, fresh isolated profiles in one process, system caches untouched. Visits include the initial startup, incremental compiler setup, first test run and example evaluation. Values in ms. Use nearest rank p50/p95.',
  edits:'One trusted digit replacement at a time, waiting for the preceding change to pass all tests. Input callback to next animation callback estimates responsiveness, not physical display latency. Checked includes automatic debounce, worker compile, tests, and DOM update. Compiler time includes worker communication and indexing but excludes DOM updates and debounce. Completion measured separately by explicit request in a valid expression.',
  start:[],workloads:[]
}
const readyPage=async(hash='')=>{
  const page=await browser.newPage({viewport:{width:1440,height:900},offline:true})
  page.setDefaultTimeout(15000)
  page.on('pageerror',e=>errors.push(e.message))
  page.on('console',c=>{if(c.type()==='error')errors.push(c.text().slice(0,120))})
  await page.goto(url+hash)
  await page.waitForFunction(()=>window.cradleWorkbench?.ready)
  const started=await page.evaluate(()=>({
    navReady:performance.getEntriesByName('impulse.ready')[0].startTime,
    appReady:cradleWorkbench.metrics().startup,
    check:cradleWorkbench.metrics().checks[0]
  }))
  if(!hash)data.start.push(started)
  return page
}
// 20 lines per function. The editor must cope with the full document even
// though the edit only affects one independent definition and its test.
const large=size=>Array.from({length:size},(_,i)=>[
  '// Monitor '+i+' · fast path',
  '// Keep a bounded signal for this channel.',
  'const channel'+i+' = (value: number) -> number -> {',
  '    let offset = 2',
  '    let base = value + offset',
  '    let limited = min(10, base)',
  '    let bounded = max(0, limited)',
  '    return bounded',
  '}','',
  '// A positive input should pass through.',
  'test "channel '+i+' admits small signals" {',
  '    channel'+i+'(1) > 1',
  '}','',
  '// Large inputs saturate.',
  'test "channel '+i+' clamps the result" {',
  '    channel'+i+'(50) == 10',
  '}',''
].join('\n')).join('\n')+'\nconst main = () -> number -> channel0(1)\n'

async function sample(p,name,tests,position,trigger){
  const input=p.locator('.ink').first()
  const status=p.locator('.testStatus').first()
  const length=await input.evaluate(d=>({lines:d.value.split('\n').length,bytes:new TextEncoder().encode(d.value).length}))
  const samples=[],complete=[]
  await p.evaluate(()=>{
    window.sample=null
    document.addEventListener('input',e=>{
      if(!e.isTrusted||!e.target.matches('.ink'))return
      const row=window.sample={at:performance.now()}
      requestAnimationFrame(()=>{row.frame=performance.now()-row.at})
    },true)
  })
  for(let i=0;i<count+warmups;i++){
    await input.evaluate((d,start)=>{d.focus();d.setSelectionRange(start,start+1);window.sample=null},position)
    await p.keyboard.press(i%2?'7':'4')
    await p.waitForFunction(()=>window.sample?.frame>=0&&performance.getEntriesByName('impulse.checked').at(-1)?.startTime>window.sample.at)
    const timings=await p.evaluate(()=>{
      const m=cradleWorkbench.metrics()
      return {frame:window.sample.frame,compiler:m.checks.at(-1),checked:performance.getEntriesByName('impulse.checked').at(-1).startTime-window.sample.at}
    })
    const result=await status.innerText()
    assert.ok(result.includes(tests+'/'+tests),name+' received '+result)
    assert.equal((await input.inputValue())[position],i%2?'7':'4')
    if(i>=warmups)samples.push(timings)
  }
  for(let i=0;i<count+warmups;i++){
    const latency=await input.evaluate(async(d,trigger)=>{
      const at=d.value.lastIndexOf(trigger)
      if(at===-1)throw Error(trigger+' missing')
      d.focus()
      d.setSelectionRange(at+3,at+3)
      const t=performance.now()
      await cradleWorkbench.dispatch('complete')
      const latency=performance.now()-t
      const popup=document.querySelector('#suggest')
      if(popup.hidden||!popup.innerText.includes(trigger.split('(')[0]))throw Error('Missing completion '+trigger)
      return latency
    },trigger)
    await p.keyboard.press('Escape')
    if(i>=warmups)complete.push(latency)
  }
  const stats={...group(samples),completion:summary(complete)}
  data.workloads.push({name,...length,tests,stats,samples,complete})
  console.log(name,length,stats)
}
// Keep UI traces out of the baseline typing sample. Measure at the DOM
// commit in the app itself so automation polling does not inflate the times.
async function interactive(p){
  const watch=page=>page.evaluate(()=>{
    for(const kind of ['input','click'])document.addEventListener(kind,e=>{
      if(e.isTrusted&&e.target.matches(kind==='input'?'.ink':'.pvCanvas'))window.started=performance.now()
    },true)
  })
  const elapsed=async(page,mark)=>{
    await page.waitForFunction(m=>performance.getEntriesByName(m).at(-1)?.startTime>window.started,mark)
    return page.evaluate(m=>performance.getEntriesByName(m).at(-1).startTime-window.started,mark)
  }
  const type=async(page,before,digit)=>{
    await page.locator('.ink').first().evaluate((el,before)=>{
      const i=el.value.indexOf(before)
      if(i<0)throw Error('Expected '+before)
      el.focus()
      el.setSelectionRange(i+before.length-1,i+before.length)
      window.started=undefined
    },before)
    await page.keyboard.press(digit)
  }
  await p.locator('.valuesBtn').click()
  await p.locator('#dialog .visitChoice').first().click()
  await p.locator('.liveSample').filter({hasText:'shared = 1.92'}).first().waitFor()
  await watch(p)
  const values=[],preview=[],gesture=[]
  for(let i=0;i<count+warmups;i++){
    await type(p,i%2?'impulse(3':'impulse(2',i%2?'2':'3')
    const t=await elapsed(p,'impulse.values')
    const samples=(await p.locator('.liveSample').allTextContents()).join('\n')
    assert.ok(samples.includes(i%2?'shared = 1.92':'shared = 2.88'),samples)
    assert.ok(samples.includes(i%2?'→ 3.84':'→ 5.76'),samples)
    if(i>=warmups)values.push(t)
  }
  await p.evaluate(()=>cradleWorkbench.dispatch('save'))
  await p.close()
  const live=await readyPage('#live-ui')
  await live.locator('.liveUi[data-status="ready"]').waitFor()
  const button=name=>live.locator('.liveUi').getByRole('button',{name,exact:true}).last()
  await watch(live)
  for(let i=0;i<count+warmups;i++){
    await type(live,i%2?'level: 69':'level: 68',i%2?'8':'9')
    const t=await elapsed(live,'impulse.preview')
    assert.equal(await live.locator('.pvCell').filter({hasText:'level'}).locator('code').textContent(),i%2?'68':'69')
    if(i>=warmups)preview.push(t)
  }
  for(let i=0;i<count+warmups;i++){
    await live.evaluate(()=>{window.started=undefined})
    await button(i%2?'Pause':'Play').click()
    const t=await elapsed(live,'impulse.gesture')
    assert.ok(await button(i%2?'Play':'Pause').isVisible())
    if(i>=warmups)gesture.push(t)
  }
  const stats={values:summary(values),preview:summary(preview),gesture:summary(gesture)}
  data.live={method:'Trusted input to committed inline values in Motion, input editing the initial volume to a refreshed Deck screen, and Play/Pause click to updated state and control DOM. No display timing. Each result is checked.',stats,values,preview,gesture}
  console.log('Interactive',stats)
  await live.evaluate(()=>cradleWorkbench.dispatch('save'))
  await live.close()
}
try{
  for(let i=1;i<visits;i++)await (await readyPage()).close()
  const p=await readyPage()
  data.startup=group(data.start)
  console.log('Startup',data.startup)
  const ink=p.locator('.ink').first()
  await sample(p,'Pendulum',6,(await ink.inputValue()).indexOf('9.81')+3,'impulse(')
  await p.evaluate(()=>cradleWorkbench.dispatch('save'))
  await p.evaluate(()=>{cradleWorkbench.dispatch('newProject')})
  await p.locator('#dialog .primary').click()
  const fresh=p.getByLabel('Edit Main.cradle',{exact:true})
  await fresh.waitFor()
  const text=large(n)
  const bulk=performance.now()
  await fresh.fill(text)
  const filled=performance.now()
  assert.equal(await fresh.inputValue(),text)
  await p.evaluate(async()=>{await cradleWorkbench.dispatch('test')})
  data.bulk={fill:round(filled-bulk),fillToTestPanel:round(performance.now()-bulk),description:'One unprimed large fill and explicit Test action with driver overhead, outside typing measurements.'}
  const textOfDock=await p.locator('#dockBody').innerText()
  assert.ok(textOfDock.includes(2*n+' of '+2*n+' passed'),textOfDock.slice(0,300))
  if(n>=100){
    for(const [selector,total] of [['.outlineScroll',n+1],['#dockBody .testChoices',n*2]]){
      const range=p.locator(selector)
      assert.ok(await range.locator('[data-rank]').count()<total)
      await range.locator('[data-rank="0"]').focus()
      await p.keyboard.press('End')
      await range.locator('[data-rank="'+(total-1)+'"]').waitFor()
      const offset=await range.evaluate(d=>d.scrollTop)
      assert.ok(offset>0,selector+' should scroll')
    }
  }
  await p.evaluate(()=>cradleWorkbench.dispatch('output'))
  await sample(p,'Channels',n*2,text.indexOf('offset = 2')+9,'channel0(')
  await p.evaluate(()=>cradleWorkbench.dispatch('save'))
  await p.close()
  await interactive(await readyPage('#motion'))
  assert.deepEqual(errors,[])
  if(opts.output)writeFileSync(opts.output,JSON.stringify(data,null,2)+'\n')
}catch(e){console.error(e.message.slice(0,410));process.exitCode=1}finally{
  await Promise.all(browser.contexts().map(context=>context.close()))
  await browser.close()
}
