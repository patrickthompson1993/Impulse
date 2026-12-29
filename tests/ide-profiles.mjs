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
  const dialog=p.locator('dialog[open]')
  const input=name=>dialog.getByLabel(name,{exact:true})
  const press=name=>dialog.getByRole('button',{name,exact:true}).click()
  const reopen=async()=>{
    await p.reload()
    await p.waitForFunction(()=>window.cradleWorkbench?.ready)
  }
  await action('configure')
  await input('Run target').selectOption('motion.impulse')
  await input('speed').fill('3.5')
  await input('mass').fill('8')
  await input('Configuration name').fill('Heavy')
  await press('Save locally')
  assert.match(await dialog.innerText(),/Saved “Heavy”/)
  await input('speed').fill('1.5')
  await input('Configuration name').fill('Light')
  await press('Save as copy')
  await input('Configuration name').fill('Heavy')
  await press('Save as copy')
  assert.match(await dialog.innerText(),/Choose another/)
  await key('Escape')
  await reopen()
  await p.getByTitle('Run configurations',{exact:true}).click()
  await p.getByRole('menuitem',{name:'Heavy',exact:true}).click()
  assert.equal(await input('speed').inputValue(),'3.5')
  assert.equal(await input('mass').inputValue(),'8')
  await input('Saved configurations').selectOption('Light')
  assert.equal(await input('speed').inputValue(),'1.5')
  await press('Delete saved configuration')
  await press('Confirm delete configuration')
  assert.equal(await input('Saved configurations').locator('option').count(),2)
  await press('Run')
  await dialog.waitFor({state:'hidden'})
  for(const lang of ['java','kotlin','gradle']){
    await p.goto(url+'#'+lang)
    await reopen()
    await action('save') // hash examples start as distinct, unsaved workspaces
    await action('configure')
    assert.equal(await input('Saved configurations').locator('option').count(),1)
    await input('Configuration name').fill('Run example')
    await input('Program arguments').fill('[1, 2]')
    await press('Save locally')
    assert.match(await dialog.innerText(),/strings/)
    await input('Program arguments').fill('["name with spaces","$x"]')
    if(lang==='gradle'){
      await input('Run task').fill(':app:demo')
      await input('Offline').check()
      await input('Test filter').fill('--init-script')
      await press('Save locally')
      assert.match(await dialog.innerText(),/test name or pattern/)
      await input('Test filter').fill('relay.*')
    }
    await press('Save locally')
    assert.match(await dialog.innerText(),/Saved “Run example”/)
    await key('Escape')
    await reopen()
    await action('configure')
    await input('Saved configurations').selectOption('Run example')
    assert.equal(await input('Program arguments').inputValue(),'["name with spaces","$x"]')
    await press('Apply')
    await action('run')
    assert.match(await dialog.innerText(),lang==='gradle'?/gradle --offline :app:demo/:/'name with spaces' '\$x'/)
    await key('Escape')
  }
  console.log('Run configurations · Cradle, Java, Kotlin, Gradle · scoped, named, validated, reloaded, removed')
  assert.deepEqual(errors,[])
}finally{await browser.close()}
