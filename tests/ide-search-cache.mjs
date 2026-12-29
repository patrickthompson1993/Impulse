// Use real browser workers and IndexedDB. Only the desktop disk is synthetic.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

const input=resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))
const marker='window.cradleWorkbench=Object.freeze('
const html=(await readFile(input,'utf8')).replace(marker,
  'window.searchFixture={projectSearchState,textCache,current};'+marker)
assert.ok(html.includes('window.searchFixture='))
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
const count=10000
try{
  const context=await browser.newContext({viewport:{width:1310,height:830},reducedMotion:'reduce'})
  await context.route('**/*',route=>route.fulfill({contentType:'text/html',body:html}))
  await context.addInitScript(count=>{
    const files=Array.from({length:count},(_,i)=>({
      path:(i<30?'lib/':'src/')+'Relay'+i+'.txt',size:1000,
      diskStamp:i===3?undefined:i===71&&localStorage.edited?'edited':'original'
    }))
    const byPath=new Map(files.map(item=>[item.path,item]))
    const changed=()=>localStorage.edited?'DeepSprings':'WideValleys'
    window.fixtureDisk={reads:[],pause:false}
    const read=path=>{
      fixtureDisk.reads.push(path)
      const item=byPath.get(path)
      if(!item)throw Error('Unknown file '+path)
      const payload=item.path==='src/Relay71.txt'?changed():
        item.path==='src/Relay131.txt'?'KelvinScale':
        item.path==='src/Relay231.txt'&&fixtureDisk.sameStamp?'GentleWaves':'QuietForest'
      const text=('NeverStoreMyFileContents '+payload+' '+path).padEnd(item.size,'x')
      return {...item,text,version:'disk-'+item.diskStamp}
    }
    window.cradleIDE={platform:'windows',capabilities:['files'],async request(op,args={}){
      if(op==='workspace')return {root:'C:\\Search',name:'Search',path:files[0].path,files,folders:['src','lib']}
      if(op==='read')return read(args.path)
      if(op==='readBatch'){
        while(fixtureDisk.pause)await new Promise(resolve=>setTimeout(resolve,10))
        return {files:args.paths.map(read)}
      }
      throw Error('Unexpected '+op)
    }}
    window.stored=task=>new Promise((resolve,reject)=>{
      const req=indexedDB.open('impulse-text-search',1)
      req.onerror=()=>reject(req.error)
      req.onsuccess=()=>{
        const db=req.result,tx=db.transaction(['masks','projects'],'readwrite')
        const masks=tx.objectStore('masks'),meta=tx.objectStore('projects')
        const rows=masks.getAll(),keys=masks.getAllKeys(),values=meta.getAll(),ids=meta.getAllKeys()
        let answer
        ids.onsuccess=()=>{
          const list=rows.result
          const decode=group=>new TextDecoder().decode(group.bytes)
          answer={groups:list.length,folders:values.result.length,
            text:list.some(row=>decode(row).includes('NeverStoreMyFileContents'))}
          if(task==='damage'){
            const i=list.findIndex(g=>decode(g).includes('src/Relay71.txt'))
            if(i<0){tx.abort();return}
            const g=list[i]
            g.bytes.fill(0)
            masks.put(g,keys.result[i])
          }
          if(task==='expire')meta.put({...values.result[0],at:0},ids.result[0])
        }
        tx.oncomplete=()=>{db.close();resolve(answer)}
        tx.onabort=()=>{db.close();reject(tx.error||Error('Could not exercise cache'))}
      }
    })
  },count)
  const errors=[]
  const open=async(page=null)=>{
    const p=page||await context.newPage()
    if(!page){
      p.on('pageerror',error=>errors.push(error.message))
      p.setDefaultTimeout(20000)
      await p.goto('https://impulse.test/')
    }else await p.reload()
    await p.waitForFunction(()=>window.cradleWorkbench?.ready)
    return p
  }
  const p=await open()
  const stats=async(page=p)=>page.evaluate(async()=>{
    const state=searchFixture.projectSearchState()
    await state.storage.ready
    return {indexed:state.grams.size,restored:state.storage.restored,reads:fixtureDisk.reads.length,
      active:!!state.storage.epoch,corrupt:state.storage.corrupt,running:state.storage.running}
  })
  const dialog=p.getByRole('dialog',{name:'Search index'})
  const click=name=>dialog.getByRole('button',{name,exact:true}).click()
  const show=async()=>{
    await p.evaluate(()=>cradleWorkbench.dispatch('searchIndex'))
    await dialog.waitFor()
  }
  const build=async()=>{
    await click('Build index')
    await p.waitForFunction(()=>!searchFixture.projectSearchState().storage.running)
  }
  const query=async(value,total)=>{
    await p.evaluate(()=>cradleWorkbench.dispatch('search'))
    const side=p.locator('.searchProject')
    await side.getByLabel('Find in files',{exact:true}).fill(value)
    await side.getByText(total===1?'1 result in 1 file':total+' results in '+total+' files',{exact:true}).waitFor()
  }
  await show()
  await dialog.getByLabel('Files to index').fill('lib/*.txt')
  await build()
  assert.equal((await stats()).indexed,30)
  assert.deepEqual(await p.evaluate(()=>stored()),{folders:0,groups:0,text:false})
  await dialog.getByLabel('Files to index').fill('')
  await p.evaluate(()=>{fixtureDisk.pause=true})
  await click('Build index')
  await click('Pause indexing')
  await p.evaluate(()=>{fixtureDisk.pause=false})
  assert.equal((await stats()).indexed,30)
  await click('Save for this folder')
  await dialog.getByRole('button',{name:'Turn off and clear'}).waitFor()
  const start=Date.now()
  await build()
  const cold=await stats(),coldMs=Date.now()-start
  assert.equal(cold.indexed,count)
  assert.equal(cold.active,true)
  const stored=await p.evaluate(()=>window.stored())
  assert.ok(stored.groups>100&&stored.groups<=128&&!stored.text&&stored.folders===1)
  await click('Done')
  await p.evaluate(()=>{localStorage.edited='yes'})
  await open(p)
  const before=Date.now(),warm=await stats(),restoreMs=Date.now()-before
  assert.equal(warm.restored,count-3,JSON.stringify(warm))
  await query('DeepSprings',1)
  await query('WideValleys',0)
  const reads=(await stats()).reads
  assert.ok(reads>=3&&reads<25,'Warm search reread '+reads+' files')
  // U+212A folds to ASCII k in a Unicode case-insensitive search.
  await query('kelvinscale',1)
  await p.evaluate(()=>searchFixture.textCache.flush(searchFixture.projectSearchState()))
  await p.evaluate(()=>window.stored('damage'))
  await open(p)
  const damaged=await stats()
  assert.equal(damaged.corrupt,1)
  await query('DeepSprings',1)
  assert.ok((await stats()).reads<250)
  // A restored backup can keep both its size and file stamp. A manual
  // refresh must bypass every mask, cached count and recent disk read.
  await query('GentleWaves',0)
  await p.evaluate(()=>{fixtureDisk.sameStamp=true})
  const side=p.locator('.searchProject')
  await side.getByRole('button',{name:'Refresh results'}).click()
  await side.getByText('1 result in 1 file',{exact:true}).waitFor()
  assert.ok((await stats()).reads>=count-1)
  await p.evaluate(()=>searchFixture.textCache.flush(searchFixture.projectSearchState()))
  const peer=await open()
  assert.equal((await stats(peer)).active,true)
  await show()
  await click('Turn off and clear')
  await dialog.getByRole('button',{name:'Save for this folder'}).waitFor()
  await peer.evaluate(async()=>{
    const state=searchFixture.projectSearchState()
    await searchFixture.textCache.build(state)
    await searchFixture.textCache.flush(state)
  })
  assert.deepEqual(await p.evaluate(()=>window.stored()),{folders:0,groups:0,text:false})
  await peer.close()
  await click('Save for this folder')
  await build()
  await p.evaluate(()=>window.stored('expire'))
  await open(p)
  assert.equal((await stats()).active,false)
  assert.equal((await stats()).restored,0)
  assert.deepEqual(await p.evaluate(()=>window.stored()),{folders:0,groups:0,text:false})
  assert.deepEqual(errors,[])
  console.log('Search index · opt-in, filters, pause, warm file changes, missing stamps, corruption, consent revocation and expiry passed',
    {files:count,coldMs,restoreMs,restored:warm.restored,reads})
}finally{await browser.close()}
