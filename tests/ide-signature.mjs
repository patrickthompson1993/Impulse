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
  const original=await ink.inputValue()
  await move(original.indexOf('impulse =')+2)
  await key(mod+'+F6')
  const dialog=p.locator('dialog[open]')
  await dialog.locator('.signatureSample').waitFor()
  assert.match(await dialog.innerText(),/6 uses across 2 files/)
  const name=s=>dialog.getByLabel('Name for '+s)
  await name('mass').fill('speed')
  const review=()=>dialog.getByText('Preview changes',{exact:true}).click()
  await review()
  assert.match(await dialog.locator('[role=alert]').innerText(),/unique/)
  await dialog.getByText('Reset',{exact:true}).click()
  await name('mass').focus()
  await key('Alt+ArrowUp')
  await name('speed').fill('velocity')
  assert.equal(await dialog.locator('.signatureSample').textContent(),'impulse(mass: number, velocity: number)')
  await review()
  const apply=dialog.getByRole('button',{name:'Apply changes'})
  await dialog.locator('.modalFoot .success').waitFor()
  assert.match(await dialog.locator('.modalFoot').innerText(),/6 tests passed/)
  assert.equal(await ink.inputValue(),original)
  await apply.click()
  await dialog.waitFor({state:'hidden'})
  assert.match(await ink.inputValue(),/steel\.transfer\(velocity\)/)
  await open('tests/Collision.cradle')
  assert.match(await ink.inputValue(),/motion\.impulse\(0, 4\)/)
  await action('undo')
  assert.match(await ink.inputValue(),/motion\.impulse\(4, 0\)/)
  await open('app/Motion.cradle')
  assert.equal(await ink.inputValue(),original)
  console.log('Signature · 6 calls, 2 files, invalid name rejected, checked preview and grouped undo')
  assert.deepEqual(errors,[])
}finally{await browser.close()}
