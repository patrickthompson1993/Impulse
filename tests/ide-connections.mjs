import assert from 'node:assert/strict'
import {dirname,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

const url=pathToFileURL(resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))).href
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
const p=await browser.newPage({offline:true,viewport:{width:1340,height:875}})
const errors=[]
const d=p.locator('#dialog[open]'),ink=p.locator('.ink').first()
p.on('pageerror',e=>errors.push(e.message))
p.setDefaultTimeout(6000)
const call=id=>p.evaluate(x=>cradleWorkbench.dispatch(x),id)
const idle=()=>p.waitForFunction(()=>!document.querySelector('.rl-frame')?.inert)
const click=async(name,root=d)=>{
  await root.getByRole('button',{name,exact:true}).first().click()
  await idle()
}
const open=async()=>{await call('connections');await idle()}
const ready=()=>p.waitForFunction(()=>window.cradleWorkbench?.ready)
const screen=async name=>{
  if(process.env.IMPULSE_TEST_SCREENSHOTS)await p.screenshot({path:join(process.env.IMPULSE_TEST_SCREENSHOTS,name+'.png')})
}
try{
  await p.goto(url);await ready()
  const original=await ink.inputValue()
  assert.match(original,/shared \* mass/)
  await ink.fill(original.replace('shared * mass','shared + mass')+'\n// unsaved buffer\n')
  await open()
  assert.match(await d.innerText(),/Unsaved changes excluded/)
  assert.doesNotMatch(await d.innerText(),/undefined|MCP & SSE/)
  await click('Connect this project');await click('Connect files')
  assert.match(await d.innerText(),/6 passed · 0 failed/)
  await d.getByText('4 saved files',{exact:true}).click()
  await click('app/Motion.cradle')
  assert.equal(await d.locator('.rl-source').textContent(),original)
  await click('Back to map');await click('Checkpoint')
  await d.getByLabel('Checkpoint name').fill('before')
  await click('Save checkpoint')
  assert.match(await d.innerText(),/Pinned before/)
  await click('Close')
  await call('save');await open()
  assert.match(await d.innerText(),/Failing tests/)
  await click('History')
  await click('Compare with live',d.locator('.rl-row').filter({hasText:'before'}))
  assert.match(await d.innerText(),/1 changed file/)
  assert.match(await d.innerText(),/motion.test:momentum crosses the cradle/)
  assert.match(await d.innerText(),/Failed/)
  assert.match(await d.innerText(),/Passed/)
  await screen('relay-compare')
  await click('app/Motion.cradle')
  assert.match(await d.locator('.diffView').innerText(),/unsaved buffer/)
  await click('Back to changes');await click('Close')
  await ink.fill(original);await call('save');await open()
  await click('Compare');await click('Show changes')
  assert.match(await d.innerText(),/No file or Git revision changes/)
  await click('Close')
  const creating=call('newProject')
  await d.getByLabel('Workspace name').fill('Catalog')
  await click('Create');await creating;await open()
  await click('Connect project');await click('Connect files')
  assert.equal(await d.locator('.rl-node').count(),2)
  await click('Link')
  assert.match(await d.innerText(),/Declared/)
  await screen('relay-map')
  await click('Close');await p.reload();await ready();await open()
  assert.equal(await d.locator('.rl-node').count(),2)
  assert.match(await d.innerText(),/Declared/)
  await p.setViewportSize({width:390,height:760})
  await screen('relay-phone')
  assert.ok(await d.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  await click('History')
  assert.match(await d.innerText(),/before/)
  await click('Map');await click('Disconnect');await click('Disconnect and clear history')
  assert.equal(await d.locator('.rl-node').count(),1)
  await click('History')
  assert.doesNotMatch(await d.innerText(),/before/)
  assert.deepEqual(errors,[])
  console.log('IMPULSE RELAY BROWSER PASS · offline selection, unsaved isolation, checkpoint, test change, source diff, links, reload, mobile, revoke')
}catch(e){
  console.error(await d.innerText({timeout:500}).catch(()=>''),errors)
  throw e
}finally{await browser.close()}
