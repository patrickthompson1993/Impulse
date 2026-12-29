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
  // The real selected row blends each theme's accent and panel colors.
  // Resolve its final sRGB color after the selection transition finishes.
  async function checkFileMarks(theme){
    for(const area of ['.treeEntry.selected','.tab.active','.crumbPart']){
      const mark=loc(area+' .fileMark').first()
      assert.equal(await mark.getAttribute('data-file-icon'),'cradle',area)
      assert.equal(await mark.getAttribute('aria-hidden'),'true')
      assert.ok((await mark.boundingBox()).width>=14)
    }
    const ratios=await loc('.treeEntry.selected .fileMark').first().evaluate(async mark=>{
      const row=mark.closest('.treeEntry')
      await Promise.allSettled(row.getAnimations().map(a=>a.finished))
      const ctx=document.createElement('canvas').getContext('2d',{willReadFrequently:true})
      function luminance(color){
        ctx.fillStyle=color
        ctx.fillRect(0,0,1,1)
        const rgb=ctx.getImageData(0,0,1,1).data.slice(0,3)
        return rgb.reduce((sum,v,i)=>{
          const c=v/255
          return sum+[.2126,.7152,.0722][i]*(c<=.04045?c/12.92:((c+.055)/1.055)**2.4)
        },0)
      }
      const bg=luminance(getComputedStyle(row).backgroundColor)
      const balls=Array.from(mark.querySelectorAll('circle:nth-of-type(odd)'),orb=>getComputedStyle(orb).fill)
      const frame=getComputedStyle(mark.querySelector('path')).stroke
      return [frame,...new Set(balls)].map(color=>{
        const fg=luminance(color)
        return (Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05)
      })
    })
    assert.equal(ratios.length,5,theme+' should have four distinct relay colors and a frame')
    assert.ok(Math.min(...ratios)>=3,theme+' Cradle file contrast '+ratios.join(', '))
  }
  await page.goto(pathToFileURL(resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))).href)
  await ready()
  assert.equal(await loc('.treeEntry .i-lang-cradle-test > g').count(),1)
  assert.equal(await loc('.treeEntry [data-file-icon="manifest"]').count(),1)
  await open('settings')
  assert.equal(await loc('.ipSwatch').count(),8)
  for(const name of ['Light','Bloom','Orbit','Dune','Contrast','Fjord','Ember','Carbon']){
    await button(name).click()
    assert.equal(await active(),name.toLowerCase())
    await checkFileMarks(name)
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
  console.log('IDE themes • 8 palettes, Cradle file icons and contrast, day and night, custom syntax, contrast checks, persistence, JSON round trip and responsive layout passed')
}finally{await browser.close()}
