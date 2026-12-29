import {chromium} from 'playwright'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {binary} from './helpers.mjs'
import {dirname,join,resolve} from 'node:path'
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
try {
 const p=await browser.newPage({offline:true,viewport:{width:1450,height:900},reducedMotion:'reduce'})
 p.setDefaultTimeout(9000)
 const errors=[]
 p.on('pageerror',e=>errors.push(e.message))
 await p.addInitScript(n=>{
  const kinds=['cradle','css','txt','rs','py','ps1','ts','json','kt','jsx']
  const files=Array.from({length:n},(_,i)=>({path:'Relay'+String(i).padStart(4,'0')+'.'+kinds[i%10],size:15}))
  const nested=location.search==='?nested'
  if(nested)for(const file of files)file.path='src/deep/'+file.path
  const root='C:\\Relay Stack'
  window.cradleIDE={platform:'windows',capabilities:['files'],async request(op,args={}){
    if(op==='workspace')return {root,name:'Relay Stack',path:files[nested?n-10:0].path,files,folders:nested?['src/deep','src/empty/inside','src']:[]}
    if(op==='read')return {path:args.path,text:args.path.endsWith('.cradle')?'const a = 3':'// '+args.path,version:'before'}
    return null
  }}
 },5000)
 const url=pathToFileURL(resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))).href
 await p.goto(url)
 await p.waitForFunction(()=>window.cradleWorkbench?.ready)
 const stats=await p.evaluate(async()=>{
  const frame=()=>new Promise(r=>requestAnimationFrame(r))
  const sample=()=>({rows:document.querySelectorAll('.treeEntry').length,elems:document.querySelector('.tree').getElementsByTagName('*').length,scroll:document.querySelector('.tree').scrollHeight})
  const summary={startup:Math.round(performance.getEntriesByName('impulse.ready')[0].startTime),...sample(),ms:[]}
  for(let n=1;n<=6;n++){
    await frame()
    const row=document.querySelector('.treeEntry[data-doc^=Relay000'+n+']')
    const t=performance.now()
    row.click()
    for(let i=0;i<90&&!document.querySelector('.tab.active[data-doc^=Relay000'+n+']');i++)await frame()
    if(!document.querySelector('.tab.active[data-doc^=Relay000'+n+']'))throw Error('Tab did not open')
    document.querySelector('.tree').getBoundingClientRect()
    await frame()
    summary.ms.push(Math.round(performance.now()-t))
  }
  return summary
 })
 // Gate on work done, not timing. A slow machine may still be correct.
 assert.ok(stats.rows>10&&stats.rows<=60,JSON.stringify(stats))
 assert.ok(stats.elems<600&&stats.scroll>=5001*28)
 const tree=p.locator('.tree'),tab=p.locator('.tab.active')
 const file=path=>tree.locator('[data-doc="'+path+'"]')
 const icon=async(row,key)=>{
  assert.equal(await row.locator('.fileMark').getAttribute('data-file-icon'),key)
 }
 const focused=async path=>{
  await p.waitForFunction(path=>document.activeElement?.dataset.path===path,path)
  assert.equal(await tree.locator('.treeEntry').evaluateAll(rows=>rows.filter(n=>n.tabIndex===0).length),1)
  assert.equal(await tree.locator(':focus').evaluate(n=>n.tabIndex),0)
  await tree.locator(':focus').evaluate(node=>{
   const r=node.getBoundingClientRect(),box=node.closest('.tree').getBoundingClientRect()
   if(r.top<box.top-1||r.bottom>box.bottom+1)throw Error('Keyboard focus was scrolled out of view')
  })
 }
 const key=async(code,path)=>{await p.keyboard.press(code);await focused(path)}
 await file('Relay0006.ts').focus()
 await key('End','Relay4999.jsx')
 await icon(file('Relay4999.jsx'),'jsx')
 await key('ArrowUp','Relay4998.kt')
 await p.keyboard.press('Enter')
 await tab.locator('[data-file-icon="kotlin"]').waitFor()
 assert.equal(await tab.getAttribute('data-doc'),'Relay4998.kt')
 await icon(tree.locator('.treeEntry.selected'),'kotlin')
 await p.setViewportSize({width:1120,height:706})
 await file('Relay4998.kt').focus()
 await key('Home','')
 await key('ArrowRight','Relay0000.cradle')
 await p.keyboard.press('PageDown')
 assert.ok(await tree.locator(':focus').evaluate(el=>Number(el.dataset.rank)>5))
 await key('Home','')
 await key('ArrowLeft','')
 assert.equal(await tree.locator('.treeEntry').count(),1)
 await key('ArrowRight','')
 await key('ArrowRight','Relay0000.cradle')
 await tree.evaluate(el=>{el.scrollTop=28*3211})
 await icon(file('Relay3210.cradle'),'cradle')
 assert.equal(await tree.locator(':focus').getAttribute('data-doc'),'Relay0000.cradle')
 await file('Relay3210.cradle').click()
 await tab.locator('[data-file-icon="cradle"]').waitFor()
 assert.equal(await tab.getAttribute('data-doc'),'Relay3210.cradle')
 await file('Relay3210.cradle').focus()
 await key('Home','')
 await key('ArrowLeft','')
 await p.locator('.tab[data-doc="Relay4998.kt"] .tabLabel').click()
 await file('Relay4998.kt').waitFor()
 await icon(tree.locator('.treeEntry.selected'),'kotlin')
 assert.ok(await tree.locator('.treeEntry').count()<=60)
 await p.goto(url+'?nested')
 await p.waitForFunction(()=>window.cradleWorkbench?.ready)
 const last='src/deep/Relay4990.cradle'
 await icon(file(last),'cradle')
 await file(last).focus()
 await key('ArrowLeft','src/deep/')
 await key('ArrowLeft','src/deep/')
 await key('ArrowDown','src/empty/')
 await key('ArrowRight','src/empty/')
 await key('ArrowRight','src/empty/inside/')
 await key('ArrowLeft','src/empty/')
 await key('ArrowUp','src/deep/')
 await key('ArrowRight','src/deep/')
 await key('ArrowRight','src/deep/Relay0000.cradle')
 assert.deepEqual(errors,[])
 console.log('Project tree • 5,000 files, focused rows, navigation, tab reveal and nested folders passed',JSON.stringify(stats))
}finally{await browser.close()}
