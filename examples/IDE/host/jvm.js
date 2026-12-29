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
  const fileLimit=10000,unitLimit=32*1024*1024,tokenLimit=2500000,batchSize=64
  // Yield to ordinary timers too. A chain of high-priority scheduler.yield
  // continuations can starve a queued edit check through the entire scan.
  const yieldIndex=()=>new Promise(resolve=>setTimeout(resolve,0))
  function changed(doc){
    if(isJvm(doc.path))dirtySources.add(doc.path)
  }
  function refreshListing(){listingChanged=true}
  const symbols=path=>db.files.get(path)?.symbols||[]
  let inline=new Map(),previous=new Map()
  function selectFrame(index){
    const f=paused?.frames[index]
    if(!f)return
    paused.selected=index
    inline=new Map()
    if(job.generation!==S.generation||!f.path||f.line<1){S.currentLine=null;return}
    S.currentLine={path:f.path,line:f.line}
    const shown=(f.locals||[]).filter(v=>!v.name.includes('$')&&v.name!=='this').slice(0,4)
    const samples=shown.map(v=>{
      const key=f.method+':'+v.name,prior=previous.get(key)
      previous.set(key,v.value)
      return {site:{role:'value'},label:v.name+' = '+v.value,prior,changed:prior!==undefined&&prior!==v.value}
    })
    if(samples.length)inline.set(f.path,new Map([[f.line,samples]]))
  }
  const annotations=path=>paused&&job.generation===S.generation?inline.get(path):undefined
  const debugCommands=['runToCursor','stepOver','stepOut','stepInto','stepBack','stop']
  const commands=['run','check','test','configure','debug','build','rename','changeSignature','format','liveValues','types','arrows','extractVariable','inlineConstant','extractFunction','eval',...debugCommands]
  const handles=id=>['jvm','jvmSetup','jvmSync','jvmTasks','jvmTrace'].includes(id)||!!job&&(id==='stop'||job.debug&&(id==='debug'||debugCommands.includes(id)))||isJvm(activePath())&&commands.includes(id)
  const partial=()=>!!(skipped||S.space?.truncated)
  const status=()=>job?'Running…':partial()?'Partial index':verified===S.generation?'Compiled':'Indexed'
  const location=d=>({path:d.path,start:d.start,end:d.start+d.word.length,line:d.line})
  const selected=()=>db.symbols.find(d=>d.name===S.selected&&d.runnable)||db.entries[0]
  const configId=()=>S.space.id+'|jvm'
  const root=()=>S.space.kind==='native'?S.space.root:''
  const gradle=()=>db.gradle&&config.engine!=='direct'
  function refresh(){
    renderBar();renderTabs();renderSide(true);renderDock(true);renderRight();statusBar()
    for(const pane of S.panes)pane.refresh()
  }
  async function unmount(){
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
    for(const packet of snapshot.packets){
      const table=packet.language==='Kotlin'?db.k2:db.javac
      if(!table?.current())jvmIndex.bindMethods(db,packet,()=>snapshot===semantic&&snapshot.generation===S.generation)
    }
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
        ' unchanged · '+st.ms.toFixed(1)+' ms'))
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
    let lastYield=started,updated=0,reused=0,paused=indexStats?.paused||false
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
        if(old.rev===d.rev&&db.sources[p]===d.source)continue
        const file=jvmIndex.index(d)
        units+=d.source.length-db.sources[p].length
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
      const next=none(),roots=[],remaining=[]
      // Load the active source and root build first. A saved Gradle build
      // can still operate when a project is too large for the local index.
      for(const p of space.docs.keys())if(p!==path&&isJvm(p)){
        if(/^(settings|build)\.gradle(\.kts)?$/.test(p))roots.push(p)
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
        const batch=paths.slice(i,i+batchSize),missing=[]
        for(const p of batch){
          const d=space.docs.get(p)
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
            const d=space.docs.get(p)
            if(p!==path&&(work.pause||!d?.loaded||next.files.size>=fileLimit||
              next.units+d.source.length>unitLimit||next.tokens>=tokenLimit)){omitted++;continue}
            const file=jvmIndex.index(d)
            if(p!==path&&next.tokens+file.tokens.length>tokenLimit){omitted++;continue}
            jvmIndex.update(next,p,file,d.source)
            if(file===db.files.get(p))reused++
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
    indexStats={full,updated,reused,paused,files:db.files.size,ms:performance.now()-started}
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
    if(db.gradle&&!S.targets.length)S.targets=['Gradle run']
    if(!S.targets.includes(S.selected))S.selected=S.targets[0]||''
    S.pending=false;S.tests=[];S.checked=null
    if(last&&last.generation!==S.generation){nativeErrors=[];testResults=[]}
    S.problems=[...failed,...db.problems,...nativeErrors]
    measure('checks',performance.now()-started)
    refresh()
    performance.clearMarks('impulse.checked');performance.mark('impulse.checked')
    return !S.problems.length
  }
  function complete(doc,offset){return jvmIndex.complete(db,doc,offset)}
  async function ensureCurrent(){
    const space=S.space,path=activePath()
    if(S.pending||S.context?.key!==configId()||S.context?.generation!==S.generation)await checkProject()
    return space===S.space&&path===activePath()&&!S.pending&&S.context?.key===configId()&&S.context.generation===S.generation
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
    const doc=current(),point=S.active.range().start
    if(!await ensureCurrent())return
    const file=db.files.get(doc.path)
    if(doc!==current()||!file)return
    const {token:word,locations,resolved}=jvmIndex.locate(db,file,point)
    if(!locations.length)return notify('Select a declaration or a use from the indexed project.')
    const signature=id==='changeSignature',refactor=signature||id==='rename'
    if(refactor&&partial())throw Error('The project index is incomplete. Open a smaller source root before refactoring.')
    if(signature&&!supportsHost('jvm'))throw Error('Change Signature needs the Java or Kotlin compiler. Open this project in Impulse for Mac.')
    if(refactor&&locations.some(d=>['method','parameter','variable'].includes(d.kind))){
      const compiler=file.style.java?'javac':'K2',table=file.style.java?db.javac:db.k2
      const ambiguous=locations.some(d=>d.kind==='method')&&(db.names.get(word.v)||[]).filter(s=>s.kind==='method').length>1
      const mode=cr('jvm.renameMode',!!supportsHost('jvm'),!!table?.current(),!!resolved,!!resolved?.rename,ambiguous)
      if(mode==='sync'){
        const generation=S.generation
        const info=gradle()?'Gradle will build the project to resolve its dependencies.':'The compiler will resolve references in this project.'
        if(!await confirmDialog(signature?'Resolve calls before changing the signature?':'Resolve references before renaming?',info+' Impulse will check the edits in a temporary copy.','Sync and continue'))return
        if(doc!==current()||generation!==S.generation)return
        return launch('sync',null,0,async()=>{
          if(doc===current()&&generation===S.generation&&point===S.active.range().start){
            const synced=file.style.java?db.javac:db.k2
            if(!synced?.current())throw Error('The compiler could not resolve these sources. Check the JVM output.')
            return symbol(id)
          }
        })
      }
      if(mode==='unsafe')throw Error(resolved?.mixed?'Java and Kotlin share this project. Review cross-language references before editing.':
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
    if(id==='rename'){
      if(!['variable','method','parameter'].includes(target.kind)||target.runnable||target.junit)
        throw Error('Choose a local variable, parameter or non-entry method. Rename types and files together in the project tree.')
      if(!sites.length||!sites.some(s=>s.path===file.path&&s.start===word.start))throw Error('This reference is ambiguous. Rename from its declaration.')
      const generation=S.generation,space=S.space
      const message=resolved?' '+resolved.compiler+' locations · compile before preview':' indexed matches · text preview only'
      const replacement=await promptDialog('Rename '+word.v,'Preview '+sites.length+message,word.v,'Review')
      if(space!==S.space||generation!==S.generation||!replacement||replacement===word.v)return
      if(!/^[A-Za-z_]\w*$/.test(replacement)||file.style.keywords.has(replacement)||db.names.has(replacement))
        throw Error('Use a new, unambiguous identifier.')
      const title='Rename '+word.v+' to '+replacement
      const proposal=jvmIndex.renamePlan(db,target,sites,replacement)
      if(!resolved)return previewFiles(title,proposal.edits)
      return checkedPreview(title,proposal,resolved)
    }
    const source=S.space.docs.get(target.path)
    const fragment=source.source.slice(source.starts[target.line-1],Math.min(target.end,source.starts[target.line-1]+3200))
    const list=box('modalBody stack',row(token(target.kind),small(target.path+' · '+target.line)),target.documentation&&el('p','',target.documentation),
      codeBlock(target.path,id==='documentation'?target.signature:fragment),label('Indexed locations'))
    for(const s of sites.slice(0,50))list.append(button(s.path+' · '+s.line,()=>{closeDialog();return navigate(s)},'choice','link'))
    modal(target.name,list)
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
        if(p.used){remove.disabled=true;remove.title='This parameter is used in the body.'}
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
    const count=calls.length+' call'+(calls.length===1?'':'s')
    const policy=kotlin?'Calls keep their evaluation order with named arguments.':'Java reorders only simple values without side effects.'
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
    const evidence=resolved.compiler+' · compiled and confirmed '+resolved.sites.length+' locations · tests not run'
    return previewFiles(title,proposal.edits,{evidence,commit:pairs=>{
      if(!fresh())throw Error('Source changed. Check the refactor again.')
      applyBatch(pairs,title)
    }})
  }
  async function verifyRefactor(proposal,snapshot){
    if(job)throw Error('Stop the current JVM process before checking a refactor.')
    if(!snapshot||snapshot.generation!==S.generation||partial())
      throw Error('The project changed. Sync again before refactoring.')
    const {generation,paths,engine}=snapshot
    const spec={id:crypto.randomUUID(),action:'verify',baseId:snapshot.id,root:root(),paths,engine,edits:proposal.edits}
    if(!spec.root)spec.files=Object.fromEntries(paths.map(path=>[path,S.space.docs.get(path).source]))
    let finish
    const completed=new Promise(resolve=>{finish=resolve})
    job=last={id:spec.id,spec,text:'',started:performance.now(),generation,title:proposal.expectedCalls?'Check signature':'Check rename',finish}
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
      for(const [key,title] of [['java','Java'],['javac','Java compiler'],['kotlinc','Kotlin'],['gradle','Gradle']]){
        view.append(label(title),code(tools?.[key]||'Not found'))
      }
      view.append(small('Impulse discovers toolchains from your environment, system locations and ~/Library/Application Support/Impulse/Toolchains. A project Gradle wrapper takes priority when enabled.'))
    }else view.append(el('p','','Open the same project in Impulse for Mac to compile, test and debug with installed JVM tools. Browser indexing and editing work completely offline.'))
    view.append(label('Try a project'))
    for(const name of ['Java','Kotlin','Gradle'])view.append(button(name+' example',async()=>{
      closeDialog()
      if(await workspaceGuard())await mountWorkspace(Object.assign(sampleSpace(name),{id:'local:'+name+':'+crypto.randomUUID()}))
    },'choice','box'))
    modal('JVM toolchains',view)
  }
  function configure(profile=null,task=''){
    // A button event is never a saved profile.
    if(profile&&typeof profile.target!=='string')profile=null
    const prefs=profile||config
    const choices=db.entries.map(d=>[d.name,d.entry])
    if(profile?.target&&!choices.some(([key])=>key===profile.target))
      throw Error('This main class is no longer available. Save a configuration with a current entry point.')
    if(profile?.engine==='gradle'&&!db.gradle)throw Error('Open a Gradle project to use this configuration.')
    const choice=dropdown('Main class',choices,profile?.target||S.selected,()=>{})
    const engine=dropdown('Build system',db.gradle?[['gradle','Gradle'],['direct','Direct JDK / Kotlin']]:[['direct','Direct JDK / Kotlin']],
      db.gradle&&(task||prefs.engine!=='direct')?'gradle':'direct',()=>{})
    const args=field('Program arguments',JSON.stringify(prefs.args||[]),'["12.5"]')
    const defaultTask=field('Run task',task||prefs.runTask||'run',':app:run')
    const filter=field('Test filter',prefs.filter||'','com.example.ModelTest')
    const offline=field('Offline','','','checkbox');offline.checked=!!prefs.offline
    const wrapper=field('Gradle wrapper','','','checkbox');wrapper.checked=prefs.wrapper!==false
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
      return {target:choice.value,args:values,engine:engine.value,runTask,filter:testFilter,offline:offline.checked,wrapper:wrapper.checked}
    }
    const profiles=profileControls(profile,read,saved=>configure(saved))
    const group=(title,input)=>el('label','stack',title,input)
    const direct=box('jvmFormGroup',choices.length?group('Direct entry point',choice):null,group('Program arguments · JSON list',args))
    const gradleSettings=db.gradle&&box('jvmFormGroup',group('Run task',defaultTask),group('Test filter',filter),
      el('label','row',offline,'Offline'),el('label','row',wrapper,'Prefer project wrapper'))
    const problem=span('danger')
    problem.setAttribute('role','alert')
    const form=box('modalBody stack jvmForm',profiles,group('Build system',engine),direct,gradleSettings,
      small('Gradle Debug uses the run task’s main class and classpath with these arguments and the local JDK. Custom task actions and JVM flags stay with Gradle Run. Direct builds omit Gradle dependencies.'),problem)
    const update=()=>{if(gradleSettings)gradleSettings.hidden=engine.value!=='gradle'}
    engine.onchange=update;update()
    const apply=button('Apply',()=>{
      try{
        config=read()
        if(config.target)S.selected=config.target
        closeDialog();refresh()
      }catch(e){problem.textContent=errorText(e)}
    },'primary','check')
    modal('JVM run configuration',form,box('modalFoot',button('Cancel',closeDialog,'secondary'),apply))
  }
  function plan(action,target,task){
    const spec=cr('jvm.plan',action,gradle(),db.kotlin)
    const points=breakpoints().filter(p=>isJvm(p.path)&&p.enabled)
    if(spec.engine==='gradle'&&task)spec.task=task
    else if(spec.engine==='gradle'&&['run','debug'].includes(action)&&config.runTask)spec.task=config.runTask
    if(action==='sync')spec.label=spec.engine==='gradle'?'Sync Gradle project':'Index JVM sources'
    if(action==='debug'&&spec.engine==='gradle')spec.label='Debug · '+spec.task
    const tests=db.tests.filter(d=>d.entry).map(d=>d.entry)
    return {...spec,action,root:root(),entry:target?.entry||'',args:config.args||[],points,tests,wrapper:config.wrapper!==false,
      offline:!!config.offline,filter:action==='test'?config.filter||'':'',paths:[...db.files.keys()]}
  }
  const quote=value=>/^[\w.$/:-]+$/.test(value)&&!value.includes('$')?value:"'"+value.replaceAll("'","'\\''")+"'"
  function instructions(spec){
    if(spec.engine==='gradle')return [spec.wrapper?'# Use ./gradlew when available':'# Use the installed Gradle distribution',
      ['gradle',spec.offline?'--offline':'',quote(spec.task),spec.action==='debug'?'--debug-jvm':'',spec.filter?'--tests '+quote(spec.filter):''].filter(Boolean).join(' ')].join('\n')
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
        if(session.generation!==S.generation)return notify('Restart debugging before running to a changed line.')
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
    if(id==='rename'||id==='changeSignature')return symbol(id)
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
  async function runGradle(action,task){
    if(!['run','debug'].includes(action)||!/^:?(?:[\w.-]+:)*bootRun$/.test(task))
      throw Error('Choose a Gradle bootRun task to run or debug.')
    if(!isJvm(activePath()))throw Error('Open a JVM source or build file first.')
    if(!await ensureCurrent())return
    if(!gradle())throw Error('Select Gradle in the JVM run configuration to start Spring Boot.')
    return launch(action,task)
  }
  async function launch(action,task,profileSeconds=0,afterSync=null){
    if(job)throw Error('Stop the current JVM process before starting another.')
    if(!isJvm(activePath()))return setup()
    if(!await ensureCurrent())return
    if(job)throw Error('Stop the current JVM process before starting another.')
    if(action==='tasks'&&!db.gradle)throw Error('Open a project with build.gradle or build.gradle.kts.')
    const target=selected(),spec=plan(action,target,task)
    if(profileSeconds){
      if(action!=='run'||!supportsHost('jvm'))throw Error('JVM profiling requires Impulse for Mac.')
      spec.profileSeconds=profileSeconds
    }
    if(partial()){
      if(readFailed)throw Error('A source could not be read. Check Problems and refresh the project before building.')
      if(!cr('jvm.canBuildPartial',spec.engine,!!spec.root,readFailed))
        throw Error('Open a smaller source root or use Gradle in a saved project. Direct compilation needs a complete index.')
      spec.partialIndex=true
      // Gradle reads its own source sets. Only send the build paths in a
      // partial project, never a misleading subset of Java source files.
      spec.paths=spec.paths.filter(p=>/(^|\/)(settings|build)\.gradle(\.kts)?$/.test(p))
    }
    if(spec.engine!=='gradle'){
      if(['run','debug'].includes(action)&&!spec.entry)throw Error('Define a Java or Kotlin main function to start the program.')
      if(action==='test'&&!spec.tests.length)throw Error('Add a test main in a test folder or use a Gradle test task for JUnit.')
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
    if(action==='sync'){model=null;semantic=null;delete db.javac;delete db.k2}
    spec.id=crypto.randomUUID()
    job=last={id:spec.id,spec,debug:action==='debug',text:'',afterSync,started:performance.now(),generation,title:spec.engine==='gradle'&&!['debug','sync'].includes(action)?'Gradle · '+spec.task:spec.label}
    previous.clear();inline.clear();paused=null;nativeErrors=[];S.currentLine=null;S.problems=[...db.problems];verified=-1
    if(action==='test')testResults=[]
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
    if(db.files.has(path))return path
    const paths=[...db.files.keys()].filter(p=>path.endsWith('/'+p)||p.endsWith('/'+path))
    if(paths.length===1)return paths[0]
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
    const list=[]
    const lines=text.replace(/\u001b\[[0-9;]*m/g,'').split(/\r?\n/)
    for(let k=0;k<lines.length;k++){
      const line=lines[k]
      const m=/^(?:[ew]:\s*)?(?:file:\/\/)?(.+?\.(?:java|kt|kts|gradle)):(\d+)(?::(\d+))?:?\s*(?:(error|warning):\s*)?(.+)$/i.exec(line)
      if(!m||m[4]==='warning'||/^w: /.test(line))continue
      let raw=m[1]
      try{raw=decodeURIComponent(raw)}catch{}
      const path=sourcePath(raw)
      if(!path)continue
      const doc=S.space.docs.get(path),n=Number(m[2])
      const column=Number(m[3])||Math.max(1,(lines[k+2]?.indexOf('^')??-1)+1)
      const start=doc.range(n,column),word=getWord(doc.source,start)
      const hint=lines[k+3]?.trim()
      list.push({path,line:n,start,end:Math.max(start+1,word.end),code:path.endsWith('.java')?'JAVAC':'KOTLIN',message:m[5],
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
    if(e.event==='cursorRejected'){
      job.cursorPending=false;notify(e.message);return
    }
    if(e.event==='cursorRunning'){
      job.cursorPending=false;paused=null;S.currentLine=null;refresh();return
    }
    if(e.event==='paused'){
      job.cursorPending=false;paused=e
      for(const frame of e.frames)frame.path=sourcePath(frame.path)
      selectFrame(Math.max(0,e.frames.findIndex(f=>f.path&&f.line>0)))
      if(S.currentLine){
        navigate(S.currentLine).then(()=>{if(paused===e)showPanel('bottom','debug',true)}).catch(fault)
      }
      refresh();return
    }
    if(e.event==='profile'&&job.spec.profileSeconds){job.profile=e.report;return}
    if(e.event==='symbols'){(job.packets??=[]).push(e);return}
    if(e.event==='model'){job.model=e;return}
    if(e.event==='test'){testResults.push(e);return}
    if(e.event==='end'){
      const done=job
      job=null;paused=null;S.currentLine=null;done.code=e.code;done.ms=performance.now()-done.started
      if(e.message)done.text+='\n'+e.message+'\n'
      if(done.spec.action==='verify'){
        // These diagnostics refer to an unpublished copy, never to live text.
        done.finish(done)
        pushOutput(done.title+' · exit '+e.code,done.text.trim()||'Process exited.',e.code===0?'jvm':'bad',done.ms)
        refresh();drawText();return
      }
      if(done.generation===S.generation){
        nativeErrors=diagnostics(done.text)
        if(isJvm(activePath()))S.problems=[...db.problems,...nativeErrors]
        if(done.packets&&e.code===0){
          semantic={packets:done.packets,generation:done.generation,id:done.id,engine:done.spec.engine,paths:done.spec.paths}
          connectMethods()
        }
        if(done.model)model={...done.model,generation:done.generation}
        if(e.code===0&&!['tasks','sync'].includes(done.spec.action))verified=S.generation
        if(done.spec.action==='tasks'&&e.code===0)tasks=discover(done.text)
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
    if(!db.tests.length&&!testResults.length)list.append(small(db.gradle?'Run the Gradle test task for results.':'Add a test entry point under test/.'))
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
  function debugView(container){
    const toolbar=row(button('Resume',()=>action('debug'),'soft','play'),...['stepOver','stepInto','stepOut','runToCursor','stop'].map(id=>buttonCmd(id)))
    for(const b of toolbar.querySelectorAll('button'))if(b.dataset.command!=='stop')b.disabled=!paused
    container.append(toolbar)
    if(!paused)return
    toolbar.append(token(paused.reason||'Paused'),small(paused.thread||''))
    if(job.generation!==S.generation)container.append(small('The source changed. Restart debugging to follow the current lines.'))
    const addWatch=async()=>{
      const value=await promptDialog('Watch a variable','Local variable, field or array element','','Add watch','this.restitution')
      if(!value)return
      if(!/^[\w$]+(?:\.[\w$]+|\[\d+\])?$/.test(value))throw Error('Watch a name such as speed, this.restitution or args[0].')
      watched.add(value)
      renderDock()
    }
    toolbar.append(button('Watch',addWatch,'soft','eye'))
    const stack=box('jvmFrames'),locals=box('jvmLocals')
    function frame(f,index){
      for(const [i,b] of [...stack.children].entries())b.classList.toggle('selected',i===index)
      locals.replaceChildren(label('Variables · '+f.method))
      for(const key of watched){
        const [base,member]=key.replace('[','.[').split('.')
        const v=f.locals.find(x=>x.name===base)
        const entry=member?v?.fields?.find(x=>x.name===member):v
        locals.append(row(token('Watch'),code(key),grow(),code(entry?.value??'Unavailable'),ib('Remove '+key,'x',()=>{watched.delete(key);renderDock()})))
      }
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
        if(f.path&&job.generation===S.generation)await navigate(f)
        if(paused&&paused===active){selectFrame(i);refresh()}
      },'choice','layers')
      b.title=f.path||f.method;stack.append(b)
    })
    if(paused.frames.length)frame(paused.frames[paused.selected||0],paused.selected||0)
    container.append(box('jvmSplit',stack,locals))
  }
  function panel(body,key){
    if(!isJvm(activePath())&&!job)return body.append(blank('Java · Kotlin · Gradle','Open an existing project or try a JVM example.',button('JVM toolchains',()=>action('jvmSetup'),'primary','box')))
    const wrap=box('jvmPanel')
    body.append(wrap)
    const heading=box('jvmBar',token(db.gradle?'Gradle':db.kotlin?'Kotlin':'Java'),small(db.files.size+' files'+(skipped?' · '+skipped+' not indexed':'')),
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
      actions.append(button('Analyze trace',()=>action('jvmTrace'),'soft','layers'))
      if(db.gradle)actions.append(button('Gradle tasks',()=>action('jvmTasks'),'soft','list'))
      if(job)actions.append(button('Stop',()=>action('stop'),'danger','stop'))
      wrap.append(actions)
    }
    if(!supportsHost('jvm'))wrap.append(small((windows?'Windows':'Browser')+' · local source index. Choose an action for its command preview, or open this project in Impulse for Mac.'))
    if(partial())wrap.append(small(readFailed?'Source read failed. Check Problems before building.':
      gradle()&&root()?'Partial index · Gradle uses the full saved build. Compiler call resolution and project rename are unavailable.':
      'Partial index · Open a smaller source root to build or rename.'))
    for(const table of [db.javac,db.k2])if(table?.current())
      wrap.append(small(table.compiler+' · '+table.methods+' methods linked to source · '+table.variables+' variables and parameters'))
    if(model&&model.generation===S.generation){
      const {modules,jars,entries,main}=model
      const info=el('details','jvmTasks',el('summary','',modules.length+' modules · '+jars.length+' JARs · '+entries+' classpath entries'))
      info.open=last?.spec.action==='sync'
      if(main)info.append(row(label('Main'),code(main)))
      for(const m of modules){
        const links=m.links.length?' → '+m.links.join(', '):''
        info.append(box('stack',code(m.name+links),small(m.roots.join(' · '))))
      }
      if(jars.length)info.append(el('details','',el('summary','','Libraries'),small(jars.join(' · '))))
      wrap.append(info)
    }
    if(tasks.length){
      const list=box('jvmTaskList'),filter=field('Filter Gradle tasks','','Filter tasks')
      const render=()=>{
        list.replaceChildren()
        for(const item of tasks.filter(t=>t.name.toLowerCase().includes(filter.value.toLowerCase()))){
          const b=button(item.name,()=>launch('gradle',item.name),'choice','play')
          b.title=item.detail;b.append(grow(),small(item.section||item.detail));list.append(box('row jvmTask',b,ib('Configure '+item.name,'knobs',()=>configure(null,item.name))))
        }
      }
      filter.oninput=render;render()
      const drawer=el('details','jvmTasks',el('summary','',tasks.length+' Gradle tasks'),filter,list)
      drawer.open=last?.spec.action==='tasks'
      wrap.append(drawer)
    }
    if(last){
      const log=el('pre','jvmLog',last.text||'Starting…');log.id='jvmLog'
      wrap.append(row(span(last.code==null?'dim':last.code===0?'success':'danger',last.title+' · '+(job?'Running':('exit '+last.code))),
        last.ms&&small(elapsed(last.ms)),grow(),ib('Copy build output','copy',()=>copyText(last.text))),log)
      if(job?.ready){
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
  return {check,changed,refreshListing,symbols,runGradle,complete,handles,status,annotations,action,symbol,panel,inspector,testList,unmount,syncBreakpoints,
    get indexStats(){return indexStats},
    configure,profile:seconds=>launch('run',null,seconds),
    get running(){return !!job},get debugging(){return !!job?.debug},get indexVersion(){return version}}
})()
