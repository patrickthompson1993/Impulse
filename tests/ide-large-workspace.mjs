import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

// No native permissions are granted. Synthetic desktop listings exercise the
// actual shipping tree, search dialog and change reconciliation code.
const input=resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))
const marker='window.cradleWorkbench=Object.freeze('
const html=(await readFile(input,'utf8')).replace(marker,
  'window.fixture={S,projectRows,renderSide,checkDisk,loadDocs,current,nativeSpace,mergeListing,loadDoc};'+marker)
assert.ok(html.includes('window.fixture={'))
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
try{
  const p=await browser.newPage({viewport:{width:1490,height:931},reducedMotion:'reduce'})
  p.setDefaultTimeout(15000)
  const errors=[]
  p.on('pageerror',e=>errors.push(e.message))
  await p.route('**/*',r=>r.fulfill({contentType:'text/html',body:html}))
  await p.addInitScript(()=>{
    const folders=['src',...Array.from({length:50},(_,i)=>'src/mod'+i)]
    const files=Array.from({length:50000},(_,i)=>({path:'src/mod'+Math.floor(i/1000)+'/Relay'+String(i).padStart(5,'0')+'.txt',size:40,diskStamp:'s1'}))
    const index=new Map(files.map(f=>[f.path,f]))
    window.fixtureDisk={files,folders,index,reads:0,start:0}
    const read=path=>{
      fixtureDisk.reads++
      const item=index.get(path)
      if(!item)throw Error('Missing '+path)
      return {path,diskStamp:item.diskStamp,text:'Hello\n'+path+'\n'+item.diskStamp,version:'version-'+item.diskStamp}
    }
    window.cradleIDE={platform:'windows',capabilities:['files'],async request(op,args={}){
      if(op==='workspace'){
        fixtureDisk.start=performance.now()
        return {root:'C:\\Workspace',name:'Workspace',path:files[0].path,files,folders}
      }
      if(op==='read')return read(args.path)
      if(op==='readBatch')return {files:args.paths.map(read)}
      throw Error('Unexpected host operation '+op)
    }}
  })
  await p.goto('https://impulse.test/')
  await p.waitForFunction(()=>window.cradleWorkbench?.ready)
  const timing=await p.evaluate(async()=>{
    const {S,renderSide,projectRows}=fixture
    const report={files:S.space.docs.size,readyMs:Math.round(performance.now()-fixtureDisk.start)}
    if(S.space.docs.size!==50000||fixtureDisk.reads!==1)throw Error('Workspace should load one file at startup')
    for(const dir of fixtureDisk.folders)S.expanded.add(dir+'/')
    if(projectRows().length!==50052)throw Error('Expanded tree lost nodes')
    renderSide()
    const times=[]
    for(let i=0;i<16;i++){
      const before=performance.now()
      renderSide(true)
      times.push(performance.now()-before)
    }
    report.redrawP95Ms=+times.sort((a,b)=>a-b)[15].toFixed(2)
    S.expanded.delete('src/mod49/')
    if(projectRows().length!==49052)throw Error('Collapse did not remove descendants')
    renderSide()
    const start=performance.now()
    await cradleWorkbench.dispatch('quick')
    report.quickOpenMs=+(performance.now()-start).toFixed(2)
    const q=document.querySelector('[aria-controls="navResults"]')
    const queries=[]
    for(const text of ['R','Re','Rel','Relay4','Relay49','Relay499','Relay49999','Relay49999:2:4']){
      const before=performance.now()
      q.value=text;q.dispatchEvent(new Event('input',{bubbles:true}))
      queries.push(performance.now()-before)
    }
    report.searchMs=queries.map(n=>+n.toFixed(2))
    return report
  })
  assert.ok(await p.locator('#side [role=treeitem]').count()<100)
  const q=p.getByRole('combobox',{name:'Search everywhere'})
  assert.match(await p.locator('#navResults [aria-selected=true]').textContent(),/Relay49999/)
  await q.press('Enter')
  await p.waitForFunction(()=>fixture.current().path.endsWith('Relay49999.txt'))
  await p.waitForFunction(()=>document.querySelector('.pane.focused .ink')?.selectionStart===9)
  await p.locator('#side .tree [data-path$="Relay49999.txt"]').waitFor()
  const reads=await p.evaluate(async()=>{
    const {S,loadDocs,checkDisk,current,projectRows}=fixture
    const {files,index}=fixtureDisk
    await loadDocs(files.slice(0,512).map(f=>f.path))
    const old=fixtureDisk.reads
    files[460].diskStamp='s2'
    await checkDisk(null,true)
    if(!S.space.docs.get(files[460].path).source.endsWith('s2'))throw Error('Rescan did not find changed file')
    if(!current().path.endsWith('49999.txt'))throw Error('Lost active editor')
    const reads=fixtureDisk.reads-old
    const removed=files[5000].path
    files[5000]={...files[5000],path:removed.replace('Relay','Renamed')}
    index.delete(removed);index.set(files[5000].path,files[5000])
    await checkDisk(null,true)
    const rows=projectRows()
    if(rows.some(r=>r.path===removed)||!rows.some(r=>r.path===files[5000].path))throw Error('Stale tree after same-size rename')
    return reads
  })
  assert.equal(reads,1,'Only the file with a new disk stamp should be reread')
  assert.deepEqual(errors,[])
  console.log('Desktop listing, virtualized tree and navigation • simulated storage, excludes paint', {...timing,rescanReads:reads})
}finally{await browser.close()}
