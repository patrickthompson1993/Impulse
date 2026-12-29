// Version control is a view of the selected native workspace. Never substitute
// example Git state for browser projects or reuse replies after a folder switch.
const {versionControl,refreshGit,renderPatch}=(()=>{
  const native=()=>supportsHost('git')&&S.space?.kind==='native'
  const live=g=>native()&&S.git===g&&g.root===(S.space.root||'')
  async function request(g,op,args={}){
    if(!live(g))throw Error('The project changed. Reopen source control for this folder.')
    return host.request(op,g.root?{...args,root:g.root}:args)
  }
  const conflict=f=>['DD','AU','UD','UA','DU','AA','UU'].includes(f.index+f.worktree)
  const staged=f=>!conflict(f)&&![' ','?','!'].includes(f.index)
  const changed=f=>!conflict(f)&&![' ','!'].includes(f.worktree)
  const names={M:'Modified',A:'Added',D:'Deleted',C:'Copied',R:'Renamed',U:'Conflict',T:'Type changed','?':'Untracked'}
  function state(){
    const root=S.space.root||''
    if(S.git?.root!==root)S.git={root,branch:'',files:[],hidden:0,ready:false,busy:false,log:null,view:'changes',draft:'',folded:new Set(),versions:new WeakMap()}
    return S.git
  }
  const result=out=>{
    if(out.code!==0)throw Error(out.stderr?.trim()||out.stdout?.trim()||'Git could not complete that action.')
    return out.stdout
  }
  const focusLabel=node=>node.getAttribute('aria-label')||node.textContent
  function redraw(g){
    if(!live(g))return
    if(S.layout.side==='git'){
      const old=$('#side .vc-list')?.scrollTop||0
      const panel=$('#side .vc'),focus=document.activeElement
      const restore=panel?.contains(focus)
      if(restore&&focus.matches('button,summary'))g.focusLabel=focusLabel(focus)
      renderSide()
      const list=$('#side .vc-list')
      if(list)list.scrollTop=old
      // Re-rendering the list must not lose keyboard focus or steal it back
      // if the developer returned to the editor while Git was running.
      if(restore){
        const next=$('#side .vc')
        const target=!g.busy&&g.focusLabel&&[...next.querySelectorAll('button:enabled,summary')].find(n=>focusLabel(n)===g.focusLabel)
        ;(target||next).focus({preventScroll:true})
      }
      if(!g.busy)g.focusLabel=null
    }
    statusBar()
  }
  async function refreshGit(){
    if(!native())return
    const g=state()
    if(g.busy)return
    g.busy=true;g.error='';g.log=null;g.logError=''
    redraw(g)
    try{
      const status=await request(g,'gitStatus')
      if(!live(g))return
      Object.assign(g,status,{ready:true})
      if(g.view==='log'){
        const out=await request(g,'gitLog')
        if(!live(g))return
        if(out.code&&/does not have any commits yet|no commits yet/i.test(out.stderr))g.log=[]
        else if(out.code)g.logError=out.stderr.trim()||'Unable to read the branch history.'
        else {
          g.logError=''
          g.log=result(out).split('\n').filter(Boolean).map(line=>{
            const [hash,date,author,...title]=line.split('\t')
            return {hash,date,author,title:title.join(' ')}
          })
        }
      }
    }catch(err){
      if(!live(g))return
      g.ready=false;g.files=[];g.branch='';g.error=errorText(err)
    }finally{
      g.busy=false;redraw(g)
    }
  }
  function localLinks(){
    return box('vc-links',
      button('Local history',()=>dispatch('history'),'soft','clock'),
      button('Export project',()=>dispatch('export'),'soft','download'))
  }
  function saveWarning(path){
    return !!S.space.docs.get(path)?.dirty
  }
  // Buffer revisions change as the user types. Disk versions change only
  // after a save or reload. Batch multi-file saves into one status request.
  function checkSaves(g){
    if(!g.ready||g.busy||S.saving)return
    let saved=false
    for(const doc of S.space.docs.values()){
      if(!doc.loaded)continue
      if(g.versions.has(doc)&&g.versions.get(doc)!==doc.version)saved=true
      g.versions.set(doc,doc.version)
    }
    if(saved)queueMicrotask(()=>{if(live(g)&&!g.busy)refreshGit().catch(fault)})
  }
  async function change(g,path,isStaged){
    if(!live(g)||g.busy)return
    if(!isStaged&&saveWarning(path)){
      notify('Save '+fileName(path)+' before staging it.','bad')
      return
    }
    g.busy=true;redraw(g)
    try{
      result(await request(g,isStaged?'unstage':'stage',{path}))
      if(live(g))notify((isStaged?'Unstaged ':'Staged ')+fileName(path),'ok')
    }catch(err){if(live(g))fault(err)}
    finally{
      g.busy=false
      if(live(g))await refreshGit()
    }
  }
  function badge(f,isStaged){
    const letter=conflict(f)?'U':isStaged?f.index:f.worktree
    const node=span('vc-mark vc-'+(letter==='?'?'new':letter),letter)
    node.title=names[letter]||letter
    return node
  }
  function changeRow(g,f,isStaged){
    const {path,originalPath}=f,mark=badge(f,isStaged)
    const merge=conflict(f)&&typeof openRepository==='function'
    const name=button('',()=>merge?openRepository('Conflicts',path):review(g,f,isStaged,false),'vc-file')
    const label=(isStaged?'Staged':'Working tree')+' diff for '+path
    name.setAttribute('aria-label',label)
    name.title=mark.title+' · '+(originalPath?originalPath+' → ':'')+path
    name.append(mark,box('vc-path',span('',fileName(path)),dirname(path)&&small(dirname(path))))
    if(merge)return box('vc-change',name,ib('Resolve '+path,'branch',()=>openRepository('Conflicts',path)))
    const action=ib((isStaged?'Unstage ':'Stage ')+path,isStaged?'minus':'plus',()=>change(g,path,isStaged))
    const unsaved=!isStaged&&saveWarning(path)
    action.disabled=g.busy||unsaved
    name.disabled=g.busy
    if(unsaved)action.title='Save this file before staging'
    return box('vc-change',name,action)
  }
  function group(g,title,files,isStaged=false){
    if(!files.length)return null
    const group=el('details','vc-group',
      el('summary','',icon('right'),title,grow(),span('vc-count',String(files.length))))
    group.open=!g.folded.has(title)
    group.ontoggle=()=>{if(group.isConnected)group.open?g.folded.delete(title):g.folded.add(title)}
    // Render long working trees in pages. Keep the complete change list for review.
    let at=0
    const more=button('Show more',next,'textBtn')
    function next(){
      more.remove()
      const page=files.slice(at,at+100)
      for(const file of page)group.append(changeRow(g,file,isStaged))
      at+=page.length
      if(at<files.length)group.append(more)
    }
    next()
    return group
  }
  // Every request is tied to the same root and dialog instance. No ref,
  // filename or commit text is parsed as markup or a shell command.
  function inspector(g,title,label){
    const header=box('vc-reviewhead',icon('branch'),span('vc-branch',label))
    const patch=box('vc-patch'),feedback=box('vc-feedback')
    patch.tabIndex=0
    patch.setAttribute('role','region')
    patch.setAttribute('aria-label',title)
    feedback.setAttribute('role','status')
    patch.append(box('vc-message','Reading local history…'))
    const content=box('vc-body',header,patch,feedback)
    const footer=box('modalFoot',button('Close',closeDialog,'secondary'))
    const valid=()=>live(g)&&dialog.open&&content.isConnected
    const note=value=>{feedback.textContent=value}
    const error=err=>{if(valid()){patch.replaceChildren();note(errorText(err))}}
    const paint=data=>{
      const text=result(data)
      renderPatch(patch,text)
      patch.scrollLeft=patch.scrollTop=0
      const summary=data.files+' editable '+(data.files===1?'file':'files')+
        (data.hidden?' · '+data.hidden+' outside the editor':'')
      header.querySelector('small')?.remove()
      header.append(small(summary))
    }
    modal(title,content,footer,'vc-review')
    return {content,footer,patch,header,note,error,valid,paint}
  }
  async function inspect(g,id){
    const view=inspector(g,'Commit details',id.slice(0,10))
    try{
      const data=await request(g,'gitInspect',{id})
      if(!view.valid())return
      view.header.append(span('vc-branch',data.title),grow())
      view.paint(data)
      view.patch.focus()
    }catch(err){view.error(err)}
  }
  async function blame(g,path){
    const view=inspector(g,'Line authors',path+' · HEAD')
    try{
      const {lines}=await request(g,'gitBlame',{path})
      if(!view.valid())return
      const panel=view.patch
      const more=button('More lines',append,'soft')
      let n=0
      function append(){
        more.remove()
        const page=document.createDocumentFragment(),limit=Math.min(n+400,lines.length)
        for(;n<limit;n++){
          const entry=lines[n],first=n===0||entry.id!==lines[n-1].id
          const date=new Date(entry.time*1000)
          const message=entry.author+' · '+(isNaN(date)?'':date.toLocaleDateString())+' · '+entry.title
          const link=button('',()=>inspect(g,entry.id),'vc-credit'+(first?' first':''))
          link.title=message
          link.setAttribute('aria-label','Inspect line '+(n+1)+' · '+message)
          link.append(code(entry.id.slice(0,8)),span('',entry.author))
          page.append(box('vc-line',link,span('vc-number',String(n+1)),span('vc-source',entry.source||' ')))
        }
        panel.append(page)
        if(n<lines.length)panel.append(more)
      }
      panel.replaceChildren()
      append()
      if(!lines.length)panel.append(box('vc-message','This file has no committed lines.'))
      view.note('Showing the last commit of this file. Select a name to see its patch.')
      panel.focus()
    }catch(err){view.error(err)}
  }
  async function branches(g){
    if(g.busy||!g.ready)return
    const view=inspector(g,'Local branches',g.branch)
    const {content,footer,patch,header,valid,note}=view
    try{
      const state=await request(g,'gitBranches')
      if(!valid())return
      const {head,branch,heads,clean}=state
      const others=heads.filter(row=>row.name!==branch)
      const block=()=>cr('projects.branchBlock',dirty().length,clean,!!(g.busy||S.saving||S.space.editing||S.space.reading))
      const fresh=el('input','vc-name')
      fresh.placeholder='feature/velocity'
      fresh.maxLength=240
      fresh.spellcheck=false
      fresh.setAttribute('aria-label','New local branch')
      const create=button('Create and switch',()=>changeHead(true),'soft','plus')
      const apply=button('Switch branch',()=>changeHead(false),'primary','branch')
      const pick=dropdown('Compare with',others.map(item=>[item.name,item.name+'  ·  '+item.id.slice(0,8)]),others[0]?.name||'',compare)
      const newRow=box('vc-new',fresh,create)
      header.replaceChildren(icon('branch'),span('vc-branch',branch+' · '+head.slice(0,8)),grow())
      content.insertBefore(newRow,header)
      if(others.length){
        content.insertBefore(el('label','vc-compare','Compare with',pick),patch)
        footer.append(apply)
      }
      footer.prepend(small('Local only · no pull or push'),grow())
      let ticket=0,sending=false,pending=false,reviewed=null
      function controls(){
        create.disabled=sending||!!block()||!fresh.value.trim()
        apply.disabled=sending||!!block()||pending||!reviewed||!!fresh.value.trim()
      }
      fresh.oninput=controls
      fresh.onkeydown=e=>{if(e.key==='Enter'&&!create.disabled){e.preventDefault();create.click()}}
      async function compare(){
        const selected=others.find(h=>h.name===pick.value)
        const token=++ticket
        reviewed=null
        note(block())
        if(!selected){
          patch.replaceChildren(blank('One local branch','Create another branch to start a comparison.'))
          controls();return
        }
        pending=true;controls()
        patch.replaceChildren(box('vc-message','Comparing commits…'))
        try{
          const data=await request(g,'gitCompare',{head,branch,name:selected.name,id:selected.id})
          if(!valid()||ticket!==token)return
          view.paint(data)
          reviewed=selected
          note(block()||'Lines in green come from '+selected.name+'.')
        }catch(err){if(token===ticket)view.error(err)}
        finally{if(token===ticket){pending=false;controls()}}
      }
      async function changeHead(make){
        if(!valid()||sending||!make&&(!reviewed||pending))return
        if(block()){note(block());return}
        const target=make?{name:fresh.value.trim(),create:true}:{name:reviewed.name,id:reviewed.id}
        if(!target.name)return
        sending=true;ticket++;g.busy=true
        fresh.disabled=pick.disabled=true
        for(const btn of dialog.querySelectorAll('button'))btn.disabled=true
        const guard=e=>e.preventDefault()
        dialog.addEventListener('cancel',guard)
        note('Switching to '+target.name+'…')
        let switched=false
        try{
          result(await request(g,'gitSwitch',{head,branch,...target}))
          switched=true
          if(!live(g))return
          if(valid())closeDialog()
          await checkDisk(null,true)
          if(live(g))notify('Switched to '+target.name,'ok')
        }catch(err){
          if(valid())note(errorText(err))
          else if(live(g))fault(err)
        }finally{
          dialog.removeEventListener('cancel',guard)
          g.busy=false;sending=false
          if(valid()){
            fresh.disabled=pick.disabled=false
            for(const btn of dialog.querySelectorAll('button'))btn.disabled=false
            controls()
          }
          if(switched&&live(g))await refreshGit()
        }
      }
      await compare()
      if(valid())(others.length?pick:fresh).focus()
    }catch(err){view.error(err)}
  }
  function branchLog(g,list){
    const path=current()?.path
    if(path)list.append(button('Line authors · '+fileName(path),()=>blame(g,path),'soft vc-authors','branch'))
    if(g.logError)return list.append(box('vc-message bad',g.logError))
    if(g.log==null)return list.append(box('vc-message','Reading local history…'))
    if(!g.log.length)return list.append(blank('No commits yet','Stage a file to create the first commit.'))
    for(const entry of g.log){
      const item=button('',()=>inspect(g,entry.hash),'vc-commit')
      item.title='Inspect commit '+entry.hash.slice(0,8)
      item.append(icon('commit'),
        box('',el('strong','',entry.title),small(entry.author),row(code(entry.hash.slice(0,8)),grow(),small(entry.date))))
      list.append(item)
    }
  }
  function navigateChanges(e){
    if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||e.target.matches('.vc-list'))return
    const body=e.currentTarget
    if(e.key==='ArrowLeft'||e.key==='ArrowRight'){
      const right=e.key==='ArrowRight'
      if(e.target.matches('summary'))e.target.parentElement.open=right
      else if(e.target.matches('.vc-nav button')){
        const tab=body.querySelector(right?'.vc-nav button:last-child':'.vc-nav button:first-child')
        tab.focus();tab.click()
      }else return
    }else{
      if(!['Home','End','ArrowDown','ArrowUp'].includes(e.key))return
      const items=[...body.querySelectorAll('.vc-head button:enabled,.vc-nav button:enabled,.vc-local button:enabled,summary,.vc-group[open] .vc-file:enabled,.vc-list[tabindex],.vc-list .vc-commit,.vc-list .vc-authors,.vc-foot button:enabled')]
      const i=items.indexOf(e.target.closest('.vc-change')?.querySelector('.vc-file')||e.target)
      const next=e.key==='Home'?0:e.key==='End'?items.length-1:e.key==='ArrowDown'?i+1:i<0?items.length-1:i-1
      items[Math.max(0,Math.min(next,items.length-1))]?.focus()
    }
    e.preventDefault()
  }
  function versionControl(){
    const body=box('vc')
    body.tabIndex=-1
    body.setAttribute('aria-label','Source control')
    body.setAttribute('role','region')
    body.onkeydown=navigateChanges
    if(!native()){
      body.append(box('vc-local',icon('branch'),el('strong','','Local workspace'),
        el('p','',host?'Open a Git repository to review and commit files.':
          'Browse saved edits here. To stage and commit files, open your repository in Impulse for Mac.'),
        host&&button('Open folder',()=>dispatch('openFolder'),'primary','folder'),localLinks(),
        typeof openConnections==='function'&&button('Impulse Relay',openConnections,'secondary','pulse')))
      return body
    }
    const g=state()
    checkSaves(g)
    if(!g.ready&&!g.error&&!g.busy)queueMicrotask(()=>{if(live(g)&&!g.busy&&!g.ready&&!g.error)refreshGit().catch(fault)})
    const refresh=ib('Refresh Git status','refresh',refreshGit)
    refresh.disabled=g.busy
    const branch=button(g.branch||'Local Git',()=>branches(g),'vc-branch')
    branch.disabled=g.busy||!g.ready
    branch.setAttribute('aria-label','Manage local branches')
    branch.title='Compare or switch local branches · '+g.branch
    body.setAttribute('aria-busy',String(g.busy))
    body.append(box('vc-head',icon('branch'),branch,grow(),typeof openRepository==='function'&&ib('Git repository','commit',()=>openRepository()),typeof openConnections==='function'&&ib('Impulse Relay','pulse',openConnections),refresh))
    if(!g.ready){
      body.append(g.error?box('vc-local',el('strong','','Git unavailable'),el('p','',g.error),
        button('Open folder',()=>dispatch('openFolder'),'primary','folder'),localLinks()):box('vc-message','Reading working tree…'))
      return body
    }
    const nav=box('vc-nav'),list=box('vc-list')
    for(const [id,title] of [['changes','Changes'],['log','Branch log']]){
      const tab=button(title,()=>{
        if(g.busy||g.view===id)return
        g.view=id
        if(id==='log'&&!g.log)return refreshGit()
        redraw(g)
      })
      tab.setAttribute('aria-pressed',String(g.view===id));tab.disabled=g.busy
      nav.append(tab)
    }
    body.append(nav,list)
    if(g.view==='log'){list.tabIndex=0;list.setAttribute('aria-label','Branch history');branchLog(g,list);return body}
    const index=g.files.filter(staged),tree=g.files.filter(changed),conflicts=g.files.filter(conflict)
    const count=dirty().length
    if(count){
      const save=button('Save all',()=>saveDocs(dirty()),'textBtn')
      save.disabled=g.busy
      list.append(box('vc-unsaved',count+' unsaved',grow(),save))
    }
    if(conflicts.length)list.append(box('vc-message bad','Choose a file to resolve and stage its conflicts.'))
    for(const section of [group(g,'Conflicts',conflicts),group(g,'Staged',index,true),group(g,'Working tree',tree)])
      if(section)list.append(section)
    if(!g.files.length)list.append(box('vc-clean',icon('check'),g.hidden?'No editable changes':'Working tree clean'))
    if(g.hidden)list.append(box('vc-message',g.hidden+' '+(g.hidden===1?'change is':'changes are')+' outside editable text files. Review in your Git client.'))
    const submit=button('Review commit',()=>review(g,index[0],true,true),'primary','commit')
    submit.disabled=g.busy||!index.length||!!conflicts.length
    submit.title=conflicts.length?'Resolve conflicts first':index.length?'Review staged files before committing':'Stage a file using +'
    body.append(box('vc-foot',submit,small(index.length?index.length+' staged · local commit':'Use + to stage a saved file.')))
    return body
  }
  // Keep patch text untrusted, including lines that happen to look like markup.
  // hunk headers give the two starting line numbers for the gutter.
  function renderPatch(view,text){
    view.replaceChildren()
    if(!text)return view.append(blank('No text changes','Refresh to check for a newer version.'))
    const lines=text.split('\n')
    if(lines.at(-1)==='')lines.pop()
    let from=null,to=null,at=0
    const more=button('Show more lines',next,'soft')
    function next(){
      more.remove()
      const frame=document.createDocumentFragment()
      const end=Math.min(at+1000,lines.length)
      for(;at<end;at++){
        const line=lines[at],hunk=line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
        let kind='meta',old='',now=''
        if(hunk){from=Number(hunk[1]);to=Number(hunk[2]);kind='hunk'}
        else if(line.startsWith('diff --git ')){from=to=null}
        else if(from!==null&&line.startsWith('+')){kind='add';now=to++}
        else if(from!==null&&line.startsWith('-')){kind='del';old=from++}
        else if(from!==null&&line.startsWith(' ')){kind='plain';old=from++;now=to++}
        const gutter=span('vc-gutter',span('',old),span('',now))
        gutter.setAttribute('aria-hidden','true')
        frame.append(box('vc-line vc-'+kind,gutter,span('vc-source',line||' ')))
      }
      view.append(frame)
      if(at<lines.length)view.append(more)
    }
    next()
  }
  function fingerprint(status){
    return JSON.stringify([status.branch,status.indexVersion,status.files.filter(staged).map(f=>[f.path,f.index,f.originalPath])])
  }
  function review(g,initial,isStaged,commit){
    if(!live(g)||g.busy||!initial)return
    const files=commit?g.files.filter(staged):[initial]
    const previous=fingerprint(g)
    const header=box('vc-reviewhead',icon('branch'),span('vc-branch',g.branch),grow())
    const patch=box('vc-patch'),feedback=box('vc-feedback')
    patch.tabIndex=0
    patch.setAttribute('role','region')
    patch.setAttribute('aria-label','File changes')
    feedback.setAttribute('role','status')
    const content=box('vc-body',header,patch,feedback)
    const footer=box('modalFoot',button('Cancel',closeDialog,'secondary'))
    const actions=[],seen=new Map()
    let current=initial,ticket=0,pending=false,sending=false
    const valid=()=>live(g)&&dialog.open&&content.isConnected
    const buttonText=commit?'Commit locally':isStaged?'Unstage file':'Stage file'
    const apply=button(buttonText,submit,'primary',commit?'commit':isStaged?'minus':'plus')
    const note=message=>{feedback.textContent=message}
    function enabled(){
      apply.disabled=pending||sending||g.busy||!live(g)||!g.ready||(commit?!g.draft.trim():!isStaged&&saveWarning(current.path))
    }
    async function inspect(f){
      const id=++ticket
      current=f;pending=true;enabled()
      patch.setAttribute('aria-label','Diff for '+f.path)
      patch.replaceChildren(box('vc-message','Reading changes…'))
      note('')
      try{
        const text=result(await request(g,'gitDiff',{path:f.path,staged:isStaged}))
        if(!valid()||id!==ticket)return
        if(!g.indexVersion)seen.set(f.path,text)
        renderPatch(patch,text);patch.scrollTop=patch.scrollLeft=0
        if(saveWarning(f.path))note('Only saved changes are shown. The editor has unsaved edits.')
        pending=false;enabled()
      }catch(err){
        if(!valid()||id!==ticket)return
        patch.replaceChildren()
        note(errorText(err))
      }
    }
    async function submit(){
      if(!valid()||apply.disabled||sending||g.busy)return
      if(!commit){closeDialog();return change(g,current.path,isStaged)}
      sending=true
      for(const item of actions)item.disabled=true
      g.busy=true;enabled();redraw(g)
      note('Checking staged files…')
      try{
        const latest=await request(g,'gitStatus')
        if(!valid())return
        const outdated='Staged changes have moved. Close this review and check them again.'
        if(previous!==fingerprint(latest)||latest.files.some(conflict))throw Error(outdated)
        // Older hosts lack an index version. Recheck previews there as well.
        if(!latest.indexVersion)for(const [path,text] of seen){
          if(!valid())return
          const next=result(await request(g,'gitDiff',{path,staged:true}))
          if(next!==text)throw Error(outdated)
        }
        if(!valid())return
        note('Committing locally…')
        const message=g.draft.trim()
        const guard=e=>e.preventDefault()
        const dismiss=[dialog.querySelector('.modalTitle .ib'),footer.querySelector('.secondary')]
        for(const button of dismiss)button.disabled=true
        dialog.addEventListener('cancel',guard)
        try{
          const args=latest.indexVersion?{message,indexVersion:latest.indexVersion}:{message}
          result(await request(g,'commit',args))
        }finally{
          dialog.removeEventListener('cancel',guard)
          for(const button of dismiss)button.disabled=false
        }
        if(!live(g))return
        g.draft=''
        if(valid())closeDialog()
        notify('Committed on '+latest.branch,'ok')
      }catch(err){
        if(valid())note(errorText(err))
        else if(live(g))fault(err)
      }finally{
        g.busy=false
        if(live(g))await refreshGit()
        sending=false
        for(const item of actions)item.disabled=false
        enabled()
      }
    }
    if(commit){
      const title=files.length+' staged '+(files.length===1?'file':'files')
      header.append(small(title))
      const choice=dropdown('Staged file',files.map(f=>[f.path,f.index+'  '+(f.originalPath?f.originalPath+' → ':'')+f.path]),initial.path,
        path=>inspect(files.find(f=>f.path===path)))
      const message=el('textarea','vc-input')
      message.placeholder='Describe what changed'
      message.rows=2
      message.maxLength=4096
      message.value=g.draft
      message.setAttribute('aria-label','Commit message')
      message.oninput=()=>{g.draft=message.value;enabled()}
      content.insertBefore(choice,patch)
      content.append(el('label','vc-label','Commit message',message))
      actions.push(message,choice)
      footer.prepend(small('Only staged files · no push'),grow())
    }else{
      header.append(badge(initial,isStaged),span('vc-branch',initial.path))
      if(S.space.docs.has(initial.path)&&initial.worktree!=='D'&&initial.index!=='D')
        footer.prepend(button('Open file',()=>{if(valid()){closeDialog();return openDoc(initial.path)}},'soft','file'),grow())
    }
    footer.append(apply)
    modal(commit?'Review commit':isStaged?'Staged diff':'Working tree diff',content,footer,'vc-review')
    inspect(initial).catch(fault)
    if(commit)content.querySelector('textarea').focus()
    else patch.focus()
  }
  window.addEventListener('focus',()=>{
    if(native()&&S.layout?.side==='git'&&!dialog.open)refreshGit().catch(fault)
  })
  return {versionControl,refreshGit,renderPatch}
})()
