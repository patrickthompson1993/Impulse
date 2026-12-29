import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

// Inject the fixture into an in-memory copy, never the shipping workbench.
// This exercises its actual Cradle vocabulary, EditBuffer, UI and check queue.
const input=resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))
const marker='window.cradleWorkbench=Object.freeze('
const html=(await readFile(input,'utf8')).replace(marker,
  'window.fixture={S,jvm,jvmIndex,current,loadDocs,loadDoc,EditBuffer,nativeSpace,checkProject};'+marker)
assert.ok(html.includes('window.fixture={'))
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
try{
  const errors=[]
  const p=await browser.newPage({viewport:{width:1500,height:955}})
  p.on('pageerror',e=>errors.push(e.message))
  await p.route('**/*',route=>route.fulfill({contentType:'text/html',body:html}))
  await p.addInitScript(()=>{
    window.cradleIDE={capabilities:[],request:(op,args)=>window.fixtureRequest?.(op,args)||Promise.resolve(null)}
  })
  await p.goto('https://impulse.test/#java')
  await p.waitForFunction(()=>window.cradleWorkbench?.ready)
  const io=await p.evaluate(async()=>{
    const {EditBuffer,nativeSpace,loadDoc,loadDocs}=window.fixture
    const makeSpace=n=>nativeSpace({root:'/fixture',files:Array.from({length:n},(_,i)=>({path:'File'+i+'.java',size:16}))})
    const value=path=>({path,version:'1',text:'class '+path.slice(0,-5)+' {}'})
    const requests=[]
    let space=makeSpace(4)
    window.fixtureRequest=async(op,{paths,path})=>{
      requests.push([op,...paths||[path]])
      if(op==='read')return value(path)
      // Model a short native reply with one per-file error.
      return {files:paths.slice(0,2).map(p=>p==='File1.java'?{path:p,error:'read denied'}:value(p))}
    }
    const pending=loadDocs(['File0.java','File1.java','File0.java','File2.java','File3.java'],space)
    const single=loadDoc('File3.java',space)
    const results=await pending
    const shared=results[0].value===results[2].value&&results[4].value===await single
    const retry=(await loadDoc('File1.java',space)).source
    const malformed=[]
    for(const files of [[],[value('File1.java')],[{path:'File0.java',version:1,text:'bad'}],[null]]){
      space=makeSpace(2)
      window.fixtureRequest=async()=>({files})
      malformed.push((await loadDocs([...space.docs.keys()],space)).every(r=>r.status==='rejected'))
    }
    space=makeSpace(3)
    window.fixtureRequest=async(op,{paths})=>{
      await Promise.resolve()
      space.docs.set(paths[1],new EditBuffer(paths[1],'manual edit'))
      return {files:paths.map(value)}
    }
    const race=await loadDocs([...space.docs.keys()],space)
    space=makeSpace(3)
    window.fixtureRequest=async(op,{path})=>{
      if(op==='readBatch')throw Error('Unsupported operation readBatch')
      return value(path)
    }
    const legacy=(await loadDocs([...space.docs.keys()],space)).every(r=>r.value?.source.startsWith('class File'))
    return {shared,requests,retry,status:results.map(r=>r.status),malformed,
      race:race.map(r=>r.status==='fulfilled'?r.value.source:'rejected'),legacy}
  })
  assert.deepEqual(io.requests,[['readBatch','File0.java','File1.java','File2.java','File3.java'],['readBatch','File2.java','File3.java'],['read','File1.java']])
  assert.equal(io.retry,'class File1 {}')
  assert.deepEqual(io.status,['fulfilled','rejected','fulfilled','fulfilled','fulfilled'])
  assert.deepEqual(io.race,['class File0 {}','rejected','class File2 {}'])
  assert.ok(io.shared&&io.legacy&&io.malformed.every(Boolean))
  const compiler=await p.evaluate(()=>{
    const {EditBuffer,jvmIndex:idx}=window.fixture
    const db=idx.combine(new Map()),files=['Motion.kt','Use.kt']
    const motion='package app\nfun tap(n: Int) = n * 2\nfun tap(n: Double) = n * 3'
    const usage='package ui\nimport app.tap\nfun show() = "tap = ${tap(n = 3)}"\nval value = tap(2.5)'
    const add=(name,text)=>{
      const document=new EditBuffer(name,text)
      idx.update(db,name,idx.index(document),document.source)
      return db.files.get(name)
    }
    const decl=add(files[0],motion),call=add(files[1],usage)
    const importAt=usage.indexOf('tap'),site=usage.indexOf('tap(n')
    const packet={language:'Kotlin',files,methods:[
      [1,[0,motion.indexOf('tap')],[1,importAt,1],[1,site]],
      [1,[0,motion.lastIndexOf('tap')],[1,importAt,1],[1,usage.lastIndexOf('tap')]],
      [2,[0,motion.indexOf('n: Int')],[0,motion.indexOf('n * 2')],[1,usage.indexOf('n = 3')]]
    ]}
    let active=true
    idx.bindMethods(db,packet,()=>active)
    const find=at=>idx.locate(db,call,at).resolved
    const selected=find(site+1),parameter=find(usage.indexOf('n = 3')),sibling=find(usage.lastIndexOf('tap'))
    const plan=idx.renamePlan(db,selected.target,selected.sites,'bounce')
    const local=idx.renamePlan(db,parameter.target,parameter.sites,'velocity')
    const row=[1,[0,plan.edits[files[0]].indexOf('bounce')],[1,importAt],[1,plan.edits[files[1]].lastIndexOf('bounce')]]
    const accept=(methods,overrides={})=>idx.matchesCandidate(plan,[{...packet,methods,...overrides}])
    const errors=[
      accept([row],{files:[files[0]]}),accept([row],{files:['Wrong.kt',files[1]]}),
      accept([row],{language:'Java'}),accept([row,row]),accept([row,[2,[1,1],row[3]]]),
      ...[null,[],[1,row[1]],[0,...row.slice(1)],[2,...row.slice(1)],row.slice(0,3),
          [...row,row[3]],[1,row[1],row[2],row[2]],[1,row[1],row[2],[1,site]],
          [1,row[1],row[2],[1,row[3][1],1]],[1,row[1],row[2],['1',row[3][1]]],
          [1,row[1],row[2],[null,row[3][1]]]].map(bad=>accept([bad]))
    ]
    const verified=accept([row])&&idx.matchesCandidate(local,[{...packet,methods:[
      [2,[0,local.edits[files[0]].indexOf('velocity')],[0,local.edits[files[0]].lastIndexOf('velocity')],
        [1,local.edits[files[1]].indexOf('velocity')]]
    ]}])
    const sharedIsAmbiguous=!find(importAt)
    active=false
    const stale=!find(site)&&!idx.locate(db,decl,motion.indexOf('tap')).resolved
    return {verified,stale,sharedIsAmbiguous,rejected:errors.every(x=>!x),differentOverload:sibling.target!==selected.target,
      unchanged:db.sources[files[0]]===motion&&db.sources[files[1]]===usage,edits:plan.edits,parameter:local.edits}
  })
  assert.ok(compiler.rejected&&compiler.verified&&compiler.stale&&compiler.unchanged&&compiler.differentOverload&&compiler.sharedIsAmbiguous)
  assert.equal(compiler.edits['Motion.kt'],'package app\nfun bounce(n: Int) = n * 2\nfun tap(n: Double) = n * 3')
  assert.equal(compiler.edits['Use.kt'],'package ui\nimport app.bounce\nimport app.tap\nfun show() = "tap = ${bounce(n = 3)}"\nval value = tap(2.5)')
  assert.equal(compiler.parameter['Use.kt'],'package ui\nimport app.tap\nfun show() = "tap = ${tap(velocity = 3)}"\nval value = tap(2.5)')
  const report=await p.evaluate(async()=>{
    const {S,jvm,jvmIndex,current,EditBuffer,checkProject}=window.fixture
    const ensure=(value,why)=>{if(!value)throw Error(why)}
    const n=10000,docs=S.space.docs,active=current()
    docs.clear()
    docs.set(active.path,active)
    const edit=(doc,text)=>{
      doc.mutate(0,doc.source.length,text)
      S.generation++;jvm.changed(doc)
    }
    edit(active,'class Main { static int run() { return End.terminalLookup(123); } }')
    for(let i=2;i<n;i++){
      const kt=i%2===0,name='File'+i,path='src/'+name+(kt?'.kt':'.java')
      const source=kt?'class '+name+' { fun measure'+i+'(n: Int) = n * 2 }':
        'class '+name+' { static int measure'+i+'(int n) { return n * 2; } }'
      docs.set(path,new EditBuffer(path,source))
    }
    const path='src/End.java'
    const end=new EditBuffer(path,'class End { static int terminalLookup(int value) { return value; } }')
    docs.set(path,end)
    jvm.refreshListing()
    await checkProject()
    const cold=jvm.indexStats
    ensure(cold.files===n&&cold.full&&cold.updated===n,'Large index was incomplete: '+JSON.stringify(cold))
    const previous=S.symbols,declarations=previous.length
    let yielded=false
    jvm.refreshListing()
    setTimeout(()=>{yielded=true;S.checkToken++},0)
    const cancelled=await checkProject()
    ensure(!cancelled&&yielded&&S.symbols===previous,'Cancelled indexing published a partial snapshot '+JSON.stringify({cancelled,yielded,prior:S.symbols===previous,stats:jvm.indexStats}))
    await checkProject()
    ensure(jvm.indexStats.updated===0&&jvm.indexStats.reused===n,'Unchanged files were reparsed after cancellation')
    await jvm.action('jvm')
    jvm.refreshListing()
    // checkProject returns from the first timed yield. Dispatch now since
    // another timer can finish the entire warm scan on a fast machine.
    const pausing=checkProject()
    const pause=document.querySelector('.jvmIndex button')
    ensure(pause?.textContent.includes('Pause'),'No visible pause action during indexing')
    pause.click()
    await pausing
    ensure(jvm.status()==='Partial index'&&jvm.indexStats.paused&&jvm.indexStats.files<n,'Pause did not stop indexing')
    const resume=document.querySelector('.jvmIndex button')
    ensure(resume?.textContent.includes('Resume'),'No resume action for paused indexing')
    resume.click()
    const deadline=performance.now()+10000
    while(jvm.indexStats.paused&&performance.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20))
    ensure(jvm.indexStats.files===n&&!jvm.indexStats.paused&&jvm.status()!=='Partial index','Resume did not finish indexing')
    const previousSymbol=jvm.symbols('src/File9999.java')[0]
    ensure(previousSymbol&&jvm.symbols(path).some(d=>d.word==='terminalLookup'),'Missing late symbols')
    const probe=new EditBuffer('Probe.java','End.termi')
    ensure(jvm.complete(probe,probe.source.length).items.some(i=>i.label==='terminalLookup'),'Missing completion')
    const times=[],totals=[]
    for(let i=0;i<30;i++){
      const start=performance.now()
      edit(end,'class End { static int revisedLookup'+i+'(int value) { return value+'+i+'; } }')
      await checkProject()
      totals.push(performance.now()-start)
      const st=jvm.indexStats
      ensure(!st.full&&st.updated===1&&st.reused===n-1,'Edited a single source but rebuilt other files')
      ensure(jvm.symbols('src/File9999.java')[0]===previousSymbol,'Replaced an unchanged symbol')
      ensure(!S.symbols.some(d=>d.word==='terminalLookup'),'Stale declaration survived a rename')
      times.push(st.ms)
    }
    ensure(!jvm.complete(probe,probe.source.length).items.some(i=>i.label==='terminalLookup'),'Completion used a removed symbol')
    edit(end,'class End { static int revised(int value) { return value; }')
    edit(active,'class Main { int run() { return End.revised(123); } }')
    await checkProject()
    ensure(jvm.indexStats.updated===2&&S.problems.some(p=>p.path===end.path),'Two-file edit or error propagation failed')
    edit(end,end.source+' }')
    await checkProject()
    ensure(!S.problems.length,'Removed diagnostic remained in index')
    docs.delete('src/File9999.java')
    docs.set('build.gradle',new EditBuffer('build.gradle','plugins { id "java" }'))
    jvm.refreshListing();S.generation++
    await checkProject()
    ensure(!jvm.symbols('src/File9999.java').length&&S.targets.includes('Gradle run'),'Same-size structural edit missed a deletion')
    const overflow=new EditBuffer('Overflow.java','class Overflow {}')
    docs.set(overflow.path,overflow);jvm.refreshListing()
    await checkProject()
    ensure(jvm.status()==='Partial index'&&jvm.indexStats.files===n,'Exceeding limit did not report a partial index')
    const warm=a=>a.sort((x,y)=>x-y)[Math.floor(a.length*.95)]
    return {files:n,declarations,coldMs:Math.round(cold.ms),incrementalP95Ms:+warm(times).toFixed(2),
      checkWithUiP95Ms:+warm(totals).toFixed(2),edits:times.length}
  })
  assert.deepEqual(errors,[])
  console.log('JVM incremental • batched reads, checked rename coordinates, cancellation, large-project updates and partial fallback passed',report)
}finally{await browser.close()}
