import {chromium} from 'playwright'
import {pathToFileURL} from 'node:url'
import {dirname,join,resolve} from 'node:path'
import assert from 'node:assert/strict'
import {binary} from './helpers.mjs'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
// Exercise the actual assembly code on deterministic inputs, including
// non-ASCII text, repeated anchors and missing final newlines.
const src=readFileSync(new URL('../examples/IDE/host/diff.js',import.meta.url),'utf8')
const plan=runInNewContext(src+'\nrecoveryPlan')
const fixtures=['','a','a\n','\n','b\n\na','a\na\na','☕\nβ\n','a\nb\nc\nd\ne','\n\n','\t{}\n']
for(const before of fixtures)for(const after of fixtures){
  const {changes,compose}=plan(before,after)
  assert.equal(compose(new Set()),before)
  assert.equal(compose(new Set(changes)),after)
}
const partial=plan('one\ntwo\nthree\n','head\none\n2\nthree')
assert.equal(partial.compose(new Set([partial.changes[1]])),'one\n2\nthree\n')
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
  const source=await ink.inputValue()
  await key(mod+'+Alt+b')
  await p.getByLabel('Name',{exact:true}).fill('Test baseline')
  await key('Enter')
  await action('history')
  await action('save')
  const label=p.locator('.historyItem').filter({hasText:'Test baseline'})
  assert.equal(await label.isDisabled(),true)
  const changed=source.replace('9.81','8.5').replace('sin(angle)','cos(angle)')
  await ink.fill(changed)
  await p.locator('#side input').fill('baseline')
  assert.equal(await p.locator('.historyItem').count(),1)
  await label.click()
  const restore=p.locator('.revisionDialog .primary:enabled')
  const checks=p.locator('.revisionChoice input')
  await restore.waitFor()
  assert.equal(await checks.count(),2)
  assert.match(await p.locator('.revisionDialog .modalFoot').textContent(),/tests passed/)
  await p.locator('.revisionBar .textBtn').last().click()
  assert.equal(await restore.count(),0)
  await checks.nth(1).check()
  await restore.click()
  assert.equal(await ink.inputValue(),source.replace('9.81','8.5'))
  await action('undo')
  assert.equal(await ink.inputValue(),changed)
  await label.click()
  await restore.waitFor()
  // A background change makes a reviewed restore unsafe, even if the text
  // eventually matches. Simulate an incoming edit using the command bridge.
  await action('undo')
  await restore.click()
  assert.equal(await p.locator('dialog[open]').count(),1)
  assert.match(await p.locator('.revisionDialog .modalFoot').textContent(),/Source changed/)
  await key('Escape')
  assert.equal(await ink.inputValue(),source)
  await p.reload()
  await p.waitForFunction(()=>window.cradleWorkbench?.ready)
  await action('history')
  await label.waitFor()
  assert.equal(await ink.inputValue(),source)
  console.log('HISTORY PASS · labels, persistence, source filtering, selected restore, one undo and stale preview refusal')
  assert.deepEqual(errors,[])
}finally{await browser.close()}
