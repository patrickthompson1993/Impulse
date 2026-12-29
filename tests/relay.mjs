// No external network, user Git settings, remote repositories or persistent stores.
import {strict as assert} from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import {resolve,join} from 'node:path'
import {execFileSync,spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {once} from 'node:events'
import {Store} from '../tools/relay/store.mjs'
import {serve} from '../tools/relay/transport.mjs'
const tmp=fs.mkdtempSync(join(os.tmpdir(),'impulse-relay-')),home=join(tmp,'private')
const app=resolve('tools/relay/relay.mjs')
const args=['--disable-warning=ExperimentalWarning',app,'--store',home]
const cli=(...fields)=>JSON.parse(execFileSync(process.execPath,[...args,...fields],{encoding:'utf8'}))
const db=new Store(home)
const env={...process.env,GIT_CONFIG_GLOBAL:os.devNull,GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid'}
const git=(cwd,...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{env,cwd,encoding:'utf8'}).trim()
const initialize={jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'Relay fixture',version:'1'}}}
const ready={jsonrpc:'2.0',method:'notifications/initialized'}
const subscribe={jsonrpc:'2.0',id:3,method:'resources/subscribe',params:{uri:'relay://workspace/live'}}
const tool=(name,values={})=>({jsonrpc:'2.0',id:4,method:'tools/call',params:{name,arguments:values}})
const close=[]
const deadline=(fn,ms=6000)=>Promise.race([fn,new Promise((_,reject)=>setTimeout(()=>reject(Error('No response within '+ms+'ms')),ms).unref())])
const reader=response=>{
  const stream=response.body.pipeThrough(new TextDecoderStream()).getReader()
  close.push(()=>stream.cancel().catch(()=>{}))
  let buffer=''
  return async()=>{
    for(;;){
      let end=buffer.indexOf('\n\n')
      while(end===-1){
        const {done,value}=await deadline(stream.read())
        if(done)throw Error('Unexpected event stream close')
        buffer+=value
        end=buffer.indexOf('\n\n')
      }
      const packet=buffer.slice(0,end);buffer=buffer.slice(end+2)
      if(packet.startsWith(':'))continue
      const fields=Object.fromEntries(packet.split('\n').map(line=>[line.split(':')[0],line.slice(line.indexOf(':')+2)]))
      return {...fields,data:JSON.parse(fields.data)}
    }
  }
}
let server,proc
try{
  const map=JSON.parse(fs.readFileSync('examples/connected/cradle.json')).projects
  for(const [id,file] of Object.entries(map)){
    const folder=join(tmp,id)
    fs.mkdirSync(folder)
    fs.copyFileSync(join('examples/connected',file),join(folder,'main.cradle'))
    fs.writeFileSync(join(folder,'.env'),'not part of the graph')
    git(folder,'init','-q','-b','main')
    git(folder,'add','main.cradle');git(folder,'commit','-qm','Base '+id)
    db.connect(id,folder,['main.cradle'])
  }
  const root=join(tmp,'material'),file=join(root,'main.cradle')
  const source=fs.readFileSync(file,'utf8')
  assert.match(source,/0\.96/)
  const base=cli('checkpoint','stable')
  assert.equal(base.checks[0].passed,4)
  assert.equal(base.links.length,2)
  assert.equal(db.context().files.length,3)
  assert.equal(db.context().compiler,base.compiler)
  // Change a compiler in an isolated app fixture, leaving the workspace and
  // the shipped compiler untouched. A custom section leaves behavior intact.
  const resources=join(tmp,'Resources'),modules=join(resources,'Relay')
  fs.mkdirSync(resources)
  fs.cpSync(resolve('tools/relay'),modules,{recursive:true})
  for(const name of ['merge','bridge'])fs.copyFileSync(resolve('examples/IDE/host',name+'.js'),join(modules,name+'.cjs'))
  const wasm=join(resources,'compiler.wasm')
  fs.copyFileSync(resolve(fs.existsSync('compiler/compiler.wasm')?'compiler/compiler.wasm':'dist/compiler.wasm'),wasm)
  const {pathToFileURL}=await import('node:url')
  const {Store:AppStore}=await import(pathToFileURL(join(modules,'store.mjs')).href)
  const fixture=new AppStore(join(tmp,'compiler-check'))
  try{
    const first=fixture.connect('material',root,['main.cradle'])
    assert.equal(first.compiler,base.compiler)
    assert.equal(fixture.scan().id,first.id)
    fs.appendFileSync(wasm,Buffer.from([0,2,1,65]))
    const next=fixture.scan()
    assert(next.compiler)
    assert.notEqual(next.compiler,first.compiler)
    assert.equal(next.kind,'checked')
    assert.equal(next.parent,first.id)
    assert.equal(fixture.context({revision:first.id}).compiler,first.compiler)
    assert.equal(fixture.scan().id,next.id)
    console.log('PASS • compiler upgrades recheck unchanged sources and keep previous evidence')
  }finally{fixture.close()}
  const graph=db.affected({project:'material',symbol:'material.transfer'})
  assert.deepEqual(graph.dependents.at(-1),['material','motion','stage'])
  assert.equal(graph.tests.length,4)
  assert(graph.tests.some(x=>x.via.includes('motion.collision')&&x.via.includes('stage.light')))
  const limit=db.context().files[0].bytes
  const page=db.context({budget:limit})
  assert.equal(page.files.length,1)
  assert.equal(db.context({revision:base.id,cursor:page.next}).files.length,2)
  assert.throws(()=>db.context({cursor:1}))
  assert.throws(()=>db.scan({label:'stable'}))
  assert.throws(()=>db.connect('bad',root,['.env']))
  assert.throws(()=>db.connect('bad',root,['../stage/main.cradle']))
  fs.symlinkSync(file,join(root,'hidden.cradle'))
  assert.throws(()=>db.connect('bad',root,['hidden.cradle']))
  assert.throws(()=>db.export('stable',root))
  fs.writeFileSync(file,source.replace('0.96','0.1'))
  assert.equal(db.scan().checks[0].state,'failed')
  const delta=db.context({since:'stable'})
  assert.equal(delta.files.length,1)
  assert.equal(delta.skipped,2)
  assert.equal(db.compare('stable').testChanges[0].after,false)
  git(root,'commit','-qam','New material')
  const tip=db.scan()
  assert.equal(tip.kind,'commit')
  assert.equal(tip.projects[0].git.oid,git(root,'rev-parse','HEAD'))
  const past=db.scan({label:'fromGit',imported:{id:'material',ref:base.projects[0].git.oid}})
  assert.equal(db.read().id,tip.id)
  assert.equal(past.checks[0].report.passed,4)
  const out=cli('export','fromGit',join(tmp,'fork'),'--git')
  assert.equal(git(out.folder,'rev-parse','HEAD'),out.git)
  assert.equal(fs.readFileSync(join(out.folder,'material','main.cradle'),'utf8'),source)
  assert.equal(git(out.folder,'ls-files').split('\n').length,3)
  assert.equal(git(root,'rev-parse','HEAD'),tip.projects[0].git.oid)
  fs.writeFileSync(file,source)
  db.scan()
  console.log('PASS • three independent Git projects, compiler links, test deltas, paging, named history, import and clean export')

  // Even with a local fix on disk, the outgoing commit still fails.
  const from=base.projects.find(p=>p.id==='material').git.oid
  const to=tip.projects.find(p=>p.id==='material').git.oid
  const beforeCheck=db.read().id,historyLength=db.history().length
  const preview=cli('outgoing',root,from,to)
  assert.equal(preview.revision,beforeCheck)
  assert.equal(preview.checks[0].failed,1)
  assert.equal(preview.testChanges[0].before,true)
  assert.equal(preview.testChanges[0].after,false)
  assert.deepEqual(preview.differentFromLive,['main.cradle'])
  assert.deepEqual(preview.affected[0].dependents.at(-1),['material','motion','stage'])
  assert.equal(preview.affected[0].tests.length,4)
  assert.equal(preview.unselected,0)
  assert.equal(db.history().length,historyLength)
  assert.equal(db.read().id,beforeCheck)
  assert.equal(fs.readFileSync(file,'utf8'),source)
  assert.equal(git(root,'rev-parse','HEAD'),to)
  assert.throws(()=>db.outgoing(root,from,'HEAD'),/full Git commit ID/)
  assert.throws(()=>db.outgoing(tmp,from,to),/connect this repository/)
  const firstPush=db.outgoing(root,'new',from)
  assert.deepEqual(firstPush.testChanges,[])
  assert.deepEqual(firstPush.differentFromLive,[])
  assert.equal(firstPush.checks[0].passed,4)
  // Build a candidate with Git plumbing. Leave HEAD and its index alone.
  const treeWith=(lines)=>execFileSync('git',['mktree'],{env,cwd:root,input:lines,encoding:'utf8'}).trim()
  const untracked=git(root,'hash-object','-w','.env')
  const removed=git(root,'commit-tree',treeWith('100644 blob '+untracked+'\tprivate.cfg\n'),'-p',to,'-m','Removed code')
  const removal=db.outgoing(root,to,removed)
  assert.deepEqual(removal.projects.find(p=>p.id==='material').missing,['main.cradle'])
  assert.deepEqual(removal.previous[0].dependents.at(-1),['material','motion','stage'])
  assert.equal(removal.unselected,1)
  assert.doesNotMatch(JSON.stringify(removal),/private\.cfg|not part of the graph/)
  assert.equal(db.history().length,historyLength)
  console.log('PASS • outgoing Git objects checked with saved peers, dirty files, deletions, new branches and private exclusions')
  const original=db.read().id
  const group=join(tmp,'Parallel work')
  for(const agents of [['solo'],['a','A'],['alpha','Base'],['a','../bad'],['-flag','b'],Array(11).fill('x')]){
    assert.throws(()=>db.worktrees('stable',group,agents),/agent names/)
    assert(!fs.existsSync(group))
  }
  const treeSet=db.worktrees('stable',group,['physics','screen'])
  assert.equal(treeSet.id,db.read('stable').id)
  assert.equal(git(treeSet.base,'remote'),'')
  assert.equal(git(treeSet.base,'branch','--show-current'),'main')
  const [left,right]=treeSet.worktrees.map(w=>{
    assert.equal(git(w.folder,'branch','--show-current'),'agent/'+w.name)
    assert.equal(git(w.folder,'rev-parse','HEAD'),treeSet.git)
    assert.equal(git(w.folder,'status','--porcelain'),'')
    assert(!fs.existsSync(join(w.folder,'material','.env')))
    assert.equal(fs.readFileSync(join(w.folder,'material','main.cradle'),'utf8'),source)
    return w.folder
  })
  assert.throws(()=>db.record('stable',group,'outer'),/individual agent/)
  assert.throws(()=>db.record(original,left,'staleBase'),/base version/)
  assert.throws(()=>db.worktrees('stable',group,['a','b']),/new folder/)
  assert.equal(db.history().length,historyLength)
  console.log('PASS • parallel Git worktrees share one pinned base, distinct branches, selected sources, stale base guard')
  fs.writeFileSync(join(left,'material','main.cradle'),source.replace('0.96','0.93'))
  fs.writeFileSync(join(right,'material','main.cradle'),source.replace('some energy','a little energy'))
  git(left,'add','--all')
  git(left,'commit','-qm','Agent physics')
  assert.notEqual(git(left,'rev-parse','HEAD'),treeSet.git)
  assert.equal(git(right,'rev-parse','HEAD'),treeSet.git)
  assert.equal(git(treeSet.base,'rev-parse','HEAD'),treeSet.git)
  const one=db.record('stable',left,'agentA')
  const two=db.record('stable',right,'agentB')
  const joined=db.merge(one.id,two.id,'both')
  assert(joined.created&&joined.otherParent===two.id&&joined.parent===one.id)
  assert.equal(joined.checks[0].passed,4)
  const combined=db.context({revision:'both'}).files[0].source
  assert(combined.includes('0.93')&&combined.includes('a little energy'))
  fs.writeFileSync(join(right,'material','main.cradle'),source.replace('0.96','0.82'))
  db.record('stable',right,'agentC')
  const conflict=db.merge('agentA','agentC','unresolved')
  assert.equal(conflict.created,false)
  assert(conflict.conflicts[0].regions[0].theirs.includes('0.82'))
  assert.throws(()=>db.read('unresolved'))
  const region=conflict.conflicts[0].regions[0]
  assert.deepEqual(region.example,{symbol:'material.restitution',args:[],left:0.93,right:0.82})
  const choice=region.ours.replace('0.93','0.94')
  const decision={project:'material',path:'main.cradle',regions:[choice]}
  const review={base:conflict.base,left:conflict.left,right:conflict.right,files:[decision]}
  assert.throws(()=>db.resolve('bad',{...review,base:one.id}),/reviewed versions/)
  assert.throws(()=>db.resolve('bad',{...review,right:'agentC'}),/revision IDs/)
  assert.throws(()=>db.resolve('bad',{...review,files:[decision,decision]}),/does not match/)
  for(const change of [{path:'wrong.cradle'},{regions:[]},{regions:[null]},{regions:[choice,choice]},
      {regions:['\0']},{regions:['a'.repeat(1024*1024)]},{regions:['ghp_'+'x'.repeat(24)]}]){
    assert.throws(()=>db.resolve('bad',{...review,files:[{...decision,...change}]}))
  }
  assert.throws(()=>db.read('bad'))
  const resolved=db.resolve('resolved',review)
  assert.equal(resolved.created,true)
  assert(Number.isFinite(Date.parse(resolved.createdAt)))
  assert(resolved.parent===one.id&&resolved.otherParent===conflict.right)
  assert.equal(db.context({revision:'resolved'}).files[0].source,source.replace('0.96','0.94'))
  assert.equal(resolved.checks[0].passed,4)
  console.log('PASS • pinned conflict choices, no silent drops, manual result and rerun checks with both parents')
  assert.equal(db.read().id,original)
  assert.equal(fs.readFileSync(file,'utf8'),source)
  console.log('PASS • independent agent copies, non-overlapping edits to one file, two parents, overlap review and unchanged live files')
  server=await serve(new Store(home),{interval:100})
  const {url,tokenFile}=server.info,key=fs.readFileSync(tokenFile,'utf8')
  assert(!(fs.statSync(tokenFile).mode&0o077))
  const headers={Authorization:'Bearer '+key,Accept:'application/json, text/event-stream','Content-Type':'application/json'}
  const request=(path,over={})=>fetch(url+path,{headers,...over})
  assert.equal((await fetch(url+'/events')).status,401)
  assert.equal((await request('/events',{headers:{...headers,Origin:'https://invalid.example'}})).status,403)
  assert.equal((await request('/events',{headers:{...headers,'Last-Event-ID':'-1'}})).status,400)
  const events=reader(await request('/events'))
  const connected=await events()
  assert.equal(connected.event,'ready')
  const post=body=>request('/mcp',{method:'POST',body:JSON.stringify(body)})
  const hello=await post(initialize)
  assert.equal((await hello.json()).result.capabilities.resources.subscribe,true)
  headers['Mcp-Session-Id']=hello.headers.get('Mcp-Session-Id')
  assert(headers['Mcp-Session-Id'])
  assert.equal((await post(ready)).status,202)
  const rpc=async msg=>(await post(msg)).json()
  assert.deepEqual((await rpc(subscribe)).result,{})
  const notifications=reader(await request('/mcp'))
  const full=(await rpc(tool('relay_context'))).result.structuredContent
  assert.equal(full.files.length,3)
  assert(!JSON.stringify(full).includes(tmp))
  assert(!JSON.stringify(full).includes('not part of the graph'))
  assert.equal((await rpc(tool('exec'))).error.code,-32602)
  fs.writeFileSync(file,source.replace('0.96','0.82'))
  const saved=await events()
  assert.equal(saved.data.kind,'save')
  assert(!JSON.stringify(saved).includes('0.82'))
  assert.equal((await notifications()).data.method,'notifications/resources/updated')
  const replay=reader(await request('/events',{headers:{...headers,'Last-Event-ID':connected.id}}))
  assert.equal((await replay()).id,saved.id)
  const update=(await rpc(tool('relay_context',{since:full.id}))).result.structuredContent
  assert.equal(update.files.length,1)
  assert.match(update.files[0].source,/0\.82/)
  git(root,'commit','-qam','Save stage')
  assert.equal((await events()).data.kind,'commit')
  await notifications() // commit
  const newest=(await rpc(tool('relay_status'))).result.structuredContent
  assert.equal(newest.capture,'active')
  fs.renameSync(root,root+'-offline')
  const paused=await events()
  assert.equal(paused.event,'capture')
  assert.equal(paused.data.state,'paused')
  assert(!paused.id)
  assert.equal((await notifications()).data.params.uri,subscribe.params.uri)
  const stale=(await rpc(tool('relay_status'))).result.structuredContent
  assert.equal(stale.id,newest.id)
  assert.equal(stale.capture,'paused')
  for(const query of [tool('relay_context'),tool('relay_compare',{from:'stable'}),tool('relay_impact',{project:'material'})]){
    const answer=(await rpc(query)).result
    assert(answer.isError)
    assert.match(answer.structuredContent.error,/paused/)
    assert(!JSON.stringify(answer).includes(tmp))
  }
  const blocked=await rpc({jsonrpc:'2.0',id:9,method:'resources/read',params:subscribe.params})
  assert.equal(blocked.error.code,-32004)
  const pinned=(await rpc(tool('relay_context',{revision:'stable'}))).result.structuredContent
  assert.equal(pinned.id,base.id)
  assert.equal(pinned.files.length,3)
  assert.equal(cli('context','stable').id,base.id)
  assert.equal(cli('status','stable').id,base.id)
  assert.equal(cli('compare','stable',newest.id).changes.length,1)
  fs.renameSync(root+'-offline',root)
  assert.equal((await events()).data.state,'active')
  assert.equal((await notifications()).data.params.uri,subscribe.params.uri)
  const recovered=(await rpc(tool('relay_context'))).result.structuredContent
  assert.equal(recovered.id,newest.id)
  assert.equal(recovered.files.length,3)
  console.log('PASS • capture interruption blocks stale live reads, preserves pinned queries and resumes without a new save')
  assert.equal((await request('/mcp',{method:'DELETE'})).status,204)
  assert.equal((await post(ready)).status,404)
  console.log('PASS • live save and commit events, source-free SSE, resume, local access checks and subscribed Streamable HTTP MCP')

  proc=spawn(process.execPath,[...args,'mcp','--interval','100'],{stdio:['pipe','pipe','inherit']})
  const line=createInterface({input:proc.stdout})[Symbol.asyncIterator]()
  const next=async()=>JSON.parse((await deadline(line.next())).value)
  const send=message=>proc.stdin.write(JSON.stringify(message)+'\n')
  send(initialize);assert.equal((await next()).id,1)
  send(ready);send(subscribe);assert.equal((await next()).id,3)
  send(tool('relay_compare',{from:'stable'}))
  assert.equal((await next()).result.structuredContent.changes.length,1)
  fs.writeFileSync(file,'bad input!')
  assert.equal((await next()).params.uri,'relay://workspace/live')
  send(tool('relay_status'))
  const invalid=(await next()).result.structuredContent
  assert.equal(invalid.checks[0].state,'error')
  assert(invalid.checks[0].error.code)
  proc.stdin.end()
  assert.equal((await deadline(once(proc,'exit')))[0],0)
  proc=null
  console.log('PASS • stdio MCP, cross-process updates, readable diagnostics and shutdown')

  for(const fn of close)await fn()
  server.shutdown();server=null
  db.disconnect('motion')
  assert.notEqual(db.key(),key)
  assert.throws(()=>db.context({revision:'stable'}))
  assert.equal(db.context().files.length,2)
  const without=join(tmp,'plain')
  fs.mkdirSync(without)
  fs.writeFileSync(join(without,'Index.ts'),'export const speed = 12\n')
  db.connect('web',without,['Index.ts'])
  db.link('web','stage')
  assert.deepEqual(db.affected({project:'stage'}).dependents,[['stage','web']])
  assert.equal(db.status().projects.find(p=>p.id==='web').git,null)
  console.log('PASS • scope revocation, independent non-Git history and declared service links')
}finally{
  proc?.kill()
  server?.shutdown()
  db.close()
  fs.rmSync(tmp,{recursive:true,force:true})
}
