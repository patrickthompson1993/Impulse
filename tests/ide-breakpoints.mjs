// End-to-end gutter, keyboard and source-navigation checks against the
// self-contained IDE. Changes stay inside a temporary browser profile.
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

const bundle=resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))
assert.ok(existsSync(bundle),'Build IDE.html with tools/ide.py or set CRADLE_IDE.')
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
try{
  const page=await browser.newPage({offline:true,reducedMotion:'reduce',viewport:{width:1360,height:860}})
  page.setDefaultTimeout(5000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.on('console',c=>{if(c.type()==='error')errors.push(c.text().slice(0,260))})
  const loc=s=>page.locator(s)
  const ink=loc('.ink').first()
  const button=name=>page.getByRole('button',{name,exact:true})
  const key=chord=>page.keyboard.press(chord)
  const step=async(chord,site,expression,phase)=>{
    await key(chord)
    try{
      await page.waitForFunction(({site,expression,phase})=>{
        const el=document.querySelector('.ink')
        return document.querySelector('.pd-current .pd-source')?.textContent===site&&
          document.querySelector('.pd-current .pd-phase')?.textContent===phase&&
          document.querySelector('.margin.stopped .lineNo')?.textContent===site.split(':').at(-1)&&
          document.querySelector('.sourceLine.stopped')?.textContent.includes(expression)&&
          document.activeElement===el&&el.value.slice(el.selectionStart,el.selectionEnd)===expression
      },{site,expression,phase})
    }catch(error){
      const detail=await page.evaluate(()=>{
        const el=document.querySelector('.ink')
        return [document.querySelector('.pd-current')?.innerText,
          document.querySelector('.pd-message')?.innerText,
          document.querySelector('.sourceLine.stopped')?.textContent,
          document.activeElement.className,el.value.slice(el.selectionStart,el.selectionEnd)]
      })
      throw Error(chord+' expected '+site+' '+expression+' '+phase+' but saw '+JSON.stringify(detail)+' '+errors.join(', '),{cause:error})
    }
  }
  const stop=async()=>{
    await key('Shift+F5')
    await page.waitForFunction(()=>document.querySelector('.pd-count')?.textContent==='Ready')
    assert.equal(await loc('.stopped').count(),0)
  }
  await page.goto(pathToFileURL(bundle).href)
  await page.waitForFunction(()=>window.cradleWorkbench?.ready)
  const start='Motion.cradle:12',caller='Motion.cradle:13',output='Motion.cradle:14'
  const callee='Steel.cradle:4',inner='Steel.cradle:2'
  const result='if mass > 0 { shared * mass } else { 0 }'
  await ink.evaluate(el=>{
    el.focus()
    const p=el.value.indexOf('const impulse')
    el.setSelectionRange(p,p)
  })
  await key('F9')
  await button('Remove breakpoint on line 12').waitFor()
  await button('Set breakpoint on line 13').click()
  await button('Set breakpoint on line 14').click()
  await step('F5',start,'impulse','Break')
  assert.equal(await loc('.pd-result').textContent(),'3.84')
  await step('F5',caller,'steel.transfer(speed)','Break')
  await step('F11',callee,'transfer','Enter')
  await key('F9')
  await button('Remove breakpoint on line 4').waitFor()
  await step('Shift+F10',caller,'steel.transfer(speed)','Break')
  await step('F5',callee,'transfer','Break')
  await step('F11',inner,'rebound','Enter')
  await step('F10',inner,'0.96','Return')
  await step('Shift+F11',callee,'abs(speed) * rebound','Return')
  await step('F5',output,result,'Break')
  assert.match(await loc('.pd-values').textContent(),/shared1\.92/)
  await stop()

  // A false condition should skip only its own breakpoint. Disabled
  // breakpoints must survive replay without interrupting it.
  await button('Breaks').click()
  const condition=page.getByLabel('Condition for '+start,{exact:true})
  await condition.fill('speed > 8')
  await condition.press('Enter')
  await page.getByLabel('Enable '+callee,{exact:true}).uncheck()
  await ink.focus()
  await step('F5',caller,'steel.transfer(speed)','Break')
  await step('F5',output,result,'Break')
  await step('Shift+F10',caller,'steel.transfer(speed)','Set')
  assert.match(await loc('.pd-values').textContent(),/shared1\.92/)
  await step('Shift+F10',callee,'abs(speed) * rebound','Return')
  const steel=await ink.inputValue()
  assert.ok(steel.includes('const rebound = 0.96'))
  await ink.fill(steel.replace('0.96','0.50'))
  await page.waitForFunction(()=>document.querySelector('.pd-count')?.textContent==='Ready')
  assert.equal(await loc('.stopped').count(),0,'editing code must invalidate a paused run')
  await step('F5',caller,'steel.transfer(speed)','Break')
  await step('F10',output,result,'Break')
  assert.equal(await loc('.pd-result').textContent(),'2')
  assert.match(await loc('.pd-values').textContent(),/shared1let/)
  await stop()
  // A local assignment that does arithmetic on two imported numerical
  // constants should still select the expression and expose its actual value.
  await button('Set breakpoint on line 8').click()
  await page.getByLabel('Debug target',{exact:true}).selectOption('motion.acceleration')
  await page.getByLabel('Input angle',{exact:true}).fill('0.5')
  await button('Run with inputs').click()
  await page.waitForFunction(()=>document.querySelector('.pd-current .pd-source')?.textContent==='Motion.cradle:8')
  assert.equal(await loc('.pd-current .pd-phase').textContent(),'Break')
  assert.match(await loc('.pd-values').textContent(),/tension18\.865/)
  assert.equal(await ink.evaluate(el=>el.value.slice(el.selectionStart,el.selectionEnd)),'gravity / length')
  await ink.focus()
  await stop()
  assert.deepEqual(errors,[])
  console.log('IDE breakpoints passed in Chrome '+browser.version()+' · F5/F9–F11, caller and callee, conditional stops, changed source and replay')
}finally{
  await browser.close()
}
