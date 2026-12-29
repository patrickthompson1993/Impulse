import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

// Production browser database, actual editor and check queue. Only the macOS
// directory listing and disk reads are simulated. No native permissions.
const input=resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))
const marker='window.cradleWorkbench=Object.freeze('
const html=(await readFile(input,'utf8')).replace(marker,
  'window.fixture={S,jvm,jvmCache,current,checkDisk,checkProject,loadDocs,openDoc};'+marker)
assert.ok(html.includes('window.fixture={'))
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
const count=3000
try{
  const p=await browser.newPage({viewport:{width:1400,height:886},reducedMotion:'reduce'})
  p.setDefaultTimeout(15000)
  const errors=[]
  p.on('pageerror',e=>errors.push(e.message))
  await p.route('**/*',route=>route.fulfill({contentType:'text/html',body:html}))
  await p.addInitScript(count=>{
    const path=n=>'src/Relay'+n+'.java'
    const text=(n,changed=false)=>n===0?'class Relay0 { int press() { return Relay'+(count-1)+'.bounce(); } }':
      'class Relay'+n+' { static int '+(n===count-1?'bounce':'gain'+n)+'() { return '+(changed?'4':'3')+'; } String marker = "secretLiteral"; } // privateComment'
    const files=Array.from({length:count},(_,n)=>{
      const changed=n===7&&localStorage.touched==='yes'
      return {path:path(n),size:text(n,changed).length,diskStamp:n===3?undefined:changed?'edit':'initial'}
    })
    const index=new Map(files.map((item,n)=>[item.path,n]))
    window.testDisk={reads:[],files}
    const read=path=>{
      testDisk.reads.push(path)
      const n=index.get(path),entry=files[n]
      if(!entry)throw Error('No fixture file '+path)
      return {...entry,text:text(n,entry.diskStamp==='edit'),version:'version-'+entry.diskStamp}
    }
    window.cradleIDE={platform:'mac',capabilities:['files'],async request(op,args={}){
      if(op==='workspace')return {root:'/fixture',name:'Fixture',path:files[0].path,files,folders:['src']}
      if(op==='read')return read(args.path)
      if(op==='readBatch')return {files:args.paths.map(read)}
      throw Error('Unexpected operation: '+op)
    }}
    window.cacheRows=async task=>{
      const db=await new Promise((resolve,reject)=>{
        const req=indexedDB.open('impulse-symbols',1)
        req.onerror=()=>reject(req.error);req.onsuccess=()=>resolve(req.result)
      })
      try{
        return await new Promise((resolve,reject)=>{
          const tx=db.transaction(['projects','symbols'],'readwrite')
          const store=tx.objectStore('symbols'),meta=tx.objectStore('projects')
          const rows=store.getAll(),keys=store.getAllKeys(),values=meta.getAll(),ids=meta.getAllKeys()
          let answer
          ids.onsuccess=()=>{
            answer={rows:rows.result,meta:values.result}
            if(task==='corrupt'){
              const i=rows.result.findIndex(g=>g.some(r=>r[0]===path(6)))
              const group=rows.result[i]
              group.find(r=>r[0]===path(6))[1]='{}'
              store.put(group,keys.result[i])
            }
            if(task==='expire')meta.put({...values.result[0],at:0},ids.result[0])
          }
          tx.oncomplete=()=>resolve(answer)
          tx.onabort=()=>reject(tx.error)
        })
      }finally{db.close()}
    }
  },count)
  const ready=async()=>{
    await p.waitForFunction(()=>window.cradleWorkbench?.ready&&window.fixture?.jvm.indexStats?.files)
    return p.evaluate(()=>({...fixture.jvm.indexStats,reads:testDisk.reads.length,active:fixture.jvmCache.info(fixture.S.space).active}))
  }
  const open=async()=>{await p.reload();return ready()}
  const toggle=async active=>{
    await p.evaluate(()=>cradleWorkbench.dispatch('jvmCache'))
    const dialog=p.getByRole('dialog',{name:'JVM index cache'})
    await dialog.getByRole('button',{name:active?'Enable for this folder':'Turn off and clear'}).click()
    await dialog.waitFor({state:'hidden'})
  }
  await p.goto('https://impulse.test/')
  const cold=await ready()
  assert.equal(cold.files,count)
  assert.equal(cold.reads,count)
  assert.equal(cold.active,false)
  assert.deepEqual(await p.evaluate(()=>cacheRows()),{rows:[],meta:[]})
  await toggle(true)
  const stored=await p.evaluate(async()=>{
    const data=await cacheRows('corrupt'),s=JSON.stringify(data)
    localStorage.touched='yes'
    return {count:data.rows.flat().length,leak:/privateComment|secretLiteral|return 3|\/fixture/.test(s)}
  })
  assert.deepEqual(stored,{count:count-1,leak:false})
  const warm=await open()
  assert.equal(warm.active,true)
  assert.equal(warm.restored,count-4)
  assert.equal(warm.reads,4)
  assert.deepEqual(await p.evaluate(()=>testDisk.reads.slice().sort()),[0,3,6,7].map(n=>'src/Relay'+n+'.java'))
  await p.evaluate(async()=>{
    const {S,current,jvm}=fixture,pos=current().source.indexOf('bounce')
    S.active.ink.setSelectionRange(pos,pos)
    await jvm.symbol('references')
    if(S.usages.length!==2)throw Error('Missing result in sparse index')
    await jvm.symbol('documentation')
  })
  await p.getByRole('dialog',{name:/bounce/}).waitFor()
  await p.keyboard.press('Escape')
  assert.equal(await p.evaluate(()=>testDisk.reads.length),5)
  await p.evaluate(async()=>{
    const {S,current,jvm}=fixture,pos=current().source.indexOf('bounce')
    S.active.ink.setSelectionRange(pos,pos)
    await jvm.symbol('definition')
  })
  await p.waitForFunction(n=>fixture.current().path==='src/Relay'+n+'.java',count-1)
  await p.evaluate(()=>fixture.jvmCache.flush(fixture.S.space))
  assert.equal((await open()).reads,2)
  const stale=await p.evaluate(async()=>{
    const {S,current,jvm}=fixture,pos=current().source.indexOf('bounce')
    testDisk.files[12].diskStamp='edit'
    S.active.ink.setSelectionRange(pos,pos)
    try{await jvm.symbol('rename')}catch(e){return e.message}
    return ''
  })
  assert.match(stale,/Relay12\.java changed/)
  assert.equal(await p.evaluate(()=>[...fixture.S.space.docs.values()].filter(d=>d.dirty).length),0)
  await toggle(false)
  assert.deepEqual(await p.evaluate(()=>cacheRows()),{rows:[],meta:[]})
  assert.equal((await open()).reads,count)
  await toggle(true)
  await p.evaluate(()=>cacheRows('expire'))
  const expired=await open()
  assert.equal(expired.reads,count)
  assert.equal(expired.active,false)
  assert.deepEqual(await p.evaluate(()=>cacheRows()),{rows:[],meta:[]})
  assert.deepEqual(errors,[])
  console.log('JVM cache · consent, recovery, navigation, refactoring, expiry and removal passed',{files:count,coldReads:cold.reads,warmReads:warm.reads,coldMs:Math.round(cold.ms),warmMs:Math.round(warm.ms)})
}finally{await browser.close()}
