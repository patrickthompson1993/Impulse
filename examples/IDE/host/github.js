// Render all repository content as literal text. PR bodies, patches and user
// names never become HTML, links, shell input or executable project actions.
async function renderPullRequests(ctx,it,branches){
  const {main,row,head,cmd,note,request,section,label,pill,toggle,clear,short,open,snapshot,hold,run}=ctx
  const remote={name:it.name,stamp:it.stamp}
  const api=(kind,options={})=>request('github'+kind,{...remote,...options})
  let state='open',page=1,selected,pr
  const copy=t=>box('rl-copy',t)
  const time=t=>t?.slice(0,16).replace('T',' ')||''
  const input=(name,hint)=>{
    const area=el('textarea','gr-description')
    area.setAttribute('aria-label',name);area.placeholder=hint;area.rows=5
    return area
  }
  const saveDraft=fields=>{
    const original=fields.map(v=>v.value)
    const ok=()=>fields.every((v,i)=>v.value===original[i])||confirm('Discard the text you have entered?')
    hold(ok)
    return fn=>()=>{if(ok()){hold(null);return fn()}}
  }
  const pages=(n,more,load)=>row(n>1&&cmd('Previous',()=>load(n-1)),grow(),small('Page '+n),more&&cmd('Next',()=>load(n+1)))
  async function list(n=page){
    const result=await api('List',{state,page:n})
    page=n
    const filter=dropdown('Pull request state',[['open','Open'],['closed','Closed'],['all','All']],state,
      value=>run(async()=>{state=value;await list(1)}))
    const search=field('Filter this page','','Search titles, numbers or authors…','search')
    const rows=box('rl-list')
    clear(head(it.github,cmd('All repositories',()=>open('GitHub')),cmd('New pull request',create,'primary','plus')),
      row(filter,search,cmd('Reload',()=>list())),rows,pages(n,result.more,list))
    function show(){
      const match=search.value.toLowerCase().trim()
      rows.replaceChildren()
      for(const item of result.items){
        if(!('#'+item.number+' '+item.title+' '+item.author).toLowerCase().includes(match))continue
        const line=cmd('',()=>detail(item.number),'gr-pr')
        line.append(pill('#'+item.number),box('gr-pr-name',el('strong','',item.title),
          small(item.author+' · '+item.head+' → '+item.base)),
          grow(),pill(item.draft?'Draft':item.state,item.state==='open'?'success':''),small(time(item.updated)))
        line.setAttribute('aria-label','Open pull request '+item.number)
        rows.append(line)
      }
      if(!rows.childElementCount)rows.append(blank('No matching pull requests'))
    }
    search.oninput=show;show()
  }
  function create(){
    const title=field('Pull request title','','What changed?')
    const description=input('Pull request description','What should reviewers look for? How did you test this?')
    const draft=toggle('Create as draft',true)
    const base=field('Base branch',branches.includes('main')?'main':branches.includes('master')?'master':branches[0]||'main')
    const branch=field('Published head branch',snapshot().branch||'')
    const back=saveDraft([title,description])
    const reason=()=>cr('repository.pullBlock',branch.value.trim(),base.value.trim(),title.value.trim())
    const send=cmd('Create pull request',async()=>{
      if(reason())throw Error(reason())
      const created=await api('Create',{head:branch.value.trim(),base:base.value.trim(),title:title.value,
        body:description.value,draft:draft.input.checked})
      hold(null)
      clear(head('Created #'+created.number,cmd('Back',()=>list())))
      await detail(created.number)
      note('Created #'+created.number+' · '+it.github)
    },'primary')
    const check=()=>{send.disabled=!!reason();send.title=reason()}
    for(const v of [branch,base,title])v.oninput=check
    clear(head('New pull request',cmd('Cancel',back(()=>list()))),section(it.github,
      row(label('From',branch),label('Into',base)),
      copy('Use two branches already published to this repository. Creating a pull request does not push any commits.'),
      label('Title',title),label('Description',description),row(draft.element,grow(),send)))
    check()
  }
  function title(){
    return head('#'+pr.number+' · '+pr.title,cmd('Copy link',()=>copyText(pr.url)),cmd('All pull requests',()=>list()))
  }
  async function detail(number){
    const result=await api('Detail',{number})
    pr=result
    selected={number,sha:result.sha}
    clear(title(),section(it.github,
      row(pill(pr.draft?'Draft':pr.state,pr.state==='open'?'success':''),code(pr.head),span('','→'),code(pr.base),
        grow(),small(pr.author+' · '+time(pr.updated))),
      row(code(short(pr.sha)),pill(pr.files+' files'),pill('+'+pr.additions,'success'),pill('−'+pr.deletions,'warn'),
        pr.mergeable===false&&pill('Conflicts','warn')),
      pr.body&&el('p','gr-prose',pr.body),
      row(cmd('Files changed',()=>showPage('files')),cmd('Conversation',()=>showPage('conversation')),
        cmd('Reviews',()=>showPage('reviews')),cmd('Inline comments',()=>showPage('inline')),
        cmd('Checks',()=>showPage('checks')),grow(),pr.state==='open'&&cmd('Review changes',()=>review(),'primary'))))
  }
  const back=()=>cmd('Back to request',()=>detail(pr.number))
  async function showPage(kind,n=1){
    const result=await api(kind==='files'?'Files':'Discussion',{...selected,kind,page:n})
    const load=i=>showPage(kind,i)
    const label={files:'Files changed',conversation:'Conversation',reviews:'Reviews',inline:'Inline comments',checks:'Checks'}[kind]
    clear(title(),row(back(),pill(label),code(short(selected.sha)),grow(),pr.state==='open'&&cmd('Review changes',()=>review(),'primary')))
    if(!result.items.length)main.append(blank('No '+label.toLowerCase()+' found'))
    for(const item of result.items){
      if(kind==='files'){
        const change=el('details','gr-changed',
          el('summary','',item.path+' · '+item.status+' · +'+item.additions+' −'+item.deletions))
        change.ontoggle=()=>{
          if(!change.open||change.childElementCount>1)return
          if(!item.patch){change.append(copy('No textual patch was returned by GitHub.'));return}
          const area=box('gr-gh-diff')
          change.append(area)
          let idx=0,prev=0,next=0
          const lines=item.patch.split('\n')
          const more=button('Load more lines',()=>show(),'secondary')
          function show(){
            more.remove()
            const end=Math.min(lines.length,idx+300)
            for(;idx<end;idx++){
              const line=lines[idx]
              const range=line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
              if(range){prev=Number(range[1]);next=Number(range[2])}
              const added=line[0]==='+',removed=line[0]==='-',context=line[0]===' '
              const left=removed||context?prev++:'',right=added||context?next++:''
              const entry=box('gr-gh-line '+(added?'add':removed?'del':range?'range':''),
                span('',left),span('',right),code(line))
              if((added||removed)&&pr.state==='open'){
                const at={path:item.path,line:added?right:left,side:added?'RIGHT':'LEFT'}
                const choose=cmd('+',()=>review(at,line,()=>load(n)),'gr-add-comment')
                const text='Comment on '+item.path+' '+(added?'new':'old')+' line '+at.line
                choose.title=text;choose.setAttribute('aria-label',text)
                entry.prepend(choose)
              }else entry.prepend(span(''))
              area.append(entry)
            }
            if(idx<lines.length)area.append(more)
          }
          show()
        }
        main.append(change)
      }else{
        main.append(section(item.author||'GitHub',
          row(item.state&&pill(item.state),item.path&&code(item.path+(item.line?' · '+item.line:'')),grow(),small(time(item.date))),
          item.body&&el('p','gr-prose',item.body)))
      }
    }
    main.append(pages(n,result.more,load))
  }
  function review(at=null,line='',cancel=()=>detail(pr.number)){
    const body=input('Review body','Explain what looks good or what should change…')
    const actions=at?['COMMENT']:['COMMENT','APPROVE','REQUEST_CHANGES']
    const event=dropdown('Review action',actions.map(a=>[a,cr('repository.reviewTitle',a)]),'COMMENT',()=>check())
    const leave=saveDraft([body])
    const submit=cmd('Submit review',async()=>{
      const out=await api('Review',{...selected,event:event.value,body:body.value,...at})
      hold(null)
      clear(head('Submitted to #'+pr.number,cmd('All pull requests',()=>list())))
      await detail(pr.number)
      note('Submitted · '+out.state)
    },'primary')
    function check(){submit.disabled=event.value!=='APPROVE'&&!body.value.trim()}
    body.oninput=check
    clear(head(at?'Inline comment':'Review changes',cmd('Cancel',leave(cancel))),
      section(it.github+' · #'+pr.number+' · '+pr.title,
        row(code(selected.sha),grow(),event),at&&code(at.path+' · '+at.line),at&&el('pre','rl-source',line),
        label('Review',body),row(grow(),submit)))
    check()
  }
  return list()
}
