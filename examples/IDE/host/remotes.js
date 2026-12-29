// The Mac host holds connection grants. The renderer only sees a destination
// stamp, read-only metadata and the preview for an explicit operation.
window.addEventListener('impulse-fetch',({detail})=>{
  if(!detail||detail.root!==S.space?.root)return
  if(detail.error)return notify('Auto-fetch stopped for '+detail.name+' · '+detail.error,'bad')
  if(detail.changed?.length){
    notify(detail.name+' · '+detail.changed.length+' updated branches','ok')
    refreshGit()
  }
})
async function renderRemotes(ctx,tab){
  const {main,row,head,cmd,note,request,refresh,stage,section,label,pill,toggle,patch,clear,review,short,snapshot,open}=ctx
  const gh=tab==='GitHub'
  const {items,warning}=await request('gitRemoteList')
  const state=snapshot()
  const pick=it=>({name:it.name,stamp:it.stamp})
  const copy=text=>box('rl-copy',text)
  const back=()=>cmd('Back',()=>open(tab))
  const branches=(prefix,list=state.refs)=>list.map(r=>r.name).filter(r=>r.startsWith(prefix)&&!r.endsWith('/HEAD')).map(r=>r.slice(prefix.length))
  const local=branches('refs/heads/')
  const remote=it=>branches('refs/remotes/'+it.name+'/')
  async function connect(it){
    const result=await request('gitRemoteTrust',pick(it))
    await refresh()
    note(result.automatic?'Connected · fetching now and every five minutes.':'Connected · manual fetch only.')
  }
  async function disconnect(it){
    await request('gitRemoteRevoke',pick(it))
    await refresh()
    note('Disconnected '+it.name+'.')
  }
  async function change(args){
    const plan=await request('gitRemotePlan',args)
    const removing=args.action==='remove'
    const value=field('Confirm remote name','','Type '+args.name)
    const save=cmd(removing?'Remove remote':'Add remote',async()=>{
      await request('gitRemoteEdit',{...args,seal:plan.seal,confirmation:value.value})
      await refresh()
      note(plan.title+' · Done')
    },'primary')
    value.oninput=()=>{save.disabled=value.value!==args.name}
    if(removing)value.oninput()
    clear(head('Review destination',back()),section(plan.title,code(plan.address),copy(plan.detail),
      row(removing?label('Confirm the remote name',value):grow(),save)))
  }
  function add(){
    const name=field('Remote name',items.some(it=>it.name==='origin')?'upstream':'origin')
    const address=field('Remote address','','https://github.com/owner/project.git')
    clear(head('Add a remote',back()),section('Git destination',
      label('Name',name),label('Address',address),
      copy('Use HTTPS, git over SSH, or the full path to a local repository. Keep credentials in Keychain or your SSH agent.'),
      row(grow(),cmd('Review remote',()=>change({action:'add',name:name.value.trim(),address:address.value.trim()}),'primary'))))
  }
  async function fetchNow(it,prune){
    const result=await request('gitFetch',{...pick(it),prune})
    await stage(false)
    await refresh()
    const lines=result.changed
    note(result.name+' · '+result.count+' branches · '+lines.length+' updated')
    if(lines.length)main.prepend(section('Updated tracking branches',copy(lines.join(' · '))))
  }
  function pull(it){
    const published=remote(it)
    if(!published.length)throw Error('Fetch this remote first to list its branches.')
    const current=state.refs.find(r=>r.name==='refs/heads/'+state.branch)
    const upstream=current?.upstream?.replace('refs/remotes/','').replace(it.name+'/','')
    const which=[upstream,state.branch,'main'].find(v=>published.includes(v))||published[0]
    const source=dropdown('Pull from branch',published,which,()=>{})
    const how=dropdown('Pull method',[['fastForward','Fast-forward only'],['merge','Merge'],['rebase','Rebase']],'fastForward',()=>{})
    const plan=async()=>{
      await request('gitFetch',{...pick(it),prune:false,branch:source.value})
      const fresh=await request('gitOverview')
      if(fresh.head!==state.head||fresh.branch!==state.branch)throw Error('Your active branch changed. Refresh before pulling.')
      const ref='refs/remotes/'+it.name+'/'+source.value
      const target=fresh.refs.find(r=>r.name===ref)
      if(!target)throw Error('This branch disappeared. Fetch with prune and choose another.')
      if(target.id===fresh.head)return note('Already up to date.')
      return review(how.value,{ref,id:target.id})
    }
    clear(head('Pull from '+it.name,back()),code(it.address),section('Update '+state.branch,
      row(label('Remote branch',source),label('Integrate using',how)),copy('Fetch first, then review the exact commit and working tree changes.'),
      row(grow(),cmd('Fetch and review',plan,'primary'))))
  }
  function push(it,defaults={}){
    const origin=defaults.source||[state.branch].filter(x=>local.includes(x))[0]||local[0]
    const target=field('Destination branch',defaults.destination||origin)
    const source=dropdown('Local branch',local,origin,value=>{target.value=value})
    const force=toggle('Allow force with lease',defaults.force||false)
    const preview=async()=>{
      const args={...pick(it),source:source.value,destination:target.value.trim(),force:force.input.checked}
      const plan=await request('gitPushPlan',args)
      const outgoing=section((plan.old?'Outgoing commits':'New branch · commits outside known remote history')+' · '+plan.count)
      for(const commit of plan.commits)outgoing.append(row(code(short(commit.id)),span('gr-name',commit.title),grow(),small(commit.author+' · '+commit.date)))
      if(plan.count>plan.commits.length)outgoing.append(small('Showing the newest '+plan.commits.length+' commits.'))
      const connected=section('Connected projects')
      const findings=box('rl-block')
      let tested=null
      async function runImpact(){
        tested=null
        findings.replaceChildren(copy('Checking both commits against the same saved projects…'))
        try{
          const data=await request('relay',{action:'outgoing',base:plan.old||'new',head:plan.head})
          if(data.head!==plan.head||data.base!==(plan.old||'new'))throw Error('The selected commits changed. Preview this push again.')
          showImpact(data)
          tested=data.revision
        }catch(error){findings.replaceChildren(copy(errorText(error)));throw error}
      }
      connected.append(row(cmd('Check connected projects',runImpact),small('Checks selected files on this Mac. Nothing is uploaded.')),findings)
      function showImpact(data){
        const {checks,projects,affected,previous,unselected,testChanges}=data
        const changed=data.changes.flatMap(c=>c.files)
        const missing=projects.flatMap(p=>p.missing.map(name=>p.id+'/'+name))
        const gaps=[...new Set(affected.flatMap(c=>c.gaps.map(g=>g.reason)))]
        const lost=testChanges.filter(t=>t.after==null).length
        const results=checks.map(({state,passed,failed})=>({state,passed,failed}))
        const verdict=cr('connections.outgoing',changed.length?results:[],missing.length,unselected,gaps.length,lost)
        const detail=(title,...items)=>el('details','rl-detail',el('summary','',title),...items)
        const state=x=>x==null?'Absent':x?'Passed':'Failed'
        const testName=s=>s.split('/').at(-1).replace('.test:', ' · ')
        const count=(n,noun)=>n+' '+noun+(n===1?'':'s')
        const total=key=>checks.reduce((sum,c)=>sum+c[key],0)
        const links=list=>[...new Set(list.flatMap(c=>c.dependents.map(route=>route.join(' → '))))]
        const current=links(affected),past=links(previous).filter(path=>!current.includes(path))
        const names=new Map()
        for(const hit of affected)for(const test of hit.tests){
          const key=[test.project,test.name].join('/')
          if(!names.has(key)||test.via.length>names.get(key).via.length)names.set(key,test)
        }
        findings.replaceChildren(row(pill(verdict.label,verdict.tone),span('gr-name',data.project+' · '+short(data.head)),
          grow(),small(total('passed')+' passed · '+total('failed')+' failed across '+count(projects.length,'project'))))
        if(!plan.old)findings.append(copy('New branch. All selected files in the commit are included. There is no previous branch to compare.'))
        if(data.differentFromLive.length)findings.append(row(pill('Saved edits differ','warn'),copy('Checked committed content for '+data.differentFromLive.join(', ')+'.')))
        if(missing.length)findings.append(copy('Missing from the candidate or its saved dependencies · '+missing.join(', ')))
        if(unselected)findings.append(copy('Paths outside Relay’s selection · '+unselected+'. Review them in Git.'))
        for(const check of checks)if(check.error||check.reason)findings.append(copy(check.projects.join(', ')+' · '+(check.error?.message||check.reason)))
        for(const route of current)findings.append(row(pill('Downstream'),code(route)))
        for(const route of past)findings.append(row(pill('Previous path','warn'),code(route)))
        for(const t of testChanges)findings.append(row(pill(state(t.before)+' → '+state(t.after),t.after==null?'warn':t.after?'success':'danger'),code(testName(t.name))))
        for(const gap of gaps)if(gap)findings.append(copy(gap))
        if(names.size)findings.append(detail('Affected tests · '+names.size,...[...names.values()].map(test=>
          row(pill(state(test.passed),test.passed?'success':'danger'),code(testName(test.name)),small(test.via.length?test.via.map(testName).join(' → '):test.evidence)))))
        findings.append(detail('Saved workspace · '+short(data.revision)+' · '+count(changed.length,'changed source'),
          ...projects.map(p=>row(pill(p.id===data.project?'Outgoing':'Saved'),code(p.id),small(p.git?.oid||'Relay history'))),
          ...changed.map(f=>row(pill(cr('connections.delta',f.before||'',f.after||'')),code(f.path))),
          copy('Pinned Relay version '+data.revision),copy('Compiler '+data.compiler)))
      }
      const typed=field('Confirm destination branch','','Type '+plan.destination)
      const block=()=>cr('repository.pushBlock',plan.same,plan.rewrite,args.force,args.destination,typed.value)
      const submit=cmd('Push to '+plan.name,async()=>{
        if(block())throw Error(block())
        if(tested){
          const current=await request('relay',{action:'current'})
          if(current.id!==tested){
            findings.prepend(row(pill('Workspace changed','warn'),small('Check connected projects again to refresh this preview.')))
            throw Error('The saved workspace changed. Check connected projects again before pushing.')
          }
        }
        const response=await request('gitPush',{...args,seal:plan.seal,confirmation:typed.value})
        await stage(false)
        await refresh()
        note('Pushed '+short(response.head)+' to '+response.name+'/'+response.destination+(response.updated?'':' · Fetch to refresh your tracking branches.'))
      },'primary')
      function check(){
        const reason=block()
        submit.disabled=!!reason||!plan.allowed
        note(reason,!!reason&&!plan.same)
      }
      typed.oninput=check
      clear(head('Push preview',cmd('Edit push',()=>push(it,args))),
        section(plan.source+' → '+plan.name+'/'+plan.destination,code(plan.address),
          row(pill('From'),code(plan.old||'New branch')),row(pill('To','success'),code(plan.head)),
          plan.rewrite&&copy('Replacing this branch would remove '+plan.lost+' commits from its history.'),
          copy('Git sends committed history, including any files outside the editor’s file list. Uncommitted changes stay here.'),
          row(plan.rewrite&&args.force?label('Confirm branch name',typed):grow(),submit)),
        !plan.same&&connected,outgoing,plan.patch&&patch(plan.patch))
      check()
    }
    clear(head('Push to '+it.name,back()),code(it.address),section('Choose branches',
      row(label('Local branch',source),label('Destination branch',target)),force.element,
      copy('Impulse checks the destination before pushing. A changed branch requires a new preview.'),
      row(grow(),cmd('Preview push',preview,'primary'))))
  }
  const list=gh?items.filter(it=>it.github):items
  clear(head(gh?'GitHub pull requests':'Git remotes',gh?cmd('Manage remotes',()=>open('Remotes')):cmd('Add remote',add,'primary','plus')),
    warning&&copy(warning),gh?copy('Uses GitHub CLI on this Mac. For a new account, run gh auth login --hostname github.com in the terminal.'):
      copy('Connect only to destinations you trust. Auto-fetch updates tracking branches while the project is open. Pull and push always wait for review.'))
  if(!list.length)main.append(blank(gh?'No github.com remote':'No remotes configured',gh?'Add a GitHub repository in Remotes to get started.':'Add a remote for sharing commits. Your local history works offline.'))
  for(const it of list){
    if(it.blocked||warning){main.append(section(it.name,copy(it.blocked||warning)));continue}
    const status=pill(cr('repository.remoteLabel',!!it.trusted,!!it.automatic),it.trusted?'success':'')
    const actions=row(status,grow())
    const entry=section(gh?it.github:it.name,code(it.address),actions)
    if(!gh)actions.append(cmd('Remove',()=>change({...pick(it),action:'remove'})))
    if(it.trusted){
      actions.append(cmd('Disconnect',()=>disconnect(it)))
      if(gh){
        actions.append(cmd('Pull requests',()=>renderPullRequests(ctx,it,remote(it)),'primary'))
      }else{
        const prune=toggle('Prune deleted branches')
        entry.append(row(prune.element,grow(),cmd('Fetch',()=>fetchNow(it,prune.input.checked)),
          state.head&&state.branch&&cmd('Pull…',()=>pull(it)),local.length>0&&cmd('Push…',()=>push(it),'primary')))
      }
    }else actions.append(cmd('Connect…',()=>connect(it),'primary'))
    main.append(entry)
  }
}
