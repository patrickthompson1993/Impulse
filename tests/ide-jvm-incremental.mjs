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
  const cache=await p.evaluate(()=>{
    const {EditBuffer,jvmIndex:idx}=window.fixture
    const cases={
      'core/Maths.java':'package core;\n/** PRIVATE_DOC */\npublic final class Maths { public static double power(double n){ return n * 782098235; }\n'+
        ' public static double power(double n, int times) { return n*times; } static final String secret = "PRIVATE_LITERAL";\n'+
        ' public static void main(String[] args) { System.out.println(power(2)); } }',
      'app/Launch.java':'package app;\nimport static core.Maths.power;\nclass Launch { double go(double x) { return power(x) + power(x,2); } }',
      'app/Helper.kt':'package app\nimport core.Maths\nclass Helper { fun measure(n: Double) = Maths.power(n, 2) }\n'+
        'val secret = "PRIVATE_KOTLIN" // PRIVATE_COMMENT\nfun main() = println(Maths.power(2.5))',
      'app/build.gradle.kts':'plugins { java }\ndependencies { implementation("PRIVATE_GRADLE") }'
    }
    const cold=idx.combine(new Map()),warm=idx.combine(new Map()),rejected=[]
    for(const [path,text] of Object.entries(cases)){
      const meta={size:new TextEncoder().encode(text).length,diskStamp:'unchanged-'+path}
      const doc=Object.assign(new EditBuffer(path,text),meta)
      const unseen={path,...meta,loaded:false,rev:0}
      const file=idx.index(doc),packet=idx.serialize(file)
      if(!packet)throw Error('Could not cache '+path)
      const json=JSON.stringify(packet)
      if(json.includes('PRIVATE_')||json.includes('782098235')||json.includes(text))throw Error('Leaked source in '+path)
      const copy=idx.deserialize(unseen,JSON.parse(json))
      if(!copy?.cached||copy.units!==doc.source.length||copy.tokens.length!==file.tokens.length)throw Error('Wrong counts for '+path)
      if(!idx.deserialize({path,text,loaded:true,rev:0},packet))throw Error('Rejected matching source')
      const wrong=text.replace(/[a-z]/,'X')
      for(const test of [{...unseen,path:'Moved.java'},{...unseen,size:1},{...unseen,diskStamp:''},{...unseen,rev:1},
        {path,text:wrong,loaded:true,rev:0}])rejected.push(!idx.deserialize(test,packet))
      for(const change of [{version:0},{ids:[0]},{count:1000000000},{count:-1},{decls:[null]},{imports:[[1,2,3,4]]},
        {ids:[0,0,1,'<script>','',-1]},{ids:[0,0,1,'safe','',-1,0,0,1,'twice','',-1]}])
        rejected.push(!idx.deserialize(unseen,{...packet,...change}))
      idx.update(cold,path,file,text)
      idx.update(warm,path,copy)
    }
    const inspect=db=>({
      entries:db.entries.map(x=>x.name),tokens:db.tokens,units:db.units,
      declarations:db.symbols.map(d=>[d.path,d.word,d.start,d.end,d.name,d.runnable,d.params.map(p=>p.name)]),
      usages:db.symbols.filter(d=>d.word==='power').map(d=>idx.usages(db,d))
    })
    const before=inspect(cold),after=inspect(warm)
    const path='app/Helper.kt',doc=new EditBuffer(path,cases[path])
    idx.update(warm,path,idx.index(doc),doc.source)
    const hydrated=warm.units===cold.units&&warm.tokens===cold.tokens&&!warm.files.get(path).cached
    idx.update(warm,path,null)
    idx.update(cold,path,null)
    const removed=warm.units===cold.units&&warm.tokens===cold.tokens&&!warm.names.has('Helper')
    return {before,after,rejected:rejected.every(Boolean),hydrated,removed}
  })
  assert.deepEqual(cache.after,cache.before)
  assert.ok(cache.before.usages.every(s=>s.length>=3))
  assert.ok(cache.rejected&&cache.hydrated&&cache.removed)
  const lookup=await p.evaluate(async()=>{
    const {EditBuffer,jvmIndex:idx}=window.fixture
    const db=idx.combine(new Map()),active='app/Reader.kt'
    for(const [path,text] of [
      [active,'package app\nclass Reader { fun parseValues(i: Int): Int = i }'],
      ['core/Reader.java','package core;\nclass Reader { static class NumberParser { int parse(int i, String s){return i;} int parse(){return 0;} } }']
    ]){
      const doc=Object.assign(new EditBuffer(path,text),{size:text.length,diskStamp:'fresh'})
      const packet=idx.serialize(idx.index(doc))
      idx.update(db,path,idx.deserialize({path,size:doc.size,diskStamp:'fresh',loaded:false,rev:0},packet))
    }
    const names=async(q,method=false)=>(await idx.querySymbols(db,q,method,active)).items.map(d=>d.name+' '+d.params.length)
    return {classes:await names('Reader'),nested:await names('Reader.NP'),method:await names('Reader$NumberParser#parse(int, String)',true),
      exact:await names('parse',true),wild:await names('p*v* app',true),empty:await names('parse()',true),
      line:(await idx.querySymbols(db,'Reader:13',false,active)).line,cancelled:!await idx.querySymbols(db,'*',true,active,()=>false)}
  })
  assert.deepEqual(lookup,{classes:['app.Reader 0','core.Reader 0'],nested:['core.Reader$NumberParser 0'],
    method:['core.Reader$NumberParser.parse 2'],exact:['core.Reader$NumberParser.parse 2','core.Reader$NumberParser.parse 0','app.Reader.parseValues 1'],
    wild:['app.Reader.parseValues 1'],empty:['core.Reader$NumberParser.parse 0'],line:13,cancelled:true})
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
    const peers=[
      [1,[0,plan.edits[files[0]].lastIndexOf('tap')],[1,plan.edits[files[1]].indexOf('app.tap')+4],[1,plan.edits[files[1]].lastIndexOf('tap')]],
      [2,[0,plan.edits[files[0]].indexOf('n: Int')],[0,plan.edits[files[0]].indexOf('n * 2')],[1,plan.edits[files[1]].indexOf('n = 3')]]
    ]
    const accept=(methods,overrides={})=>idx.matchesCandidate(plan,[{...packet,methods:[...methods,...peers],...overrides}])
    const errors=[
      accept([row],{methods:[row]}),
      accept([row],{methods:[row,[...peers[0],peers[1][3]],peers[1].slice(0,3)]}), // A separate reference rebound silently.
      accept([row],{interop:{version:1,foreign:[]}}),
      accept([row],{files:[files[0]]}),accept([row],{files:['Wrong.kt',files[1]]}),
      accept([row],{language:'Java'}),accept([row,row]),accept([row,[2,[1,1],row[3]]]),
      ...[null,[],[1,row[1]],[0,...row.slice(1)],[2,...row.slice(1)],row.slice(0,3),
          [...row,row[3]],[1,row[1],row[2],row[2]],[1,row[1],row[2],[1,site]],
          [1,row[1],row[2],[1,row[3][1],1]],[1,row[1],row[2],['1',row[3][1]]],
          [1,row[1],row[2],[null,row[3][1]]]].map(bad=>accept([bad]))
    ]
    const verified=accept([row])&&idx.matchesCandidate(local,[{...packet,methods:[
      [1,[0,local.edits[files[0]].indexOf('tap')],[1,importAt,1],[1,site]],
      [1,[0,local.edits[files[0]].lastIndexOf('tap')],[1,importAt,1],[1,local.edits[files[1]].lastIndexOf('tap')]],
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
  const mixedTypes=await p.evaluate(()=>{
    const {EditBuffer,jvmIndex:idx}=window.fixture
    const a='core/Gauge.java',b='app/Meter.kt'
    const java='class Gauge { Meter read() { return null; } }'
    const kt='class Meter { fun read(): Gauge = Gauge() }'
    const name=btoa('Meter'),base=[0,java.indexOf('Gauge')],child=[0,kt.indexOf('Meter')]
    const j=[0,java.indexOf('Meter')],k=[0,kt.indexOf('Gauge')],other=[0,kt.lastIndexOf('Gauge')]
    const graph=(types=[[base,[k,other]]],keys=[[name,[j]]])=>{
      const db=idx.combine(new Map())
      for(const [path,source] of [[a,java],[b,kt]])idx.update(db,path,idx.index(new EditBuffer(path,source)),source)
      const packets=[
        {language:'Java',files:[a],methods:[[4,base],[0,[0,java.indexOf('read')]]],
          interop:{version:1,foreign:[],types:keys}},
        {language:'Kotlin',files:[b],methods:[[4,child]],interop:{version:1,foreign:[],exports:[],members:[[name,child]],types}}
      ]
      idx.bindMethods(db,packets,()=>true)
      const get=(path,site)=>idx.locate(db,db.files.get(path),site[1]).resolved
      const source=get(a,base),consumer=get(b,child)
      return {valid:!!db.javac,connected:source?.sites.length===3&&consumer?.sites.length===2&&!consumer.rename&&!source.rename&&
        source===get(b,k)&&source===get(b,other)&&consumer===get(a,j)}
    }
    const invalid=[null,{},[[base,[]]],[[base,[[1,k[1]]]]],[[base,[k,k]]],[[base,[k]],[base,[other]]],
      [[[0,java.indexOf('read')],[k]]],[[base,[[0,k[1],1]]]],[[base,['wrong']]]]
    return {connected:graph().connected,rejected:invalid.every(types=>!graph(types).valid)&&!graph([],[[{},[j]]]).valid}
  })
  assert.ok(mixedTypes.connected&&mixedTypes.rejected)
  const graph=await p.evaluate(()=>{
    const {EditBuffer,jvmIndex:idx}=window.fixture
    const source='interface Lens { int scale(); }\nclass Bright implements Lens { public int scale() { return 2; } }\n'+
      'class Use { int read(Lens value) { return value.scale(); } }'
    const path='Lens.java',doc=new EditBuffer(path,source),db=idx.combine(new Map())
    idx.update(db,path,idx.index(doc),doc.source)
    const packet=(text,name)=>{
      const base=text.indexOf('Lens'),child=text.indexOf('Bright'),a=text.indexOf(name)
      const b=text.indexOf(name,a+1),use=text.lastIndexOf(name)
      return {language:'Java',files:[path],methods:[[5,[0,base]],[5,[0,child]],[0,[0,a],[0,use]],[0,[0,b]]],
        hierarchy:[[0,child,0,base]],overrides:[[0,b,0,a]],contracts:[[0,a,0,base,3],[0,b,0,child,1]]}
    }
    let live=true
    const input=packet(source,'scale')
    idx.bindMethods(db,input,()=>live)
    const lookup=()=>idx.locate(db,db.files.get(path),source.lastIndexOf('scale')).resolved
    const bound=lookup(),family=idx.family(bound),plan=idx.familyPlan(db,bound,'amplify')
    const after=packet(source.replaceAll('scale','amplify'),'amplify')
    const verify=patch=>idx.matchesCandidate(plan,[{...after,...patch}])
    const [a,b,c,d]=after.methods
    const invalid=[{files:['Other.java']},{hierarchy:[]},{overrides:[]},{contracts:[]},
      {contracts:[...after.contracts,...after.contracts]},{overrides:[[...d[1],...d[1]]]},
      {overrides:[[...a[1],...d[1]]]},{hierarchy:[[...d[1],...a[1]]]},{contracts:[[...d[1],...b[1],5]]},
      {methods:[a,b,c.slice(0,2),[...d,c[2]]]},{methods:[a,b,c.slice(0,2),d]}]
    const view=idx.hierarchy(bound,true)
    const throws=f=>{try{f();return false}catch{return true}}
    live=false
    const stale=throws(()=>idx.familyPlan(db,bound,'double'))
    idx.bindMethods(db,{...input,contracts:input.contracts.map(item=>[...item.slice(0,4),4])},()=>true)
    const blocked=idx.family(lookup()).mode==='external'&&throws(()=>idx.familyPlan(db,lookup(),'double'))
    return {mode:family.mode,count:family.members.length,children:view.children.length,stale,blocked,
      valid:verify({}),rejected:invalid.every(patch=>!verify(patch)),untouched:doc.source===source,
      edits:plan.edits[path]===source.replaceAll('scale','amplify')}
  })
  assert.deepEqual(graph,{mode:'verify',count:2,children:1,stale:true,blocked:true,valid:true,rejected:true,untouched:true,edits:true})
  const extraction=await p.evaluate(()=>{
    const {EditBuffer,jvmIndex:idx}=window.fixture
    const source='class Motion { static int gain(int value) { var factor = 2; return value * factor + value; } }'
    const path='Motion.java',doc=new EditBuffer(path,source),db=idx.combine(new Map())
    idx.update(db,path,idx.index(doc),doc.source)
    const offset=part=>source.indexOf(part),start=offset('value *'),factor=offset('factor +'),last=offset('value;')
    const end=last+5,selection={path,start,end},current=()=>true
    const packet={language:'Java',files:[path],bodies:[[0,offset('gain'),offset('static'),source.length-2,1]],
      methods:[[1,[0,offset('gain')]],[2,[0,offset('value')],[0,start],[0,last]],[2,[0,offset('factor')],[0,factor]]],
      selection:[[0,start,end,1],[start,1],[factor,1],[last,1]]}
    idx.bindMethods(db,packet,current)
    const info=idx.extractionInfo(db,selection),plan=idx.extractionPlan(db,info,'adjust')
    const text=plan.edits[path],call=text.indexOf('adjust'),decl=text.lastIndexOf('adjust')
    const left=text.indexOf('(',decl),p=text.indexOf('value',left),q=text.indexOf('factor',p),right=text.indexOf(')',q)
    const arg1=text.indexOf('value',call),arg2=text.indexOf('factor',call)
    const a=text.indexOf('value *'),b=text.indexOf('factor +'),c=text.indexOf('value;')
    const after={language:'Java',files:[path],selection:[[0,a,c+5,1],[a,1],[b,1],[c,1]],
      methods:[[1,[0,offset('gain')]],[2,[0,offset('value')],[0,arg1]],[2,[0,offset('factor')],[0,arg2]],
        [1,[0,decl],[0,call]],[2,[0,p],[0,a],[0,c]],[2,[0,q],[0,b]]],
      signatures:[[[0,decl],[left,right,[left+1,p+5,p,1],[p+7,q+6,q,1]],
        [0,call,call+6,arg2+6,[arg1,arg1+5,0,1,0],[arg2,arg2+6,1,1,0]]]]}
    const check=overrides=>idx.matchesCandidate(plan,[{...after,...overrides}])
    const invalid=[check({selection:null}),check({selection:[]}),check({selection:[[0,a,c+5,1]]}),
      check({selection:[[0,a,c+5,2],...after.selection.slice(1)]}),
      check({selection:[[0,a,c+5,1],[a,2],[b,1],[c,1]]}),
      check({selection:[[0,a,c+5,1],[a,1],[b,1],[c,1],[c,1]]}),
      check({selection:[[0,a,c+5,1],[a,1],[b,1],[c,1],[c+6,1]]}),
      check({selection:[[0,a,c+5,1],[a,1],[b,1],[c,1.5]]}),
      check({methods:[...after.methods.slice(0,4),[2,[0,p],[0,b]],[2,[0,q],[0,a],[0,c]]]}),
      check({methods:[...after.methods.slice(0,1),[2,[0,offset('value')],[0,arg2]],[2,[0,offset('factor')],[0,arg1]],...after.methods.slice(3)]}),
      check({signatures:[]})]
    const throws=f=>{try{f();return false}catch{return true}}
    const rejected=throws(()=>idx.extractionInfo(db,{...selection,start:start+1}))&&
      throws(()=>idx.extractionPlan(db,info,'gain'))&&throws(()=>idx.extractionPlan(db,info,'name()'))&&
      throws(()=>idx.extractionPlan(db,info,'class'))
    return {valid:check({}),invalid:invalid.every(v=>!v),rejected,unchanged:doc.source===source,text}
  })
  assert.ok(extraction.valid&&extraction.invalid&&extraction.rejected&&extraction.unchanged)
  assert.ok(extraction.text.includes('return adjust(value, factor);'))
  assert.ok(extraction.text.includes('private static int adjust(int value, int factor) { return value * factor + value; }'))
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
    ensure(jvm.status()!=='Partial index'&&jvm.indexStats.files===n+1,'Index stopped at the old limit')
    S.space.truncated=true;jvm.refreshListing()
    await checkProject()
    ensure(jvm.status()==='Partial index'&&jvm.indexStats.files===n+1,'Truncated folder did not report a partial index')
    await jvm.action('jvmClasses')
    const chooser=document.querySelector('dialog.jvmSymbols'),input=chooser.querySelector('input')
    ensure(chooser.querySelectorAll('[role=option]').length===80&&chooser.textContent.includes('Partial index'),'Lookup did not bound or label the partial results')
    for(const value of ['File','File9998']){
      input.value=value
      input.dispatchEvent(new Event('input'))
    }
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))
    const until=performance.now()+3000
    while(current().path!=='src/File9998.kt'&&performance.now()<until)await new Promise(resolve=>setTimeout(resolve,20))
    ensure(current().path==='src/File9998.kt'&&S.active.range().start===6,'Search opened a stale or wrong result')
    const warm=a=>a.sort((x,y)=>x-y)[Math.floor(a.length*.95)]
    return {files:n,declarations,coldMs:Math.round(cold.ms),incrementalP95Ms:+warm(times).toFixed(2),
      checkWithUiP95Ms:+warm(totals).toFixed(2),edits:times.length}
  })
  assert.deepEqual(errors,[])
  console.log('JVM incremental • batched reads, checked rename coordinates, cancellation, large-project updates and partial fallback passed',report)
}finally{await browser.close()}
