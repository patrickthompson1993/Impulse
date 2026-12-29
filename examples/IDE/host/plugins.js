// Local plugin manager. The only executable inputs are *.cradle source bytes
// compiled in a fresh worker. Projects never install or enable their own code.
const plugins=(()=>{
  const key='plugins.v1', {limit,validID,textField}=pluginSDK
  const installed=new Map(), actions=new Map(), waiting=[]
  let loading=Promise.resolve(), storageStamp='', running=0, revision=0, scan=0, timer
  // Keep extension warnings separate from the compiler's result. The latter
  // can arrive after an explicit inspection of the exact same revision.
  let attached=null
  const gate=(condition,message)=>{if(!condition)throw Error(message)}
  const langOf=doc=>pluginLanguages.get(doc.path)?.name||cr('projects.kind',doc.path)
  const titleOf=item=>item.manifest?.name||item.id
  const healthy=item=>item.enabled&&!item.error
  const applicable=(item,language)=>healthy(item)&&cr('plugins.matches',item.manifest.language,language)
  function workerTask(source,op,args=[],signal=null){
    gate(typeof source==='string'&&enc.encode(source).length<=limit,'Use one Cradle plugin file up to 64 KiB.')
    gate(waiting.length<20,'The plugin runner is busy. Try again shortly.')
    return new Promise((resolve,reject)=>{
      const aborted=()=>new DOMException('Cancelled','AbortError')
      if(signal?.aborted)return reject(aborted())
      let cancel=()=>{
        const i=waiting.indexOf(launch)
        if(i>=0)waiting.splice(i,1)
        reject(aborted())
      }
      const stop=()=>cancel()
      signal?.addEventListener('abort',stop,{once:true})
      const launch=()=>{
        running++
        let worker,done=false,timeout
        function finish(fn,value){
          if(done)return
          done=true;signal?.removeEventListener('abort',stop);clearTimeout(timeout);worker?.terminate()
          running--;fn(value);waiting.shift()?.()
        }
        cancel=()=>finish(reject,aborted())
        try{
          const url=URL.createObjectURL(new Blob([EMBED.pluginWorker],{type:'text/javascript'}))
          try{worker=new Worker(url,{name:'Impulse plugin · '+op})}finally{URL.revokeObjectURL(url)}
          timeout=setTimeout(()=>finish(reject,Error('Plugin timed out. Shorten the calculation or its input.')),3500)
          worker.onerror=e=>{e.preventDefault();finish(reject,Error('The plugin runner stopped.'))}
          worker.onmessage=({data})=>data.error?finish(reject,Error(data.error)):finish(resolve,data.result)
          worker.postMessage({module:wasmEngine,source,op,args})
        }catch(error){finish(reject,error)}
      }
      if(running<2)launch();else waiting.push(launch)
    })
  }
  async function validate(source,signal=null){
    const info=await workerTask(source,'check',[],signal)
    return pluginSDK.checked(source,info,cr,compileTemplate)
  }
  function checkedHelp(op,result,input){
    if(op==='hover'){
      if(!result.trim())return []
      textField(result,'the hover text',1600)
      return [result]
    }
    const labels=new Set()
    return result.map(t=>{
      gate(/^[A-Za-z_]\w{0,40}$/.test(t.label)&&!labels.has(t.label)&&t.label.startsWith(input),
        'Completion labels must be unique identifiers starting with the requested prefix.')
      labels.add(t.label)
      textField(t.detail,'the completion detail',140)
      gate(t.body.trim()&&!t.body.includes('$SELECTION')&&!/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(t.body),
        'Use printable text, newlines, tabs and editable fields in a completion.')
      compileTemplate(t.body)
      return t
    })
  }
  // No file name, entire buffer or selection is passed to a language helper.
  // Completing and hovering are independent of background file inspections.
  function assist(doc,op,args,signal){
    if(!installed.size||!S.space||!['complete','hover'].includes(op)||args[0].length>96)return null
    const space=S.space,version=revision,language=langOf(doc)
    const targets=[...installed.values()].filter(p=>p.assistSpace===space&&p[op+'s']&&applicable(p,language))
    if(!targets.length)return null
    const input=op==='hover'?[args[0],language]:[args[0],args[1].slice(-512),args[2].slice(0,128),language]
    return Promise.all(targets.map(async item=>{
      const active=()=>!signal.aborted&&revision===version&&space===S.space&&item.assistSpace===space
      try{
        const result=await workerTask(item.source,op,input,signal)
        if(!active())return []
        const provider=titleOf(item)
        return checkedHelp(op,result,args[0]).map(value=>op==='hover'?{provider,value}:{...value,plugin:item.id,provider})
      }catch(error){
        if(active()){
          item.assistSpace=null
          notify(titleOf(item)+' · '+errorText(error)+' Language help paused.','bad')
        }
        return []
      }
    })).then(groups=>groups.flat())
  }
  function publish(next=pluginLanguages.plan(installed.values())){
    const languageChanged=pluginLanguages.install(next)
    revision++;actions.clear();templateLists.clear()
    commandList=commandList.filter(a=>!a.id.startsWith('plugin.'))
    for(const item of installed.values()){
      if(!healthy(item))continue
      const commands=cr('plugins.commands',item.manifest)
      for(const [i,c] of commands.entries()){
        actions.set(c.id,{item,command:item.manifest.actions[i]})
        commandList.push(c)
      }
    }
    for(const [id,v] of windows)if(actions.get(id)?.item!==v.item)windows.delete(id)
    if(!windows.has(selected))selected=Array.from(windows.keys()).pop()||''
    if(S.layout?.bottom==='pluginView')renderDock(true)
    clearAssist();invalidate()
    if(current()){
      if(languageChanged&&S.layout.side==='outline')renderSide(true)
      for(const pane of S.panes)pane.refresh()
    }
    if(current())schedule()
  }
  function catalog(lang,existing){
    if(!lang)return []
    const out=[]
    for(const item of installed.values()){
      if(!healthy(item)||!item.snippets.length||!applicable(item,lang))continue
      for(const snippet of item.snippets)if(!existing.has(snippet.label)){
        existing.add(snippet.label)
        out.push({...snippet,detail:snippet.detail+' · '+titleOf(item),plugin:item.id})
      }
    }
    return out
  }
  function clearFindings(){
    attached=null
    if(!S.problems.some(p=>p.plugin))return
    S.problems=S.problems.filter(p=>!p.plugin)
    if(S.space)refresh()
  }
  function refresh(){
    for(const p of S.panes)p.refresh()
    renderDock(true);renderSide(true);statusBar()
  }
  function invalidate(){
    ++scan;clearTimeout(timer);clearFindings()
  }
  function save(id,item){
    const next=new Map(installed)
    if(item)next.set(id,item);else next.delete(id)
    commit(next)
  }
  function commit(next){
    gate(storageStamp===JSON.stringify(storage.get(key,[])),'Your plugins changed in another window. Reopen the manager.')
    gate(next.size<=pluginSDK.max,'Remove a plugin before installing another. This build holds 16 local plugins.')
    const languages=pluginLanguages.plan(next.values())
    const data=[...next.values()].map(({id,source,enabled,previous})=>({id,source,enabled,previous}))
    gate(storage.set(key,data),'Could not save plugins. Check local storage space or permissions.')
    storageStamp=JSON.stringify(data)
    installed.clear()
    for(const [id,item] of next)installed.set(id,item)
    publish(languages)
  }
  async function restore(){
    const saved=storage.get(key,[])
    storageStamp=JSON.stringify(saved)
    installed.clear()
    if(Array.isArray(saved))for(const data of saved.slice(0,16)){
      if(!validID.test(data?.id)||typeof data?.source!=='string'||installed.has(data.id))continue
      const {id,source,enabled}=data,previous=typeof data.previous==='string'?data.previous:undefined
      if(!enabled){installed.set(id,{id,source,previous,enabled:false});continue}
      try{
        const checked=await validate(source)
        gate(checked.id===id,'The plugin identity has changed.')
        if(checked.syntax)pluginLanguages.plan([...installed.values(),checked])
        installed.set(id,{...checked,previous})
      }catch(error){installed.set(id,{id,source,previous,enabled:false,error:errorText(error)})}
    }
    publish()
  }
  function start(){
    loading=restore()
    window.addEventListener('storage',e=>{
      if(e.key&&e.key!=='cradle.ide.'+key)return
      installed.clear();publish()
      loading=loading.then(restore).catch(fault)
    })
    return loading
  }
  function ensure(item,doc,space,rev,version){
    gate(current()===doc&&S.space===space&&space.docs.get(doc.path)===doc&&doc.rev===rev&&
      revision===version&&installed.get(item.id)===item&&healthy(item),'Context changed. Run the plugin again.')
  }
  // A view is an immutable result for one named action. Rendering, switching tabs
  // and following links never give a plugin access to another editor buffer.
  const windows=new Map()
  let selected='',request=0
  function panelRows(result,doc){
    for(const {label,value,line,progress} of result){
      textField(label,'the row label',84)
      gate(typeof value==='string'&&!/[\r\n\0]/.test(value),'Each row value must be one line of text.')
      gate(Number.isInteger(line)&&Number.isFinite(progress)&&cr('plugins.acceptsRow',line,doc.starts.length,progress),
        'Use an existing line number or 0, and progress between 0 and 1 or -1.')
    }
    return result
  }
  function plain(rows){
    return rows.map(r=>[r.line?'Line '+r.line:'',r.label,r.value,r.progress<0?'':Math.round(100*r.progress)+'%'].filter(Boolean).join(' · ')).join('\n')
  }
  function discard(){
    request++;windows.clear();selected=''
  }
  function available(win){
    return S.space?.docs.get(win.path)===win.doc&&win.rev===win.doc.rev&&installed.get(win.item.id)===win.item&&healthy(win.item)
  }
  function inline(doc){
    const win=windows.get(selected)
    return win?.view&&win.doc===doc&&available(win)?win.badges:null
  }
  function attachView(win,view){
    win.view=view
    win.badges=new Map()
    for(const w of view?.widgets||[])if(w.kind==='inline'){
      if(!win.badges.has(w.line))win.badges.set(w.line,[])
      win.badges.get(w.line).push(w)
    }
  }
  function repaint(){for(const pane of S.panes)pane.refresh()}
  async function visual(item,command,doc,language,event='',value='',state='',signal=null){
    const args=[command.id,doc.source,language,event,value,state]
    const result=await workerTask(item.source,'view',args,signal)
    return pluginSDK.view(result,doc.starts.length,cr)
  }
  async function openWindow(item,command,doc,space,rev,version,language){
    const turn=++request
    const id='plugin.'+item.id+'.'+command.id
    const view=command.kind==='view'?await visual(item,command,doc,language):null
    const result=view?null:await workerTask(item.source,'panel',[command.id,doc.source,language])
    if(turn!==request)return
    ensure(item,doc,space,rev,version)
    gate(!dialog.open,'Finish the open dialog first.')
    const rows=view?[]:panelRows(result,doc)
    windows.delete(id)
    if(windows.size>=8)windows.delete(windows.keys().next().value)
    const windowData={item,command,doc,path:doc.path,rev,rows,filter:'',top:0,language}
    attachView(windowData,view)
    windows.set(id,windowData)
    selected=id;repaint()
    showPanel('bottom','pluginView',true)
  }
  function panel(body){
    const win=windows.get(selected)
    if(!win){
      body.append(box('plEmpty','No open plugin windows.',button('Manage plugins',()=>manage(),'soft','plugin')))
      return
    }
    const prior=body.querySelector('.plWindow')
    const stale=!available(win)
    if(prior?.snapshot===win&&prior.dataset.stale===String(stale))return
    const choose=el('select','plSwitch')
    choose.setAttribute('aria-label','Plugin windows')
    for(const [id,v] of windows)choose.add(new Option(v.command.title+' · '+titleOf(v.item),id,false,id===selected))
    choose.onchange=()=>{selected=choose.value;repaint();panel(body)}
    const needle=el('input','plFind')
    needle.type='search';needle.placeholder='Filter rows';needle.value=win.filter
    needle.setAttribute('aria-label','Filter plugin rows')
    const file=span('plFile',fileName(win.path));file.title=win.path
    const list=box(win.view?'plRows pvCanvas':'plRows')
    const count=small('')
    let rows=[]
    const currentWindow=()=>windows.get(selected)===win&&available(win)&&list.isConnected
    const jump=line=>{
      gate(currentWindow(),'The file changed. Run this view again.')
      return navigate({path:win.path,start:win.doc.starts[line-1],end:win.doc.end(line-1)})
    }
    const event=async(id,value)=>{
      gate(currentWindow(),'The file changed. Run this view again.')
      if(list.getAttribute('aria-busy')==='true')return
      const before=win.view
      list.setAttribute('aria-busy','true')
      try{
        const next=await visual(win.item,win.command,win.doc,win.language,id,value,before.state)
        if(!currentWindow()||win.view!==before)return
        attachView(win,next);draw();repaint()
      }catch(error){
        if(currentWindow()){draw();fault(error)}
      }finally{list.removeAttribute('aria-busy')}
    }
    const draw=()=>{
      if(win.view){
        pluginViews.draw(list,win.view,{jump,event,disabled:stale})
        list.scrollTop=win.top
        return
      }
      const q=win.filter.trim().toLowerCase()
      rows=q?win.rows.filter(r=>(r.label+' '+r.value).toLowerCase().includes(q)):win.rows
      count.textContent=String(rows.length)
      list.replaceChildren(...rows.map(r=>{
        const b=r.line?button('',()=>{
          gate(available(win),'The file changed. Refresh the plugin window first.')
          return navigate({path:win.path,start:win.doc.starts[r.line-1],end:win.doc.end(r.line-1)})
        },'plJump'):box('plStatic')
        if(r.line)b.disabled=stale
        const value=span('plValue',r.value);value.title=r.value
        b.append(span('plKey',r.label),value)
        if(r.progress>=0){
          const bar=el('progress');bar.max=1;bar.value=r.progress
          bar.setAttribute('aria-label',r.label);bar.title=Math.round(r.progress*100)+'%'
          b.append(bar)
        }
        if(r.line)b.append(small('L'+r.line))
        return b
      }))
      if(!rows.length)list.append(box('plEmpty',q?'No rows match this filter.':'The plugin returned no rows.'))
      list.scrollTop=win.top
    }
    list.onscroll=()=>{win.top=list.scrollTop}
    needle.oninput=()=>{win.filter=needle.value;win.top=0;draw()}
    const run=button('Run on active file',()=>execute(win),'soft','play')
    run.title='Read the active editor file and replace this snapshot'
    const head=box('plBar',choose,file,stale&&span('plOld','Out of date'),grow(),!win.view&&needle,!win.view&&count,
      win.view?ib('Copy view as JSON','copy',()=>copyText(JSON.stringify(win.view,null,2))):
        ib('Copy filtered rows','copy',()=>copyText(plain(rows))),run,
      ib('Close plugin window','x',()=>{
        windows.delete(selected)
        selected=Array.from(windows.keys()).pop()||''
        repaint()
        if(selected)panel(body);else showPanel('bottom','')
      }))
    const widget=box('plWindow',head,list)
    widget.snapshot=win;widget.dataset.stale=String(stale)
    body.replaceChildren(widget);draw()
  }
  async function execute({item,command}){
    const doc=current(),pane=S.active,space=S.space,version=revision
    gate(doc,'Open an editor first.')
    const language=langOf(doc),rev=doc.rev
    gate(applicable(item,language),titleOf(item)+' targets '+item.manifest.language+'. Open a matching file.')
    const full=['format','panel','view'].includes(command.kind)
    if(full)gate(enc.encode(doc.source).length<=limit,'Open a file up to 64 KiB for this command.')
    if(command.kind==='panel'||command.kind==='view')return openWindow(item,command,doc,space,rev,version,language)
    const range=pane.range(),row=doc.row(range.start),selected=doc.source.slice(range.start,range.end)
    const from=full?0:command.kind==='insert'||selected?range.start:doc.starts[row]
    const to=full?doc.source.length:command.kind==='insert'?from:selected?range.end:doc.end(row)
    const input=command.kind==='insert'?'':doc.source.slice(from,to)
    gate(enc.encode(input).length<=limit,'Select up to 64 KiB of text for a plugin command.')
    const scoped=cr('plugins.context',command.kind,selected?input:'',selected?'':input)
    const answer=await workerTask(item.source,'run',[command.id,scoped,language])
    ensure(item,doc,space,rev,version)
    gate(!dialog.open&&pane===S.active&&pane.range().start===range.start&&pane.range().end===range.end,'Selection changed. Run the plugin again.')
    gate(typeof answer==='string'&&!answer.includes('\0'),'The action must return plain text.')
    if(command.kind==='report'){
      const message=el('pre','plResult',answer)
      modal(command.title,box('modalBody plReport',small(titleOf(item)+' · '+fileName(doc.path)),message),
        box('modalFoot',button('Copy report',()=>copyText(answer),'soft','copy'),button('Done',closeDialog,'primary')),'plReportDialog')
    }else{
      const after=doc.source.slice(0,from)+answer.replace(/\r\n?/g,'\n')+doc.source.slice(to)
      gate(enc.encode(after).length<=4*1024*1024,'This edit would exceed the document size limit.')
      await previewFiles(command.title+' · '+titleOf(item),{[doc.path]:after})
    }
  }
  function toProblems(item,doc,findings){
    return findings.map(({line,message,before,after})=>{
      textField(message,'a finding',240)
      gate(Number.isInteger(line)&&line>0&&line<=doc.starts.length&&before.length<=8192&&
        !/[\r\n\0]/.test(after)&&after.length<=8192&&cr('plugins.canApply',line,doc.starts.length,before,doc.line(line-1)),
        'Finding must match one existing line exactly. Line '+line+' was rejected.')
      const start=doc.starts[line-1]
      return {plugin:item.id,path:doc.path,line,start,end:start+before.length,
        before,after,fixable:before!==after,code:titleOf(item),message,hint:before===after?'Inspection':'Review a one-line change'}
    })
  }
  function schedule(){
    clearTimeout(timer)
    if(attached){
      if(!validFindings())clearFindings()
      else if(attached.issues.length&&!S.problems.includes(attached.issues[0])){
        S.problems=[...S.problems.filter(p=>!p.plugin),...attached.issues]
        refresh()
      }
    }
    if(![...installed.values()].some(p=>p.auto===S.space&&healthy(p)))return
    const generation=++scan
    timer=setTimeout(()=>{
      if(generation===scan&&current()&&!S.pending)inspect(true).catch(fault)
    },400)
  }
  async function inspect(automatic=false){
    const space=S.space,doc=current(),version=revision,pass=++scan
    clearTimeout(timer)
    if(!doc){if(!automatic)notify('Open a file to inspect.');return}
    const rev=doc.rev,language=langOf(doc)
    const targets=[...installed.values()].filter(p=>p.checks&&applicable(p,language)&&(!automatic||p.auto===space))
    if(!targets.length){if(!automatic)notify('Enable an inspection for '+language+' in Manage Cradle plugins.');return}
    if(enc.encode(doc.source).length>limit){if(!automatic)notify('Plugin inspections support files up to 64 KiB.');return}
    const currentScan=()=>pass===scan&&version===revision&&doc===current()&&space===S.space&&doc.rev===rev
    const issues=[],errors=[]
    for(const item of targets){
      if(!currentScan())return
      try{
        const data=await workerTask(item.source,'inspect',[doc.source,language])
        if(!currentScan())return
        issues.push(...toProblems(item,doc,data))
      }catch(error){
        if(!currentScan())return
        errors.push(titleOf(item)+' · '+errorText(error))
        if(automatic)item.auto=null
      }
    }
    if(!currentScan())return
    issues.sort((a,b)=>a.start-b.start)
    attached={issues,doc,rev,space,version}
    S.problems=[...S.problems.filter(p=>!p.plugin),...issues]
    refresh()
    if(errors.length)notify(errors[0]+(automatic?' Live inspection paused.':''),'bad')
    if(!automatic){
      if(issues.length)showPanel('bottom','problems',true)
      else if(!errors.length)notify('No plugin findings · '+fileName(doc.path),'ok')
    }
  }
  function validFindings(){
    return attached&&attached.version===revision&&attached.space===S.space&&attached.doc===current()&&
      S.space.docs.get(attached.doc.path)===attached.doc&&attached.rev===attached.doc.rev
  }
  async function fix(issue){
    if(!issue.fixable)return navigate(issue)
    const doc=current(),{start,end,before,after}=issue
    gate(validFindings()&&S.problems.includes(issue)&&attached.issues.includes(issue)&&
      doc.source.slice(start,end)===before,
      'The finding is stale. Inspect the file again.')
    await previewFiles(issue.message+' · '+issue.code,{[issue.path]:doc.source.slice(0,start)+after+doc.source.slice(end)})
  }
  async function create(source=EMBED.plugins['CleanLines.cradle'],file='CleanLines.cradle'){
    closeDialog()
    if(!await workspaceGuard())return
    const name='Plugin · '+file.replace(/\.cradle$/,'')
    const space=sampleSpace(name,{[file]:source})
    space.id='local:plugin:'+crypto.randomUUID()
    await storeLocal(space,[],false)
    await mountWorkspace(space)
    notify('Use Tools → Test plugin from editor to check this copy.','ok')
  }
  function fromEditor(){
    gate(isSource(activePath()),'Open the plugin’s .cradle file first.')
    const doc=current(),rev=doc.rev
    return review(doc.source,()=>current()===doc&&doc.rev===rev)
  }
  function pick(){
    const input=el('input')
    input.type='file';input.accept='.cradle,.json'
    input.onchange=async()=>{
      const file=input.files?.[0]
      if(!file)return
      try{
        const pack=/\.json$/i.test(file.name)
        gate(pack?file.size<=pluginSDK.packLimit:/\.cradle$/i.test(file.name)&&file.size<=limit,
          'Choose a .cradle file up to 64 KiB or a plugin pack up to 3 MiB.')
        const text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer())
        if(pack)await packDialog(text);else await review(text)
      }catch(error){reject(error)}
    }
    input.click()
  }
  function reject(error){
    modal('Plugin check failed',box('modalBody',box('plCallout',icon('error'),span('',errorText(error))),
      small('Nothing was installed or changed. Run Tests in the plugin project to inspect the failure.')),
      box('modalFoot',button('Manage plugins',manage,'soft'),button('Back to editor',closeDialog,'primary')))
  }
  function permissionRows(item){
    const list=box('plAccess')
    const add=(symbol,line)=>list.append(row(icon(symbol),span('',line)))
    if(item.access.selection)add('eye','Reads selected text or one line when you run a command')
    if(item.access.file)add('eye','Reads the entire active file up to 64 KiB when you run the formatter or tool window')
    if(item.views)add('layers','Interactive views receive the same file, their own state and the control you use. Line links stay inside this file.')
    if(item.access.changes)add('diff','Proposes edits in a diff for you to review')
    if(item.checks)add('bulb','Inspects the current file or an explicit set of files on request. Live checks are opt-in for this session.')
    if(item.completes)add('list','With session permission, reads the typed prefix, up to 512 characters before it on this line and the expected type')
    if(item.hovers)add('eye','With session permission, reads the word under your pointer')
    if(item.syntax)add('code','Colors '+item.extensions.map(e=>'.'+e).join(', ')+' files and adds completions and file structure. The syntax table receives no source text.')
    if(item.snippets.length)add('list','Adds static completions with editable fields')
    add('check','Runs locally without network, shell or filesystem access')
    return list
  }
  function badge(text,cls=''){return span('plBadge '+cls,text)}
  function header(item){
    return box('plHero',box('plMark',icon('plugin')),box('plName',row(el('h2','',titleOf(item)),
      badge('v'+item.manifest.version),badge(item.manifest.language==='*'?'All files':item.manifest.language)),
      span('muted',item.manifest.description)))
  }
  function extensions(item){
    const table=box('plTable')
    for(const action of item.manifest.actions)table.append(row(icon('play'),span('',action.title),grow(),code(action.kind)))
    if(item.checks)table.append(row(icon('bulb'),'Inspect current file',grow(),code('inspect')))
    if(item.completes)table.append(row(icon('list'),'Suggest in context',grow(),code('complete')))
    if(item.hovers)table.append(row(icon('eye'),'Show quick documentation',grow(),code('hover')))
    if(item.syntax)table.append(row(icon('code'),item.manifest.language+' highlighting and navigation',grow(),code('syntax')))
    for(const snippet of item.snippets)table.append(row(icon('list'),code(snippet.label),small(snippet.detail)))
    return table
  }
  function playground(item){
    const input=el('textarea','plInput')
    const visualAction=item.manifest.actions.find(c=>c.kind==='view')
    input.value=visualAction?pluginViews.sample:item.completes?'const impact = (speed: number) -> number -> boun':item.hovers?'latch':item.panels?'// TODO add tests\n// DONE parse input\n':'  Zebra  \nAnchor\n'
    input.spellcheck=false;input.setAttribute('aria-label','Plugin sample input')
    const output=el('div','plResult','Run a command on this sample. Your open file stays private.')
    output.setAttribute('aria-live','polite')
    const buttons=box('plButtons')
    let trial=0,debounce
    async function run(command,op,event='',value='',state=''){
      const turn=++trial,lang=item.manifest.language==='*'?'Text':item.manifest.language
      const source=input.value
      if(!event)output.textContent='Checking…'
      try{
        gate(enc.encode(source).length<=limit,'Keep the sample under 64 KiB.')
        if(op){
          const word=source.match(/\w+$/)?.[0]||''
          const before=source.slice(0,source.length-word.length).split('\n').pop().slice(-512)
          const args=op==='hover'?[word,lang]:[word,before,'',lang]
          const data=checkedHelp(op,await workerTask(item.source,op,args),word)
          if(turn===trial&&output.isConnected)output.textContent=op==='hover'?data[0]||'No help for this word':
            data.map(t=>t.label+' · '+t.detail+'\n'+compileTemplate(t.body).text).join('\n\n')||'No completions'
          return
        }
        if(command?.kind==='view'){
          const doc=new EditBuffer('sample.txt',source)
          const view=await visual(item,command,doc,lang,event,value,state)
          if(turn!==trial||!output.isConnected||input.value!==source)return
          pluginViews.draw(output,view,{jump:line=>pluginViews.select(input,doc,line),
            event:(id,value)=>run(command,null,id,value,view.state)})
          return
        }
        const display=command?.kind==='panel'
        const result=command?await workerTask(item.source,display?'panel':'run',[command.id,command.kind==='insert'?'':source,lang])
          :await workerTask(item.source,'inspect',[source,lang])
        if(turn!==trial||!output.isConnected)return
        if(display)output.textContent=plain(panelRows(result,new EditBuffer('sample.txt',source)))||'No rows'
        else if(command)output.textContent=result||'(empty text)'
        else{
          const values=toProblems(item,new EditBuffer('sample.txt',source),result)
          output.textContent=values.map(v=>'Line '+v.line+' · '+v.message+(v.fixable?'\n  → '+v.after:'')).join('\n')||'No findings'
        }
      }catch(error){if(turn===trial)output.textContent=errorText(error)}
    }
    for(const command of item.manifest.actions)buttons.append(button(command.title,()=>run(command),'soft','play'))
    if(item.completes)buttons.append(button('Complete sample',()=>run(null,'complete'),'soft','list'))
    if(item.hovers)buttons.append(button('Hover sample',()=>run(null,'hover'),'soft','eye'))
    if(item.checks)buttons.append(button('Inspect sample',()=>run(null),'soft','bulb'))
    if(item.syntax){
      const spec=item.syntax
      const name=spec.functions[0]||spec.classes[0]||spec.keywords[0]||spec.types[0]||spec.literals[0]
      input.value=name+' relay(speed)'+(spec.comment?'  '+spec.comment+' Sample':'')
      input.maxLength=8192
      const show=()=>pluginLanguages.preview(item,input.value.slice(0,8192),output)
      buttons.append(button('Highlight sample',show,'soft','code'))
      show()
    }
    if(!buttons.childElementCount)return box('plGroup',...item.snippets.map(t=>box('plGroup',code(t.label),el('pre','plResult',compileTemplate(t.body).text))))
    const preview=()=>{clearTimeout(debounce);debounce=setTimeout(()=>{if(input.isConnected&&dialog.open)run(visualAction)},200)}
    if(visualAction)preview()
    input.oninput=()=>{trial++;if(visualAction)preview()
      else if(item.syntax)pluginLanguages.preview(item,input.value.slice(0,8192),output)
      else output.textContent='Run a command to update the result.'}
    return box('plGroup',small('Sample input'),input,buttons,small('Result'),output)
  }
  function tabs(entries,content){
    const nav=box('plNav')
    const buttons=entries.map(([name,show])=>button(name,()=>{
      buttons.forEach(b=>b.setAttribute('aria-pressed',String(b.textContent===name)))
      content.replaceChildren(show());content.scrollTop=0
    },'plTab'))
    nav.append(...buttons)
    buttons[0].click()
    return nav
  }
  function changeSummary(item,prior){
    if(!prior)return 'Install'
    if(prior.source===item.source)return 'Already installed'
    if(!prior.manifest)return 'Replace'
    return pluginSDK.compare(prior.manifest.version,item.manifest.version)
  }
  function overview(item,prior){
    const changed=prior&&prior.source!==item.source
    const from=prior?.manifest?.version
    const extra=changed&&prior.access?cr('plugins.added',prior.access,item.access):[]
    return box('plGroup',
      box('plSuccess',icon('check'),item.passed+' tests passed',grow(),code(item.id)),
      changed&&box('plCallout',icon('refresh'),span('',changeSummary(item,prior)+(from?' from v'+from:'')+'. Review Changes before installing.',
        small('You can roll back once in Manage plugins.'))),
      changed&&(!prior.access||extra.length>0)&&box('plCallout',icon('eye'),
        extra.length?'Added access to '+extra.join(', ')+'.':'The old access list is unavailable. Review all permissions.'),
      prior&&!prior.enabled&&changed&&span('muted','This plugin will stay disabled.'),
      small('Access'),permissionRows(item),small('Contributions'),extensions(item),
      item.sha256&&box('plFingerprint',small('Source SHA-256'),code(item.sha256),
        small('Compare with a trusted copy. The checksum does not identify the author.')))
  }
  function reviewTabs(item,prior,body){
    const entries=[['Overview',()=>overview(item,prior)]]
    if(prior&&prior.source!==item.source)entries.push(['Changes',()=>box('plChanges',
      diffView([{path:item.id+'.cradle',before:prior.source,after:item.source}]))])
    entries.push(['Try it',()=>playground(item)],['Source',()=>box('plSource',highlighted(item.source,'Plugin.cradle'))])
    return tabs(entries,body)
  }
  function replacement(item,prior){
    // Only an explicit Enable may re-activate a disabled plugin. New code
    // receives no session grants, even when its manifest is unchanged.
    if(prior?.source===item.source)return {...item,previous:prior.previous}
    return {...item,enabled:prior?prior.enabled:true,previous:prior?.source}
  }
  async function packDialog(text=null){
    const importing=text!==null,rev=revision
    const busy=box('modalBody',importing?'Verifying the pack and running every plugin’s tests…':'Checking installed sources…')
    modal(importing?'Verify plugin pack':'Export plugin pack',busy,null)
    let items
    try{
      if(importing)items=await pluginSDK.unpack(text,async source=>{
        gate(busy.isConnected,'Cancelled.')
        return validate(source)
      })
      else items=await Promise.all([...installed.values()].filter(healthy).map(async item=>({...item,sha256:await pluginSDK.digest(item.source)})))
      gate(rev===revision,'Plugins changed. Open the pack again.')
    }catch(error){if(busy.isConnected)reject(error);return}
    if(!busy.isConnected)return
    const chosen=new Set(),list=box('plList'),detail=box('plReview'),links=[]
    const summary=small(''),commitSelection=button(importing?'Install selected':'Save pack',async()=>{
      gate(rev===revision&&storageStamp===JSON.stringify(storage.get(key,[])),'Plugins changed. Open the pack again.')
      const selected=items.filter(item=>chosen.has(item.id))
      gate(selected.length,'Choose at least one plugin.')
      if(importing){
        const next=new Map(installed)
        for(const item of selected)next.set(item.id,replacement(item,next.get(item.id)))
        commit(next)
      }else{
        const data=await pluginSDK.pack(selected)
        if(!list.isConnected)return
        gate(rev===revision,'Plugins changed. Open the pack again.')
        await saveFile('team.impulse-plugins.json',data,'application/json')
      }
      if(list.isConnected)manage(selected[0].id)
    },'primary',importing?'plugin':'download')
    function count(){
      summary.textContent=chosen.size+' selected'
      commitSelection.disabled=!chosen.size
    }
    list.append(small('Plugins · '+items.length))
    for(const item of items){
      const prior=importing?installed.get(item.id):null
      const check=el('input')
      check.type='checkbox';check.setAttribute('aria-label','Include '+titleOf(item))
      check.disabled=prior?.source===item.source
      const link=button('',()=>{
        for(const button of links)button.setAttribute('aria-pressed',String(button===link))
        const body=box('plScroll')
        detail.replaceChildren(header(item),reviewTabs(item,prior,body),body)
      },'plLink')
      link.append(span('',titleOf(item),small(importing?changeSummary(item,prior):'v'+item.manifest.version)))
      links.push(link);list.append(box('plPackRow',check,link))
      check.onchange=()=>{
        if(check.checked)chosen.add(item.id);else chosen.delete(item.id)
        count();link.click()
      }
    }
    links[0]?.click();count()
    const notice=importing?'Select the plugins you trust.':'Only the selected sources are shared.'
    modal(importing?'Review plugin pack':'Export plugin pack',box('plLayout plPack',list,detail),
      box('modalFoot',small(notice),grow(),summary,button('Cancel',()=>manage(),'secondary'),commitSelection),'plDialog')
  }
  async function review(source,fresh=()=>true,expected=null){
    const busy=box('modalBody','Checking signatures and running plugin tests in isolation…')
    modal('Check Cradle plugin',busy,null)
    let item
    try{
      item=await validate(source)
      if(globalThis.crypto?.subtle)item.sha256=await pluginSDK.digest(source)
      gate(!expected||item.id===expected,'This plugin ID changed. Review the file as a new install.')
    }catch(error){if(busy.isConnected)reject(error);return}
    if(!busy.isConnected)return
    const prior=installed.get(item.id),same=prior?.source===source
    const body=box('plScroll')
    const nav=reviewTabs(item,prior,body)
    const label=!prior?'Install plugin':!same?'Update plugin':!prior.enabled?'Enable plugin':'Already installed'
    const install=button(label,()=>{
      gate(installed.get(item.id)===prior&&fresh(),'This file or plugin changed. Check it again.')
      save(item.id,replacement(item,prior))
      manage(item.id)
    },'primary','plugin')
    install.disabled=!!(same&&prior.enabled)
    modal('Review Cradle plugin',box('plReview',header(item),nav,body),
      box('modalFoot',button('Open as project',()=>create(source,item.id+'.cradle'),'soft','pencil'),grow(),
        button('Cancel',closeDialog,'secondary'),install),'plDialog')
  }
  function entry(item){
    const id=item.id,container=box('plGroup')
    if(item.manifest)container.append(header(item),row(badge(healthy(item)?'Enabled':'Disabled',healthy(item)?'success':''),code(id),
      grow(),small(item.passed+' tests passed')))
    else container.append(row(icon('plugin'),el('h2','',id),badge('Disabled')))
    if(item.error)container.append(box('plCallout',item.error))
    const buttons=box('plButtons')
    function check(){gate(installed.get(id)===item,'The install changed. Reopen Manage plugins.')}
    if(healthy(item))buttons.append(button('Disable',()=>{check();save(id,{...item,enabled:false,auto:null,assistSpace:null});manage(id)},'secondary','stop'))
    else buttons.append(button('Enable',()=>review(item.source,()=>installed.get(id)===item,id),'primary','play'))
    buttons.append(button('Open source',()=>create(item.source,id+'.cradle'),'soft','pencil'),
      button('Export',()=>saveFile(id+'.cradle',item.source),'secondary','download'))
    if(item.manifest?.actions.some(c=>c.kind==='view'))buttons.append(button('Edit in studio',()=>{check();studio(item.source)},'soft','layers'))
    if(item.previous)buttons.append(button('Roll back',()=>review(item.previous,()=>installed.get(id)===item,id),'secondary','back'))
    buttons.append(button('Uninstall',async()=>{
      if(await confirmDialog('Remove '+titleOf(item)+'?','Removes this installed copy, previous version and actions. Your project files stay intact.','Uninstall')){
        check();save(id,null);manage()
      }else manage(id)
    },'secondary','trash'))
    container.append(buttons)
    if(!item.manifest)return container
    if(healthy(item)&&(item.completes||item.hovers)){
      const allow=el('input')
      allow.type='checkbox';allow.checked=item.assistSpace===S.space
      const canSee=[item.completes?'the prefix, preceding line fragment and expected type':'',item.hovers?'the hovered word':''].filter(Boolean).join(' and ')
      const label=el('label','row plConsent',allow,span('','Allow language help in this session',small('In '+S.space.name+' only. Reads '+canSee+'.')))
      allow.onchange=()=>{check();item.assistSpace=allow.checked?S.space:null;clearAssist()}
      container.append(label)
    }
    if(healthy(item)&&item.checks){
      const checkLive=el('input')
      checkLive.type='checkbox';checkLive.checked=item.auto===S.space
      const label=el('label','row plConsent',checkLive,span('','Inspect the active file as I type',small('Only in '+S.space.name+' until the project closes. Up to 64 KiB per file.')))
      checkLive.onchange=()=>{
        check();item.auto=checkLive.checked?S.space:null
        invalidate();schedule()
      }
      container.append(label)
    }
    if(healthy(item)){
      const run=box('plTable')
      for(const [cmd,action] of actions)if(action.item===item){
        const restore=commandSelection()
        const b=button(action.command.title,()=>{closeDialog();restore();return dispatch(cmd)},'plRun','play')
        b.append(grow(),small(action.command.kind));run.append(b)
      }
      if(item.checks)run.append(button('Inspect file with plugins',()=>{closeDialog();return inspect()},'plRun','bulb'))
      if(run.childElementCount)container.append(small('Run in editor'),run)
    }
    container.append(small('Access'),permissionRows(item))
    if(item.snippets.length)container.append(small('Templates'),box('plButtons',...item.snippets.map(t=>code(t.label))))
    return container
  }
  function studio(source){
    return pluginDesigner.open({source,validate,visual,create,review})
  }
  function manage(selected=null){
    const menuList=box('plList'),detail=box('plScroll'),buttons=[]
    function link(label,hint,select,pick){
      const b=button('',()=>{
        for(const node of buttons)node.setAttribute('aria-pressed',String(node===b))
        detail.replaceChildren(select());detail.scrollTop=0
      },'plLink','plugin')
      b.append(span('',label,small(hint)));buttons.push(b)
      menuList.append(b)
      if(pick===selected)b.click()
    }
    menuList.append(small('Installed · '+installed.size))
    for(const item of installed.values())link(titleOf(item),healthy(item)?'Enabled':'Disabled',()=>entry(item),item.id)
    if(!installed.size)menuList.append(span('muted','Install an example or review your own file.'))
    menuList.append(small('Examples'))
    for(const [name,source] of Object.entries(EMBED.plugins)){
      const title=name==='JvmHints.cradle'?'JVM Hints':name.replace('.cradle','').replace(/([a-z])([A-Z])/g,'$1 $2')
      link(title,'Bundled example',()=>box('plGroup',
        box('plHero',box('plMark',icon('plugin')),box('plName',el('h2','',title),
          small(name==='FlowLens.cradle'?'Diagrams, controls and inline widgets':name==='CodePulse.cradle'?'Interactive charts and source links':name==='CleanLines.cradle'?'Actions and live inspections':name==='TaskLens.cradle'?'Tool windows and source links':name==='JvmHints.cradle'?'Java and Kotlin checks':name==='MotionHints.cradle'?'Context-aware completion and hover':name.endsWith('Lens.cradle')?'Syntax, navigation and templates':'Cradle templates and insertions'))),
        box('plButtons',button('Review & install',()=>review(source),'primary','check'),
          ['FlowLens.cradle','CodePulse.cradle'].includes(name)&&button('Edit in studio',()=>studio(source),'soft','layers'),
          button('Open as project',()=>create(source,name),'soft','pencil')),
        small('Plugin source'),box('plSource',highlighted(source,name))),name)
    }
    if(!detail.childElementCount)buttons[0]?.click()
    const currentSource=button('Test from editor',fromEditor,'soft','test')
    currentSource.disabled=!isSource(activePath())
    modal('Manage Cradle plugins',box('plLayout',menuList,detail),
      box('modalFoot',button('New plugin',()=>create(),'secondary','plus'),button('Visual plugin studio',()=>studio(),'soft','layers'),currentSource,grow(),
        [...installed.values()].some(healthy)&&button('Export pack…',()=>packDialog(),'secondary','download'),
        button('Install from file…',pick,'primary','folder')),'plDialog')
  }
  async function action(id){
    await loading
    switch(id){
      case 'plugins':return manage()
      case 'newPlugin':return create()
      case 'visualStudio':return studio()
      case 'tryPlugin':return fromEditor()
      case 'inspectPlugin':return inspect()
      case 'inspectProject':{
        const stamp=revision
        return inspectionDialog({
          checks:[...installed.values()].filter(item=>healthy(item)&&item.checks),
          live:()=>revision===stamp,
          manage,applicable,limit,langOf,toProblems,
          batch:(item,args)=>workerTask(item.source,'batch',args)
        })
      }
      default:gate(actions.has(id),'Enable the plugin before using this command.');return execute(actions.get(id))
    }
  }
  function unmount(){pluginDesigner.clear();discard();clearAssist();invalidate();for(const item of installed.values()){item.auto=null;item.assistSpace=null}}
  return {start,action,inline,catalog,assist,fix,invalidate,schedule,unmount,panel,get hasPanel(){return windows.size>0}}
})()
