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
  await p.addInitScript(()=>{
    window.trials=[]
    // Hold just the providers so that the compiler must finish first.
    window.Worker=class extends Worker{
      postMessage(value,...args){
        if(!['hover','complete'].includes(value.op))return super.postMessage(value,...args)
        const trial=this.trial={op:value.op,args:value.args}
        window.trials.push(trial)
        this.addEventListener('message',()=>{trial.complete=true},{once:true})
        setTimeout(()=>super.postMessage(value,...args),window.hold||0)
      }
      terminate(){if(this.trial)this.trial.terminated=true;super.terminate()}
    }
  })
  await p.goto(url)
  await p.waitForFunction(()=>window.cradleWorkbench?.ready)
  const action=id=>p.evaluate(id=>window.cradleWorkbench.dispatch(id),id)
  const key=k=>p.keyboard.press(k)
  const ink=p.locator('.pane.focused .ink')
  const move=(start,end=start)=>ink.evaluate((input,[start,end])=>{input.focus();input.setSelectionRange(start,end)},[start,end])
  const dialog=p.locator('#dialog')
  const button=name=>dialog.getByRole('button',{name,exact:true})
  const click=name=>button(name).click()
  const close=()=>key('Escape')
  const enabled=name=>dialog.locator('.plLink').filter({hasText:name}).first().click()
  const consent=dialog.locator('.plConsent input')
  const suggest=p.locator('#suggest .opt').filter({hasText:'bounceSpeed'})
  const head='const impact = (speed: number) -> number -> '
  const selected=()=>ink.evaluate(i=>i.value.slice(i.selectionStart,i.selectionEnd))
  await action('plugins')
  await enabled('Motion Hints')
  await click('Review & install')
  await click('Try it')
  await click('Complete sample')
  await dialog.locator('.plResult').filter({hasText:'abs(speed) * 0.98'}).waitFor()
  await dialog.locator('textarea').fill('latch')
  await click('Hover sample')
  await dialog.locator('.plResult').filter({hasText:'snapshot'}).waitFor()
  await click('Install plugin')
  assert.equal(await consent.isChecked(),false)
  await close()
  await p.evaluate(()=>trials.length=0)
  await ink.fill(head+'boun')
  await action('complete')
  assert.equal(await suggest.isVisible(),false)
  assert.equal(await p.evaluate(()=>trials.length),0)
  await action('plugins');await enabled('Motion Hints');await consent.check();await close()
  await ink.fill('// unrelated and private\n'+head+'boun')
  await action('complete')
  await suggest.waitFor()
  const args=await p.evaluate(()=>trials.at(-1).args)
  assert.deepEqual([args[0],args[1],args[3]],['boun',head,'Cradle'])
  await key('Tab')
  assert.equal(await selected(),'speed')
  await key('Tab')
  assert.equal(await selected(),'0.98')
  await key('Tab')
  assert.equal(await ink.inputValue(),'// unrelated and private\n'+head+'abs(speed) * 0.98')
  await ink.fill(head+'abs(speed)')
  await ink.hover({position:{x:150,y:19}})
  await p.locator('#tip').filter({hasText:'Motion Hints'}).waitFor()
  assert.deepEqual(await p.evaluate(()=>trials.at(-1).args),['speed','Cradle'])
  await p.mouse.move(15,15)
  await p.locator('#tip').waitFor({state:'hidden'})
  await ink.fill('const bump = (x: number) -> number -> x + 1\n'+head+'b')
  await p.evaluate(()=>{trials.length=0;window.hold=1500;void cradleWorkbench.dispatch('complete')})
  await p.waitForFunction(()=>trials.length&&!!document.querySelector('#suggest:not([hidden]) .opt'))
  assert.equal(await p.evaluate(()=>!!trials[0].complete),false)
  await key('Escape')
  await p.waitForFunction(()=>trials[0].terminated)
  assert.equal(await p.evaluate(()=>!!trials[0].complete),false)
  assert.equal(await suggest.isVisible(),false)
  await p.evaluate(()=>window.hold=0)
  await ink.fill(head+'boun')
  await action('complete')
  await suggest.waitFor()
  await key('Escape')
  await p.reload()
  await p.waitForFunction(()=>window.cradleWorkbench?.ready)
  await action('plugins');await enabled('Motion Hints')
  assert.equal(await consent.isChecked(),false)
  assert.deepEqual(errors,[])
  console.log('PASS · Plugin consent, playground, minimal context, dynamic completions, editable fields, hover, compiler priority and cancellation')
}finally{await browser.close()}
