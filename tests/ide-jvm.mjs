import assert from 'node:assert/strict'
import {dirname,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

const url=pathToFileURL(resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))).href
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
try{
  const errors=[]
  for(const lang of ['java','kotlin','gradle','maven']){
    const p=await browser.newPage({offline:true,viewport:{width:1470,height:920}})
    p.on('pageerror',e=>errors.push(e.message))
    p.setDefaultTimeout(7000)
    const loc=s=>p.locator(s).first()
    const call=id=>p.evaluate(x=>window.cradleWorkbench.dispatch(x),id)
    const start=id=>p.evaluate(x=>{window.cradleWorkbench.dispatch(x)},id)
    const ink=loc('.ink')
    const point=(needle,offset=3)=>ink.evaluate((d,[n,o])=>{
      const i=d.value.indexOf(n)
      if(i<0)throw Error('Missing '+n+' in '+d.value.slice(0,80))
      d.focus();d.setSelectionRange(i+o,i+o)
    },[needle,offset])
    const dialog=loc('#dialog[open]')
    const text=()=>dialog.innerText()
    const dismiss=()=>p.keyboard.press('Escape')
    await p.goto(url+'#'+lang)
    await p.waitForFunction(()=>window.cradleWorkbench?.ready)
    for(const place of ['.treeEntry.selected','.tab.active .tabLabel','.crumbPart']){
      const icon=loc(place+' .fileMark')
      assert.equal(await icon.getAttribute('data-file-icon'),lang==='maven'?'java':lang,place+' should match the entry point')
      assert.equal(await icon.getAttribute('aria-hidden'),'true')
      assert.ok((await icon.boundingBox()).width>=14)
    }
    await call('jvm')
    assert.match(await loc('#dock').innerText(),/Browser · local source index/)
    assert.ok(await p.locator('.sourceLine .tok-kw').count()>0)
    if(lang==='maven'){
      assert.match(await ink.inputValue(),/class App\b/)
      assert.match(await loc('#dock').innerText(),/Maven phases/)
      assert.match(await loc('#dock').innerText(),/6 files/)
      await call('configure')
      assert.equal(await dialog.getByLabel('Build system',{exact:true}).inputValue(),'maven')
      assert.equal(await dialog.getByLabel('Run task',{exact:true}).isVisible(),false)
      await dialog.getByLabel('Offline',{exact:true}).check()
      const filter=dialog.getByLabel('Test filter',{exact:true})
      const apply=dialog.getByRole('button',{name:'Apply'})
      await filter.fill('AppTest --settings')
      await apply.click()
      assert.match(await text(),/Surefire pattern/)
      await filter.fill('AppTest#greets')
      await apply.click()
      for(const [id,pattern] of [['jvmSync',/mvn --offline test-compile/],['build',/mvn --offline package/],
        ['jvmTasks',/mvn --offline validate/],['run',/mvn --offline compile[\s\S]+dev\.example\.App/],
        ['test',/mvn --offline test '-Dtest=AppTest#greets' -Dsurefire.failIfNoSpecifiedTests=false/]]){
        await call(id)
        assert.match(await text(),pattern)
        await dismiss()
      }
      await point('greet')
      await call('definition')
      assert.match(await ink.inputValue(),/class Core\b/)
      await p.close({runBeforeUnload:false})
      continue
    }
    await call('jvmTrace')
    const trace=dialog.getByLabel('JVM stack trace',{exact:true})
    const file=lang==='kotlin'?'Main.kt':'Main.java',line=lang==='kotlin'?4:5
    const method=lang==='kotlin'?'MainKt.main':'Main.main'
    await trace.fill('at wrong.'+method+'('+file+':1)\nat relay.'+method+'('+file+':99999)\nat java.util.List.get(List.java:47)')
    assert.equal(await dialog.locator('.navOption').count(),0)
    assert.equal(await dialog.getByRole('button',{name:'Open source'}).isDisabled(),true)
    await trace.fill((await trace.inputValue())+'\n\tat my.module/relay.'+method+'('+file+':'+line+')')
    assert.equal(await dialog.locator('.navOption').count(),1)
    assert.ok((await dialog.locator('.navPreview').innerText()).includes(file))
    if(lang==='gradle')await dismiss()
    else{
      await dialog.getByRole('button',{name:'Open source'}).click()
      await p.waitForFunction(n=>{const d=document.querySelector('.ink');return d.value.slice(0,d.selectionStart).split('\n').length===n},line)
    }
    await call('jvmSetup')
    assert.match(await text(),/JVM toolchains/)
    await dismiss()
    await call('run')
    assert.match(await text(),lang==='java'?/java -ea .*relay\.Main\b/:lang==='kotlin'?/kotlin -J-ea .*relay\.MainKt/:/gradle run/)
    await dismiss()
    await call('test')
    assert.match(await text(),lang==='java'?/relay\.MomentumTest/:lang==='kotlin'?/relay\.RelayTestKt/:/gradle test/)
    await dismiss()
    if(lang==='gradle'){
      await call('jvmSync')
      assert.match(await text(),/gradle classes/)
      await dismiss()
      await call('jvmTasks')
      assert.match(await text(),/gradle tasks/)
      await dismiss()
      await call('configure')
      await dialog.getByLabel('Offline',{exact:true}).check()
      await dialog.getByLabel('Run task',{exact:true}).fill(':app:run')
      await dialog.getByLabel('Test filter',{exact:true}).fill('relay.*')
      await dialog.getByRole('button',{name:'Apply'}).click()
      await call('debug')
      assert.match(await text(),/gradle --offline :app:run --debug-jvm/)
      await dismiss()
      await call('test')
      assert.match(await text(),/gradle --offline test --tests 'relay\.\*'/)
    }else{
      await point('transfer')
      await call('complete')
      assert.match(await loc('#suggest').innerText(),/transfer/)
      await dismiss()
      await call('definition')
      assert.match(await ink.inputValue(),lang==='java'?/class Momentum/:/class Relay/)
      await point('transfer')
      await call('references')
      assert.match(await loc('#dock').innerText(),/Main\.(java|kt)/)
      await point('transfer')
      await start('rename')
      await dialog.locator('input').fill('propagate')
      await dialog.getByRole('button',{name:'Review',exact:true}).click()
      await dialog.getByRole('button',{name:'Apply changes',exact:true}).click()
      assert.match(await ink.inputValue(),/propagate\(/)
      await ink.focus()
      await ink.press('ControlOrMeta+End')
      await p.keyboard.insertText('\n}')
      await p.waitForFunction(()=>document.querySelectorAll('.inlineError,.squiggle').length>0)
    }
    await p.close({runBeforeUnload:false})
  }
  assert.deepEqual(errors,[])
  console.log('JVM • offline highlighting, completion, indexing, navigation, rename, syntax diagnostics and Java/Kotlin/Gradle/Maven launch plans passed.')
}finally{await browser.close()}
