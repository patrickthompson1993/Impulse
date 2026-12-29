// Take edges from the compiler. Use the lexical resolver only for locations,
// so a name appearing in a string, comment or export never becomes a caller.
async function showHierarchy(mode='callers',requested=''){
  const origin=S.active,file=current()
  if(!file||!isSource(file.path))return notify('Choose a function in a Cradle project.')
  if(!await checked()||file!==current())return
  const ctx=S.context,space=S.space,rev=S.generation
  const ref=createRefactor(cr,ctx.byName)
  const symbols=new Map(S.symbols.map(s=>[s.name,s]))
  const tests=new Map(S.tests.map(t=>[t.full,t]))
  const entry=id=>symbols.get(id)||tests.get(id)
  const valid=()=>ctx===S.context&&S.generation===rev&&S.space===space&&!S.pending
  const stale=()=>{closeDialog();notify('The source changed. Reopen Call hierarchy to refresh it.')}
  const analysis=new Map(),back=[]
  function atCaret(){
    const offset=origin.range().start
    const found=ref.analyze(ctx.sources,file.path,offset)
    const here=(path,pos)=>S.symbols.find(s=>s.path===path&&s.start<=pos&&pos<=s.end)
    const loc=found.definition,owner=loc&&here(loc.path,loc.start)
    if(owner&&shortName(owner.name)===found.name){
      analysis.set(owner.name,found)
      return owner.name
    }
    return here(file.path,offset)?.name
  }
  let root=requested||atCaret()
  if(!symbols.has(root))return notify('Put the cursor on a declaration or a call in Cradle code.')
  function locations(id){
    const s=symbols.get(id)
    if(!s)return []
    if(!analysis.has(id)){
      const text=ctx.sources[s.path].slice(s.start,s.end)
      const name=shortName(id)
      const start=text.search(new RegExp('(?:^|[^A-Za-z0-9_])'+name.replace(/[.*+?^$()|[\]\\]/g,'\\$&')+'(?![A-Za-z0-9_])'))
      const result=start<0?null:ref.analyze(ctx.sources,s.path,s.start+text.indexOf(name,start))
      analysis.set(id,result?.name===name?result:null)
    }
    return analysis.get(id)?.usages||[]
  }
  const testBounds=new Map(),decls=new Map()
  for(const s of [...S.symbols,...S.tests]){
    const entries=decls.get(s.path)||[]
    entries.push(s);decls.set(s.path,entries)
  }
  for(const [path,items] of decls){
    let next=ctx.sources[path].length
    for(const item of items.sort((a,b)=>b.start-a.start)){
      if(item.full)testBounds.set(item.full,next)
      next=item.start
    }
  }
  function callSites(from,to){
    const owner=entry(from)
    if(!owner)return []
    const end=owner.end??testBounds.get(from)
    return locations(to).filter(u=>u.path===owner.path&&u.start>=owner.start&&u.end<=end)
  }
  const trail=box('hierarchyTrail')
  const tabs=box('scopeTabs')
  const filter=field('Filter connections','','Filter by name or file')
  const list=box('navList'),preview=box('navPreview')
  const title=box('hierarchyHead')
  const body=box('navBody hierarchyBody',title,box('hierarchyControls',tabs,filter),
    box('navGrid',list,preview))
  const open=button('Open',()=>jump(false),'primary','link')
  const split=ib('Open in split','split',()=>jump(true))
  const live=button('Show live values',()=>runTest(),'soft','pulse')
  const follow=button('Follow',()=>focusOn(selected),'soft','forward')
  const foot=box('modalFoot',small('↑ ↓  Preview    ·    Enter  Open'),grow(),live,follow,split,open)
  const rootLink=button('',()=>jump(false,symbols.get(root)),'textBtn','function')
  const previous=ib('Back in hierarchy','back',goBack)
  title.append(previous,rootLink,grow())
  const kinds=[['callers','Callers'],['uses','Calls'],['tests','Affected tests']]
  let sets,parents,matches=[],selected='',place=null,version=0
  function nameOf(id){return tests.get(id)?.name||id}
  function pathFor(id){
    if(mode==='uses')return [root,id]
    if(mode==='callers')return [id,root]
    const path=[id]
    while(parents.has(id)){id=parents.get(id);path.push(id)}
    return path
  }
  async function refresh(pick=''){
    const ticket=++version
    if(!valid())return stale()
    const s=symbols.get(root)
    previous.disabled=!back.length
    rootLink.replaceChildren(icon('function'),span('clip',root))
    rootLink.title=s.signature+' · Go to definition'
    const callers=(s.callers||[]).filter(id=>entry(id))
    const uses=(s.uses||[]).filter(id=>entry(id))
    // Breadth-first search yields one shortest, inspectable route per test.
    // Mark on enqueue, so cycles and diamonds never multiply work.
    parents=new Map()
    const queue=[root],seen=new Set(queue)
    for(let i=0;i<queue.length;i++){
      const id=queue[i]
      for(const caller of symbols.get(id)?.callers||[])if(entry(caller)&&!seen.has(caller)){
        seen.add(caller);parents.set(caller,id);queue.push(caller)
      }
    }
    const inspected=await ask({method:'inspect',symbol:root})
    if(ticket!==version||!dialog.open||!dialog.contains(body))return
    if(!valid())return stale()
    const affected=inspected.tests||queue.filter(id=>tests.has(id))
    sets={callers,uses,tests:affected.filter(id=>tests.has(id))}
    if(!sets[mode].length&&!pick&&mode!=='tests')mode=mode==='uses'?'callers':'uses'
    draw(pick)
  }
  function focusOn(id){
    if(!symbols.has(id)||id===root)return
    if(!valid())return stale()
    back.push({root,mode,selected,query:filter.value})
    root=id;filter.value='';selected=''
    if(mode==='tests')mode='callers'
    return refresh()
  }
  function goBack(){
    if(!back.length)return
    const old=back.pop()
    root=old.root;mode=old.mode;filter.value=old.query
    return refresh(old.selected)
  }
  async function jump(other,loc=place){
    if(!valid())return stale()
    if(!loc)return
    closeDialog()
    if(other){
      const pane=await splitView(loc.path,'',origin)
      if(pane)pane.select(loc.start,loc.end??loc.start)
    }else await navigate(loc)
  }
  async function runTest(){
    if(!valid())return stale()
    if(!tests.has(selected))return
    return chooseLiveRun({name:selected,test:true})
  }
  function showLocation(loc,description,alternates=[],index=0){
    place=loc
    const doc=space.docs.get(loc.path)
    const top=box('navPath',icon(fileGlyph(loc.path)),span('',loc.path),grow(),small('Line '+(doc.row(loc.start)+1)))
    top.title=loc.path
    const bar=box('hierarchyCaption',small(description),grow())
    if(alternates.length>1){
      const move=delta=>{
        const i=cr('navigator.move',index,delta,alternates.length).index
        showLocation(alternates[i],description,alternates,i)
      }
      bar.append(ib('Previous call site','left',()=>move(-1)),small((index+1)+' / '+alternates.length),ib('Next call site','right',()=>move(1)))
    }
    preview.replaceChildren(top,trail,bar,sourceExcerpt(doc,loc.start,loc.end??loc.start+4,7))
  }
  function select(id){
    if(!id||!entry(id))return
    selected=id
    for(const b of list.children){
      const on=b.dataset.link===id
      b.setAttribute('aria-selected',String(on))
      if(on){filter.setAttribute('aria-activedescendant',b.id);b.scrollIntoView({block:'nearest'})}
    }
    const path=pathFor(id),s=entry(id)
    live.hidden=!tests.has(id)
    follow.hidden=live.hidden===false||id===root
    trail.replaceChildren()
    const chips=[]
    const show=idx=>{
      const from=path[idx],to=path[idx+1]
      chips.forEach((b,i)=>b.setAttribute('aria-pressed',String(idx===i)))
      const sites=to?callSites(from,to):[]
      const loc=entry(from)
      if(sites.length)showLocation(sites[0],'Call to '+to,sites)
      else showLocation(loc,tests.has(from)?(loc.passed?'Test passed':'Test failed'):loc.signature)
    }
    for(const [i,name] of path.entries()){
      if(i)trail.append(icon('forward'))
      const b=button(nameOf(name),()=>show(i),'scopeTab',tests.has(name)?'test':'')
      b.title=name+' · '+entry(name).path
      b.ondblclick=()=>focusOn(name)?.catch(fault)
      chips.push(b);trail.append(b)
    }
    const definition=ib('Preview definition','function',()=>showLocation(s,tests.has(id)?'Test':s.signature))
    trail.prepend(definition)
    show(0)
  }
  function draw(pick=selected){
    if(!sets)return
    tabs.replaceChildren()
    for(const [key,label] of kinds){
      const b=button(label+' '+sets[key].length,()=>{mode=key;filter.value='';draw('');filter.focus()},'scopeTab'+(key===mode?' selected':''))
      b.setAttribute('aria-pressed',String(key===mode));b.dataset.view=key
      tabs.append(b)
    }
    const items=sets[mode].map(name=>({name,path:entry(name).path,depth:pathFor(name).length-1,failed:!!tests.has(name)&&!entry(name).passed}))
    const found=cr('navigator.related',items,filter.value)
    matches=found.slice(0,300)
    list.replaceChildren();preview.replaceChildren()
    filter.removeAttribute('aria-activedescendant')
    place=null;open.disabled=split.disabled=!matches.length
    if(!matches.length){
      live.hidden=follow.hidden=true;selected=''
      const message=filter.value?'No matches':mode==='tests'?'No test reaches this declaration.':mode==='uses'?'No outgoing calls':'No callers found'
      list.append(box('navEmpty',message))
      showLocation(symbols.get(root),symbols.get(root).signature)
      open.disabled=split.disabled=false
      return
    }
    matches.forEach((id,i)=>{
      const item=entry(id),test=tests.has(id),steps=pathFor(id).length-1
      const b=button('',()=>select(id),'navOption',test?item.passed?'check':'error':'function')
      b.id='relation'+i;b.dataset.link=id;b.setAttribute('role','option')
      b.title=id+' · '+item.path
      b.append(box('navText',span('',nameOf(id)),small(fileName(item.path)+' · '+item.line+(steps>1?' · '+steps+' hops':''))))
      if(test)b.classList.add(item.passed?'passed':'failed')
      b.ondblclick=()=>jump(false).catch(fault)
      list.append(b)
    })
    if(found.length>matches.length)list.append(small('Showing 300 of '+found.length+' · Filter to narrow results'))
    select(matches.includes(pick)?pick:matches[0])
  }
  list.id='hierarchyOptions';list.setAttribute('role','listbox');list.setAttribute('aria-label','Connections')
  filter.setAttribute('role','combobox');filter.setAttribute('aria-expanded','true');filter.setAttribute('aria-controls',list.id)
  filter.oninput=()=>draw()
  filter.onkeydown=e=>{
    if(!sets)return
    const delta=e.key==='ArrowDown'?1:e.key==='ArrowUp'?-1:0
    if(delta){e.preventDefault();select(matches[cr('navigator.move',matches.indexOf(selected),delta,matches.length).index])}
    if(e.key==='Enter'){e.preventDefault();jump(e.shiftKey).catch(fault)}
    if(e.key==='ArrowRight'&&e.altKey){e.preventDefault();focusOn(selected)?.catch(fault)}
    if(e.key==='ArrowLeft'&&e.altKey){e.preventDefault();goBack()?.catch(fault)}
  }
  modal('Call hierarchy',body,foot,'hierarchyDialog')
  filter.focus()
  await refresh()
}
