// End-to-end regression suite for the shipping offline bundle. No private
// editor APIs. All changes are confined to a disposable browser profile.
import assert from 'node:assert/strict'
import {dirname,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

const file=resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',args:['--mute-audio']})
const p=await browser.newPage({offline:true,reducedMotion:'reduce',viewport:{width:1520,height:940}})
const errors=[],external=[]
p.on('pageerror',e=>errors.push(e.stack))
p.on('console',m=>{if(m.type()==='error')errors.push(m.text().slice(0,250))})
p.on('request',r=>{if(/^https?:/.test(r.url()))external.push(r.url())})
p.setDefaultTimeout(4500)
const $=q=>p.locator(q)
const input=$('.ink').first()

p.setDefaultTimeout(7500)
const live=$('.liveUi')
const btn=name=>live.getByRole('button',{name,exact:true})
const click=name=>btn(name).last().click()
const ready=()=>$('.liveUi[data-status="ready"]').waitFor()
const readyAfter=async change=>{
  const n=await p.evaluate(()=>performance.getEntriesByName('impulse.preview').at(-1)?.startTime||0)
  await change()
  await p.waitForFunction(t=>(performance.getEntriesByName('impulse.preview').at(-1)?.startTime||0)>t,n)
  await ready()
}
const expectText=(q,t)=>$(q).filter({hasText:t}).first().waitFor()
const edit=async (from,to)=>{
  await input.evaluate((d,f)=>{
    const i=d.value.indexOf(f)
    if(i<0)throw Error('Missing source '+f)
    d.focus();d.setSelectionRange(i,i+f.length)
  },from)
  await p.keyboard.insertText(to)
}
async function review(count,apply){
  await expectText('#dialog[open] .modalFoot',count+' tests passed')
  const dialog=$('#dialog[open]')
  if(apply)await readyAfter(()=>dialog.locator('.primary').last().click())
  else await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
  await dialog.waitFor({state:'hidden'})
}
const held=async(from,to,why)=>{
  await edit(from,to)
  await $('.liveUi[data-status=held]').waitFor()
  await expectText('.pvWarn','Last good view')
  if(why)await expectText('.pvWarn',why)
  assert.equal(await $('.pvTray').evaluate(t=>t.inert),true)
  assert(await btn('Make test').isDisabled())
  assert.equal(await live.locator('button[aria-label^="Thin Air by"]').count(),1)
  await readyAfter(()=>edit(to,from))
  assert.equal(await $('.pvTray').evaluate(t=>t.inert),false)
  await btn('Pause').waitFor()
}
let stage='opening Live UI'
try{
  await p.goto(pathToFileURL(file).href+'#live-ui')
  await ready()
  const deck=await input.inputValue()
  assert.match(deck,/const view = \(state: Player\) -> Screen ->/)
  assert.equal(await live.locator('.render').count(),4)
  assert.equal(await live.locator('.pvCell').count(),4)
  assert(await btn('Make test').isDisabled())
  stage='record and trace the actual previous input'
  await click('Record')
  await click('Play')
  await btn('Pause').waitFor()
  await expectText('.pvCell.changed','playing')
  await click('Next track')
  await expectText('.pvCount','2/2')
  await expectText('.pvCell.changed','track')
  await btn('Thin Air by Aster Lane · Next cover').waitFor()
  await click('Trace input')
  await $('.liveSample').first().waitFor()
  await click('Previous action')
  await btn('Night Glass by Aster Lane · Next cover').waitFor()
  await click('Next action')
  await expectText('.pvCount','2/2')
  await click('Start')
  await btn('Play').waitFor()
  await click('Replay')
  await btn('Thin Air by Aster Lane · Next cover').waitFor()

  stage='hold the working view through a compile error, failed test and invalid model'
  await held('track: 0,','track: missing,')
  await held('== 25','== 26')
  await held('duration: 180','duration: 0','duration')
  stage='compare isolated revisions with identical inputs'
  await click('Compare')
  await expectText('.pvCaption','Baseline')
  await readyAfter(()=>edit('"coral"','"sky"'))
  await expectText('.pvDiff','4 changed properties')
  assert.deepEqual(await $('.pvDifference code').allTextContents(),
    ['cover.color','transport.color','seek.color','level.color'])
  assert.equal(await $('.pvDifference del').first().textContent(),'coral')
  assert.equal(await $('.pvDifference ins').first().textContent(),'sky')
  assert.equal(await live.locator('.pvCanvas button[aria-label^="Thin Air by"]').count(),2)
  await btn('Mute').first().click()
  await expectText('.pvCount','3/3')
  assert.equal(await btn('Unmute').count(),2)
  await click('Previous action')
  await expectText('.pvCount','2/3')
  await click('Compare')
  await $('.pvDiff').waitFor({state:'hidden'})
  stage='review a generated test of the replay prefix, accept and undo'
  await click('Make test')
  await review(32,false)
  assert(!/test "Live UI/.test(await input.inputValue()))
  await click('Make test')
  await review(32,true)
  const captured=await input.inputValue()
  assert.match(captured,/let step1 = onTransport\(initial\(\), "toggle"\)/)
  assert.match(captured,/let step2 = onTransport\(step1, "next"\)/)
  assert(!captured.includes('let step3'))
  assert.match(captured,/screen.cover.title == "Thin Air"/)
  assert.match(captured,/screen.seek.color == "sky"/)
  await readyAfter(()=>p.evaluate(()=>cradleWorkbench.dispatch('undo')))
  assert.equal(await input.inputValue(),deck.replace('"coral"','"sky"'))

  stage='inspect and edit a literal, preview an override of a computed field'
  await click('Inspect')
  await click('Inspect cover')
  const artist=live.getByLabel('Edit artist',{exact:true})
  await artist.fill('New Fractal')
  await artist.press('Enter')
  await review(31,true)
  assert((await input.inputValue()).includes('artist: "New Fractal"'))
  await live.getByLabel('Edit title',{exact:true}).fill('Another tune')
  await live.locator('.pvField').filter({hasText:'title'}).getByRole('button',{name:'Override'}).click()
  await $('#dialog[open]').waitFor()
  assert.match(await $('#dialog .modalTitle').innerText(),/Replace expression for Artwork.title/)
  await $('#dialog[open]').getByRole('button',{name:'Cancel',exact:true}).click()
  assert(!(await input.inputValue()).includes('Another tune'))
  await click('Inspect')
  await click('Reset preview')
  await btn('Play').waitFor()
  assert.equal(await live.locator('.pvStepItem').count(),0)
  await click('Switch preview theme')
  assert(await live.locator('.sheet').evaluate(s=>s.classList.contains('light')))

  stage='visit every renderer'
  const select=live.getByLabel('Preview component')
  const list=await select.locator('option').evaluateAll(a=>a.map(o=>[o.value,o.textContent]))
  assert.equal(list.length,29)
  for(const [id,label] of list){
    if(id===await select.inputValue())continue
    stage='rendering '+label
    await readyAfter(()=>select.selectOption(id))
    assert.equal(await $('.pvCanvas').getAttribute('data-view'),id)
    assert.equal(await live.locator('.render').first().getAttribute('data-kind'),label==='Deck · Screen'?'Artwork':label.split(' · ').at(-1))
    assert(await live.locator('.pvWarn').isHidden())
    if(label==='Chart · Chart'){
      await click('Test view')
      await review(32,false)
    }
    if(label==='Button · Button'){
      await click('Launch')
      await btn('Launched').waitFor()
      await click('Make test')
      await review(32,false)
    }
  }
  stage='recheck preview and gesture timings'
  await p.evaluate(()=>cradleWorkbench.dispatch('performance'))
  const performancePanel=await $('#dialog[open]').innerText()
  assert.match(performancePanel,/Live UI refresh\s+[1-9]\d* samples/)
  assert.match(performancePanel,/Live UI action\s+[1-9]\d* samples/)
  assert.deepEqual(external,[])
  assert.deepEqual(errors,[])
  console.log('Live UI · 29 views offline, replay and trace, failed edits, property diffs, paired inputs, checked test capture, source edits and overrides passed.')
}catch(e){
  console.error('During '+stage,errors.slice(0,2),await live.locator('.pvWarn, .pvInfo, .pvTimeline').allInnerTexts(),await $('#dialog[open] .modalFoot').allInnerTexts())
  throw e
}finally{await browser.close()}
