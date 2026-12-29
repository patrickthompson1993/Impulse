import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
try{
  const page=await browser.newPage({offline:true,colorScheme:'light',viewport:{width:1360,height:860}})
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(5000)
  const open=id=>page.evaluate(id=>window.cradleWorkbench.dispatch(id),id)
  const loc=s=>page.locator(s)
  const button=name=>loc('#dialog').getByRole('button',{name,exact:true})
  const input=name=>loc('#dialog').getByLabel(name,{exact:true})
  const active=()=>loc('html').getAttribute('data-theme')
  const ready=()=>page.waitForFunction(()=>window.cradleWorkbench?.ready)
  const checkColor=()=>loc('.ipPreview .tok-kw').first().evaluate(n=>getComputedStyle(n).color)
  await page.goto(pathToFileURL(resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))).href)
  await ready()
  await open('settings')
  assert.equal(await loc('.ipSwatch').count(),8)
  for(const name of ['Light','Bloom','Orbit','Dune','Contrast','Fjord','Ember','Carbon']){
    await button(name).click()
    assert.equal(await active(),name.toLowerCase())
    assert.equal(await loc('.ipSwatch[aria-pressed=true]').innerText(),name)
    assert.equal(await loc('html').getAttribute('data-mode'),['Dune','Bloom','Light'].includes(name)?'light':'dark')
  }
  await input('Follow system appearance').click()
  assert.equal(await active(),'light')
  await input('Light theme').selectOption('dune')
  await input('Dark theme').selectOption('fjord')
  assert.equal(await active(),'dune')
  await page.emulateMedia({colorScheme:'dark'})
  await page.waitForSelector('html[data-theme=fjord]')
  await button('Edit colors').click()
  assert.equal(await input('Keyword hex').isEditable(),false)
  await button('Duplicate').click()
  const custom=await active()
  assert.match(custom,/^custom-/)
  async function edit(key,value){
    await input(key).fill(value)
    await input(key).press('Tab')
  }
  await edit('Theme name','Aurora')
  await edit('Keyword hex','#ffaa00')
  assert.equal(await checkColor(),'rgb(255, 170, 0)')
  await edit('Text hex','#081921')
  assert.match(await loc('.itStatus').innerText(),/unreadable/)
  assert.notEqual(await input('Text hex').inputValue(),'#081921')
  const [download]=await Promise.all([page.waitForEvent('download'),button('Export').click()])
  assert.equal(download.suggestedFilename(),'Aurora.impulse.json')
  const theme=JSON.parse(readFileSync(await download.path(),'utf8'))
  assert.equal(theme.colors.keyword,'#ffaa00')
  assert.equal(Object.keys(theme.colors).length,25)
  await page.reload()
  await ready()
  assert.equal(await active(),custom)
  await open('themes')
  assert.equal(await checkColor(),'rgb(255, 170, 0)')
  await button('Delete').click()
  await button('Confirm delete').click()
  assert.equal(await active(),'carbon')
  const load=async data=>input('Theme JSON').setInputFiles({name:'sample.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(data))})
  await load({...theme,css:'body {display:none}'})
  await loc('.itStatus').filter({hasText:'Expected'}).waitFor()
  assert.equal(await active(),'carbon')
  await load({...theme,colors:{...theme.colors,ink:'url("http://invalid/")'}})
  await loc('.itStatus').filter({hasText:'Expected'}).waitFor()
  assert.equal(await active(),'carbon')
  await load(theme)
  await input('Theme name').waitFor()
  assert.equal(await input('Theme name').inputValue(),'Aurora')
  assert.equal(await checkColor(),'rgb(255, 170, 0)')
  for(const width of [320,375,704,880]){
    await page.setViewportSize({width,height:704})
    for(const selector of ['.ipPrefsBody','.itRole','.itTools','.ipTabs']){
      assert.ok(await loc(selector).evaluateAll(nodes=>nodes.length&&nodes.every(n=>n.scrollWidth<=n.clientWidth+1)),selector+' '+width)
    }
  }
  assert.deepEqual(errors,[])
  console.log('IDE themes • 8 palettes, day and night, custom syntax, contrast checks, persistence, JSON round trip and responsive layout passed')
}finally{await browser.close()}
