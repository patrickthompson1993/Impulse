import {chromium} from 'playwright'
import {pathToFileURL} from 'node:url'
import {dirname,join,resolve} from 'node:path'
import assert from 'node:assert/strict'
import {binary} from './helpers.mjs'
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
try{
  const p=await browser.newPage({offline:true,viewport:{width:1460,height:900},reducedMotion:'reduce'})
  const errors=[]
  p.on('pageerror',e=>errors.push(e.message))
  p.setDefaultTimeout(6500)
  const url=pathToFileURL(resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))).href
  await p.goto(url)
  await p.waitForFunction(()=>window.cradleWorkbench?.ready)
  const action=id=>p.evaluate(id=>window.cradleWorkbench.dispatch(id),id)
  const key=k=>p.keyboard.press(k)
  const mod=await p.evaluate(()=>/Mac|iPhone|iPad/.test(navigator.platform))?'Meta':'Control'
  const ink=p.locator('.pane.focused .ink')
  const move=(start,end=start)=>ink.evaluate((input,[start,end])=>{input.focus();input.setSelectionRange(start,end)},[start,end])
  const range=()=>ink.evaluate(input=>[input.selectionStart,input.selectionEnd])
  const open=async path=>{
    await p.locator('.treeEntry[data-doc="'+path+'"]').click()
    await p.locator('.pane.focused .tab.active[data-doc="'+path+'"]').waitFor()
  }
  const metrics=()=>p.evaluate(()=>{
    const {completion,checks}=cradleWorkbench.metrics()
    return [checks.length,completion.length]
  })
  const checked=before=>p.waitForFunction(n=>cradleWorkbench.metrics().checks.length>n,before[0])
  const append='\nconst gain2x = (v: number) -> number -> v * 2\ntest "double" { gain2x(4) == 8 }\nconst recordGain = () -> number -> gain2x(4)\n'
  const source=await ink.inputValue()
  await move(source.length)
  const first=await metrics()
  await p.keyboard.insertText(append)
  await checked(first)
  const at=(await ink.inputValue()).lastIndexOf('gain2x(4)')
  assert.ok(at>=0)
  // Every event in the same burst should contribute to one final check.
  await move(at+7,at+8)
  const baseline=await metrics()
  await ink.evaluate(d=>{
    for(const data of '174'){
      d.setRangeText(data,d.selectionStart,d.selectionEnd,'end')
      d.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data}))
    }
  })
  await checked(baseline)
  assert.ok((await ink.inputValue()).includes('gain2x(174)'))
  assert.deepEqual(await metrics(),[baseline[0]+1,baseline[1]])
  assert.ok(await p.locator('#suggest').isHidden())
  // A digit inside an identifier still requests completion from the worker.
  await move(at,at+11)
  await p.keyboard.insertText('gain')
  await key('2')
  await p.locator('#suggest').waitFor({state:'visible'})
  assert.ok((await p.locator('#suggest').innerText()).includes('gain2x'))
  await key('Tab')
  assert.ok((await ink.inputValue()).trimEnd().endsWith('-> gain2x(4)'))
  assert.ok((await metrics())[1]>baseline[1])
  console.log('PASS • numeric edits coalesce without completion, alphanumeric names insert a passing example')
  assert.deepEqual(errors,[])
}finally{await browser.close()}
