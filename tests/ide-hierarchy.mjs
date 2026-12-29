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
  const source=await ink.inputValue()
  const show=async(name,keys)=>{
    await move(source.indexOf(name)+1)
    await key(keys)
  }
  const view=p.locator('.hierarchyDialog')
  const options=view.locator('.navOption')
  const preview=view.locator('.navPreview')
  await show('number','Shift+F1')
  assert.equal(await p.locator('.ipArticle h1').innerText(),'Types and completion')
  await p.locator('.ipTopic[data-item="web-handlers"]').click()
  assert.match(await p.locator('.ipArticle').innerText(),/jsonResponse\(jsonBody\(echo\)\)/)
  assert.equal(await p.locator('.ipArticle .ipSmall').count(),0)
  await key('Escape')
  await show('transfer',mod+'+Shift+y')
  await options.first().waitFor()
  assert.equal(await options.count(),5)
  assert.equal(await preview.locator('.navMark').innerText(),'transfer')
  const x=async()=>(await preview.locator('.navMark').boundingBox()).x
  const start=await x()
  await view.getByRole('button',{name:'Next call site'}).click()
  assert.ok(await x()>start)
  await view.locator('input').fill('Collision.cradle')
  assert.equal(await options.count(),2)
  await key('ArrowDown')
  assert.match(await view.locator('[aria-selected="true"]').innerText(),/zero mass/)
  await key('ArrowUp')
  const trail=preview.locator('.hierarchyTrail .scopeTab')
  assert.deepEqual(await trail.allInnerTexts(),['opposite pushes have equal magnitude','motion.impulse','steel.transfer'])
  assert.equal(await preview.locator('.navMark').innerText(),'impulse')
  await trail.nth(1).click()
  assert.equal(await preview.locator('.navMark').innerText(),'transfer')
  await view.getByText('Show live values',{exact:true}).click()
  await p.locator('.liveStrip .valueState').filter({hasText:'Passed'}).waitFor()
  assert.match(await p.locator('.liveStrip').innerText(),/opposite pushes/)
  assert.ok(await p.locator('.liveSample').count()>0)
  await show('transfer',mod+'+Alt+k')
  await options.first().waitFor()
  await options.filter({hasText:'motion.impulse'}).click()
  await view.getByText('Follow',{exact:true}).click()
  await view.locator('.hierarchyHead button').filter({hasText:'motion.impulse'}).waitFor()
  await view.getByRole('button',{name:'Back in hierarchy'}).click()
  await view.locator('.hierarchyHead button').filter({hasText:'steel.transfer'}).waitFor()
  await view.locator('[data-view="uses"]').click()
  await options.filter({hasText:'steel.rebound'}).waitFor()
  await view.getByRole('button',{name:'Open in split'}).click()
  await p.locator('.pane.focused .tab.active[data-doc="lib/Steel.cradle"]').waitFor()
  const [a,b]=await range()
  assert.equal((await ink.inputValue()).slice(a,b),'rebound')
  assert.equal(await p.locator('.pane').count(),2)
  console.log('IDE hierarchy • guide at cursor, native web chapter, both call sites, five affected tests, live trace, linked modules and split navigation passed')
  assert.deepEqual(errors,[])
}finally{await browser.close()}
