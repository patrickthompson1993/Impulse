// Each workspace has its own index, tool settings and native process handle.
// Host commands are issued only from explicit actions in the bundled page.
const jvm=(()=>{
  const none=()=>jvmIndex.combine(new Map())
  let db=none(),job=null,last=null,paused=null,model=null,semantic=null,config={},tools=null,version=0
  let nativeErrors=[],verified=-1,tasks=[],testResults=[],skipped=0,readFailed=false
  const watched=new Set()
  const dirtySources=new Set()
  let listingChanged=true,indexedSpace=null,indexStats=null,progress=null,lastFailures=[],directorySize=0
  // Keep room for the editor and one unpublished index while a refresh is in
  // flight. Budget token objects as well as text. Compact generated Java can
  // have many more tokens per MiB than a typical application.
  const fileLimit=50000,unitLimit=32*1024*1024,tokenLimit=2500000,batchSize=64
  // Yield to ordinary timers too. A chain of high-priority scheduler.yield
  // continuations can starve a queued edit check through the entire scan.
  const yieldIndex=()=>new Promise(resolve=>setTimeout(resolve,0))
  function changed(doc){
    if(isJvm(doc.path))dirtySources.add(doc.path)
  }
  function refreshListing(){listingChanged=true}
  const symbols=path=>db.files.get(path)?.symbols||[]
  let inline=new Map(),previous=new Map()
  const followsSource=path=>!!job&&cr('jvm.followsSource',job.generation===S.generation,!!job.spec.attachPort,!!S.space.docs.get(path)?.dirty)
  function selectFrame(index){
    const f=paused?.frames[index]
    if(!f)return
    paused.selected=index
    paused.once='';paused.drawValues=null;evaluateFrame()
    inline=new Map()
    if(!f.path||f.line<1||!followsSource(f.path)){S.currentLine=null;return}
    S.currentLine={path:f.path,line:f.line}
    const shown=(f.locals||[]).filter(v=>!v.name.includes('$')&&v.name!=='this').slice(0,4)
    const samples=shown.map(v=>{
      const key=(paused.thread||'')+':'+f.method+':'+v.name,prior=previous.get(key)
      previous.set(key,v.value)
      return {site:{role:'value'},label:v.name+' = '+v.value,prior,changed:prior!==undefined&&prior!==v.value}
    })
    if(samples.length)inline.set(f.path,new Map([[f.line,samples]]))
  }
  const annotations=path=>paused&&followsSource(path)?inline.get(path):undefined
  const debugCommands=['runToCursor','stepOver','stepOut','stepInto','stepBack','stop']
  const commands=['run','check','test','configure','debug','build','rename','changeSignature','format','liveValues','types','arrows','extractVariable','inlineConstant','extractFunction','eval',...debugCommands]
  const editing=['rename','changeSignature','jvmSafeDelete','jvmMove','jvmInline','extractFunction','extractVariable','inlineConstant']
  const browsing=['jvmHierarchy','jvmImplementations']
  const handles=id=>['jvmClasses','jvmMethods','jvmAttach','jvmPause','jvmEvaluate','jvmAnalyze','jvmImports','jvm','jvmSetup','jvmSync','jvmTasks','jvmTrace','jvmCache','jvmSafeDelete','jvmMove','jvmInline',...browsing].includes(id)||!!job&&(id==='stop'||job.debug&&(id==='debug'||debugCommands.includes(id)))||isJvm(activePath())&&commands.includes(id)
  const partial=()=>!!(skipped||S.space?.truncated)
  const status=()=>job?'Running…':partial()?'Partial index':verified===S.generation?'Compiled':'Indexed'
  const location=d=>({path:d.path,start:d.start,end:d.start+d.word.length,line:d.line})
  const selected=()=>db.symbols.find(d=>d.name===S.selected&&d.runnable)||db.entries[0]
  const configId=()=>S.space.id+'|jvm'
  const root=()=>S.space.kind==='native'?S.space.root:''
  const maven=()=>db.maven&&config.engine!=='direct'&&(!db.gradle||config.engine==='maven')
  const gradle=()=>db.gradle&&config.engine!=='direct'&&!maven()
  const buildSystem=()=>maven()?'Maven':gradle()?'Gradle':''
  function refresh(){
    renderBar();renderTabs();renderSide(true);renderDock(true);renderRight();statusBar()
    for(const pane of S.panes)pane.refresh()
  }
  async function unmount(){
    clearAnalysis()
    if(indexedSpace)jvmCache.flush(indexedSpace)
    job?.finish?.(null)
    if(job)await host.request('jvmCommand',{id:job.id,command:'stop'}).catch(()=>{})
    watched.clear();inline.clear();previous.clear()
    dirtySources.clear();listingChanged=true;indexedSpace=null;indexStats=null;lastFailures=[];progress=null
    db=none();job=null;last=null;paused=null;model=null;semantic=null;config={};nativeErrors=[];verified=-1;tasks=[];testResults=[];skipped=0;readFailed=false
  }
  function connectMethods(){
    const snapshot=semantic
    if(!snapshot||snapshot.generation!==S.generation||partial()){
      semantic=null;delete db.javac;delete db.k2;return
    }
    if(!db.k2?.current()&&!db.javac?.current())
      jvmIndex.bindMethods(db,snapshot.packets,()=>snapshot===semantic&&snapshot.generation===S.generation)
  }
  function showIndexProgress(){
    const slot=document.querySelector('.jvmIndex')
    if(!slot)return
    if(progress?.ticket===S.checkToken){
      const pending=progress
      // Keep the same button between progress updates. A replacement between
      // pointer-down and pointer-up would swallow a pause click.
      if(slot.dataset.ticket!==String(pending.ticket)){
        slot.dataset.ticket=String(pending.ticket)
        const pause=button('Pause',()=>{pending.pause=true;pause.disabled=true},'soft','pause')
        slot.replaceChildren(small(''),grow(),pause)
      }
      slot.firstElementChild.textContent='Indexing '+pending.done+' / '+pending.total+' files'
      return
    }
    delete slot.dataset.ticket
    slot.replaceChildren()
    if(indexStats){
      const st=indexStats
      slot.append(small((st.full?'Project index':'Incremental')+' · '+st.updated+' updated · '+st.reused+
        ' unchanged · '+(st.restored?st.restored+' restored · ':'')+st.ms.toFixed(1)+' ms'))
      const warning=jvmCache.info(S.space).error
      if(warning)slot.append(small(warning))
      if(skipped)slot.append(grow(),button(st.paused?'Resume':'Retry index',()=>{
        refreshListing();return checkProject()
      },'soft','layers'))
    }
  }
  async function check(ticket,path,started){
    const space=S.space,generation=S.generation
    const current=()=>ticket===S.checkToken&&space===S.space&&generation===S.generation
    const edits=new Set(dirtySources)
    edits.add(path)
    let full=listingChanged||space!==indexedSpace||directorySize!==space.docs.size||!db.files.has(path)
    let lastYield=started,updated=0,reused=0,restored=0,paused=indexStats?.paused||false
    let failed=lastFailures,omitted=skipped-failed.length
    if(!current())return false
    progress=null
    if(!full){
      // Stage changes before touching the published index. A newer check may
      // supersede this one as the user types or changes projects.
      const staged=[]
      let units=db.units,tokens=db.tokens
      for(const p of edits){
        const d=space.docs.get(p),old=db.files.get(p)
        if(!d?.loaded||!old){full=true;break}
        if(!old.cached&&old.rev===d.rev&&db.sources[p]===d.source)continue
        const file=jvmIndex.index(d)
        units+=d.source.length-(old.units??db.sources[p].length)
        tokens+=file.tokens.length-old.tokens.length
        staged.push([p,file,d.source])
        if(performance.now()-lastYield>6){
          await yieldIndex();lastYield=performance.now()
          if(!current())return false
        }
      }
      if(units>unitLimit||tokens>tokenLimit)full=true
      if(!full){
        for(const [p,file,source] of staged)if(jvmIndex.update(db,p,file,source))updated++
        reused=db.files.size-updated
      }
    }
    if(full){
      const opening=jvmCache.ready(space)
      if(opening)await opening
      if(!current())return false
      const next=none(),roots=[],remaining=[]
      // Load the active source and root build first. A saved Gradle or Maven build
      // can still operate when a project is too large for the local index.
      for(const p of space.docs.keys())if(p!==path&&isJvm(p)){
        if(p==='pom.xml'||/^(settings|build)\.gradle(\.kts)?$/.test(p))roots.push(p)
        else remaining.push(p)
      }
      const paths=[path,...roots,...remaining]
      const work=progress={ticket,done:0,total:paths.length,pause:false}
      if(paths.length>batchSize)showIndexProgress()
      failed=[];omitted=0
      let published=started
      for(let i=0;i<paths.length;i+=batchSize){
        if(!current())return false
        if(work.pause||next.files.size>=fileLimit||next.units>=unitLimit||next.tokens>=tokenLimit){
          omitted+=paths.length-i;break
        }
        const batch=paths.slice(i,i+batchSize),missing=[],warm=new Map()
        for(const p of batch){
          const d=space.docs.get(p)
          if(p!==path&&!d?.loaded){
            const hit=jvmCache.restore(space,d)
            if(hit){warm.set(p,hit);continue}
          }
          if(!d?.loaded&&(p===path||next.units+(d?.size||0)<=unitLimit))missing.push(p)
        }
        const errors=new Map()
        if(missing.length){
          const results=typeof loadDocs==='function'?await loadDocs(missing,space):
            await Promise.allSettled(missing.map(p=>loadDoc(p,space)))
          if(!current())return false
          results.forEach((r,k)=>{if(r.status==='rejected')errors.set(missing[k],r.reason)})
        }
        for(const p of batch){
          work.done++
          try{
            if(errors.has(p))throw errors.get(p)
            const d=space.docs.get(p),saved=!d?.loaded&&warm.get(p)
            if(p!==path&&(work.pause||(!d?.loaded&&!saved)||next.files.size>=fileLimit||
              next.units+(saved?saved.units:d.source.length)>unitLimit||next.tokens>=tokenLimit)){omitted++;continue}
            const file=saved||jvmIndex.index(d)
            if(p!==path&&next.tokens+file.tokens.length>tokenLimit){omitted++;continue}
            jvmIndex.update(next,p,file,saved?'':d.source)
            if(saved){restored++;reused++}
            else if(file===db.files.get(p))reused++
            else updated++
          }catch(e){failed.push({path:p,start:0,end:1,line:1,code:'INDEX',message:errorText(e)})}
          const now=performance.now()
          if(now-lastYield>6){
            if(now-published>100){showIndexProgress();published=now}
            await yieldIndex();lastYield=performance.now()
            if(!current())return false
          }
        }
      }
      if(!current())return false
      paused=work.pause&&omitted>0
      db=next
    }
    progress=null
    listingChanged=false;indexedSpace=space;directorySize=space.docs.size
    dirtySources.clear();lastFailures=failed
    indexStats={full,updated,reused,restored,paused,files:db.files.size,ms:performance.now()-started}
    jvmCache.schedule(space,db,full?null:edits)
    const changed=S.context?.key!==configId()
    if(changed){
      S.debugger?.sync({symbols:[],revision:null,files:{}})
      S.lastGood=null;S.repl=[];S.replKey=null;S.result=null;S.trace=null;S.usages=[];pinnedRun=null
    }
    version++;skipped=omitted+failed.length;readFailed=!!failed.length;connectMethods()
    const sources=db.sources
    S.context={path,key:configId(),byName:{},byPath:{},files:{},sources,generation:S.generation,language:'jvm'}
    S.symbols=db.symbols
    S.targets=[...new Set(db.entries.map(d=>d.name))]
    if(buildSystem()&&!S.targets.length)S.targets=[buildSystem()+' run']
    if(!S.targets.includes(S.selected))S.selected=S.targets[0]||''
    S.pending=false;S.tests=[];S.checked=null
    if(last&&last.generation!==S.generation){nativeErrors=[];testResults=[]}
    S.problems=[...failed,...db.problems,...nativeErrors,...(hasAnalysis()?live.issues:[])]
    scheduleAnalysis()
    measure('checks',performance.now()-started)
    refresh()
    performance.clearMarks('impulse.checked');performance.mark('impulse.checked')
    return !S.problems.length
  }
  // Only a completed project sync can seed a local compiler. The worker
  // receives source deltas and never writes the user's project. Queue one
  // transaction at a time, dropping stale requests before and after I/O.
  let live=null,analysisTimer
  const sourceFile=path=>/\.(?:java|kt)$/.test(path)
  const analysisCurrent=state=>!!state&&state===live&&state.space===S.space&&state.root===root()
  const hasAnalysis=()=>analysisCurrent(live)&&live.generation===S.generation
  function clearAnalysis(){
    clearTimeout(analysisTimer)
    const state=live
    live=null
    if(!state)return
    S.problems=S.problems.filter(issue=>!issue.jvmLive)
    host.request('jvmInspect',{action:'close',root:state.root,baseId:state.baseId}).catch(()=>{})
  }
  function analysisFailure(state,error){
    if(!analysisCurrent(state))return
    clearAnalysis();refresh()
    notify(errorText(error))
  }
  function requestAnalysis(action,doc,cursor=0,candidate=null){
    const state=live,gen=S.generation,rev=doc.rev
    if(!analysisCurrent(state)||!state.paths.has(doc.path))return Promise.resolve(null)
    const fresh=()=>analysisCurrent(state)&&state.space.docs.get(doc.path)===doc&&doc.rev===rev&&S.generation===gen
    const work=async()=>{
      if(!fresh())return null
      if(partial()||state.paths.size+state.build.size!==db.files.size||
         [...state.build].some(([p,source])=>!db.files.has(p)||state.space.docs.get(p)?.source!==source))
        throw Error('Sync the project again after a source set or build configuration change.')
      const changes=Object.create(null)
      for(const path of state.paths){
        const file=state.space.docs.get(path)
        if(!file?.loaded||file.external||!db.files.has(path))
          throw Error('A source moved or changed outside Impulse. Refresh and sync to continue live analysis.')
        if(!state.sequence||state.sent.get(path)!==file.source)changes[path]=file.source
      }
      const spec={action,baseId:state.baseId,root:state.root,path:doc.path,cursor,sequence:state.sequence,changes}
      if(candidate!==null)spec.candidate=candidate
      let response=await host.request('jvmInspect',spec)
      if(response?.seed&&spec.sequence&&fresh()){
        state.sent.clear();state.sequence=0
        return work()
      }
      if(!analysisCurrent(state))return null
      if(response?.sequence!==spec.sequence+1)throw Error('Live compiler lost the current revision. Enable it again to restart.')
      for(const [path,text] of Object.entries(changes))state.sent.set(path,text)
      state.sequence=response.sequence
      if(!fresh())return null
      return response
    }
    const pending=state.tail.then(work)
    state.tail=pending.catch(e=>analysisFailure(state,e))
    return pending
  }
  function scheduleAnalysis(){
    clearTimeout(analysisTimer)
    const state=live
    if(!analysisCurrent(state)||!state.paths.has(activePath())||state.generation===S.generation&&state.path===activePath())return
    analysisTimer=setTimeout(()=>inspectCurrent(state).catch(e=>analysisFailure(state,e)),db.kotlin?400:225)
  }
  async function inspectCurrent(state=live,doc=current()){
    if(!analysisCurrent(state)||!doc||!state.paths.has(doc.path))return null
    const revision=S.generation
    const reply=await requestAnalysis('analyze',doc)
    if(!reply||!analysisCurrent(state)||S.generation!==revision)return null
    const issues=[]
    for(const d of reply.diagnostics||[]){
      const file=state.space.docs.get(d.path)
      if(!state.paths.has(d.path)||!file||!Number.isInteger(d.start)||!Number.isInteger(d.end)||
          d.start<0||d.end<d.start||d.end>file.source.length)continue
      const fixes=Array.isArray(d.fixes)?d.fixes:[]
      const provider=d.path.endsWith('.kt')?'K2':'javac'
      const message=String(d.message||'').trim()
      const tag=d.severity==='warning'?'warning':'error'
      issues.push({...d,code:provider+' · '+tag,message,hint:fixes.length?fixes.map(f=>f.title).join(' · '):d.code,
        jvmLive:true,jvmCode:d.code,generation:revision,fixes,replacement:fixes.length?fixes[0].title:null})
    }
    state.generation=revision;state.issues=issues
    state.path=doc.path;state.optimizations=reply.optimizations||[]
    state.summary=(db.kotlin?'K2':'javac')+' · '+reply.checked+' / '+reply.total+' sources checked · '+reply.ms+
      ' ms · '+issues.length+' issue'+(issues.length===1?'':'s')
    if(isJvm(activePath())&&!S.pending){
      S.problems=[...S.problems.filter(d=>!d.jvmLive),...issues]
      refresh()
    }
    return state
  }
  async function enableAnalysis(next=null){
    if(!supportsHost('jvm')||!root())return notify('Open a trusted Java or Kotlin project folder in Impulse for desktop for live compiler analysis.')
    if(!sourceFile(activePath()))throw Error('Open a Java or Kotlin source file first.')
    if(partial())throw Error('Finish indexing a complete project before starting live analysis.')
    if(job)throw Error('Finish or stop the current build first.')
    if(!semantic||semantic.generation!==S.generation){
      const project=S.space,generation=S.generation
      const step=buildSystem()?'This runs the '+buildSystem()+' build to resolve dependencies. ':''
      if(!await confirmDialog('Start live compiler analysis?',step+
          'Sync once, then check unsaved Java and Kotlin changes in a temporary local copy. No background build scripts run.',
          'Sync and enable')||project!==S.space||generation!==S.generation)return
      return launch('sync',null,0,async()=>{
        if(!semantic)throw Error('Sync did not return a compiler model. Check the JVM output.')
        return enableAnalysis(next)
      })
    }
    const paths=new Set(semantic.paths.filter(sourceFile))
    if(!paths.size||paths.size>4096)throw Error('Choose a project with one to 4,096 Java and Kotlin files for live analysis.')
    const build=new Map(semantic.paths.filter(p=>!paths.has(p)).map(p=>[p,S.space.docs.get(p).source]))
    clearAnalysis()
    const state=live={space:S.space,baseId:semantic.id,root:root(),paths,build,sequence:0,sent:new Map(),
      tail:Promise.resolve(),generation:-1,issues:[],summary:'Starting the local compiler…'}
    refresh()
    const active=await inspectCurrent(state)
    if(active&&typeof next==='function')return next()
    if(active)notify('Live compiler enabled · '+active.summary)
  }
  async function toggleAnalysis(){
    if(!live)return enableAnalysis()
    clearAnalysis();refresh();notify('Live compiler stopped.')
  }
  function complete(doc,offset){
    const fallback=jvmIndex.complete(db,doc,offset)
    if(!analysisCurrent(live)||!sourceFile(doc.path)||!live.sequence)return fallback
    const end=offset-fallback.prefix.length
    const member=/\.\s*$/.test(doc.source.slice(Math.max(0,end-40),end))
    if(!member&&!fallback.call)return fallback
    return requestAnalysis('complete',doc,offset).then(reply=>{
      const hint=reply?.signature
      if(!member&&hint?.name===fallback.call?.name&&Array.isArray(hint?.parameters))
        return {...fallback,signature:{...hint,active:hint.active??fallback.call.active}}
      if(!reply?.receiver||!Array.isArray(reply.items))return fallback
      const exact=reply.items.find(item=>item.label===fallback.prefix)
      return {...fallback,items:reply.items.slice(0,100),hover:{label:exact?.detail||reply.receiver,
        documentation:exact?.documentation||'Compiler-resolved receiver'}}
    }).catch(()=>fallback)
  }
  async function applyInspection(doc,edits,title){
    const state=live,generation=S.generation,before=doc.source
    if(!hasAnalysis())throw Error('Recheck this revision before applying a fix.')
    let candidate=before,limit=before.length
    for(const edit of edits.slice().sort((a,b)=>b.start-a.start)){
      if(!Number.isInteger(edit.start)||!Number.isInteger(edit.end)||edit.start<0||edit.end<edit.start||
          edit.end>limit||typeof edit.text!=='string')throw Error('Compiler edit does not match the active source.')
      candidate=candidate.slice(0,edit.start)+edit.text+candidate.slice(edit.end)
      limit=edit.start
    }
    if(candidate===before)return notify('No changes needed.')
    const valid=()=>analysisCurrent(state)&&S.generation===generation&&state.space.docs.get(doc.path)===doc&&
      doc.source===before&&[...state.paths].every(p=>!state.space.docs.get(p)?.external)
    const checked=await requestAnalysis('preview',doc,0,candidate)
    if(!checked||!valid())throw Error('The project changed. Check the latest revision first.')
    if(checked.accepted!==true){
      const failed=checked.diagnostics?.find(d=>d.severity==='error')
      throw Error('The project still has compiler errors. '+(failed?failed.path+' · '+failed.message:'Review Problems before applying.'))
    }
    const evidence=(db.kotlin?'K2':'javac')+' · Checked '+checked.checked+' sources in a temporary copy · '+checked.ms+' ms'
    return previewFiles(title,{[doc.path]:candidate},{evidence,commit:pairs=>{
      if(!valid())throw Error('The project changed before applying the fix.')
      applyBatch(pairs,title)
    }})
  }
  async function optimizeImports(){
    if(!sourceFile(activePath()))throw Error('Open a Java or Kotlin source first.')
    if(!live)return enableAnalysis(optimizeImports)
    const doc=current()
    if(!hasAnalysis()||live.path!==doc.path)await inspectCurrent(live,doc)
    if(!hasAnalysis()||live.path!==doc.path)return
    if(!live.optimizations.length)return notify('No unambiguous import changes in this file.')
    return applyInspection(doc,live.optimizations,'Optimize imports · '+fileName(doc.path))
  }
  async function quickFix(issue=null){
    if(!live)return enableAnalysis(()=>quickFix())
    if(!hasAnalysis())await inspectCurrent()
    if(!hasAnalysis())return
    if(issue?.jvmLive&&(!live.issues.includes(issue)||issue.generation!==S.generation))
      throw Error('That diagnostic has changed. Choose the latest suggestion in Problems.')
    const at=S.active.range().start
    const ranked=live.issues.filter(d=>d.fixes.length&&d.path===activePath()).sort((a,b)=>Math.abs(at-a.start)-Math.abs(at-b.start))
    const target=issue?.jvmLive?issue:ranked[0]||live.issues.find(d=>d.fixes.length)
    if(!target?.fixes.length){
      if(issue?.path)await navigate(issue)
      showPanel('bottom','problems',true)
      return notify('No compiler fix is available here.')
    }
    const doc=S.space.docs.get(target.path),options=target.fixes.map(f=>({title:f.title,edits:[f]}))
    const imports=live.issues.filter(d=>d.path===target.path&&d.fixes.length===1&&d.fixes[0].title.startsWith('Import '))
      .map(d=>d.fixes[0])
    if(imports.length>1&&target.fixes[0].title.startsWith('Import ')){
      const unique=[...new Map(imports.map(f=>[f.title,f])).values()]
      if(unique.length>1)options.unshift({title:'Add '+unique.length+' unambiguous imports',edits:unique})
    }
    if(options.length===1)return applyInspection(doc,options[0].edits,options[0].title)
    const state=live
    const choices=box('modalBody stack',small(target.message))
    for(const option of options)choices.append(button(option.title,()=>{
      closeDialog()
      if(!analysisCurrent(state)||!state.issues.includes(target))throw Error('Recheck the current source first.')
      return applyInspection(doc,option.edits,option.title)
    },'choice','bulb'))
    modal('Compiler suggestions',choices)
  }
  function libraryView(info){
    const content=String(info.source||'')
    if(!content)return notify('Library source is unavailable for this declaration.')
    const lines=content.split('\n'),search=field('Find in library source','','Find in source')
    const status=small(''),source=el('pre','jvmLibrary')
    const doc=new EditBuffer(info.owner+(info.detail?.startsWith('fun ')?'.kt':'.java'),content)
    jvmIndex.index(doc)
    let center=Math.max(0,(info.line||1)-1)
    function render(){
      source.replaceChildren()
      const start=Math.max(0,center-64),end=Math.min(lines.length,center+65)
      let selected
      for(let i=start;i<end;i++){
        const row=el('div',i===center?'selected':'',span('number',String(i+1).padStart(5)+'   '))
        paintLine(row,lines[i],[],false,doc,i)
        source.append(row)
        if(i===center)selected=row
      }
      status.textContent='Line '+(center+1)+' / '+lines.length
      requestAnimationFrame(()=>{if(selected)source.scrollTop=selected.offsetTop-source.clientHeight/2})
    }
    function find(delta){
      const text=search.value.trim().toLowerCase()
      if(!text)center=Math.max(0,Math.min(lines.length-1,center+delta*64))
      else for(let i=1;i<=lines.length;i++){
        const at=(center+i*delta+lines.length)%lines.length
        if(lines[at].toLowerCase().includes(text)){center=at;break}
      }
      render()
    }
    search.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();find(e.shiftKey?-1:1)}}
    const body=box('modalBody stack',row(token(info.api?'Compiler API':'Source'),small('Read only'),grow(),status),
      code(info.detail||info.owner),row(search,button('Previous',()=>find(-1),'soft'),button('Next',()=>find(1),'soft')),source)
    modal(info.owner,body,box('modalFoot',button('Declaration',()=>{center=info.line-1;render()},'secondary'),
      button('Copy source',()=>copyText(content),'secondary','copy'),button('Close',closeDialog,'primary')),'jvmLibraryDialog')
    render()
  }
  async function ensureCurrent(){
    const space=S.space,path=activePath()
    if(S.pending||S.context?.key!==configId()||S.context?.generation!==S.generation)await checkProject()
    return space===S.space&&path===activePath()&&!S.pending&&S.context?.key===configId()&&S.context.generation===S.generation
  }
  // The cache accelerates navigation. Always resolve edits and compiler input
  // from live documents, never from serialized offsets or a listing alone.
  async function ensureSources(paths){
    const space=S.space,generation=S.generation,index=db,active=activePath(),checkpoint=version
    const requested=[]
    for(const path of paths)if(index.files.get(path)?.cached)requested.push(path)
    if(!requested.length)return
    const stamps=requested.map(p=>space.docs.get(p)?.diskStamp)
    const guard=()=>{
      if(space!==S.space||generation!==S.generation||index!==db||active!==activePath()||checkpoint!==version)
        throw Error('The project changed while reading sources. Run the action again.')
    }
    const results=await loadDocs(requested,space)
    guard()
    const staged=[]
    let lastYield=performance.now()
    for(const [i,item] of results.entries()){
      const path=requested[i],doc=item.value
      if(item.status==='rejected'||!doc?.loaded||doc.diskStamp!==stamps[i]||!doc.diskStamp||doc.dirty){
        refreshListing()
        await checkProject()
        throw Error(path+' changed or could not be read. Check the file and retry.')
      }
      staged.push([path,jvmIndex.index(doc),doc.source])
      if(performance.now()-lastYield>6){
        await yieldIndex();guard();lastYield=performance.now()
      }
    }
    for(const [path,file,source] of staged)jvmIndex.update(db,path,file,source)
    connectMethods();S.symbols=db.symbols
    version++
  }
  async function cacheSettings(){
    const space=S.space
    if(!jvmCache.info(space).available)return notify('Open a project folder in Impulse for desktop with local storage enabled.')
    await jvmCache.ready(space)
    if(space!==S.space)return
    const state=jvmCache.info(space)
    const notice=small(state.error||(!state.active?'Off by default. Only enable this for a folder you trust.':
      state.count+' files stored on this device.'+(state.limited?' Cache full. Other files will load from disk.':'')))
    const body=box('modalBody stack',row(token(state.active?'On':'Off'),el('strong','',space.name)),notice,
      el('p','','Reuse the symbol index to reopen Java and Kotlin projects faster. Impulse keeps paths, names, types, references and positions on this device. It skips comments, literal values and unsaved changes.'),
      small('Entries expire after 30 days of inactivity. Impulse checks the folder again when you open it. Refactoring and compiler analysis read actual files.'))
    const toggle=button(state.active?'Turn off and clear':'Enable for this folder',async()=>{
      if(space!==S.space||toggle.disabled)return
      toggle.disabled=true
      notice.textContent=state.active?'Clearing saved symbols…':'Saving symbols…'
      try{
        await jvmCache.configure(space,!state.active,indexedSpace===space?db:none())
        if(space!==S.space)return
        if(dialog.contains(body))closeDialog()
        if(state.active&&indexedSpace===space){
          refreshListing()
          if(isJvm(activePath()))await checkProject()
        }
        notify(state.active?'Saved JVM index cleared.':'JVM index cache enabled for '+space.name+'.')
      }catch(error){notice.textContent=errorText(error);toggle.disabled=false}
    },'primary')
    modal('JVM index cache',body,box('modalFoot',button('Cancel',closeDialog,'secondary'),toggle))
  }
  function codeBlock(path,text){
    const node=el('pre','fragment'),doc=new EditBuffer(path,text)
    jvmIndex.index(doc)
    for(let r=0;r<doc.starts.length;r++){
      if(r)node.append('\n')
      paintLine(node,doc.line(r),[],false,doc,r)
    }
    return node
  }
  async function symbol(id){
    const doc=current(),{start:point,end}=S.active.range()
    if(!await ensureCurrent())return
    if(db.files.get(doc.path)?.style.maven)throw Error('Open a Java or Kotlin source file to navigate or refactor its symbols.')
    const browse=browsing.includes(id)
    if(editing.includes(id)||browse){
      if(partial())throw Error('The project index is incomplete. Open a smaller source root to resolve the full project.')
      await ensureSources(db.files.keys())
      if(point!==S.active.range().start)return
    }
    const file=db.files.get(doc.path)
    if(doc!==current()||!file)return
    if(id==='extractFunction'||id==='extractVariable'){
      const variable=id==='extractVariable'
      if(!supportsHost('jvm')||!(/\.(java|kt)$/.test(file.path)))
        throw Error('Extraction needs a Java or Kotlin source open in the desktop IDE.')
      if(end!==S.active.range().end)return
      const raw=doc.source.slice(point,end),value=raw.trim(),start=point+raw.indexOf(value)
      if(!value||value.length>16384)throw Error('Select a complete expression of at most 16,384 characters first.')
      const selection={path:file.path,start,end:start+value.length},generation=S.generation,space=S.space
      const currentSelection=()=>space===S.space&&doc===current()&&generation===S.generation
      const question=buildSystem()?buildSystem()+' will build this project to resolve dependencies. ':''
      if(!await confirmDialog('Resolve the selected expression?',question+'The compiler will find the result type and inputs. Impulse will check the extracted '+(variable?'variable':'function')+' in a temporary copy.','Sync and continue')||!currentSelection())return
      return launch('sync',null,0,async()=>{
        if(!currentSelection())return
        const info=jvmIndex.extractionInfo(db,selection)
        if(variable){
          if(!info.table.packet.placement)throw Error('Select a return value or local initializer that can move before its statement without changing evaluation order.')
          const name=await promptDialog('Extract Variable','Immutable local · '+info.result,'calculatedValue','Review')
          if(!name||!currentSelection())return
          return checkedPreview('Extract '+name+' · '+info.result,jvmIndex.localPlan(db,info,name),info.binding)
        }
        const captures=info.captures.map(c=>cr('jvm.parameterText',info.kt,c.target.word,c.type))
        const signature='('+captures.join(', ')+') → '+info.result
        const name=await promptDialog('Extract '+(info.kt?'Function':'Method'),'Private helper · '+signature,'calculateValue','Review')
        if(!name||!currentSelection())return
        const proposal=jvmIndex.extractionPlan(db,info,name)
        return checkedPreview('Extract '+name+signature,proposal,info.binding)
      },selection)
    }
    const {token:word,locations,resolved}=jvmIndex.locate(db,file,point)
    if(id==='definition'&&analysisCurrent(live)&&sourceFile(doc.path)&&(!resolved||!locations.length)){
      const answer=await requestAnalysis('definition',doc,point)
      if(!answer||doc!==current()||point!==S.active.range().start)return
      const target=answer.definition
      if(target?.path&&live?.paths.has(target.path))return navigate(target)
      if(target?.owner&&target.source)return libraryView(target)
    }
    if(browse&&(!supportsHost('jvm')||!sourceFile(file.path)))throw Error('Open a Java or Kotlin source in the desktop IDE to inspect its compiler hierarchy.')
    if(!locations.length&&!browse)return notify(analysisCurrent(live)?'No declaration found for this symbol.':'Select an indexed declaration or enable the live compiler for library navigation.')
    const signature=id==='changeSignature',refactor=editing.includes(id)
    const type=locations.some(d=>['class','interface'].includes(d.kind))
    const family=id==='rename'||signature?jvmIndex.family(resolved):null
    if(refactor&&(id!=='rename'||type)&&!supportsHost('jvm'))
      throw Error((signature?'Change Signature':'This refactor')+' needs the Java or Kotlin compiler. Open this project in the desktop IDE.')
    if(browse||refactor&&(type||locations.some(d=>['method','parameter','variable'].includes(d.kind)))){
      const compiler=file.style.java?'javac':'K2',table=file.style.java?db.javac:db.k2
      if(browse&&table?.current())return hierarchyEditor(resolved,id==='jvmImplementations',table)
      const ambiguous=locations.some(d=>d.kind==='method')&&(db.names.get(word.v)||[]).filter(s=>s.kind==='method').length>1
      const mode=cr('jvm.renameMode',!!supportsHost('jvm'),!!table?.current(),!!resolved,family?family.mode==='verify':!!resolved?.rename,ambiguous)
      if(mode==='sync'){
        const generation=S.generation
        const info=buildSystem()?buildSystem()+' will build the project to resolve its dependencies.':'The compiler will resolve references in this project.'
        const title=browse?'Resolve the project hierarchy?':signature?'Resolve calls before changing the signature?':'Resolve references before refactoring?'
        if(!await confirmDialog(title,info+(browse?' Impulse will follow compiler-resolved types and overrides.':' Impulse will check the edits in a temporary copy.'),'Sync and continue'))return
        if(doc!==current()||generation!==S.generation)return
        return launch('sync',null,0,async()=>{
          if(doc===current()&&generation===S.generation&&point===S.active.range().start){
            const synced=file.style.java?db.javac:db.k2
            if(!synced?.current())throw Error('The compiler could not resolve these sources. Check the JVM output.')
            return symbol(id)
          }
        })
      }
      if(mode==='unsafe'&&(family?.mode==='external'||resolved?.contract?.external))
        throw Error('Part of this method contract is outside the indexed project. Review the hierarchy before editing.')
      if(mode==='unsafe'&&family)throw Error('An override cannot be safely changed. Check annotations, aliases and JVM accessors in the hierarchy.')
      if(mode==='unsafe')throw Error(resolved?.mixed?'This declaration cannot be safely changed across Java and Kotlin. Check aliases, overrides, accessors and JVM names.':
        resolved?'This declaration may be inherited, annotated or used externally. Review its references before editing.':
        compiler+' could not safely resolve every use of this name. Review its references before editing.')
      if(mode==='ambiguous')throw Error('Several methods share that name. Use Sync JVM project on Mac to resolve overloads.')
    }
    if(locations.length>1){
      const list=box('modalBody stack',small('Several declarations match. Choose one to open it.'))
      for(const d of locations)list.append(button(d.signature+' · '+d.path+':'+d.line,()=>{closeDialog();return navigate(location(d))},'choice','function'))
      return modal('Definitions of '+word.v,list)
    }
    const target=locations[0],sites=jvmIndex.usages(db,target)
    if(id==='definition')return navigate(location(target))
    if(id==='references'){
      S.usages=sites;showPanel('bottom','usages',true)
      notify((resolved?resolved.compiler+' · ':'Project index · ')+sites.length+' matching locations including the declaration.')
      return
    }
    if(signature){
      if(target.kind!=='method'||target.runnable||target.junit)throw Error('Select a regular method or function name.')
      return signatureEditor(jvmIndex.signatureInfo(db,resolved))
    }
    if(id==='inlineConstant')return checkedPreview('Inline constant · '+target.word,jvmIndex.inlinePlan(db,resolved),resolved)
    if(id==='jvmInline')return checkedPreview('Inline method · '+target.word,jvmIndex.inlineMethodPlan(db,resolved),resolved)
    if(id==='jvmSafeDelete'){
      if(!resolved||target.kind!=='method')throw Error('Select a private method or local function name.')
      if(resolved.sites.length>1){
        S.usages=resolved.sites;showPanel('bottom','usages',true)
      }
      return checkedPreview('Safe Delete · '+target.word,jvmIndex.deletePlan(db,resolved),resolved)
    }
    if(id==='jvmMove'){
      if(!resolved||target.kind!=='method')throw Error('Choose a Java static method or a top-level Kotlin function.')
      return moveEditor(jvmIndex.moveInfo(db,resolved))
    }
    if(id==='rename'){
      if(!['variable','method','parameter','class','interface'].includes(target.kind)||target.runnable||target.junit)
        throw Error('Choose a local variable, parameter, non-entry method or top-level class or interface.')
      if(!sites.length||!sites.some(s=>s.path===file.path&&s.start===word.start))throw Error('This reference is ambiguous. Rename from its declaration.')
      const generation=S.generation,space=S.space
      const message=resolved?' '+resolved.compiler+' locations · compile before preview':' indexed matches · text preview only'
      const scope=family?'. Rename all '+family.members.length+' related declarations together. Check external callers.':
        type?'. A matching file name will change with this type. Check clients outside the project.':''
      const replacement=await promptDialog('Rename '+word.v,'Preview '+(family?.sites.length||sites.length)+message+scope,word.v,'Review')
      if(space!==S.space||generation!==S.generation||!replacement||replacement===word.v)return
      if(!/^[A-Za-z_]\w*$/.test(replacement)||file.style.keywords.has(replacement)||db.names.has(replacement))
        throw Error('Use a new, unambiguous identifier.')
      const title='Rename '+word.v+' to '+replacement
      const proposal=family?jvmIndex.familyPlan(db,resolved,replacement):jvmIndex.renamePlan(db,target,sites,replacement)
      if(proposal.rename){
        if(!['local','native'].includes(space.kind))throw Error('Open the project folder in Impulse to move its source file.')
        validatePath(space,proposal.rename.to,false)
        await operationVersion(space,proposal.rename.from,false)
        if(space!==S.space||generation!==S.generation)return
      }
      if(!resolved)return previewFiles(title,proposal.edits)
      return checkedPreview(title,proposal,resolved)
    }
    if(db.files.get(target.path)?.cached){
      await ensureSources([target.path])
      if(doc===current()&&point===S.active.range().start)return symbol(id)
      return
    }
    const source=S.space.docs.get(target.path)
    const fragment=source.source.slice(source.starts[target.line-1],Math.min(target.end,source.starts[target.line-1]+3200))
    const list=box('modalBody stack',row(token(target.kind),small(target.path+' · '+target.line)),target.documentation&&el('p','',target.documentation),
      codeBlock(target.path,id==='documentation'?target.signature:fragment),label('Indexed locations'))
    for(const s of sites.slice(0,50))list.append(button(s.path+' · '+s.line,()=>{closeDialog();return navigate(s)},'choice','link'))
    modal(target.name,list)
  }
  async function symbolPicker(methods){
    if(isJvm(activePath())){
      if(!await ensureCurrent())return
    }else if(indexedSpace!==S.space||listingChanged||dirtySources.size||directorySize!==S.space.docs.size){
      return notify('Open a Java or Kotlin source, Gradle file or pom.xml to index this project.')
    }
    const path=activePath(),generation=S.generation,index=db,space=S.space,checkpoint=version
    const input=field(methods?'Find JVM method':'Find JVM class','',methods?
      'Name, initials or Class#method(int, String)':'Name, initials or package.Outer.Inner')
    const list=box('jvmHierarchyList jvmSymbolList stack'),caption=small(''),preview=el('code','jvmSymbolPreview')
    const hint=small('↑ ↓ Select   ·   Enter Open   ·   Add a path after a space or :line to jump to a line')
    input.maxLength=256
    input.setAttribute('role','combobox')
    input.setAttribute('aria-expanded','true')
    input.setAttribute('aria-autocomplete','list')
    input.setAttribute('aria-controls',list.id='jvmSymbolResults')
    list.setAttribute('role','listbox')
    list.setAttribute('aria-label',methods?'Matching JVM methods':'Matching JVM classes')
    caption.setAttribute('role','status')
    let ticket=0,selected=0,items=[],line=0,busy=false,openFirst=false,opening=false
    const visible=()=>dialog.open&&input.isConnected
    const fresh=()=>index===db&&space===S.space&&generation===S.generation&&path===activePath()
    const currentIndex=()=>fresh()&&checkpoint===version
    const stale=()=>{closeDialog();notify('The project changed. Reopen the search for current locations.')}
    function select(i){
      if(!items.length)return
      const mark=(index,value)=>{
        const option=list.children[index]
        if(!option)return
        option.classList.toggle('selected',value)
        option.setAttribute('aria-selected',String(value))
      }
      mark(selected,false)
      selected=(i+items.length)%items.length
      mark(selected,true)
      const option=list.children[selected]
      input.setAttribute('aria-activedescendant',option.id)
      option.scrollIntoView({block:'nearest'})
      preview.textContent=items[selected].signature||items[selected].name
    }
    async function jump(d){
      if(!visible()||opening)return
      if(!currentIndex()||!db.slots.has(d))return stale()
      opening=true;input.readOnly=true
      try{
        await ensureSources([d.path])
        if(!visible())return
        // Hydration replaces cached declarations. Validate the live signature
        // location before navigating, even if the timestamp looked unchanged.
        const doc=space.docs.get(d.path)
        if(!fresh()||doc?.source.slice(d.start,d.start+d.word.length)!==d.word||
          !symbols(d.path).some(s=>s.start===d.start&&s.name===d.name&&s.word===d.word&&s.kind===d.kind))return stale()
        closeDialog()
        return navigate(line?{path:d.path,line}:location(d))
      }finally{
        opening=false;input.readOnly=false
      }
    }
    async function search(){
      const request=++ticket
      busy=true;openFirst=false
      items=[];list.replaceChildren();preview.textContent=''
      input.removeAttribute('aria-activedescendant')
      caption.textContent='Searching indexed declarations…'
      const active=()=>request===ticket&&visible()
      const result=await jvmIndex.querySymbols(index,input.value,methods,path,()=>active()&&currentIndex())
      if(!active())return
      if(!result)return stale()
      busy=false;items=result.items;line=result.line
      const {total}=result
      caption.textContent=(partial()?'Partial index · ':'')+(total>80?'First 80 of '+total:total?total+' match'+(total===1?'':'es'):'No matching declarations')+
        (line?' · go to line '+line:'')
      const rows=document.createDocumentFragment()
      for(const [i,d] of items.entries()){
        const name=d.name.replaceAll('$','.')+(methods?'('+d.params.map(p=>p.type).join(', ')+')':'')
        const entry=button(name,()=>jump(d),'choice',methods?'function':'box')
        entry.append(small(d.path+':'+d.line))
        entry.tabIndex=-1;entry.id='jvmSymbol'+i
        entry.setAttribute('role','option');entry.setAttribute('aria-selected','false')
        entry.title=d.signature||d.name
        rows.append(entry)
      }
      list.append(rows)
      select(0)
      if(openFirst)list.firstElementChild?.click()
    }
    input.oninput=()=>search().catch(fault)
    input.onkeydown=e=>{
      if(e.isComposing||!['ArrowDown','ArrowUp','Enter','PageDown','PageUp'].includes(e.key))return
      e.preventDefault();e.stopPropagation()
      if(e.key==='Enter'){
        if(busy)openFirst=true
        else list.children[selected]?.click()
      }else select(selected+(e.key.endsWith('Down')?1:-1)*(e.key.startsWith('Page')?8:1))
    }
    modal(methods?'Go to JVM method':'Go to JVM class',box('modalBody stack',input,caption,list,preview,hint),null,'jvmHierarchy jvmSymbols')
    input.focus()
    return search()
  }
  function hierarchyEditor(binding,concrete,table){
    const {parents,children,members,method}=jvmIndex.hierarchy(binding,concrete)
    const {target,compiler}=binding,owner=binding.contract?.owner
    const currentGraph=()=>table.current()&&table.byMethod.get(target)===binding
    const title=item=>(item.contract?.owner?.target.word?item.contract.owner.target.word+'.':'')+item.target.word
    const input=field('Filter hierarchy','','Find a name, signature or source file')
    const list=box('jvmHierarchyList stack'),caption=small(''),groups=[]
    const add=(name,entries)=>{
      const items=entries.map(({item,depth})=>{
        const {path,line,signature,kind}=item.target
        const name=title(item),detail=path+':'+line
        const abstract=kind==='interface'||item.contract?.abstract||item.body?.abstract
        return {item,name,detail,depth,abstract,search:[name,signature,detail].join(' ').toLowerCase()}
      })
      items.sort((a,b)=>a.depth-b.depth||a.name.localeCompare(b.name)||a.detail.localeCompare(b.detail))
      groups.push({name,items})
    }
    if(!concrete&&owner)add('Declared in',[{item:owner,depth:0}])
    if(!concrete)add(cr('jvm.relationLabel',method,true,false),parents)
    add(cr('jvm.relationLabel',method,false,concrete),children)
    if(!concrete&&members.length)add('Declared methods',members)
    const jump=item=>{
      closeDialog()
      if(!currentGraph())return notify('The project changed. Reopen the hierarchy to refresh it.')
      return navigate(location(item.target))
    }
    const render=()=>{
      const query=input.value.trim().toLowerCase()
      let count=0,visible=0
      list.replaceChildren()
      for(const {name,items} of groups){
        const matches=items.filter(i=>i.search.includes(query))
        if(!matches.length)continue
        count+=matches.length
        if(visible>=100)continue
        list.append(label(name+' · '+matches.length))
        for(const {item,depth,name,detail,abstract} of matches.slice(0,100-visible)){
          const link=button(name,()=>jump(item),'choice',item.target.kind==='method'?'function':'box')
          link.title=item.target.signature||name
          link.append(small((abstract?'abstract · ':'')+(depth>1?depth+' levels · ':'')+detail))
          list.append(link)
          visible++
        }
      }
      caption.textContent=count>100?'First 100 of '+count+' · filter to narrow':
        count?count+' project locations · Enter opens the first result':
        query?'No matching locations':concrete?'No concrete implementations below this declaration in project sources.':'No related declarations in project sources.'
    }
    input.oninput=render
    input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();list.querySelector('button')?.click()}}
    render()
    const status=binding.incomplete||binding.contract?.external?' · some declarations are outside the project':''
    const toggle=button(concrete?'Show hierarchy':'Implementations',()=>{
      if(!currentGraph()){closeDialog();return notify('The project changed. Reopen the hierarchy to refresh it.')}
      return hierarchyEditor(binding,!concrete,table)
    },'secondary')
    modal((concrete?'Implementations':'Hierarchy')+' · '+title(binding),
      box('modalBody stack',row(token(compiler),small(target.path+':'+target.line+status)),
        el('code','',target.signature||target.word),input,caption,list),
      box('modalFoot',button('Go to declaration',()=>jump(binding),'secondary'),grow(),toggle),'jvmHierarchy')
    input.focus()
  }
  function moveEditor(info){
    const {binding,choices,kt,table}=info,{target}=binding,generation=S.generation,space=S.space
    const input=field('Filter destinations','',kt?'Find Kotlin file':'Find Java class')
    const list=box('jvmDestinations stack'),caption=small('')
    const render=()=>{
      list.replaceChildren()
      const query=input.value.trim().toLowerCase()
      const matches=choices.filter(item=>item.name.toLowerCase().includes(query))
      caption.textContent=matches.length>100?'First 100 of '+matches.length+' · filter to narrow the list':
        matches.length?'Select a destination to check the move':'No destinations match'
      for(const item of matches.slice(0,100))list.append(button(item.name,async()=>{
        if(space!==S.space||generation!==S.generation||!table.current())throw Error('The project changed. Start the move again.')
        const title='Move '+target.word+' to '+item.name
        closeDialog()
        await checkedPreview(title,jvmIndex.movePlan(db,info,item),binding)
      },'choice',kt?'file':'box'))
    }
    input.oninput=render
    input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();list.querySelector('button')?.click()}}
    render()
    modal('Move '+target.word,box('modalBody stack',
      el('p','','From '+target.path+' · '+(kt?'Kotlin files':'Java classes')+' in the same package and folder. Check external callers of the original JVM owner.'),
      input,caption,list),box('modalFoot',button('Cancel',closeDialog,'secondary')))
    input.focus()
  }
  function signatureEditor(info){
    const {parameters,target,kotlin,calls,types,binding}=info
    const title='Change signature · '+target.word
    const rows=box('signatureRows'),sample=el('code','signatureSample'),error=span('danger')
    error.setAttribute('role','alert')
    const preview=button('Preview changes',review,'primary','diff')
    const add=button('Add parameter',insert,'secondary','plus')
    const reset=button('Reset',()=>{items=parameters.slice();render()},'textBtn')
    const values={int:'0',long:'0L',float:'0.0f',double:'0.0',boolean:'false',string:'""'}
    let items=parameters.slice(),serial=0
    const name=p=>p.index===-1?p.input.value.trim()||'new parameter':p.name
    function describe(){
      error.textContent=''
      sample.textContent=target.word+'('+items.map(p=>p.index===-1?cr('jvm.parameterText',kotlin,name(p),p.type.value):p.text).join(', ')+')'
      preview.disabled=items.length===parameters.length&&items.every((p,i)=>p.index===i)
      add.disabled=items.length>=128
    }
    function insert(){
      const suffix=' '+(++serial)
      const input=field('New parameter name'+suffix,'','Name')
      const literal=field('Value at every call'+suffix,'0','Call value')
      const type=dropdown('Type of new parameter'+suffix,types,types[0],value=>{
        literal.value=values[value.toLowerCase()]
        describe()
      })
      input.oninput=literal.oninput=describe
      items.push({index:-1,input,type,literal})
      render()
      input.focus()
    }
    function move(i,by){
      if(i+by<0||i+by>=items.length)return
      const [item]=items.splice(i,1)
      items.splice(i+by,0,item)
      render()
      rows.children[i+by].focus()
    }
    function render(){
      rows.replaceChildren()
      items.forEach((p,i)=>{
        const up=ib('Move '+name(p)+' up','up',()=>move(i,-1))
        const down=ib('Move '+name(p)+' down','down',()=>move(i,1))
        const remove=ib('Remove '+name(p),'trash',()=>{items.splice(i,1);render()})
        up.disabled=!i;down.disabled=i===items.length-1
        if(p.used){remove.disabled=true;remove.title=info.related?'A method in this hierarchy uses this parameter.':'This parameter is used in the body.'}
        const content=p.index===-1?box('jvmSignatureInputs',p.input,p.type,p.literal):el('code','',p.text)
        const item=box('signatureRow jvmSignatureRow',span('muted',String(i+1)),content,up,down,remove)
        item.tabIndex=0
        item.onkeydown=e=>{
          if(e.altKey&&['ArrowUp','ArrowDown'].includes(e.key)){
            e.preventDefault();move(i,e.key==='ArrowUp'?-1:1)
          }else if(e.key==='Enter'&&!e.isComposing&&e.target.tagName==='INPUT'&&!preview.disabled){
            e.preventDefault();preview.click()
          }
        }
        rows.append(item)
      })
      describe()
    }
    async function review(){
      let proposal
      try{
        proposal=jvmIndex.signaturePlan(db,info,items.map(p=>p.index===-1?
          {index:-1,name:p.input.value.trim(),type:p.type.value,literal:p.literal.value.trim()}:{index:p.index}))
      }catch(e){error.textContent=errorText(e);return}
      closeDialog()
      await checkedPreview(title,proposal,binding)
    }
    render()
    const count=(info.related?info.related.length+' related declarations · ':'')+calls.length+' call'+(calls.length===1?'':'s')
    const policy=info.related?.some(x=>x.kotlin!==kotlin)?
      'Kotlin calls to Kotlin methods keep argument order by name. Other calls can reorder only simple values.':
      kotlin?(calls.some(c=>c.path.endsWith('.java'))?
      'Kotlin keeps call order with named arguments. Java callers can reorder only simple values.':
      'Kotlin keeps call order with named arguments.'):'Only simple values can move at calls to Java methods.'
    modal(title,box('modalBody signatureBody jvmSignatureBody',
      row(span('muted',target.path),grow(),small(binding.compiler+' · '+count)),sample,rows,
      row(add,grow(),small(keys('Alt ArrowUp')+' / '+keys('Alt ArrowDown')+' to reorder')),
      small(policy+' New values must be literals. Only unused parameters can be removed.'),
      span('signatureWarning','Review callers outside the project before saving.'),error),
      box('modalFoot',reset,grow(),button('Cancel',closeDialog,'secondary'),preview),'signatureDialog')
    if(items.length)rows.children[0].focus()
    else add.focus()
  }
  async function checkedPreview(title,proposal,resolved){
    const snapshot=semantic,space=S.space,generation=S.generation
    await verifyRefactor(proposal,snapshot)
    const fresh=()=>space===S.space&&generation===S.generation&&snapshot===semantic&&
      !partial()&&snapshot.paths.every(path=>!space.docs.get(path)?.external)
    if(!fresh())throw Error('Source changed. Sync the project and repeat the refactor.')
    const move=proposal.rename
    if(move)title='Rename '+move.from+' → '+move.to
    const evidence=resolved.compiler+' · '+(proposal.proof||(proposal.deleted?'compiled without this function · no static uses · check reflection':
      proposal.selection?'compiled and confirmed '+proposal.arity+' inputs and '+proposal.result+' result':
      'compiled and confirmed '+resolved.sites.length+' locations'))+(proposal.moved?' · JVM owner changes':'')+' · tests not run'+
      (move?' · moves file now, source edits stay unsaved':'')
    return previewFiles(title,proposal.edits,{evidence,cta:move?'Rename file and edit':'Apply changes',commit:pairs=>{
      if(!fresh())throw Error('Source changed. Check the refactor again.')
      if(move)return renameType(space,move,pairs,title)
      applyBatch(pairs,title)
    }})
  }
  // File names change on disk. Text is a normal reviewable editor edit.
  // Keep both on the same undo record. The desktop version incorporates the
  // path, so read the new version even when the file's contents did not change.
  async function renameType(space,move,pairs,title){
    const doc=space.docs.get(move.from)
    if(!doc||!pairs.some(p=>p.doc===doc))throw Error('The source file changed. Check the refactor again.')
    const group={docs:pairs.map(p=>p.doc),rewind:(pane,redo)=>relocate(pane,redo)}
    async function relocate(pane,forward){
      const from=forward?move.from:move.to,to=forward?move.to:move.from
      const ready=()=>space===S.space&&space.docs.get(from)===doc&&(!pane||group.docs.includes(pane.doc))&&
        pairs.every(p=>!p.doc.external&&space.docs.get(p.doc.path)===p.doc&&
          p.doc.source===(forward?p.before:p.after)&&(!pane||p.doc[forward?'redo':'undo'].at(-1)?.group===group))
      if(!ready())throw Error('The file or its callers changed. Restore the related edits before moving it.')
      validatePath(space,to,false)
      await structuralEdit(space,async()=>{
        const native=space.kind==='native',wasInert=document.body.inert
        let payload
        document.body.inert=true
        try{
          if(native)payload=await nativeRequest(space,'move',{path:from,to,version:doc.version})
          if(!ready()){
            if(native){
              const after=await nativeRequest(space,'read',{path:to})
              if(after.text.replace(/\r\n?/g,'\n')===doc.saved)
                await nativeRequest(space,'move',{path:to,to:from,version:after.version})
            }
            throw Error('Source changed during rename. Refresh the project before trying again.')
          }
          // Finish the synchronous text step while the old keys still exist.
          if(pane)pane.rewind(forward,true)
          else{
            applyBatch(pairs,title)
            for(const d of group.docs)d.undo.at(-1).group=group
          }
          remapPaths(space,p=>p===from?to:p);openParents(to)
          if(native){
            doc.version=null
            try{
              const updated=await nativeRequest(space,'read',{path:to})
              if(updated.text.replace(/\r\n?/g,'\n')!==doc.saved)throw Error('Review the external edit to '+to+' before saving.')
              doc.version=updated.version;doc.diskStamp=updated.diskStamp||null
            }catch(error){
              doc.external=true;space.rescan=true
              throw error
            }
          }
        }finally{document.body.inert=wasInert}
        await afterStructure(space,payload)
      })
    }
    return relocate(null,true)
  }
  async function verifyRefactor(proposal,snapshot){
    if(job)throw Error('Stop the current JVM process before checking a refactor.')
    if(!snapshot||snapshot.generation!==S.generation||partial())
      throw Error('The project changed. Sync again before refactoring.')
    const {generation,paths,engine}=snapshot
    const spec={id:crypto.randomUUID(),action:'verify',baseId:snapshot.id,root:root(),paths,engine,edits:proposal.edits}
    if(proposal.rename)spec.rename=proposal.rename
    if(proposal.selection)spec.selection=proposal.selection
    if(!spec.root)spec.files=Object.fromEntries(paths.map(path=>[path,S.space.docs.get(path).source]))
    let finish
    const completed=new Promise(resolve=>{finish=resolve})
    const title=proposal.expectedCalls?'Check signature':proposal.family?'Check overrides':proposal.deleted?(proposal.proof?'Check inline':'Check deletion'):proposal.selection?'Check extraction':'Check refactor'
    job=last={id:spec.id,spec,text:'',started:performance.now(),generation,title,finish}
    showPanel('bottom','jvm',true);renderBar();statusBar()
    try{await host.request('jvmStart',spec)}
    catch(e){
      if(job?.id===spec.id){last.text=errorText(e);last.code=1;job=null;refresh()}
      throw e
    }
    const done=await completed
    if(!done||done.code===130)throw Error('Refactor cancelled. Sources are unchanged.')
    if(done.code!==0)throw Error('The proposed edits did not compile. Sources are unchanged. See JVM output for details.')
    if(!jvmIndex.matchesCandidate(proposal,done.packets))
      throw Error('The compiler could not confirm every reference and argument after editing. Sources are unchanged.')
  }
  async function format(){
    const doc=current(),file=jvmIndex.index(doc),lines=[],size=S.prefs.indent
    if(file.style.maven)throw Error('JVM reindent applies to source files. XML layout is preserved in pom.xml.')
    if(file.problems.length)throw Error('Fix unbalanced delimiters before reindenting.')
    let depth=0
    for(let r=0;r<doc.starts.length;r++){
      const tokens=file.rows[r],line=doc.line(r),first=tokens.find(t=>t.color),text=line.trimStart()
      const inside=first&&(first.color==='str'||first.color==='comment')&&first.start===0&&r>0
      const outdent=/^[}\])]/.test(text)?1:0
      lines.push(inside?line:text?' '.repeat(Math.min(512,Math.max(0,depth-outdent)*size))+text.trimEnd():'')
      for(const t of tokens)if(t.color==='punc'){
        const c=line[t.start]
        if('{[('.includes(c))depth++
        if('}])'.includes(c))depth--
      }
    }
    return previewFiles('Reindent '+fileName(doc.path),{[doc.path]:lines.join('\n')})
  }
  function setup(){
    const view=box('modalBody stack')
    if(supportsHost('jvm')){
      for(const [key,title] of [['java','Java'],['javac','Java compiler'],['kotlinc','Kotlin'],['gradle','Gradle'],['mvn','Maven']]){
        view.append(label(title),code(tools?.[key]||'Not found'))
      }
      view.append(small('Impulse discovers toolchains from your environment, system locations and ~/Library/Application Support/Impulse/Toolchains. Gradle and Maven project wrappers take priority when enabled.'))
    }else view.append(el('p','','Open the same project in Impulse for Mac to compile, test and debug with installed JVM tools. Browser indexing and editing work completely offline.'))
    view.append(label('Try a project'))
    for(const name of ['Java','Kotlin','Gradle','Maven'])view.append(button(name+' example',async()=>{
      closeDialog()
      if(await workspaceGuard())await mountWorkspace(Object.assign(sampleSpace(name),{id:'local:'+name+':'+crypto.randomUUID()}))
    },'choice','box'))
    modal('JVM toolchains',view)
  }
  const exceptionMode=spec=>cr('jvm.exceptionMode',String(spec.exceptions||''))
  const exceptionPicker=(spec,change=()=>{})=>dropdown('Pause on exceptions',[
    ['uncaught','Uncaught'],['caught','Caught'],['all','Caught and uncaught'],['off','None']
  ],exceptionMode(spec),change)
  function configure(profile=null,task=''){
    // A button event is never a saved profile.
    if(profile&&typeof profile.target!=='string')profile=null
    const prefs=profile||config
    const choices=db.entries.map(d=>[d.name,d.entry])
    if(profile?.target&&!choices.some(([key])=>key===profile.target))
      throw Error('This main class is no longer available. Save a configuration with a current entry point.')
    if(profile?.engine==='gradle'&&!db.gradle)throw Error('Open a Gradle project to use this configuration.')
    if(profile?.engine==='maven'&&!db.maven)throw Error('Open the folder containing pom.xml to use this configuration.')
    const choice=dropdown('Main class',choices,profile?.target||S.selected,()=>{})
    const engines=[]
    if(db.gradle)engines.push(['gradle','Gradle'])
    if(db.maven)engines.push(['maven','Maven'])
    engines.push(['direct','Direct JDK / Kotlin'])
    const engine=dropdown('Build system',engines,task?'gradle':
      engines.some(([id])=>id===prefs.engine)?prefs.engine:engines[0][0],()=>{})
    const args=field('Program arguments',JSON.stringify(prefs.args||[]),'["12.5"]')
    const defaultTask=field('Run task',task||prefs.runTask||'run',':app:run')
    const filter=field('Test filter',prefs.filter||'','com.example.ModelTest')
    const exceptions=exceptionPicker(prefs)
    const offline=field('Offline','','','checkbox');offline.checked=!!prefs.offline
    const wrapper=field('Project wrapper','','','checkbox');wrapper.checked=prefs.wrapper!==false
    const read=()=>{
      let values
      try{values=JSON.parse(args.value)}catch{throw Error('Use a JSON list of strings, for example ["12"].')}
      if(!Array.isArray(values)||!values.every(a=>typeof a==='string'&&!a.includes('\0'))||values.length>512||
        new TextEncoder().encode(values.join('')).length>65536)throw Error('Use up to 512 strings and 64 KB of program arguments.')
      const runTask=defaultTask.value.trim(),testFilter=filter.value.trim()
      if(!cr('jvm.validTask',runTask)||!/^:?[\p{L}\p{N}_][\p{L}\p{N}_-]*(?::[\p{L}\p{N}_][\p{L}\p{N}_-]*)*$/u.test(runTask)||
        new TextEncoder().encode(runTask).length>255)throw Error('Use a Gradle task such as :app:run.')
      if(/^[-@]|[\x00-\x1f\x7f-\x9f]/.test(testFilter)||new TextEncoder().encode(testFilter).length>512)
        throw Error('Enter a test name or pattern, such as relay.*.')
      if(engine.value==='maven'&&testFilter&&!/^[\p{L}\p{N}_$*][\p{L}\p{N}_$.*?#,+-]*$/u.test(testFilter))
        throw Error('Use a Surefire pattern such as AppTest or AppTest#greets.')
      return {target:choice.value,args:values,engine:engine.value,runTask,filter:testFilter,offline:offline.checked,wrapper:wrapper.checked,exceptions:exceptions.value}
    }
    const profiles=profileControls(profile,read,saved=>configure(saved))
    const group=(title,input)=>el('label','stack',title,input)
    const entry=choices.length?group('Main class',choice):null
    const direct=box('jvmFormGroup',entry,group('Program arguments · JSON list',args))
    const gradleTask=group('Run task',defaultTask)
    const settings=(db.gradle||db.maven)&&box('jvmFormGroup',gradleTask,group('Test filter',filter),
      el('label','row',offline,'Offline'),el('label','row',wrapper,'Prefer project wrapper'))
    const problem=span('danger'),description=small('')
    problem.setAttribute('role','alert')
    const form=box('modalBody stack jvmForm',profiles,box('jvmFormGroup',group('Build system',engine),group('Pause on exceptions',exceptions)),direct,settings,description,problem)
    const update=()=>{
      if(settings)settings.hidden=engine.value==='direct'
      if(entry)entry.hidden=engine.value==='gradle'
      gradleTask.hidden=engine.value!=='gradle'
      filter.placeholder=engine.value==='maven'?'AppTest#greets':'com.example.ModelTest'
      description.textContent=engine.value==='gradle'?
        'Gradle Debug uses the run task’s main class and classpath with these arguments and the local JDK. Custom task actions and JVM flags stay with Gradle Run.':
        engine.value==='maven'?'Maven compiles the reactor. Run and Debug start the main class with the selected module’s runtime classpath and the local JDK. Test uses Surefire.':
        'Direct builds use the local JDK or Kotlin compiler and omit Gradle and Maven dependencies.'
    }
    engine.onchange=update;update()
    const apply=button('Apply',()=>{
      try{
        const next=read(),previous=buildSystem()
        if(job)throw Error('Wait for the active JVM process to finish before changing configurations.')
        config=next
        if(previous!==buildSystem()){
          clearAnalysis();model=null;semantic=null;tasks=[];nativeErrors=[];testResults=[];verified=-1;delete db.javac;delete db.k2
          S.problems=[...db.problems]
        }
        if(config.target)S.selected=config.target
        closeDialog();refresh()
      }catch(e){problem.textContent=errorText(e)}
    },'primary','check')
    modal('JVM run configuration',form,box('modalFoot',button('Cancel',closeDialog,'secondary'),apply))
  }
  function plan(action,target,task){
    const spec=maven()?cr('jvm.mavenPlan',action):cr('jvm.plan',action,gradle(),db.kotlin)
    const points=breakpoints().filter(p=>isJvm(p.path)&&p.enabled)
    if(action==='debug')spec.exceptions=exceptionMode(config)
    if(spec.engine==='gradle'&&task)spec.task=task
    else if(spec.engine==='gradle'&&['run','debug'].includes(action)&&config.runTask)spec.task=config.runTask
    if(spec.engine==='maven'&&task){spec.task=task;spec.label='Maven · '+task}
    if(action==='sync')spec.label=buildSystem()?'Sync '+buildSystem()+' project':'Index JVM sources'
    if(action==='debug'&&spec.engine==='gradle')spec.label='Debug · '+spec.task
    const tests=db.tests.filter(d=>d.entry).map(d=>d.entry)
    return {...spec,action,root:root(),entry:target?.entry||'',entryPath:target?.path||'',args:config.args||[],points,tests,wrapper:config.wrapper!==false,
      offline:!!config.offline,filter:action==='test'?config.filter||'':'',paths:[...db.files.keys()]}
  }
  const quote=value=>/^[\w.$/:-]+$/.test(value)&&!value.includes('$')?value:"'"+value.replaceAll("'","'\\''")+"'"
  function instructions(spec){
    if(spec.engine==='maven')return [spec.wrapper?'# Use ./mvnw when available':'# Use the installed Maven distribution',
      ['mvn',spec.offline?'--offline':'',quote(spec.task),spec.filter?quote('-Dtest='+spec.filter)+' -Dsurefire.failIfNoSpecifiedTests=false':''].filter(Boolean).join(' '),
      ['run','debug'].includes(spec.action)?'# Desktop Impulse starts '+(spec.entry||'the configured main')+' with this module’s resolved classpath.':''].filter(Boolean).join('\n')
    if(spec.engine==='gradle')return [spec.wrapper?'# Use ./gradlew when available':'# Use the installed Gradle distribution',
      spec.springProfile?'export SPRING_PROFILES_ACTIVE='+quote(spec.springProfile):'',
      ['gradle',spec.offline?'--offline':'',quote(spec.task),spec.action==='debug'?'--debug-jvm':'',spec.filter?'--tests '+quote(spec.filter):''].filter(Boolean).join(' ')].filter(Boolean).join('\n')
    const paths=spec.paths.filter(p=>/\.(java|kt)$/.test(p)&&(spec.action==='test'||!/(^|\/)(test|tests)\/|Tests?\.(kt|java)$/i.test(p))).map(quote)
    const commands=['mkdir -p .impulse/classes']
    if(spec.engine==='kotlinc')commands.push('kotlinc '+paths.join(' ')+' -d .impulse/classes')
    const java=paths.filter(p=>/\.java'?$/.test(p))
    if(java.length)commands.push('javac -g -proc:none -cp .impulse/classes -d .impulse/classes '+java.join(' '))
    const exec=spec.engine==='kotlinc'?'kotlin -J-ea':'java -ea'
    if(spec.action==='test')for(const name of spec.tests)commands.push(exec+' -cp .impulse/classes '+quote(name))
    if(['run','debug'].includes(spec.action)&&spec.entry)commands.push(exec+' -cp .impulse/classes '+quote(spec.entry)+' '+spec.args.map(quote).join(' '))
    return commands.join('\n')
  }
  function browserPlan(spec){
    const script=instructions(spec)
    const body=box('modalBody stack',el('p','','The browser edition indexes and edits JVM projects. Use Impulse for Mac for native builds and breakpoints, or export the project and run the commands in its root.'),
      codeBlock('plan.txt',script),small('This is a command preview. No compiler or build script has run.'))
    modal('Run locally · '+spec.label,body,box('modalFoot',button('Copy commands',()=>copyText(script),'secondary','copy'),
      button('Export project',()=>{closeDialog();return exportProject()},'primary','download')))
  }

  async function action(id,name){
    if(id==='jvmClasses'||id==='jvmMethods')return symbolPicker(id==='jvmMethods')
    if(id==='jvmAttach')return attach()
    if(id==='jvmPause'){
      if(!job?.debug)return notify('Start debugging a JVM program or attach to a local JVM first.')
      if(paused)return showPanel('bottom','debug',true)
      return command('pause')
    }
    if(id==='jvmEvaluate'||id==='eval'&&job?.debug)return showEvaluation()
    if(id==='jvmCache')return cacheSettings()
    if(id==='jvmAnalyze')return toggleAnalysis()
    if(id==='jvmImports')return optimizeImports()
    if((id==='jvmSafeDelete'||id==='jvmMove')&&!isJvm(activePath()))return notify('Open a Java or Kotlin declaration first.')
    if(id==='jvm')return showPanel('bottom','jvm',true)
    if(id==='jvmSetup'){
      if(supportsHost('jvm'))tools=await host.request('jvmTools')
      return setup()
    }
    if(id==='stop'&&job)return command('stop')
    if(job?.debug&&(id==='debug'||debugCommands.includes(id))){
      if(id==='stepBack')return notify('Reverse stepping is available in Cradle replay.')
      if(!paused)return notify('Wait for a breakpoint before stepping.')
      if(job.cursorPending)return notify('Waiting for the debugger to find that line.')
      if(id==='runToCursor'){
        const path=activePath(),doc=current(),session=job
        if(!doc||!/\.(java|kt)$/.test(path)||!db.files.has(path))return notify('Choose a Java or Kotlin source line.')
        if(!followsSource(path))return notify('Restart debugging before running to a changed line.')
        session.cursorPending=true
        try{await command(id,{path,line:doc.row(S.active.range().start)+1})}
        catch(error){session.cursorPending=false;throw error}
        return
      }
      const step=id==='debug'?'resume':id
      paused=null;S.currentLine=null;refresh()
      return command(step)
    }
    if(!isJvm(activePath()))return setup()
    if(!await ensureCurrent())return
    if(editing.includes(id)||browsing.includes(id))return symbol(id)
    if(id==='format')return format()
    if(id==='configure')return configure()
    if(id==='liveValues')return showPanel('bottom','debug',true)
    if(debugCommands.includes(id))return notify('Start a JVM debugging session with F5.')
    if(id==='jvmTrace')return stackTrace(last?.generation===S.generation?last.text:'')
    if(id==='jvmSync')return launch('sync')
    if(id==='jvmTasks')return launch('tasks')
    if(!['run','check','debug','build','test'].includes(id))return notify('This command applies to Cradle code. Use JVM tools for the current file.')
    if(name&&db.symbols.some(s=>s.name===name))S.selected=name
    return launch(id)
  }
  async function runGradle(action,task,options={}){
    if(!['run','debug'].includes(action)||!/^:?(?:[\w.-]+:)*bootRun$/.test(task))
      throw Error('Choose a Gradle bootRun task to run or debug.')
    const springProfile=options.springProfile??''
    if(typeof springProfile!=='string'||(springProfile&&!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(springProfile)))
      throw Error('Use one Spring profile such as dev or staging-us.')
    if(!isJvm(activePath()))throw Error('Open a JVM source or build file first.')
    if(!await ensureCurrent())return
    if(!gradle())throw Error('Select Gradle in the JVM run configuration to start Spring Boot.')
    return launch(action,task,0,null,null,springProfile)
  }
  async function attach(){
    if(job)throw Error('Stop the current JVM process before attaching.')
    if(!supportsHost('jvm')||!root()||!isJvm(activePath()))
      return notify('Open a local JVM source folder in the desktop IDE to attach.')
    if(!await ensureCurrent())return
    const port=field('Local JDWP port','5005','5005')
    const exceptions=exceptionPicker(config)
    const flag=code(''),issue=span('danger',''),space=S.space,path=activePath()
    port.inputMode='numeric'
    function change(){
      const value=port.value.trim(),valid=/^\d{1,5}$/.test(value)&&Number(value)>0&&Number(value)<=65535
      issue.textContent=valid?'':'Choose a port from 1 to 65535.'
      flag.textContent=valid?'-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:'+Number(value):''
      return valid
    }
    const ok=button('Attach',async()=>{
      if(!change()){port.focus();return}
      if(space!==S.space||path!==activePath()||job){closeDialog();throw Error('The active project changed. Open Attach again.')}
      const attachPort=Number(port.value),id=crypto.randomUUID()
      const spec={id,action:'debug',engine:'javac',root:root(),paths:[path],attachPort,exceptions:exceptions.value,points:breakpoints().filter(p=>isJvm(p.path)&&p.enabled)}
      closeDialog()
      job=last={id,spec,debug:true,text:'',started:performance.now(),generation:S.generation,title:'Local JVM · 127.0.0.1:'+attachPort}
      previous.clear();inline.clear();paused=null;S.currentLine=null
      showPanel('bottom','debug',true);renderBar();statusBar()
      try{await host.request('jvmStart',spec)}
      catch(error){
        if(job?.id===id){last.text=errorText(error);last.code=1;job=null;refresh()}
        throw error
      }
    },'primary','bug')
    port.oninput=change
    port.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();ok.click()}}
    change()
    const body=box('modalBody stack',small('Choose a JVM you started on this computer. Open the exact source revision that it runs.'),
      el('label','field','127.0.0.1 · JDWP port',port),issue,el('label','field','Pause on exceptions',exceptions),
      small('To pause your app at startup, add this JVM option before its main class. Set a breakpoint here, then attach.'),
      row(flag,ib('Copy JVM option','copy',()=>flag.textContent&&copyText(flag.textContent))),
      small('Attaching skips the build. The target keeps its own input and output. Detach resumes it and leaves it running.'))
    modal('Attach to local JVM',body,box('modalFoot',button('Cancel',closeDialog,'secondary'),ok))
    port.focus();port.select()
  }
  async function launch(action,task,profileSeconds=0,afterSync=null,selection=null,springProfile=''){
    if(job)throw Error('Stop the current JVM process before starting another.')
    if(!isJvm(activePath()))return setup()
    if(!await ensureCurrent())return
    if(action==='sync'&&!partial())await ensureSources(db.files.keys())
    if(job)throw Error('Stop the current JVM process before starting another.')
    if(action==='tasks'&&!buildSystem())throw Error('Select Gradle or Maven in the JVM configuration.')
    const target=selected(),spec=plan(action,target,task)
    if(springProfile)spec.springProfile=springProfile
    if(selection)spec.selection=selection
    if(profileSeconds){
      if(action!=='run'||!supportsHost('jvm'))throw Error('JVM profiling requires Impulse for Mac.')
      spec.profileSeconds=profileSeconds
    }
    if(partial()){
      if(readFailed)throw Error('A source could not be read. Check Problems and refresh the project before building.')
      if(!cr('jvm.canBuildPartial',spec.engine,!!spec.root,readFailed))
        throw Error('Open a smaller source root or use Gradle or Maven in a saved project. Direct compilation needs a complete index.')
      spec.partialIndex=true
      // The build tool reads its own source sets. Only send build paths in a
      // partial project, never a misleading subset of Java source files.
      spec.paths=spec.paths.filter(p=>spec.engine==='maven'?/(^|\/)pom\.xml$/.test(p):/(^|\/)(settings|build)\.gradle(\.kts)?$/.test(p))
    }
    if(!buildSystem()){
      if(['run','debug'].includes(action)&&!spec.entry)throw Error('Define a Java or Kotlin main function to start the program.')
      if(action==='test'&&!spec.tests.length)throw Error('Add a test main in a test folder or use Gradle or Maven for JUnit.')
    }
    if(!supportsHost('jvm'))return browserPlan(spec)
    const space=S.space,generation=S.generation
    if(spec.root&&dirty().length){
      if(!await confirmDialog('Save before building?','The JVM tools read this project from disk. Save changes to run this revision.','Save and continue'))return
      if(!await saveDocs(dirty())||dirty().length)return
    }
    if(action==='sync'&&spec.root&&!spec.partialIndex)spec.versions=Object.fromEntries(spec.paths.map(p=>[p,space.docs.get(p).version]))
    if(!spec.root){
      spec.files=Object.fromEntries([...db.files.keys()].map(p=>[p,space.docs.get(p).source]))
    }
    if(space!==S.space||generation!==S.generation||job)return
    if(action==='sync'){
      if(live){
        clearAnalysis()
        const done=afterSync
        afterSync=async()=>{
          if(semantic&&sourceFile(activePath()))await enableAnalysis()
          if(done)return done()
        }
      }
      model=null;semantic=null;delete db.javac;delete db.k2
    }
    spec.id=crypto.randomUUID()
    job=last={id:spec.id,spec,debug:action==='debug',text:'',afterSync,started:performance.now(),generation,title:spec.engine==='gradle'&&!['debug','sync'].includes(action)?'Gradle · '+spec.task:spec.label}
    previous.clear();inline.clear();paused=null;nativeErrors=[];S.currentLine=null;S.problems=[...db.problems];verified=-1
    if(action==='test'||(spec.engine==='maven'&&['test','package','verify'].includes(spec.task)))testResults=[]
    if(action==='tasks')tasks=[]
    showPanel('bottom',job.debug?'debug':'jvm',true);renderBar();statusBar()
    try{
      await host.request('jvmStart',spec)
    }catch(e){
      if(job?.id===spec.id){last.text=errorText(e);last.code=1;job=null;refresh()}
      throw e
    }
  }
  async function command(command,extra={}){
    if(!job)return
    return host.request('jvmCommand',{id:job.id,command,...extra})
  }
  function syncBreakpoints(){
    if(job?.debug)command('breakpoints',{points:breakpoints().filter(p=>isJvm(p.path)&&p.enabled)}).catch(fault)
  }
  function sourcePath(path){
    if(!path)return ''
    path=path.replaceAll('\\','/')
    if(db.files.has(path))return path
    const prefix=root()?.replaceAll('\\','/').replace(/\/$/,'')
    if(prefix&&path.startsWith(prefix+'/')&&db.files.has(path.slice(prefix.length+1)))return path.slice(prefix.length+1)
    const paths=[...db.files.keys()].filter(p=>path.endsWith('/'+p)||p.endsWith('/'+path))
    if(paths.length===1)return paths[0]
    if(/^(\/|[A-Za-z]:\/)/.test(path)&&paths.length>1){
      const suffix=paths.filter(p=>path.endsWith('/'+p)).sort((a,b)=>b.length-a.length)
      if(suffix.length)return suffix[0]
    }
    const matches=[...db.files.keys()].filter(p=>fileName(path)===fileName(p))
    return matches.length===1?matches[0]:''
  }
  // Only resolve text against the existing index. Pasted traces never open a
  // path, method or URL from outside the project and are never persisted.
  function sourceFrames(trace){
    const origins=new Map(),matches=new Map(),rows=[]
    for(const [path,indexed] of db.files){
      const name=fileName(path)
      if(!origins.has(name))origins.set(name,[])
      origins.get(name).push({path,namespace:indexed.packageName||''})
    }
    for(const line of trace.slice(0,524288).split(/\r?\n/)){
      const frame=/^\s*at\s+([^\s()]{1,1024})\(([^/\\:()]{1,255}\.(?:java|kt|kts)):(\d{1,8})\)/.exec(line)
      if(!frame)continue
      const method=frame[1].split('/').pop(),file=frame[2],n=Number(frame[3])
      const namespace=method.split('.').slice(0,-2).join('.')
      const key=file+'|'+namespace
      if(!matches.has(key)){
        const sources=origins.get(file)||[]
        matches.set(key,sources.length&&sources.length<=256?cr('jvm.frameSource',sources,namespace):'')
      }
      const path=matches.get(key),doc=path&&S.space.docs.get(path)
      if(doc?.loaded&&n>0&&n<=doc.starts.length){
        const start=doc.range(n),end=Math.min(doc.end(n-1),start+420)
        rows.push({path,line:n,method,file,start,end,doc,rev:doc.rev})
      }
      if(rows.length===200)break
    }
    return rows
  }
  function stackTrace(initial=''){
    const input=el('textarea','jvmTraceInput')
    input.value=initial.slice(0,524288);input.maxLength=524288;input.spellcheck=false
    input.setAttribute('aria-label','JVM stack trace')
    input.placeholder='Paste a Java or Kotlin exception with source lines…'
    const list=box('navList'),excerpt=box('navPreview'),count=small('')
    const body=box('navBody jvmTraceBody',input,box('navGrid',list,excerpt))
    let frames=[],index=0
    const open=button('Open source',()=>jump(index),'primary','forward')
    const split=ib('Open in split','split',()=>jump(index,true))
    function select(i){
      const f=frames[i]
      if(!f)return
      list.children[index]?.classList.remove('active')
      index=i
      list.children[i].classList.add('active')
      list.children[i].scrollIntoView({block:'nearest'})
      excerpt.replaceChildren(box('row',code(f.path+' · '+f.line)),sourceExcerpt(f.doc,f.start,f.end,6))
    }
    async function jump(i,side=false){
      const frame=frames[i]
      if(!frame)return
      if(S.space.docs.get(frame.path)!==frame.doc||frame.doc.rev!==frame.rev){render();return}
      closeDialog()
      if(side){
        const origin=S.active
        await splitView(frame.path,'right',origin)
        const pane=S.panes.find(p=>p!==origin&&p.doc===frame.doc)
        pane?.select(frame.start,frame.end,true)
      }else await navigate(frame)
    }
    function render(){
      list.replaceChildren();excerpt.replaceChildren()
      frames=sourceFrames(input.value)
      count.textContent=frames.length+' matching frame'+(frames.length===1?'':'s')+(frames.length===200?' (limit)':'')
      split.disabled=open.disabled=!frames.length
      if(!frames.length){
        list.append(blank(input.value?'No matching frames':'Analyze a stack trace','Only unique files in this open project with matching packages and line numbers can be opened.'))
        excerpt.append(blank('Source preview','The trace stays in this window.'))
      }
      frames.forEach((f,i)=>{
        const b=button('',()=>jump(i),'navOption')
        b.append(box('jvmTraceEntry',code(f.method),small(f.file+':'+f.line)))
        b.onfocus=b.onmouseenter=()=>select(i)
        list.append(b)
      })
      select(0)
    }
    input.oninput=render
    body.onkeydown=e=>{
      if(!frames.length)return
      if(e.target===input&&!e.altKey&&!e.ctrlKey&&!e.metaKey)return
      if(['ArrowUp','ArrowDown'].includes(e.key)){
        e.preventDefault();select((index+(e.key==='ArrowUp'?-1:1)+frames.length)%frames.length)
        if(e.target!==input)list.children[index].focus()
      }else if(e.key==='Enter'){
        e.preventDefault();jump(index,e.shiftKey).catch(fault)
      }
    }
    modal('Analyze JVM stack trace',body,box('modalFoot',count,grow(),small(keys('Mod Enter')+'  Open'),split,open),'jvmTraceDialog')
    render();input.focus()
  }
  function diagnostics(text){
    const list=[],seen=new Set()
    const lines=text.replace(/\u001b\[[0-9;]*m/g,'').split(/\r?\n/)
    for(let k=0;k<lines.length;k++){
      if(/^\[(?:WARNING|INFO)\]/.test(lines[k]))continue
      const line=lines[k].replace(/^\[(?:ERROR|FATAL)\]\s*/,'')
      // Maven often prints the compiler output twice, first in the failed
      // module and again in its reactor summary. Keep one source location.
      const pom=/Non-parseable POM (.+?pom\.xml): (.+?)\s+@ line (\d+), column (\d+)/i.exec(line)
      const javac=/^(.+?\.(?:java|kt)):\s*\[(\d+),\s*(\d+)\]\s*(.+)$/i.exec(line)
      const m=pom?['',pom[1],pom[3],pom[4],'error',pom[2]]:javac?['',javac[1],javac[2],javac[3],'error',javac[4]]:
        /^(?:[ew]:\s*)?(?:file:\/\/)?(.+?\.(?:java|kt|kts|gradle)):(\d+)(?::(\d+))?:?\s*(?:(error|warning):\s*)?(.+)$/i.exec(line)
      if(!m||m[4]==='warning'||/^w: /.test(line))continue
      let raw=m[1]
      try{raw=decodeURIComponent(raw)}catch{}
      const path=sourcePath(raw)
      if(!path)continue
      const doc=S.space.docs.get(path),n=Number(m[2])
      const column=Number(m[3])||Math.max(1,(lines[k+2]?.indexOf('^')??-1)+1)
      const key=[path,n,column,m[5]].join('\0')
      if(seen.has(key))continue
      seen.add(key)
      const start=doc.loaded?doc.range(n,column):undefined
      const end=doc.loaded?Math.max(start+1,getWord(doc.source,start).end):undefined
      const hint=lines[k+3]?.trim()
      list.push({path,line:n,column,start,end,code:pom?'MAVEN':path.endsWith('.java')?'JAVAC':'KOTLIN',message:m[5],
        hint:hint?.startsWith('symbol:')?hint:'Open JVM output to see the compiler context.'})
      if(list.length>=100)break
    }
    return list
  }
  function discover(text){
    const found=new Map()
    let section=''
    for(const row of text.split(/\r?\n/)){
      if(/^[\w ]+ tasks$/.test(row))section=row.slice(0,-6)
      const m=/^([:\w][:\w-]*) - (.+)$/.exec(row)
      if(m&&!found.has(m[1])&&found.size<1000)found.set(m[1],{name:m[1],detail:m[2],section})
    }
    return [...found.values()]
  }
  function drawText(){
    const log=$('#jvmLog')
    if(!log||!last)return
    const follow=log.scrollHeight-log.clientHeight-log.scrollTop<40
    log.textContent=last.text||'Starting…'
    if(follow)log.scrollTop=log.scrollHeight
  }
  window.addEventListener('impulse-jvm',({detail:e})=>{
    if(!job||e.id!==job.id)return
    if(e.event==='output'){
      job.text=(job.text+String(e.text)).slice(-512*1024)
      drawText();return
    }
    if(e.event==='ready'){job.ready=true;renderDock(true);return}
    if(e.event==='attached'&&job.spec.attachPort){job.attached=true;renderDock(true);return}
    if(e.event==='evaluated'){evaluationResult(e);return}
    if(e.event==='cursorRejected'){
      job.cursorPending=false;notify(e.message);return
    }
    if(e.event==='cursorRunning'){
      job.cursorPending=false;paused=null;S.currentLine=null;refresh();return
    }
    if(e.event==='paused'){
      job.cursorPending=false;paused=e;S.currentLine=null
      for(const frame of e.frames)frame.path=sourcePath(frame.path)
      if(e.handler)e.handler.path=sourcePath(e.handler.path)
      selectFrame(Math.max(0,e.frames.findIndex(f=>f.path&&f.line>0)))
      if(S.currentLine){
        navigate(S.currentLine).then(()=>{if(paused===e)showPanel('bottom','debug',true)}).catch(fault)
      }
      refresh();return
    }
    if(e.event==='profile'&&job.spec.profileSeconds){job.profile=e.report;return}
    if(e.event==='symbols'){(job.packets??=[]).push(e);return}
    if(e.event==='model'){job.model=e;return}
    if(e.event==='goals'&&job.spec.engine==='maven'){job.goals=e.tasks;return}
    if(e.event==='test'){testResults.push(e);return}
    if(e.event==='end'){
      const done=job
      job=null;paused=null;S.currentLine=null;done.code=e.code;done.ms=performance.now()-done.started
      if(e.message)done.text+='\n'+e.message+'\n'
      if(done.spec.attachPort){
        pushOutput(done.title,done.text.trim()||'Local debugger closed.',e.code===0?'jvm':'bad',done.ms)
        refresh();drawText();return
      }
      if(done.spec.action==='verify'){
        // These diagnostics refer to an unpublished copy, never to live text.
        done.finish(done)
        pushOutput(done.title+' · exit '+e.code,done.text.trim()||'Process exited.',e.code===0?'jvm':'bad',done.ms)
        refresh();drawText();return
      }
      if(done.generation===S.generation){
        nativeErrors=diagnostics(done.text)
        if(isJvm(activePath()))S.problems=[...db.problems,...nativeErrors,...(hasAnalysis()?live.issues:[])]
        if(done.packets&&e.code===0){
          semantic={packets:done.packets,generation:done.generation,id:done.id,engine:done.spec.engine,paths:done.spec.paths}
          connectMethods()
        }
        if(done.model)model={...done.model,generation:done.generation}
        if(e.code===0&&!['tasks','sync'].includes(done.spec.action))verified=S.generation
        if(done.spec.action==='tasks'&&e.code===0)tasks=done.spec.engine==='maven'?done.goals||[]:discover(done.text)
      }else done.text+='\nSource changed during this run. Build again for current diagnostics.\n'
      pushOutput(done.title+' · exit '+e.code,done.text.trim()||'Process exited.',e.code===0?'jvm':'bad',done.ms)
      refresh()
      if(nativeErrors.length&&isJvm(activePath()))showPanel('bottom','problems',true)
      else if(done.spec.action==='test'&&testResults.length)showPanel('bottom','test',true)
      else drawText()
      if(done.profile)profiler.receive(done.profile,done.generation,done.code)
      if(done.afterSync&&done.code===0&&done.generation===S.generation)done.afterSync().catch(fault)
    }
  })
  function testList(compact){
    const list=box('testList jvmTests'+(compact?' compact':''),row(label('JVM tests'),grow(),button('Run tests',()=>action('test'),'soft','test')))
    if(!db.tests.length&&!testResults.length)list.append(small(buildSystem()?'Run '+buildSystem()+' tests for results.':'Add a test entry point under test/.'))
    const results=last?.generation===S.generation?testResults:[]
    for(const item of results){
      const source=db.tests.find(d=>item.name===d.entry||item.name===d.name||item.name.startsWith(d.name+'(')||item.name.endsWith('.'+d.word+'()')||item.name.endsWith('.'+d.word))
      const b=button(item.name,()=>source?navigate(location(source)):showPanel('bottom','jvm',true),'testRow '+(item.skipped?'':item.passed?'passed':'failed'),item.skipped?'dot':item.passed?'check':'error')
      b.title=item.message||item.name;list.append(b)
      if(item.message&&!compact){
        list.append(el('pre','fragment',item.message))
        if(/\bat\s+\S+\([^()]+:\d+\)/.test(item.message))
          list.append(button('Show failure in source',()=>stackTrace(item.message),'soft','layers'))
      }
    }
    if(!results.length)for(const t of db.tests)list.append(button(t.name,()=>navigate(location(t)),'testRow','dot'))
    return list
  }
  function editPoint(path,line,focus){
    const doc=S.space.docs.get(path),p=doc?.breakpoints.get(line),rev=doc?.rev
    if(!doc||!/\.(java|kt)$/.test(path))return
    const condition=field('Condition',p?.condition||'','speed > 2 && values[0] != 0')
    const log=field('Log message',p?.logMessage||'','Speed {speed} → impulse {speed * gain}')
    const hits=field('Every N hits',p?.hitCount?String(p.hitCount):'','1')
    hits.inputMode='numeric'
    const issue=span('danger','')
    const body=box('modalBody stack',small(path+' · line '+line),
      el('label','field','Condition',condition),
      small('Read fields, array elements and local variables. Calls and assignments are disabled.'),
      el('label','field','Log message',log),
      small('A message logs without stopping. Use {expression} for values, {{ and }} for literal braces.'),
      el('label','field','Every N hits',hits),
      small('Count visits before checking the condition. Leave empty to check every time.'),issue)
    const save=button('Save breakpoint',()=>{
      if(S.space.docs.get(path)!==doc||doc.rev!==rev||doc.breakpoints.get(line)!==p){
        issue.textContent='This line changed. Close this dialog and open the breakpoint again.'
        return
      }
      const count=hits.value.trim()
      if(count&&(!/^\d+$/.test(count)||Number(count)<1||Number(count)>1e9)){
        issue.textContent='Enter a whole number from 1 to 1,000,000,000 or leave the field empty.'
        hits.focus();return
      }
      for(const input of [condition,log])if(new TextEncoder().encode(input.value).length>=2048){
        issue.textContent='Keep each expression and log message below 2 KB.'
        input.focus();return
      }
      toggleBreakpoint(path,line,condition.value.trim(),true,{logMessage:log.value.trim(),hitCount:Number(count)})
      closeDialog()
    },'primary')
    body.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();save.click()}}
    modal('JVM breakpoint',body,box('modalFoot',button('Cancel',closeDialog,'secondary'),save))
    const target=focus==='log'?log:focus==='hits'?hits:condition
    target.focus();target.select()
  }
  function showEvaluation(){
    if(!paused)return notify('Pause at a Java or Kotlin breakpoint to evaluate an expression.')
    const doc=current(),range=doc&&S.active.range()
    const text=doc?.source.slice(range.start,range.end).trim()
    if(text&&text.length<2048&&!text.includes('\n'))paused.draft=text
    showPanel('bottom','debug',true)
    const input=$('.jvmEval input')
    input?.focus();input?.select()
  }
  // Request one bounded batch per selected frame. Replacing the result table
  // in place keeps a draft expression and keyboard focus during a JDI reply.
  function evaluateFrame(){
    const current=paused
    if(!current)return
    const expressions=[...new Set([current.once,...watched].filter(Boolean))]
    current.expressions=expressions
    current.results=new Map()
    current.request=0
    current.drawValues?.()
    if(!expressions.length)return
    job.request=(job.request||0)%2000000000+1
    const request=current.request=job.request
    const frame=current.selected
    command('evaluate',{request,pause:current.pause,frame,expressions}).catch(e=>{
      if(current!==paused||request!==current.request)return
      for(const key of expressions)current.results.set(key,{error:errorText(e)})
      current.drawValues?.()
    })
  }
  function evaluationResult(e){
    if(!paused||![e.request,e.pause,e.frame].every(Number.isInteger))return
    if(!cr('jvm.acceptsEvaluation',paused.pause,paused.selected,paused.request,e.pause,e.frame,e.request))return
    const valid=Array.isArray(e.results)&&e.results.length===paused.expressions.length
    paused.expressions.forEach((key,i)=>{
      const row=valid&&e.results[i]
      paused.results.set(key,row&&(typeof row.error==='string'||typeof row.value==='string'&&typeof row.type==='string')?
        row:{error:'Incomplete debugger response. Evaluate again.'})
    })
    paused.drawValues?.()
  }
  function evaluationView(container,locals){
    const saved=paused
    const input=field('Evaluate expression',saved.draft||'','Read-only expression · speed * 2')
    const once=box('jvmOnce'),list=box('jvmWatchList'),hint=small('')
    const submit=pin=>{
      if(saved!==paused)return
      const value=input.value.trim()
      const reason=cr('jvm.watchProblem',new TextEncoder().encode(value).length,watched.size,pin&&!watched.has(value))
      if(reason){hint.textContent=reason;return}
      hint.textContent=''
      if(pin)watched.add(value)
      saved.once=pin?'':value
      saved.draft=input.value=value
      evaluateFrame()
    }
    input.title='Read locals, fields and array elements. Assignments and method calls are disabled.'
    input.oninput=()=>{saved.draft=input.value;hint.textContent=''}
    input.onkeydown=e=>{
      if(e.key==='Enter'&&!e.isComposing){e.preventDefault();e.stopPropagation();submit(e.shiftKey)}
    }
    const watch=button('Watch',()=>submit(true),'soft','eye')
    watch.title='Pin across steps and frames · Shift+Enter'
    container.append(box('jvmEval',input,button('Evaluate',()=>submit(false),'soft','code'),watch),hint,once)
    locals.prepend(list)
    function entry(key,pin){
      const result=saved.results.get(key)
      const name=button(key,()=>{saved.draft=input.value=key;input.focus();input.select()},'choice')
      name.title=key+' · Edit expression'
      const value=result?.error?span('danger',result.error):code(result?.value??'Reading…')
      value.title=value.textContent
      return box('row jvmWatchRow',token(pin?'Watch':'Result'),name,small(result?.type||''),grow(),value,
        ib('Remove '+key,'x',()=>{
          if(saved!==paused)return
          if(pin)watched.delete(key)
          if(saved.once===key)saved.once=''
          evaluateFrame()
        }))
    }
    saved.drawValues=()=>{
      once.replaceChildren()
      if(saved.once&&!watched.has(saved.once))once.append(entry(saved.once,false))
      list.replaceChildren(...[...watched].map(key=>entry(key,true)))
    }
    saved.drawValues()
  }
  function debugView(container){
    const toolbar=row(button('Resume',()=>action('debug'),'soft','play'),...['stepOver','stepInto','stepOut','runToCursor'].map(id=>buttonCmd(id)))
    toolbar.classList.add('wrap')
    for(const b of toolbar.querySelectorAll('button'))b.disabled=!paused
    if(!paused)toolbar.firstChild.replaceWith(button('Pause',()=>action('jvmPause'),'soft jvmPause','pause'))
    toolbar.append(job.spec.attachPort?button('Detach',()=>action('stop'),'soft jvmDetach','stop'):buttonCmd('stop'))
    if(job.spec.attachPort)toolbar.append(token(job.attached?'Attached':'Connecting…'))
    const session=job
    const exceptions=exceptionPicker(session.spec,async mode=>{
      if(session!==job)return
      exceptions.disabled=true
      const before=exceptionMode(session.spec)
      session.spec.exceptions=mode
      try{await command('exceptions',{mode})}
      catch(e){session.spec.exceptions=exceptions.value=before;fault(e)}
      finally{exceptions.disabled=false}
    })
    toolbar.append(grow(),small('Pause on exceptions'),exceptions)
    container.append(toolbar)
    if(!paused)return
    const active=paused,header=box('row wrap jvmStop',span('jvmReason',active.reason||'Paused'))
    if(active.handler?.path&&active.handler.line>0&&followsSource(active.handler.path)){
      const where=active.handler
      header.append(button('Go to catch',()=>followsSource(where.path)&&navigate(where),'soft jvmCatch','layers'))
    }
    if(active.threads?.length){
      const options=active.threads.slice(0,128).map((t,i)=>[i,t.name+' · '+t.status+' · '+t.method])
      const threads=dropdown('Suspended thread',options,active.threadIndex,async value=>{
        if(active!==paused||session!==job||active.threadIndex===Number(value))return
        threads.disabled=true
        try{await command('thread',{pause:active.pause,thread:Number(value)})}
        catch(e){threads.value=String(active.threadIndex);threads.disabled=false;fault(e)}
      })
      header.append(grow(),small(active.moreThreads?'First 128 threads':'Thread'),threads)
    }else header.append(small(active.thread||''))
    container.append(header)
    if(!followsSource(paused.frames[paused.selected]?.path))container.append(small('The source changed. Restart debugging to follow the current lines.'))
    const stack=box('jvmFrames'),locals=box('jvmLocals')
    function frame(f,index){
      for(const [i,b] of [...stack.children].entries())b.classList.toggle('selected',i===index)
      locals.replaceChildren(label('Variables · '+f.method))
      for(const v of f.locals||[]){
        const entry=row(code(v.name),small(v.type),grow(),code(v.value))
        entry.title=v.value;locals.append(entry)
        for(const child of v.fields||[])locals.append(box('row jvmMember',code(child.name),grow(),code(child.value)))
      }
      if(!f.locals?.length)locals.append(small('No local variable table for this frame.'))
    }
    paused.frames.forEach((f,i)=>{
      const b=button(f.method+' · '+f.line,async()=>{
        const active=paused
        if(f.path&&followsSource(f.path))await navigate(f)
        if(paused&&paused===active){selectFrame(i);refresh()}
      },'choice','layers')
      b.title=f.path||f.method;stack.append(b)
    })
    if(paused.frames.length)frame(paused.frames[paused.selected||0],paused.selected||0)
    evaluationView(container,locals)
    container.append(box('jvmSplit',stack,locals))
  }
  function panel(body,key){
    if(!isJvm(activePath())&&!job)return body.append(blank('Java · Kotlin · Gradle · Maven','Open an existing project or try a JVM example.',button('JVM toolchains',()=>action('jvmSetup'),'primary','box')))
    const wrap=box('jvmPanel')
    body.append(wrap)
    const heading=box('jvmBar',token(buildSystem()||(db.kotlin?'Kotlin':'Java')),small(db.files.size+' files'+(skipped?' · '+skipped+' not indexed':'')),
      grow(),button('Configure',()=>configure(),'soft','knobs'),button('Toolchains',()=>action('jvmSetup'),'soft','box'))
    wrap.append(heading,box('row jvmIndex'))
    showIndexProgress()
    if(key==='debug'&&(job?.debug||paused))debugView(wrap)
    else{
      const actions=box('row wrap')
      for(const [id,text,glyph] of [['run','Run','play'],['debug','Debug','bug'],['check','Compile','check'],['test','Test','test'],['build','Build','box']]){
        const b=button(text,()=>action(id),id==='run'?'primary':'soft',glyph)
        b.disabled=!!job;actions.append(b)
      }
      const sync=button('Sync project',()=>action('jvmSync'),'soft','layers')
      sync.disabled=!!job;actions.append(sync)
      if(supportsHost('jvm')&&root()&&(sourceFile(activePath())||live)){
        const toggle=button(live?'Stop live compiler':'Live compiler',()=>action('jvmAnalyze'),'soft','check')
        toggle.disabled=!!job&&!live
        actions.append(toggle)
        if(live&&sourceFile(activePath()))actions.append(button('Optimize imports',optimizeImports,'soft','list'))
      }
      actions.append(button('Analyze trace',()=>action('jvmTrace'),'soft','layers'))
      if(!job&&supportsHost('jvm')&&root())actions.append(button('Attach…',attach,'soft','bug'))
      if(jvmCache.info(S.space).available)actions.append(button('Index cache',cacheSettings,'soft','box'))
      if(buildSystem())actions.append(button(maven()?'Maven phases':'Gradle tasks',()=>action('jvmTasks'),'soft','list'))
      if(job)actions.append(button(job.spec.attachPort?'Detach':'Stop',()=>action('stop'),'danger','stop'))
      wrap.append(actions)
      if(live)wrap.append(row(token('Live'),small(hasAnalysis()?live.summary:live.sequence?'Checking edits…':live.summary)))
    }
    if(!supportsHost('jvm'))wrap.append(small((windows?'Windows':'Browser')+' · local source index. Choose an action for its command preview, or open this project in Impulse for Mac.'))
    if(partial())wrap.append(small(readFailed?'Source read failed. Check Problems before building.':
      buildSystem()&&root()?'Partial index · '+buildSystem()+' uses the full saved build. Compiler call resolution and project rename are unavailable.':
      'Partial index · Open a smaller source root to build or rename.'))
    for(const table of new Set([db.javac,db.k2]))if(table?.current())
      wrap.append(small(table.compiler+' · '+table.methods+' methods linked to source · '+table.variables+' variables and parameters'))
    if(model&&model.generation===S.generation){
      const {modules,jars,entries,main}=model
      const info=el('details','jvmTasks',el('summary','',modules.length+' modules · '+jars.length+' JARs · '+entries+' classpath entries'))
      info.open=last?.spec.action==='sync'
      if(main)info.append(row(label('Main'),code(main)))
      for(const m of modules){
        const links=m.links.length?' → '+m.links.join(', '):''
        info.append(box('stack',code(m.name+links),small(m.roots.join(' · ')),m.tests?.length?small('Tests · '+m.tests.join(' · ')):null))
      }
      if(jars.length)info.append(el('details','',el('summary','','Libraries'),small(jars.join(' · '))))
      wrap.append(info)
    }
    if(tasks.length){
      const title=maven()?'Maven phases':'Gradle tasks'
      const list=box('jvmTaskList'),filter=field('Filter '+title,'','Filter '+(maven()?'phases':'tasks'))
      const render=()=>{
        list.replaceChildren()
        for(const item of tasks.filter(t=>t.name.toLowerCase().includes(filter.value.toLowerCase()))){
          const b=button(item.name,()=>launch(maven()?'maven':'gradle',item.name),'choice','play')
          b.title=item.detail;b.append(grow(),small(maven()?item.detail:item.section||item.detail))
          list.append(box('row jvmTask',b,maven()?null:ib('Configure '+item.name,'knobs',()=>configure(null,item.name))))
        }
      }
      filter.oninput=render;render()
      const drawer=el('details','jvmTasks',el('summary','',tasks.length+' '+title),filter,list)
      drawer.open=last?.spec.action==='tasks'
      wrap.append(drawer)
    }
    if(last){
      const log=el('pre','jvmLog',last.text||'Starting…');log.id='jvmLog'
      wrap.append(row(span(last.code==null?'dim':last.code===0?'success':'danger',last.title+' · '+(job?'Running':('exit '+last.code))),
        last.ms&&small(elapsed(last.ms)),grow(),ib('Copy build output','copy',()=>copyText(last.text))),log)
      if(job?.ready&&!job.spec.attachPort){
        const input=field('Program input','','Send a line to stdin')
        const send=async()=>{const text=input.value;await command('input',{text:text+'\n'});input.value='';input.focus()}
        input.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();send().catch(fault)}}
        wrap.append(row(input,button('Send',send,'soft','forward')))
      }
      if(job)requestAnimationFrame(drawText)
    }else if(key==='debug')wrap.append(small('Click a line number gutter to set a breakpoint. F5 launches the selected main class.'))
    else if(supportsHost('jvm'))wrap.append(small('Indexing never runs project code. The first build asks for permission to run local tools.'))
  }
  function inspector(body,key){
    const file=db.files.get(activePath())
    if(!file)return
    const details=box('stack jvmInfo',label(file.style.key),code(file.packageName||fileName(file.path)),small('Offline index · '+db.symbols.length+' declarations'))
    body.append(details)
    if(paused&&key==='trace'){
      for(const f of paused.frames)details.append(button(f.method+' · '+f.line,()=>f.path&&navigate(f),'choice','bug'))
    }
    if(key==='assistant'){
      const outline=Array.from(db.files.values(),f=>({path:f.path,imports:f.imports.map(i=>i.name),definitions:f.decls.filter(d=>!d.scopeEnd).map(d=>({signature:d.signature,line:d.line}))}))
      details.append(small('Export signatures and import paths. No build output or project settings are included.'),button('Copy index',()=>copyText(fmt(outline)),'soft','copy'))
      return
    }
    if(file.imports.length){
      details.append(label('Imports'))
      for(const item of file.imports)details.append(button(item.name,()=>navigate(item),'choice','link'))
    }
    for(const d of file.decls.filter(d=>!d.scopeEnd)){
      const b=button(d.word,()=>navigate(location(d)),'choice',symbolGlyph(d))
      details.append(b,codeBlock(file.path,d.signature))
      if(d.documentation)details.append(small(d.documentation))
      if(key==='map')for(const s of jvmIndex.usages(db,d).filter(s=>s.path!==d.path).slice(0,12))
        details.append(button(fileName(s.path)+' · '+s.line,()=>navigate(s),'choice','forward'))
    }
    details.append(button('Open JVM tools',()=>action('jvm'),'soft','box'))
  }
  return {check,changed,refreshListing,symbols,ensureSources,runGradle,complete,handles,status,annotations,action,symbol,panel,inspector,testList,unmount,syncBreakpoints,editPoint,
    quickFix,get liveStatus(){return live?{current:hasAnalysis(),summary:live.summary,sequence:live.sequence}:null},
    get indexStats(){return indexStats},
    saved(docs){if(indexedSpace===S.space)jvmCache.schedule(indexedSpace,db,docs.map(d=>d.path))},
    configure,profile:seconds=>launch('run',null,seconds),
    get running(){return !!job},get debugging(){return !!job?.debug},get indexVersion(){return version}}
})()
