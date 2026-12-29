import {chromium} from 'playwright'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {binary} from './helpers.mjs'
import {dirname,join,resolve} from 'node:path'

// Keep the synthetic disk offline. Exceed both the former text and match
// limits, including a single file that spans several result pages.
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
try{
  const p=await browser.newPage({offline:true,viewport:{width:1450,height:900},reducedMotion:'reduce'})
  p.setDefaultTimeout(12000)
  const errors=[]
  p.on('pageerror',e=>errors.push(e.message))
  await p.addInitScript(()=>{
    const files=Array.from({length:10000},(_,i)=>({path:(i<=2?'lib/':i===3?'lib2/':'src/')+'Relay'+String(i).padStart(4,'0')+'.txt',size:1900}))
    for(const file of files)file.diskStamp='S1'
    files[16].path='src/RateLimitHTTPServer0016.txt'
    const root='C:\\Search'
    const changed=new Set()
    const get=path=>({path,diskStamp:changed.has(path)?'S2':'S1',text:'x'.repeat(1800)+'\r\n'+(path.endsWith('0002.txt')?'packet\r\n'.repeat(224):'')+(changed.has(path)?'Lift ':'Push ')+path.match(/\d{4}/)[0],version:'v1'})
    window.revise=index=>{
      const item=files[index]
      item.diskStamp='S2';changed.add(item.path)
      window.dispatchEvent(new CustomEvent('cradle-change',{detail:{root,changes:[],rescan:true}}))
    }
    window.counter={chunks:0,largest:0,singles:0,seen:0}
    window.cradleIDE={platform:'windows',capabilities:['files'],async request(op,args={}){
      if(op==='workspace')return {root,name:'Search',path:files[0].path,files,folders:['lib','lib2','src']}
      const item=path=>window.failed===path?{path,error:'unreadable'}:get(path)
      if(op==='read'){counter.singles++;if(window.failed===args.path)throw Error('unreadable');return get(args.path)}
      if(op==='readBatch'){
        counter.chunks++
        counter.largest=Math.max(counter.largest,args.paths.length)
        const pages=args.paths.slice(0,50)
        counter.seen+=pages.length
        return {files:pages.map(item)}
      }
      return null
    }}
  })
  const url=pathToFileURL(resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))).href
  await p.goto(url)
  await p.waitForFunction(()=>window.cradleWorkbench?.ready)
  const action=id=>p.evaluate(id=>window.cradleWorkbench.dispatch(id),id)
  const side=p.locator('.searchProject')
  const query=side.getByLabel('Find in files',{exact:true})
  const replace=side.getByLabel('Replace in files',{exact:true})
  const filter=side.getByLabel('Files to include')
  const scope=side.getByLabel('Search scope')
  const review=side.getByText('Review replacements',{exact:false})
  const page=side.getByLabel('Search results page')
  const row=side.locator('.hitFile .hit')
  const count=(n,f)=>side.getByText(n+(n===1?' result in ':' results in ')+f+(f===1?' file':' files'),{exact:true}).waitFor()
  const jump=async n=>{await page.fill(String(n));await page.press('Enter')}
  const ink=p.locator('.pane.focused .ink')
  await action('quick')
  const choose=p.getByRole('combobox',{name:'Search everywhere'})
  const option=p.locator('#navResults [aria-selected=true]')
  assert.equal(await option.getAttribute('aria-setsize'),'10000')
  assert.ok(await p.locator('#navResults [role=option]').count()<55)
  await choose.press('PageDown')
  assert.ok(Number(await option.getAttribute('aria-posinset'))>2)
  await choose.press('End')
  assert.equal(await option.getAttribute('aria-posinset'),'10000')
  assert.match(await option.textContent(),/Relay9999/)
  await choose.press('Home')
  assert.equal(await option.getAttribute('aria-posinset'),'1')
  await choose.fill('RLHS')
  assert.match(await option.textContent(),/RateLimitHTTPServer/)
  assert.equal(await option.locator('mark').count(),4)
  await choose.fill('RLimitSrv')
  assert.match(await option.textContent(),/RateLimitHTTPServer/)
  await choose.fill('src/Relay9999.txt:2:4')
  assert.match(await option.textContent(),/Relay9999/)
  await choose.press('Escape')
  await action('replaceAll')
  const start=Date.now()
  await query.fill('Push')
  await count(10000,10000)
  await row.nth(99).waitFor()
  const cold=Date.now()-start
  assert.equal(await row.count(),100)
  const stats=await p.evaluate(()=>window.counter)
  assert.equal(stats.largest,64)
  assert.ok(stats.chunks<340&&stats.seen>=9999&&stats.singles<5,JSON.stringify(stats))
  await jump(100)
  await side.locator('[title="src/Relay9999.txt:2"]').waitFor()
  await side.getByLabel('Previous results page').click()
  await side.locator('[title="src/Relay9899.txt:2"]').waitFor()
  await side.getByLabel('Next results page').click()
  await side.locator('[title="src/Relay9999.txt:2"]').waitFor()
  assert.equal(await row.count(),100)
  await scope.selectOption('folder')
  await count(3,3)
  await scope.selectOption('open')
  await count(1,1)
  assert.equal((await p.evaluate(()=>window.counter)).seen,stats.seen)
  await scope.selectOption('project')
  const lookup=Date.now()
  await query.fill('pUSH 1042')
  await count(1,1)
  await side.locator('[title="src/Relay1042.txt:2"]').waitFor()
  const indexed=Date.now()-lookup
  const warm=(await p.evaluate(()=>counter.seen))-stats.seen
  assert.ok(warm<20,'Hot lookup reread '+warm+' files')
  assert.ok(parseInt(await side.locator(':scope>small').getAttribute('title'))>9900)
  const unchanged=await p.evaluate(()=>counter.seen+counter.singles)
  await p.evaluate(()=>revise(1042))
  await count(0,0)
  await query.fill('Lift 1042')
  await count(1,1)
  await side.locator('[title="src/Relay1042.txt:2"]').waitFor()
  const rescanned=(await p.evaluate(()=>counter.seen+counter.singles))-unchanged
  assert.ok(rescanned>=1&&rescanned<20,'Edit rescan reread '+rescanned+' files')
  await filter.fill('*.txt, !src/, !lib2/')
  await query.fill('packet')
  await count(224,1)
  await page.waitFor()
  await jump(3)
  await side.locator('[title="lib/Relay0002.txt:225"]').waitFor()
  assert.equal(await row.count(),24)
  await side.getByLabel('Regular expression').click()
  await query.fill('[')
  await side.getByText(/invalid regular expression/i).waitFor()
  assert.ok(await review.isDisabled())
  await replace.fill('Fire $1')
  await query.fill('Push (\\d+)')
  await count(3,3)
  await side.getByLabel('Replace in lib/Relay0001.txt').uncheck()
  await review.click()
  await p.locator('#dialog[open]').getByText('Apply changes',{exact:true}).click()
  await p.waitForFunction(()=>document.querySelector('.pane.focused .ink').value.endsWith('Fire 0000'))
  await scope.selectOption('dirty')
  await query.fill('Fire')
  await count(2,2)
  await action('undo')
  await p.waitForFunction(()=>document.querySelector('.pane.focused .ink').value.endsWith('Push 0000'))
  await count(0,0)
  await scope.selectOption('project')
  await p.evaluate(()=>{window.failed='lib/Relay0001.txt'})
  await filter.fill('lib/*.txt')
  await query.fill('Push')
  await side.getByLabel('Refresh results').click()
  await side.getByText('1 files skipped · review disabled').waitFor()
  assert.ok(await review.isDisabled())
  await p.evaluate(()=>{window.failed=null})
  await side.getByLabel('Refresh results').click()
  await count(3,3)
  await filter.fill('src/*9999.txt')
  await query.fill('Push')
  await count(1,1)
  await row.first().click()
  await p.waitForFunction(()=>document.querySelector('.pane.focused .ink').value.endsWith('Push 9999'))
  assert.equal(await ink.evaluate(e=>e.value.slice(e.selectionStart,e.selectionEnd)),'Push')
  assert.deepEqual(errors,[])
  console.log('Project search · 10,000 files / 18 MB in '+cold+' ms including debounce · '+stats.chunks+' mock disk batches · new indexed query in '+indexed+' ms and '+warm+' disk reads · '+rescanned+' reads after one disk edit · virtual navigation, scoped search, pagination, unreadable files, regex preview, per-file selection, undo and navigation passed')
}finally{await browser.close()}
