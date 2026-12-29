// These checks use the shipping editor and wasm worker, under file:// with
// networking disabled. No internal trace or mock result is supplied.
import assert from 'node:assert/strict'
import {dirname, join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

const file=resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',args:['--mute-audio']})
const p=await browser.newPage({offline:true,reducedMotion:'reduce',viewport:{width:1520,height:940}})
p.setDefaultTimeout(6000)
const faults=[]
p.on('pageerror',err=>faults.push(err.stack))
p.on('request',req=>{if(/^https?:/.test(req.url()))faults.push(req.url())})
p.on('console',e=>{if(e.type()==='error')faults.push(e.text())})
const $=q=>p.locator(q)
const click=name=>p.getByRole('button',{name,exact:true}).first().click()
const act=id=>p.evaluate(k=>cradleWorkbench.dispatch(k),id)
const ink=$('.ink').first()
const text=()=>ink.inputValue()
const sourceHas=(part)=>p.waitForFunction(part=>document.querySelector('.ink').value.includes(part),part)
const goto=async name=>{
  await act('switch')
  await $('.projectChooser .choice').filter({hasText:name}).last().click()
}
const live=async name=>{
  await act('liveValues')
  await $('#dialog[open] .visitChoice').filter({hasText:name}).first().click()
}
const sample=async label=>p.waitForFunction(label=>[...document.querySelectorAll('.liveSample')].some(n=>n.textContent.includes(label)),label)
const samples=()=>$('.liveSample').allTextContents()
const edit=async (from,to)=>{
  await ink.evaluate((t,f)=>{
    const i=t.value.indexOf(f)
    if(i<0)throw Error('Missing expected source fragment '+f)
    t.focus()
    t.setSelectionRange(i,i+f.length)
  },from)
  await p.keyboard.insertText(to)
}
const atLine=async (part,value)=>assert.ok(await $('.sourceLine').filter({hasText:part}).locator('.liveSample').filter({hasText:value}).count(),part+' lacks '+value)
let stage=''
try{
  await p.goto(pathToFileURL(file).href)
  await p.waitForFunction(()=>window.cradleWorkbench?.ready===true)
  const original=await text()
  stage='select the numerical run'
  await $('.valuesBtn').click()
  await $('#dialog .visitChoice').first().click()
  await sample('shared = 1.92')
  await atLine('const impulse','mass = 2')
  await atLine('return if mass','3.84')
  assert.equal(await text(),original)
  assert.match(await $('.traceValue').textContent(),/Live run.*3\.84/)
  stage='live changes, isolated values, stale data'
  await edit('impulse(2, 2)','impulse(3, 2)')
  await sample('shared = 2.88  was 1.92')
  await atLine('const main','→ 5.76  was 3.84')
  assert.match(await $('.traceValue').textContent(),/5\.76/)
  await edit('impulse(3, 2)','impulse(3, )')
  await $('.liveStrip.invalid').waitFor()
  assert.deepEqual(await samples(),[])
  assert.doesNotMatch(await $('.traceValue').allTextContents().then(a=>a.join('')),/5\.76/)
  await act('undo')
  await sample('shared = 2.88')
  await act('undo')
  await sample('shared = 1.92')
  assert.equal(await text(),original)
  stage='byte offsets through non-ASCII comments'
  await edit('// Equal masses','// 🪀 × Equal masses')
  await sample('shared = 1.92')
  await atLine('let shared','1.92')
  await act('undo')
  await sample('shared = 1.92')
  stage='opposite visits across a service and a library'
  await live('opposite pushes')
  await sample('speed = -2')
  await click('Next visit')
  await sample('speed = 2')
  assert.equal(await $('.visitCount').textContent(),'2 / 2')
  await $('.tab').filter({hasText:'Steel.cradle'}).first().click()
  await sample('→ 0.96')
  await atLine('const transfer','speed = 2')
  await click('Previous visit')
  await atLine('const transfer','speed = -2')
  await click('Inspect live values')
  await $('#dialog .visitRow').filter({hasText:'shared = 1.92'}).click()
  await sourceHas('let shared =')
  await sample('speed = -2')
  stage='a failing test stays inspectable and recovers'
  await live('momentum crosses')
  await sample('→ 3.84')
  await edit('== 3.84','== 6')
  await $('.liveStrip.invalid').waitFor()
  assert.equal(await $('.valueState').first().textContent(),'Failed')
  await sample('→ 3.84')
  await act('undo')
  await p.waitForFunction(()=>document.querySelector('.valueState').textContent==='Passed')
  await click('Hide live values')
  assert.equal(await $('.liveStrip:visible').count(),0)
  assert.equal(await text(),original)
  assert.deepEqual(await samples(),[])
  stage='typed lists and tests'
  await goto('Discovery')
  await sourceHas('record Pick')
  await act('configure')
  await $('#dialog select[aria-label="Run target"]').selectOption({label:'find'})
  await $('#dialog .primary').last().click()
  await $('.recordTable').first().waitFor()
  await $('.runFoot').getByText('Live values').first().click()
  // The editor intentionally virtualizes source lines. Jump to the definition.
  await click('Inspect live values')
  await $('#dialog .visitRow').filter({hasText:'query = ""'}).click()
  await sample('→ 6 items')
  assert.doesNotMatch(await $('#right').innerText(),/\[object Object\]|undefined source/)
  await live('an empty result')
  await p.waitForFunction(()=>document.querySelector('.valueState').textContent==='Passed')
  assert.ok((await samples()).some(v=>v.includes('0 items')))
  stage='project boundaries and state isolation'
  await goto('Latch')
  await sourceHas('const score = latch')
  assert.equal(await $('.liveStrip:visible').count(),0)
  await live('a single writer')
  await sample('→ 2')
  await click('Replay for live values')
  await sample('→ 2')
  await click('Next visit')
  await sample('→ 5')
  await click('Hide live values')
  await act('configure')
  await $('#dialog select[aria-label="Run target"]').selectOption({label:'total'})
  await $('#dialog .primary').last().click()
  await $('.runResult').first().waitFor()
  assert.equal(await $('.runResult').first().textContent(),'0')
  assert.equal(faults.length,0,faults.join('\n'))
  console.log('Impulse · live values passed · run, test, changes, errors, Unicode, visits, modules, records and isolated Latches')
}catch(err){
  console.error(stage,await $('.liveStrip').allTextContents(),(await samples()).slice(0,10),faults.slice(0,2))
  throw err
}finally{await browser.close()}
