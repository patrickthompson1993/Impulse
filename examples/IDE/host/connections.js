// Impulse Relay. Only saved versions enter a comparison. A diff is pinned to
// both returned revision IDs even if another developer saves in the meantime.
async function openConnections(){
  const space=S.space,native=supportsHost('relay')&&space?.kind==='native'
  if(!space)throw Error('Open a project first.')
  if(!native&&space.kind!=='local'){
    return modal('Impulse Relay',box('modalBody','Disk projects stay on disk. Open the folder in Impulse for Mac for connected history and Git. For offline checkpoints, use a browser workspace.'),
      box('modalFoot',button('Close',closeDialog,'secondary')))
  }
  const frame=box('rl-frame'),main=box('rl-main'),notice=span('rl-notice'),nav=box('rl-nav'),info=box('rl-info')
  const footer=box('modalFoot',notice,grow(),button('Close',closeDialog,'secondary'))
  const row=(...items)=>box('rl-row',...items),label=(title,input)=>el('label','rl-field',span('',title),input)
  const details=(title,...body)=>el('details','rl-detail',el('summary','',title),...body)
  const nameFor=e=>e.label||titleCase(e.kind)+' #'+e.seq
  const dateFor=e=>new Date(e.created).toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'})
  const short=id=>id?.slice(0,10)||'—'
  const header=(title,...actions)=>box('rl-head',el('h3','',title),grow(),...actions)
  const pill=(title,tone='')=>span('rl-pill '+tone,title)
  const stateFor=x=>x==null?'Absent':x?'Passed':'Failed'
  const note=(message,bad=false)=>{notice.textContent=message;notice.classList.toggle('danger',bad)}
  const active=()=>space===S.space&&dialog.open&&frame.isConnected
  const request=(action,args={})=>native?host.request('relay',{root:space.root,action,...args}):browserRelay.request({action,space,...args})
  const tabs=['Map','History','Compare',...(native?['Agents','MCP & SSE']:[])]
  let snapshot,live,tab='Map',working=false,fields={},fresh=0,selected='',incoming=0
  async function run(fn){
    if(working||!active())return
    working=true;frame.inert=true;frame.setAttribute('aria-busy','true')
    note('Working…')
    try{await fn();if(notice.textContent==='Working…')note('')}
    catch(error){note(errorText(error),true)}
    finally{working=false;frame.inert=false;frame.removeAttribute('aria-busy')}
  }
  function cmd(title,fn,cls='secondary',glyph=''){return button(title,()=>run(fn),cls,glyph)}
  const choose=(key,values,initial,title=key)=>{
    if(!values.some(v=>(Array.isArray(v)?v[0]:v)===fields[key]))fields[key]=initial||''
    return dropdown(title,values,fields[key],value=>{fields[key]=value})
  }
  const input=(key,title,placeholder='')=>{
    const el=field(title,fields[key]||'',placeholder)
    el.oninput=()=>{fields[key]=el.value}
    return el
  }
  const versions=(includeLive=true)=>[...(includeLive?[['live','Live · saved files']]:[]),
    ...snapshot.entries.map(e=>[e.id,nameFor(e)+' · '+short(e.id)])]
  const projects=()=>snapshot.selected.map(p=>p.id)
  function go(page,fn){tab=page;render();return fn?.()}
  const refresh=async(message='',page=tab)=>{
    const result=await request('view')
    if(!active())return
    snapshot=result
    live=snapshot.live
    incoming=0
    go(page)
    note(snapshot.problem||message,!!snapshot.problem)
  }
  async function update(action,args,message,page='Map'){
    const result=await request(action,args)
    if(result==null){note('Cancelled');return}
    return refresh(message,page)
  }
  function section(title,...items){return box('rl-section',el('h4','',title),...items)}
  function sourceList(project){
    const list=box('rl-list')
    for(const path of [...project.paths,...(project.missing||[])]){
      const missing=project.missing?.includes(path)
      const show=cmd(path,async()=>{
        const result=await request('source',{id:project.id,revision:live.id,path})
        if(active())main.replaceChildren(header(path,cmd('Back to map',()=>go('Map'))),el('pre','rl-source',result.source))
      },'rl-link')
      show.disabled=!!missing
      list.append(row(show,grow(),missing&&pill('Missing','danger')))
    }
    return details(project.paths.length+' saved files',list)
  }
  function displayCheck(check){
    const projects=check.projects.join(' + ')
    const health=cr('connections.health',[{state:check.state,failed:check.failed,passed:check.passed}],0)
    const heading=row(el('strong','',projects),grow(),pill(health.label,health.tone))
    return box('rl-check',heading,
      check.error&&box('rl-error',check.error.code+' · '+check.error.message,check.error.hint&&el('p','',check.error.hint)),
      check.reason&&small(check.reason),
      check.tests?.length?details(check.passed+' passed · '+check.failed+' failed',
        check.tests.map(t=>row(code(t.name),grow(),span(t.passed?'success':'danger',stateFor(t.passed))))):null)
  }
  function render(){
    const n=++fresh
    nav.replaceChildren(...tabs.map(page=>{
      const b=cmd(page,()=>go(page),'soft')
      b.setAttribute('aria-pressed',String(tab===page))
      return b
    }),grow(),cmd('Refresh',()=>refresh(),'soft','refresh'))
    main.replaceChildren()
    main.scrollTop=0
    info.replaceChildren(span('rl-live'+(snapshot.problem?' offline':'')),el('strong','',native?'On this Mac':'Browser workspace'),
      small((live?.projects.length||0)+(live?.projects.length===1?' project':' projects')),small(humanSize(live?.bytes||0)),grow(),dirty().length?small('Unsaved changes excluded'):small('Saved files only'),
      ...(snapshot.server.url?[pill('Streaming','success')]:[]))
    if(tab==='Connect')return connect()
    if(tab==='MCP & SSE')return server()
    if(tab==='History')return history()
    if(tab==='Compare')return compare()
    if(tab==='Agents')return agents()
    if(tab==='Checkpoint')return pin()
    map(n)
  }
  function connect(){
    const id=input('id','Project name','catalog')
    const list=el('textarea','rl-paths')
    list.setAttribute('aria-label','Selected files')
    list.spellcheck=false
    list.placeholder='Use the projects in cradle.json, or enter one relative source path per line.'
    const chosen=()=>list.value.split(/\r?\n/).map(p=>p.trim()).filter(Boolean)
    let sourceKey=space.id
    const defaults=()=>{
      id.value=space.name.replace(/[^a-zA-Z0-9_-]/g,'').slice(0,48)
      if(!/^[a-zA-Z]/.test(id.value))id.value='project'
    }
    defaults()
    const eligible=Array.from(space.docs.keys()).filter(x=>x==='cradle.json'||/\.(?:cradle|java|kt|kts|gradle|groovy|ts|js|mjs|css|html)$/i.test(x))
    function populate(){
      list.value=eligible.join('\n')
    }
    if(!native||!space.docs.has('cradle.json'))populate()
    const origin=box('rl-block');origin.hidden=!native
    if(native){
      const selector=dropdown('Project folder',[['current','Open project'],['other','Choose another folder…']],'current',value=>{
        if(value==='other'){list.value='';id.value=''}
        else {defaults();if(!space.docs.has('cradle.json'))populate()}
      })
      origin.append(label('Folder',selector))
    }
    const add=cmd(native?'Review files…':'Connect files',async()=>{
      if(!id.value.trim())throw Error('Name this project first.')
      const paths=chosen()
      if(!native&&!paths.length)throw Error('Select saved files, one path per line.')
      const current=origin.querySelector('select')?.value!=='other'
      await update('connect',{id:id.value.trim(),paths,current,sourceKey},'Connected '+id.value.trim())
    },'primary','addFile')
    main.append(header('Connect a project',cmd('Back',()=>go('Map'))),box('rl-copy',native?
      'Add a project or update the file selection. You’ll see the exact paths in a Mac confirmation before sharing.':
      'Select the saved files from this browser project. Switch projects and connect another to link them. No files leave this browser.'),
      row(origin,label('Project name',id)),label('Relative paths',list),
      row(small('Exclude credentials and private configuration.'),grow(),add))
  }
  function pin(){
    const field=input('pin','Checkpoint name','before-ranking-change')
    const save=cmd('Save checkpoint',async()=>{
      const name=field.value
      const issue=cr('connections.checkpointBlock',name,snapshot.entries.map(e=>e.label||''),projects().length,snapshot.problem)
      if(issue)throw Error(issue)
      await update('checkpoint',{name},'Pinned '+name,'History')
      fields.pin=''
    },'primary','check')
    field.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();save.click()}}
    main.append(header('Name this checkpoint'),box('rl-copy','Pin every selected file and the new test results. You can keep a failing version for comparison.'),
      row(label('Checkpoint name',field),save),...live.checks.map(displayCheck))
  }
  function remove(id){
    if(native)return update('disconnect',{id},'Disconnected '+id)
    main.replaceChildren(header('Disconnect '+id+'?'),box('rl-copy','This clears the shared browser history, including named checkpoints. The remaining projects start a fresh history. Your saved projects are unchanged.'),
      row(cmd('Cancel',()=>go('Map')),cmd('Disconnect and clear history',()=>update('disconnect',{id},'Disconnected '+id),'primary')))
  }
  function map(n){
    main.append(header('Connected projects',cmd('Connect project',()=>go('Connect'),'secondary','addFile'),
      !!live?.projects.length&&cmd('Checkpoint',()=>go('Checkpoint'),'primary')))
    if(snapshot.problem)main.append(box('rl-error',snapshot.problem),...snapshot.selected.map(p=>row(code(p.id),grow(),cmd('Disconnect',()=>remove(p.id)))))
    if(!live?.projects.length){
      if(!snapshot.problem)main.append(box('rl-empty',brandMarkForRelay(),el('h3','','Start a connected history'),
        el('p','',native?'Choose the files that agents can read from each service. Relay records saved edits and Git commits locally.':
        'Pin a set of saved files, change the code and compare test outcomes. Open projects in Impulse for Mac for Git and MCP.'),
        cmd('Connect this project',()=>go('Connect'),'primary','pulse')))
      return
    }
    const ids=projects()
    if(!ids.includes(selected))selected=ids[0]
    const pads=box('rl-pads')
    const focus=id=>{selected=id;render()}
    for(const p of live.projects){
      const check=live.checks.filter(c=>c.projects.includes(p.id)).map(({state,failed,passed})=>({state,failed,passed}))
      const h=cr('connections.health',check,p.missing.length)
      const b=button('',()=>focus(p.id),'rl-node')
      b.setAttribute('aria-pressed',String(p.id===selected))
      b.setAttribute('aria-label','Inspect '+p.id)
      b.append(span('rl-sphere '+h.tone),box('rl-meta',el('strong','',p.id),small(p.git?.oid?((p.git.branch||'Detached')+' · '+short(p.git.oid)):p.paths.length+' files'),span('rl-health '+h.tone,h.label)))
      pads.append(b)
    }
    const project=live.projects.find(p=>p.id===selected)
    const routes=cr('connections.routes',live.links.map(({from,to,kind})=>({from,to,kind})),selected)
    const edges=box('rl-list',routes.map(e=>row(button(e.caller,()=>focus(e.caller),'rl-link'),span('rl-wire','→'),
      button(e.dependency,()=>focus(e.dependency),'rl-link'),grow(),pill(e.evidence),e.evidence==='Declared'&&cmd('Unlink',()=>update('unlink',{from:e.caller,to:e.dependency},'Connection removed'),'soft'))))
    if(!routes.length)edges.append(small('No dependencies yet.'))
    if(ids.length>1){
      const caller=dropdown('Caller project',ids,selected,()=>{})
      const dep=dropdown('Dependency project',ids,ids.find(x=>x!==selected),()=>{})
      edges.append(row(caller,span('rl-wire','→'),dep,cmd('Link',()=>update('link',{from:caller.value,to:dep.value},'Declared a connection'))))
    }
    const impact=box('rl-list',small('Tracing…'))
    const left=box('rl-block',section('Connections',edges),section('Trace Impulse',impact))
    const right=box('rl-block',section('Evidence',...live.checks.filter(c=>c.projects.includes(selected)).map(displayCheck),
      sourceList(project),row(cmd('Recheck',()=>update('check',{},'Checked against saved sources'),'soft'),grow(),cmd('Disconnect',()=>remove(selected),'soft danger'))))
    main.append(pads,box('rl-columns',left,right))
    request('impact',{id:selected}).then(value=>{
      if(n!==fresh||!active())return
      impact.replaceChildren(...value.dependents.map(p=>code(p.join(' → '))),
        ...value.tests.map(t=>row(span(t.passed?'success':'danger',t.passed?'✓':'×'),code(t.name),grow(),small(t.evidence))),
        ...value.gaps.map(g=>small(g.reason||'Missing evidence')))
      if(!impact.childNodes.length)impact.append(small('No dependent projects or tests recorded.'))
    }).catch(e=>{impact.textContent=errorText(e)})
  }
  function brandMarkForRelay(){return box('rl-mark',...Array.from({length:5},()=>span('rl-sphere')))}
  function history(){
    const list=box('rl-list rl-timeline')
    const show=e=>{
      fields.from=e.id;fields.to='live'
      go('Compare')
      return compute()
    }
    main.append(header('History',live&&cmd('Checkpoint',()=>go('Checkpoint'),'primary')),
      box('rl-copy','Each point covers the connected projects at that moment. Choose a point to see what changed since then.'),list)
    if(!snapshot.entries.length)list.append(small('Connect a project to record its first version.'))
    for(const e of snapshot.entries){
      const tags=[pill(e.kind)]
      if(e.id===live?.id)tags.push(pill('Live','success'))
      const action=cmd('Compare with live',()=>show(e),'soft')
      action.disabled=!live
      const parents=[e.parent,e.otherParent].filter(Boolean)
      const desc=box('rl-meta',el('strong','',nameFor(e)),small(dateFor(e)+' · '+short(e.id)+(parents.length>1?' ← '+parents.map(short).join(' + '):'')))
      desc.title=e.id
      list.append(row(desc,...tags,grow(),action))
    }
  }
  function compare(){
    if(!snapshot.entries.length)return main.append(header('Compare versions'),small('Connect a project first.'))
    const def=snapshot.entries.find(e=>e.label&&e.id!==live?.id)||snapshot.entries[1]||snapshot.entries[0]
    const from=choose('from',versions(false),def.id,'From version')
    const to=choose('to',versions(!!live),live?'live':snapshot.entries[0].id,'To version')
    const output=box('rl-results')
    const reset=()=>output.replaceChildren()
    for(const input of [from,to])input.addEventListener('change',reset)
    main.append(header('Compare versions'),row(label('From',from),label('To',to),cmd('Show changes',compute,'primary')),output)
  }
  async function compute(){
    const output=main.querySelector('.rl-results')
    const report=await request('compare',{from:fields.from,to:fields.to})
    if(!output?.isConnected)return
    async function changes(id,file){
      const get=async (revision,hash)=>hash?(await request('source',{revision,id,path:file.path})).source:''
      const [before,after]=await Promise.all([get(report.from.id,file.before),get(report.to.id,file.after)])
      const panel=box('rl-diff',header(id+' / '+file.path,cmd('Back to changes',()=>{panel.remove();output.hidden=false})),
        diffView([{path:file.path,before,after}]))
      if(!output.isConnected)return
      output.hidden=true;main.append(panel);main.scrollTop=0
    }
    const result=box('rl-list')
    const count=report.changes.reduce((n,c)=>n+c.files.length,0)
    output.replaceChildren(row(code(short(report.from.id)+' → '+short(report.to.id)),grow(),
      pill(count+' changed '+(count===1?'file':'files')),pill(report.testChanges.length+' test changes'),
      native&&cmd('Export result…',async()=>{
        const copy=await request('export',{revision:report.to.id,git:false})
        note(copy?'Exported '+short(report.to.id)+' to a separate folder':'Cancelled')
      })))
    for(const t of report.testChanges)result.append(row(code(t.name),grow(),small(stateFor(t.before)),span('rl-wire','→'),
      pill(stateFor(t.after),t.after==null?'warn':t.after?'success':'danger')))
    if(report.testChanges.length)output.append(section('Test outcomes',result))
    if(!report.changes.length)output.append(box('rl-copy','No file or Git revision changes between these versions.'))
    for(const change of report.changes){
      const files=box('rl-list')
      if(change.before?.oid!==change.after?.oid||change.before?.branch!==change.after?.branch){
        const branch=g=>(g?.branch||'')+' '+short(g?.oid)
        files.append(row(small('Git'),code(branch(change.before)+' → '+branch(change.after))))
      }
      for(const f of change.files){
        const label=cr('connections.delta',f.before||'',f.after||'')
        files.append(row(cmd(f.path,()=>changes(change.project,f),'rl-link'),grow(),pill(label)))
      }
      if(!files.childNodes.length)files.append(small('Project selection changed.'))
      output.append(section(change.project,files))
    }
    if(report.affected.length)output.append(section('Trace Impulse',...report.affected.map(a=>details(a.project+(a.path?' / '+a.path:''),
      ...a.dependents.map(d=>code(d.join(' → '))),...a.tests.map(t=>row(code(t.name),grow(),small(t.evidence))),
      ...a.gaps.map(g=>small(g.reason))))))
    output.append(section('Checks in the second version',...report.checks.map(displayCheck)))
  }
  function server(){
    const config=JSON.stringify({mcpServers:{'impulse-relay':snapshot.config}},null,2)
    const s=snapshot.server
    main.append(header('Agent access'),
      box('rl-copy','Clients can read every selected source file and its connected history. Keep credentials and private data outside the selection. Relay has no edit or command tools.'),
      section('Local MCP over stdio',row(small('Each client starts its own process.'),grow(),cmd('Copy configuration',async()=>{await copyText(config);note('Copied MCP configuration')})),
        el('pre','rl-source',config)))
    if(s.url)main.append(section('Local HTTP session',row(pill('Streaming','success'),grow(),
      cmd('Stop server',()=>update('stop',{},'Server stopped','MCP & SSE'),'secondary')),
      row(small('MCP'),code(s.url+'/mcp')),row(small('Events'),code(s.url+'/events')),
      row(small('Bearer token file'),code(s.tokenFile)),small('Use a client that can set an Authorization header. Keep the token local.')))
    else main.append(section('Streamable HTTP and SSE',box('rl-copy','Start a loopback server for multiple agents. Saved changes and commits send small update events. Clients request full sources or just the differences over MCP.'),
      cmd('Start local server…',()=>update('start',{},'Server started','MCP & SSE'),'primary')))
  }
  function agents(){
    main.append(header('Parallel work'),box('rl-copy','Give each agent its own copy of a checkpoint. Capture the edits under distinct names, then join their histories and recheck the combined code. The open projects stay untouched.'))
    if(!live)return main.append(small('Connect a project first.'))
    const ids=versions(false),first=ids[0]?.[0]
    const version=choose('base',ids,first,'Base version')
    const git=el('input');git.type='checkbox';git.checked=!!fields.git;git.onchange=()=>{fields.git=git.checked}
    const task=input('task','Result name','fix-timing')
    const workers=input('workers','Agent names','physics, ui')
    const folders=box('rl-list')
    function showFolders(){
      folders.replaceChildren()
      if(fields.batch?.id!==version.value)return
      folders.append(small('Keep the base folder in place. Give each agent its own path.'))
      for(const item of fields.batch.worktrees){
        const where=code(item.folder)
        where.title=item.folder
        folders.append(box('rl-worker',pill(item.branch,'success'),where,
          cmd('Copy path',async()=>{await copyText(item.folder);note('Copied '+item.branch+' path')})))
      }
    }
    version.addEventListener('change',showFolders)
    showFolders()
    async function branch(){
      const agents=workers.value.trim().split(/[\s,]+/).filter(Boolean)
      const issue=cr('connections.worktreeBlock',agents)
      if(issue)return note(issue,true)
      const result=await request('worktrees',{revision:version.value,agents})
      if(!result)return note('Cancelled')
      fields.batch=result
      fields.lastAgent=null
      showFolders()
      note('Created '+agents.length+' worktrees at '+short(result.git))
    }
    async function record(){
      if(!task.value.trim())return note('Name the result first.',true)
      const result=await request('record',{revision:version.value,name:task.value.trim()})
      if(!result)return note('Cancelled')
      const previous=fields.lastAgent
      fields.left=previous?.parent===result.parent?previous.id:result.id
      fields.right=previous?.parent===result.parent?result.id:result.parent
      fields.lastAgent=result
      fields.task=''
      await refresh('Recorded '+result.label+' · '+short(result.id),'Agents')
    }
    main.append(section('1  ·  Start from a checkpoint',row(label('Base version',version)),
      small('Create a fresh repository from selected files. Each agent gets its own branch and working folder. The worktrees share Git history and are intended for trusted agents.'),
      row(label('Agent names',workers),cmd('Create Git worktrees…',branch,'primary')),folders,
      details('Export one independent copy',row(el('label','rl-toggle',git,'Initialize Git'),
        cmd('Export copy…',()=>update('export',{revision:version.value,git:git.checked},'Exported a separate copy','Agents'))))),
      section('2  ·  Capture work from a copy',small('Choose the individual agent folder after saving. Only selected paths are recorded. A Git commit is optional.'),
      row(label('Result name',task),cmd('Record folder…',record))))

    const left=choose('left',ids,first,'Left version'),right=choose('right',ids,ids[1]?.[0]||first,'Right version')
    const merged=input('merged','Merge name','combined'),out=box('rl-list')
    async function joined(r){
      fields.review=null
      fields.base=r.id;fields.from=r.base;fields.to=r.id
      await refresh('Recorded '+r.label+' and checked the combined changes','Compare')
      if(active())return compute()
    }
    function review(){
      const draft=fields.review
      if(!draft||draft.left!==left.value||draft.right!==right.value)return
      const {base,left:a,right:b,items,index}=draft
      const {project,path,part}=items[index]
      const edit=el('textarea','rl-source')
      edit.setAttribute('aria-label','Region result')
      edit.spellcheck=false
      const progress=pill(''),choice=pill(''),title=code(project+' / '+path+' · line '+part.line)
      const prev=cmd('Previous',()=>move(-1)),next=cmd('Next',()=>move(1))
      prev.disabled=index===0;next.disabled=index+1===items.length
      const save=cmd('Save and recheck',async()=>{
        const files=draft.files.map(f=>({project:f.project,path:f.path,regions:f.regions.map(x=>x.result)}))
        const answer=await request('resolve',{name:merged.value.trim(),review:{base,left:a,right:b,files}})
        if(!answer?.created)return note('No checkpoint was created.',true)
        return joined(answer)
      },'primary')
      function move(step){draft.index+=step;review()}
      function sync(){
        const count=items.reduce((n,x)=>n+(x.part.result!==undefined?1:0),0)
        const reason=cr('connections.resolveBlock',items.length,count,merged.value)
        save.disabled=!!reason
        progress.textContent=reason||'All conflicts reviewed'
        progress.className='rl-pill '+(reason?'warn':'success')
        choice.textContent=part.choice||'Choose a side or type'
      }
      function select(value,name){
        part.choice=name
        part.result=value
        edit.value=value??''
        edit.placeholder=value===null?'File will be removed':'Write this region…'
        sync()
      }
      function side(name,value,id){
        const title=snapshot.entries.find(e=>e.id===id)?.label||short(id)
        return box('rl-block',row(small(name),code(title)),el('pre','rl-source',value??'File removed'),
          cmd('Use '+name.toLowerCase(),()=>select(value,name)))
      }
      edit.oninput=()=>{
        const original=part.result??part.base??part.ours??part.theirs??''
        part.result=original.includes('\r\n')&&!/(^|[^\r])\n/.test(original)?edit.value.replaceAll('\n','\r\n'):edit.value
        part.choice='Edited'
        sync()
      }
      merged.oninput=()=>{fields.merged=merged.value;sync()}
      const undo=cmd('Clear choice',()=>select(undefined,''))
      const example=part.example
      const illustration=example?box('rl-example',small('Same input'),
        code(example.symbol+'('+example.args.join(', ')+')'),grow(),
        pill('Left → '+example.left),pill('Right → '+example.right)):null
      const body=box('rl-resolution',
        row(title,grow(),small((index+1)+' of '+items.length),prev,next),
        illustration,
        details('Common base · '+short(base),el('pre','rl-source',part.base??'File absent')),
        box('rl-review',side('Left',part.ours,a),box('rl-block rl-result',row(small('Result'),choice),edit,undo),side('Right',part.theirs,b)),
        row(progress,grow(),save),small('Only this region changes. Other edits are kept. Live files stay untouched.'))
      out.replaceChildren(body)
      select(part.result,part.choice)
      body.scrollIntoView({block:'nearest'})
    }
    for(const field of [left,right])field.addEventListener('change',()=>{out.replaceChildren();review()})
    async function merge(){
      if(fields.review?.left===left.value&&fields.review?.right===right.value)return review()
      const r=await request('merge',{left:left.value,right:right.value,name:merged.value.trim()})
      if(r?.created)return joined(r)
      if(!r)return note('Cancelled')
      fields.review={base:r.base,left:r.left,right:r.right,files:r.conflicts,index:0,
        items:r.conflicts.flatMap(f=>f.regions.map(part=>({project:f.project,path:f.path,part})))}
      review()
    }
    main.append(section('3  ·  Join two versions',row(label('Left',left),label('Right',right)),
      row(label('New checkpoint',merged),cmd('Merge and check',merge,'primary')),out))
    review()
    const project=choose('project',projects(),projects()[0],'Git project'),ref=input('ref','Git revision','main'),alias=input('alias','Imported name','before-release')
    main.append(details('Import a Git revision',row(label('Project',project),label('Ref or commit',ref),label('Checkpoint',alias),
      cmd('Import',()=>update('import',{id:project.value,ref:ref.value,name:alias.value},'Imported Git revision','History')))))
  }
  function changed(e){
    if(!active()||(e.detail?.root&&space.root&&space.root!==e.detail.root))return
    incoming++
    if(!working&&['Map','History'].includes(tab)&&!main.contains(document.activeElement))run(()=>refresh('Saved versions updated'))
    else if(!working)note('New activity · Refresh to load saved versions')
  }
  frame.append(info,nav,main)
  modal('Impulse Relay',frame,footer,'rl-dialog')
  window.addEventListener('impulse-relay',changed)
  finishDialog=()=>{fresh++;window.removeEventListener('impulse-relay',changed)}
  await run(()=>refresh())
}
