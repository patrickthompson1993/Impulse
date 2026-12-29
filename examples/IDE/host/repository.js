// Commit lanes are derived from parent object IDs. For a filtered log, only
// draw edges to parents that actually occur later in the visible selection.
function repositoryGraph(items,complete){
  const lanes=[],visible=new Set(items.map(x=>x.id))
  const xmlns='http://www.w3.org/2000/svg'
  const svg=(tag,attrs)=>{
    const node=document.createElementNS(xmlns,tag)
    for(const [key,val] of Object.entries(attrs))node.setAttribute(key,val)
    return node
  }
  const colors=['accent','violet','gold','blue','red']
  const color=n=>'var(--'+colors[n%colors.length]+')'
  const x=n=>8+Math.min(10,n)*12
  return items.map(item=>{
    const parentIDs=item.parents.split(/\s+/).filter(id=>id&&(complete||visible.has(id)))
    const before=lanes.slice()
    let index=lanes.indexOf(item.id)
    if(index<0){index=lanes.indexOf(null);if(index<0)index=lanes.length}
    const links=[]
    lanes[index]=null
    for(const id of parentIDs){
      let next=lanes.indexOf(id)
      if(next<0){
        next=!links.length?index:lanes.indexOf(null)
        if(next<0)next=lanes.length
        lanes[next]=id
      }
      links.push(next)
    }
    while(lanes.length&&lanes.at(-1)==null)lanes.pop()
    const w=x(Math.max(before.length,lanes.length,index+1)-1)+9
    const art=svg('svg',{width:w,height:56,viewBox:'0 0 '+w+' 56',fill:'none','aria-hidden':true})
    const line=(d,n)=>art.append(svg('path',{d,stroke:color(n),'stroke-width':1.6}))
    before.slice(0,11).forEach((v,i)=>{if(v)line('M'+x(i)+' 0 V'+(i===index?28:56),i)})
    for(const next of links)line('M'+x(index)+' 28 C'+x(index)+' 41 '+x(next)+' 41 '+x(next)+' 56',next)
    art.append(svg('circle',{cx:x(index),cy:28,r:parentIDs.length>1?5:4,fill:parentIDs.length>1?'var(--panel)':color(index),stroke:color(index),'stroke-width':2}))
    return art
  })
}
async function openRepository(start='',initialPath=''){
  const space=S.space
  if(!supportsHost('git')||space?.kind!=='native'){
    modal('Git repository',box('modalBody',el('p','','Open a folder in Impulse for Mac to use Git with files on disk. This browser workspace has local history and named Relay checkpoints.')),
      box('modalFoot',button('Local history',()=>{closeDialog();dispatch('history')},'secondary'),button('Impulse Relay',openConnections,'primary')))
    return
  }
  const frame=box('rl-frame gr-frame'),main=box('rl-main'),nav=box('rl-nav'),info=box('rl-info')
  const notice=span('rl-notice')
  notice.setAttribute('role','status')
  const row=(...items)=>box('rl-row',...items)
  const head=(title,...items)=>box('rl-head',el('h3','',title),grow(),...items)
  const label=(title,input)=>el('label','rl-field',span('',title),input)
  const section=(title,...items)=>box('rl-section',el('h4','',title),...items)
  const pill=(text,tone='')=>span('rl-pill '+tone,text)
  const toggle=(title,on=false)=>{
    const input=el('input');input.type='checkbox';input.checked=on
    return {input,element:el('label','rl-toggle',input,title)}
  }
  const active=()=>space===S.space&&dialog.open&&frame.isConnected
  const request=async(op,args={})=>{
    if(!active())throw Error('This project is no longer open.')
    const out=await host.request(op,{...args,root:space.root})
    if(!active())throw Error('The repository was closed.')
    return out
  }
  function note(text,bad=false){notice.textContent=text;notice.classList.toggle('danger',bad)}
  let state,tab=start,busy=false,guard,filters={},refFilter='',opDetails='',lastError=false
  const hold=fn=>{guard=fn}
  const canLeave=()=>{if(guard&&!guard())return false;guard=null;return true}
  const cancel=e=>{if(busy||!canLeave())e.preventDefault()}
  const dismiss=()=>{if(!busy&&canLeave())closeDialog()}
  const short=id=>id?.slice(0,10)||'—'
  const close=button('Close',dismiss,'secondary')
  async function run(fn){
    if(busy||!active())return
    busy=true;frame.inert=true;close.disabled=true;frame.setAttribute('aria-busy','true');note('Working…')
    try{await fn();if(notice.textContent==='Working…')note('')}
    catch(e){note(errorText(e),true)}
    finally{busy=false;frame.inert=false;close.disabled=false;frame.removeAttribute('aria-busy')}
  }
  const cmd=(name,fn,cls='secondary',glyph='')=>button(name,()=>run(fn),cls,glyph)
  const stage=async files=>{
    if(files&&space===S.space)await checkDisk(null,true)
    if(space===S.space)await refreshGit()
  }
  function patch(data){
    const area=box('vc-patch')
    area.tabIndex=0
    area.setAttribute('aria-label','Git patch')
    renderPatch(area,data.stdout??'')
    if(data.hidden)area.prepend(box('vc-message',String(data.hidden)+' unsupported files omitted.'))
    return area
  }
  function clear(...children){
    main.classList.remove('merging')
    main.replaceChildren(...children.filter(Boolean))
    main.scrollTop=0
  }
  const ctx={main,row,head,cmd,note,request,refresh,hold,stage,info,run,section,label,pill,toggle,patch,clear,review,short,
    snapshot:()=>state,open:select,active}
  function menuBar(){
    const conflicts=state.conflicts.length+state.hiddenConflicts
    const tabs=['History','Branches','Changes','Stashes','Conflicts','Worktrees']
    if(typeof renderRemotes==='function')tabs.push('Remotes','GitHub')
    nav.replaceChildren()
    for(const title of tabs){
      const b=cmd(title+(title==='Conflicts'&&conflicts?' · '+conflicts:''),()=>select(title),'secondary')
      b.setAttribute('aria-pressed',String(title===tab));nav.append(b)
    }
    info.replaceChildren(icon('branch'),el('strong','',state.branch||'Detached HEAD'),code(short(state.head)),
      pill(state.dirty?(state.files.length+state.hidden)+' changes':'Clean',state.dirty?'warn':'success'),grow())
    if(state.operation){
      info.append(pill(state.operation,'warn'))
      for(const {action,title} of cr('repository.actions',state.operation,conflicts))info.append(cmd(title,()=>review(action),action==='continue'?'primary':'secondary'))
    }
    info.append(cmd('Refresh',()=>refresh(tab),'soft','refresh'))
  }
  async function refresh(name=tab){
    if(!canLeave())return
    state=await request('gitOverview')
    if(!state.repository){
      info.replaceChildren();nav.replaceChildren()
      return clear(blank('Start version control','Track this folder with Git. You can review exactly which files to stage after initialization.',
        cmd('Initialize repository',()=>review('init'),'primary','branch')))
    }
    if(!name)name=state.conflicts.length?'Conflicts':'History'
    await select(name)
    if(initialPath&&state.conflicts.includes(initialPath)){
      const path=initialPath;initialPath=''
      await resolve(path)
    }
  }
  async function select(name){
    if(!canLeave())return
    if(!state.repository)return refresh()
    tab=name;menuBar();clear()
    if(tab==='Conflicts')conflicts()
    else if(tab==='History')await history()
    else if(tab==='Branches')refs()
    else if(tab==='Changes')changes()
    else if(tab==='Stashes')stashes()
    else if(tab==='Worktrees')worktrees()
    else if(typeof renderRemotes==='function')await renderRemotes(ctx,tab)
  }
  async function review(action,params={}){
    const args={action,...params}
    const plan=await request('gitPlan',args)
    const input=field('Confirmation','','Type '+plan.confirm)
    input.autocapitalize='none'
    const block=()=>cr('repository.reviewBlock',!!plan.files,dirty().length,!!(S.saving||space.editing||space.reading),plan.confirm||'',input.value)
    const commit=cmd('Apply action',async()=>{
      if(block())throw Error(block())
      const out=await request('gitApply',{...args,seal:plan.seal,confirmation:input.value})
      lastError=out.code!==0
      opDetails=[out.stdout,out.stderr,out.recovery?'Recovery point · '+out.recovery:''].filter(Boolean).join('\n').trim()
      await stage(out.files)
      filters={}
      await refresh(lastError?'Conflicts':action==='init'?'Changes':tab)
      if(opDetails)main.prepend(el('details','gr-report',el('summary','',lastError?'Git needs attention':'Command output'),el('pre','rl-source',opDetails)))
      note(lastError?(out.stderr||out.stdout||'Check the operation status.'):plan.title+' · Done',lastError)
    },'primary','check')
    function check(){commit.disabled=!!block();commit.title=block();note(block(),!!block())}
    input.oninput=check
    const argv=plan.commands.map(cmd=>'git '+cmd.map(v=>/\s/.test(v)?JSON.stringify(v):v).join(' ')).join('\n')
    clear(head('Review action',cmd('Cancel',()=>refresh(tab))),
      section(plan.title,box('rl-copy',plan.detail),
        plan.backup&&row(pill('Recovery point','success'),code(plan.backup)),
        el('pre','rl-source',argv),
        row(plan.confirm?label('Type '+plan.confirm+' to confirm',input):grow(),commit)),
      plan.patch&&patch(plan.patch))
    check()
  }
  const reviewButton=(name,action,args)=>cmd(name,()=>review(action,args))
  function commitButtons(id,ref=''){
    const target={id,ref}
    const choice=dropdown('History action',[
      ['merge','Merge into current branch'],['fastForward','Fast-forward only'],['rebase','Rebase current branch onto this'],
      ['pick','Cherry-pick'],['revert','Revert'],['bisect','Start bisect · known good'],
      ['soft','Reset · soft'],['mixed','Reset · mixed'],['hard','Reset · replace clean tree']
    ],'merge',()=>{})
    return row(choice,cmd('Review action',()=>review(choice.value,target),'secondary','branch'),
      cmd('New branch',()=>createAt(target,false)),cmd('Tag',()=>createAt(target,true)))
  }
  function createAt(target,tag){
    const name=field(tag?'Tag name':'Branch name','',tag?'v1.0.0':'feature/physics')
    const message=field('Tag annotation','','Leave blank for a lightweight tag')
    clear(head(tag?'Create tag':'Branch from '+short(target.id),cmd('Back',()=>select(tab))),
      section('At '+target.id,
        row(label(tag?'Tag name':'Branch name',name),tag&&label('Annotation',message),
          cmd('Review',()=>review(tag?'tag':'branch',{...target,name:name.value.trim(),message:message.value}),'primary'))))
  }
  async function inspect(id,from,ref='',title=''){
    const view=await request('gitReview',{id,...(from?{from}:{})})
    const top=head(title||'Commit '+short(id),cmd('Back',()=>select(tab)),cmd('Copy ID',()=>copyText(id)))
    if(!from&&state.head&&id!==state.head)top.append(cmd('Compare with HEAD',()=>inspect(id,state.head,ref)))
    clear(top,code((from?from+' → ':'')+id),commitButtons(id,ref),patch(view))
  }
  async function history(){
    const {scope='all',query='',author='',path='',offset=0,id=''}=filters
    const picker=dropdown('History scope',[['all','All branches'],['head','HEAD'],['reflog','Reflog'],...(id?[['commit','From '+short(id)]]:[])],scope,()=>{})
    const queryBox=field('Commit message',query,'Find a commit…','search')
    const person=field('Author',author,'Author','search')
    const f=field('History path',path,'Path in repository','search')
    const set=()=>{
      filters={query:queryBox.value,author:person.value,path:f.value,scope:picker.value,id}
      return history()
    }
    for(const x of [queryBox,person,f])x.onkeydown=e=>{if(e.key==='Enter')run(set)}
    picker.onchange=()=>run(set)
    const controls=row(picker,queryBox,person,f,cmd('Search',set,'secondary','search'),cmd('Clear',()=>{filters={};return history()},'soft'))
    const rows=box('gr-log')
    clear(head('History',state.head&&cmd('New branch',()=>createAt({id:state.head},false),'secondary','plus'),
      state.head&&cmd('New tag',()=>createAt({id:state.head},true))),controls,rows)
    if(!state.head&&!state.refs.length)return rows.append(blank('No commits yet','Stage saved files and make your first commit in Source control.',cmd('Source control',showChanges,'primary')))
    const {items,more}=await request('gitHistory',filters)
    if(!items.length)return rows.append(blank('No matching commits','Try a different branch or filter.'))
    const graph=repositoryGraph(items,!query&&!author&&!path&&scope!=='reflog')
    for(const [i,item] of items.entries()){
      const link=cmd('',()=>inspect(item.id,null,'',item.title||short(item.id)),'gr-commit')
      link.append(graph[i],box('gr-subject',span('',item.title||'Untitled'),small(item.refs||item.author)),
        span('gr-author',item.author),small(item.date),code(short(item.id)))
      link.title=item.id+'\n'+item.title+'\n'+item.refs
      link.setAttribute('aria-label','Inspect '+(item.title||short(item.id)))
      rows.append(link)
    }
    const page=delta=>{filters.offset=offset+delta;return history()}
    main.append(row(offset>0&&cmd('Newer',()=>page(-100)),grow(),small((offset+1)+'–'+(offset+items.length)),more&&cmd('Older',()=>page(100))))
  }
  const showChanges=()=>{closeDialog();return dispatch('git')}
  function refs(){
    const query=field('Filter references',refFilter,'Find a branch, tag or recovery point…','search')
    const list=box('rl-list gr-refs')
    const categories=['Local branches','Remote branches','Tags','Recovery points']
    const sorted=new Map(categories.map(k=>[k,[]]))
    const records=state.refs.map(({name,title,upstream})=>({name,title,upstream}))
    const byName=new Map(state.refs.map(r=>[r.name,r]))
    function show(){
      list.replaceChildren()
      refFilter=query.value
      const matches=refFilter?cr('repository.referenceMatches',records,refFilter):records
      for(const group of sorted.values())group.length=0
      for(const item of matches)sorted.get(cr('repository.category',item.name)).push(byName.get(item.name))
      for(const [category,group] of sorted){
        if(!group.length)continue
        const block=section(category+'  ·  '+group.length)
        let offset=0
        const more=button('Show more',()=>next(),'soft')
        function next(){
          more.remove()
          for(const r of group.slice(offset,offset+50)){
            const local=category===categories[0],remote=category===categories[1],tag=category===categories[2]
            const name=r.name.replace(/^refs\/(?:heads|tags|remotes|impulse)\//,'')
            const selected=local&&state.branch===name
            const target={id:r.peeled||r.id,ref:r.name}
            const a=cmd(name,()=>inspect(target.id,state.head||null,r.name,name),'rl-link')
            const line=row(a,selected&&pill('Current','success'),r.upstream&&pill(r.upstream),r.tracking&&pill(r.tracking,'warn'),
              grow(),code(short(target.id)),local&&!selected&&reviewButton('Switch','switch',{...target,name}),cmd('Actions',()=>reference(r,name,target,local,remote,tag)))
            block.append(line)
          }
          offset+=50
          if(offset<group.length)block.append(more)
        }
        next();list.append(block)
      }
      if(!matches.length)list.append(blank('No matching references'))
    }
    query.oninput=show
    clear(head('Branches & tags',state.head&&cmd('New branch',()=>createAt({id:state.head},false),'primary','plus'),state.head&&cmd('New tag',()=>createAt({id:state.head},true))),query,list)
    show()
  }
  function reference(r,name,target,local,remote,tag){
    const newName=field('New name',remote?name.split('/').slice(1).join('/'):'','feature/relay')
    const current=local&&state.branch===name
    clear(head(name,cmd('Back',()=>select(tab))),code(target.id),
      box('rl-copy',r.title),
      row(cmd('Show history',()=>{filters={scope:'commit',id:target.id};return select('History')}),
        cmd('Inspect commit',()=>inspect(target.id)),state.head&&cmd('Compare with HEAD',()=>inspect(target.id,state.head,r.name))),
      section('Work from this revision',commitButtons(target.id,r.name)))
    if(local)main.append(section('Local branch',row(label('New name',newName),
      cmd('Rename',()=>review('rename',{old:name,id:r.id,name:newName.value.trim()})),
      !current&&reviewButton('Delete branch','deleteBranch',{old:name,id:r.id}))))
    if(remote)main.append(row(label('Local branch name',newName),cmd('Track branch',()=>review('track',{...target,name:newName.value.trim()}))))
    if(tag)main.append(row(reviewButton('Delete tag','deleteTag',{name,id:r.id})))
  }
  function conflicts(){
    clear(head('Conflicts',state.operation&&pill(state.operation,'warn')))
    if(state.hiddenConflicts)main.append(box('rl-error',state.hiddenConflicts+' more conflicts need a Git client or the terminal.'))
    if(!state.conflicts.length&&!state.hiddenConflicts)
      main.append(blank('No unresolved files',state.operation?'Review your staged changes and use the controls above to finish.':'Your index has no unresolved entries.',cmd('Review changes',()=>select('Changes'),'primary')))
    else for(const path of state.conflicts)main.append(row(code(path),grow(),cmd('Resolve',()=>resolve(path),'primary')))
  }
  async function resolve(path){
    const model=await request('gitConflict',{path})
    renderGitConflict(ctx,model)
  }
  function changes(){
    clear(head('Changes',cmd('Review commit in Source control',showChanges,'primary','commit')))
    if(state.hidden)main.append(box('rl-copy',state.hidden+' changes outside editable source files. Review them in the terminal.'))
    for(const staged of [true,false]){
      const files=state.files.filter(f=>!state.conflicts.includes(f.path)&&(staged?![' ','?','!'].includes(f.index):![' ','!'].includes(f.worktree)))
      const list=section((staged?'Staged':'Working tree')+'  ·  '+files.length)
      for(const f of files){
        const kind=staged?f.index:f.worktree
        list.append(row(pill(kind),cmd(f.path,()=>diff(f,staged),'rl-link'),grow(),
          kind==='M'&&!f.originalPath&&cmd('Hunks',()=>hunks(f.path,staged)),
          cmd(staged?'Unstage':'Stage',()=>modify(f.path,staged))))
      }
      main.append(list)
    }
    if(state.head){
      const message=field('New commit message','','Leave blank to keep the original message')
      main.append(section('Amend the last commit',row(label('Message',message),cmd('Review amend',()=>review('amend',{message:message.value})))))
    }
  }
  function checkSaved(path){
    if(space.docs.get(path)?.dirty)throw Error('Save your changes to '+path+' first.')
  }
  async function modify(path,staged){
    if(!staged)checkSaved(path)
    const result=await request(staged?'unstage':'stage',{path})
    if(result.code)throw Error(result.stderr)
    await stage(false);await refresh()
  }
  async function diff(f,staged){
    const path=f.path
    const out=await request('gitDiff',{path,staged})
    if(out.code)throw Error(out.stderr)
    clear(head(path,cmd('Back',()=>select(tab)),cmd(staged?'Unstage':'Stage',()=>modify(path,staged),'primary')),patch(out))
  }
  async function hunks(path,staged){
    const out=await request('gitHunks',{path,staged})
    clear(head(path,cmd('Back',()=>select(tab))))
    for(const [index,stdout] of out.hunks.entries()){
      const button=cmd((staged?'Unstage':'Stage')+' hunk '+(index+1),async()=>{
        checkSaved(path)
        const response=await request('gitApplyHunk',{path,staged,index,seal:out.seal})
        if(response.code)throw Error(response.stderr)
        await stage(false);await refresh()
        note('Updated one hunk in '+path+'.')
      },'primary')
      main.append(row('Change '+(index+1),grow(),button),patch({stdout}))
    }
  }
  function stashes(){
    const message=field('Stash description','','In progress')
    const include=toggle('Include untracked files'),reinstate=toggle('Restore staged changes')
    clear(head('Stashes'),section('Save local changes',row(label('Description',message),include.element,
      cmd('Review stash',()=>review('stash',{message:message.value,include:include.input.checked}),'primary'))))
    if(!state.stashes.length)return main.append(blank('No saved stashes'))
    main.append(reinstate.element)
    for(const [index,s] of state.stashes.entries()){
      const pick=action=>review(action,{index,id:s.id,include:reinstate.input.checked})
      main.append(section(s.title,row(code('stash@{'+index+'}'),small(s.date),grow(),
        cmd('Inspect',()=>inspect(s.id)),cmd('Apply',()=>pick('applyStash')),cmd('Pop',()=>pick('popStash')),cmd('Drop',()=>pick('dropStash')))))
    }
  }
  function worktrees(){
    clear(head('Worktrees & submodules'))
    const list=section('Working copies')
    for(const item of state.worktrees)list.append(row(el('strong','',item.folder),item.here&&pill('Open','success'),item.locked&&pill('Locked'),item.prunable&&pill('Prunable','warn'),
      grow(),item.branch||'Detached HEAD',item.id&&code(short(item.id))))
    const modules=section('Submodules')
    for(const item of state.modules)modules.append(row(code(item.path),grow(),code(short(item.id))))
    if(!state.modules.length)modules.append(small('No submodules declared.'))
    main.append(list,modules,box('rl-copy','Use the Mac terminal for advanced worktree and submodule operations.'))
  }
  frame.append(info,nav,main)
  modal('Git repository',frame,box('modalFoot',notice,grow(),close),'gr-dialog')
  dialog.querySelector('.modalTitle button').onclick=dismiss
  dialog.addEventListener('cancel',cancel)
  finishDialog=()=>dialog.removeEventListener('cancel',cancel)
  await run(()=>refresh(start))
}
