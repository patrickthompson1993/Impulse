// Scalar IDs are the only bridge between the editable Cradle ranking rules and
// the host closures that actually navigate, open files or perform actions.
function palette(opened='everywhere') {
  const modes=['everywhere','quick','symbol','actions','bookmarks']
  const tabs=box('scopeTabs')
  const q=field('Search everywhere')
  q.setAttribute('role','combobox');q.setAttribute('aria-expanded','true')
  const results=box('matches'),hint=small(''),items=[],recent=new Map()
  results.setAttribute('role','listbox');results.id='navResults';q.setAttribute('aria-controls',results.id)
  const last=[...new Set([...S.history].reverse().map(i=>i.path))]
  const rank=(kind,position,active=false)=>{
    const key=kind+':'+position+':'+active
    if(!recent.has(key))recent.set(key,cr('navigator.priority',kind,position,active))
    return recent.get(key)
  }
  function add(kind,title,detail,score,glyph,run,shortcut=''){
    items.push({kind,glyph,run,shortcut,entry:{id:String(items.length),title,detail,recent:score}})
  }
  const lastByName=new Map(last.map((p,i)=>[p,i]))
  for(const d of documents()){
    const path=d.path
    add('quick',fileName(path),dirname(path)||S.space.name,rank('quick',lastByName.get(path)??-1,path===activePath()),fileGlyph(path),
      loc=>loc?navigate({path,...loc}):openDoc(path))
    for(const line of d.bookmarks)if(d.loaded&&line<=d.starts.length){
      add('bookmarks',d.line(line-1).trim()||'(blank)',path+':'+line,0,'bookmark',()=>navigate({path,line}))
    }
  }
  for(const s of S.symbols)add('symbol',shortName(s.name),s.path+' · '+s.line,rank('symbol',-1,s.path===activePath()),symbolGlyph(s),()=>navigate(s))
  for(const c of commandList)add('actions',c.title,c.group+' · '+c.id,rank('actions',S.commands.indexOf(c.id)),c.icon,()=>dispatch(c.id),keys(commandKey(c)))
  let live=opened,selected=0,list=[],loc
  const launch=index=>{
    const item=list[index]
    if(!item)return
    closeDialog()
    Promise.resolve(item.run(loc)).catch(fault)
  }
  const select=(n,reveal=true)=>{
    results.children[selected]?.setAttribute('aria-selected','false')
    selected=n
    const b=results.children[n]
    if(!b||!list[n])return
    q.setAttribute('aria-activedescendant',b.id)
    b.setAttribute('aria-selected','true')
    if(reveal)b.scrollIntoView({block:'nearest'})
  }
  const change=mode=>{
    opened=mode
    q.value=q.value.replace(/^[>@#]\s*/,'')
    draw();q.focus()
  }
  for(const mode of modes)tabs.append(button(cr('navigator.scope',mode,'').title,()=>change(mode),'scopeTab'))
  function draw(){
    const scope=cr('navigator.scope',opened,q.value)
    live=scope.kind;q.placeholder=scope.hint
    for(let i=0;i<modes.length;i++)tabs.children[i].classList.toggle('selected',modes[i]===live)
    let term=q.value.replace(/^[>@#]\s*/,'').trim()
    const line=['everywhere','quick'].includes(live)&&term.match(/:(\d+)(?::(\d+))?$/)
    loc=line&&{line:Number(line[1]),column:Number(line[2])||1}
    if(line)term=term.slice(0,line.index)
    const eligible=new Set(modes.filter(k=>cr('navigator.include',line?'quick':live,k)))
    const words=term.toLowerCase().split(/\s+/).filter(Boolean)
    const entries=[]
    for(const item of items){
      if(!eligible.has(item.kind))continue
      const {title,detail}=item.entry
      if(words.length&&!words.every(word=>(title+' '+detail).toLowerCase().includes(word)))continue
      entries.push(item.entry)
    }
    // Limit serialization work for giant trees. Exact names and recent files
    // must still make it through even if they occur past the visible page.
    if(entries.length>192){
      const name=term.toLowerCase()
      const weight=x=>x.recent+(x.title.toLowerCase()===name?2000:x.title.toLowerCase().startsWith(name)?1000:0)
      entries.sort((a,b)=>weight(b)-weight(a))
    }
    list=cr('workbench.palette',entries.slice(0,192),term).map(v=>items[Number(v.id)])
    const view=document.createDocumentFragment()
    for(const [i,it] of list.entries()){
      const b=button('',()=>launch(i),'match',it.glyph)
      b.setAttribute('role','option');b.id='choice'+i
      b.append(span('clip',it.entry.title),span('clip dim',it.entry.detail),grow())
      if(it.shortcut)b.append(el('kbd','',it.shortcut))
      b.onpointermove=()=>select(i,false)
      view.append(b)
    }
    if(!list.length)view.append(blank('No matches',scope.kind==='bookmarks'?'Toggle a bookmark on a line to find it here.':'Try a shorter search.'))
    results.replaceChildren(view);results.scrollTop=0;select(0)
    hint.textContent=entries.length>list.length?'Showing '+list.length+' of '+entries.length:entries.length+' matches'
  }
  q.oninput=draw
  q.onkeydown=e=>{
    if(e.isComposing)return
    const dir=e.key==='ArrowDown'?1:e.key==='ArrowUp'?-1:0
    if(dir){e.preventDefault();select(cr('navigator.move',selected,dir,list.length).index)}
    if(e.key==='Enter'){e.preventDefault();launch(selected)}
    if(e.key==='Tab'){e.preventDefault();change(modes[cr('navigator.move',modes.indexOf(live),e.shiftKey?-1:1,modes.length).index])}
  }
  modal('Search everywhere',box('palette',tabs,box('lookup',icon('search'),q),results),
    box('modalFoot',hint,grow(),small('↑ ↓  Select    ↵  Open    Tab  Switch    >  Actions    @  Symbols')),'paletteModal')
  draw();q.focus()
}

// RegExp is isolated from the UI and compiler. Interrupt long-running
// expressions by terminating just this search, including on a new query.
function finderWorker() {
  self.onmessage=({data})=>{
    const {files,query,options,replace,limit}=data
    const hits=[],updates=Object.create(null)
    let truncated=false
    try{
      const raw=options.pattern?query:query.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&')
      const matcher=new RegExp(options.word?'\\b(?:'+raw+')\\b':raw,options.exact?'gmu':'gimu')
      let budget=8*1024*1024
      for(const [path,source] of Object.entries(files)){
        const segments=[]
        let position=0
        for(const match of source.matchAll(matcher)){
          if(hits.length===limit){truncated=true;break}
          const start=match.index,end=start+match[0].length
          const insert=options.pattern?replace.replace(/\$(\$|&|\d\d?|<[^>]+>)/g,(literal,k)=>{
            if(k==='$')return '$'
            if(k==='&')return match[0]
            if(k.startsWith('<'))return match.groups?.[k.slice(1,-1)]??literal
            return +k>0&&+k<match.length?match[+k]??'':literal
          }):replace
          budget-=insert.length
          if(budget<0)throw Error('This replacement adds too much text. Narrow the search.')
          hits.push({path,start,end,insert})
          segments.push(source.slice(position,start),insert)
          position=end
        }
        if(truncated)break
        if(segments.length)updates[path]=segments.join('')+source.slice(position)
      }
      self.postMessage({hits,updates,truncated})
    }catch(e){self.postMessage({error:e.message})}
  }
}
function finder(){
  let currentJob
  const stop=()=>{currentJob?.();currentJob=null}
  const run=(files,query,options,replace='',limit=5000)=>new Promise(resolve=>{
    stop()
    if(!query){resolve({hits:[],updates:{}});return}
    const url=URL.createObjectURL(new Blob(['('+finderWorker.toString()+')()'],{type:'text/javascript'}))
    const worker=new Worker(url)
    URL.revokeObjectURL(url)
    const done=v=>{
      clearTimeout(timer);worker.terminate();currentJob=null;resolve(v)
    }
    const timer=setTimeout(()=>done({error:'Search timed out. Simplify the expression.'}),1800)
    currentJob=()=>done(null)
    worker.onerror=()=>done({error:'Could not start search.'})
    worker.onmessage=e=>done(e.data)
    worker.postMessage({files,query,options,replace,limit})
  })
  return {run,stop}
}
function optionButtons(options,change) {
  return [['exact','Aa','Match case'],['word','ab','Whole word'],['pattern','.*','Regular expression']].map(([key,value,msg])=>{
    const set=()=>{b.classList.toggle('selected',!!options[key]);b.setAttribute('aria-pressed',String(!!options[key]))}
    const b=button(value,()=>{options[key]=!options[key];set();change()},'finderOpt '+key)
    b.title=msg;b.setAttribute('aria-label',msg);set()
    return b
  })
}
function openFind(pane,replace=false){
  const doc=pane.doc
  if(!doc)return
  const {start,end}=pane.range(),opts=pane.findOpts||={}
  const value=doc.source.slice(start,end)
  const query=field('Find in editor',value&&!value.includes('\n')&&value.length<256?value:pane.findText||'','Find')
  const replacement=field('Replace in editor',pane.replacement||'','Replace with')
  const search=finder(),status=small(''),options=optionButtons(opts,()=>update())
  const change=button('Replace',()=>replaceHit(false),'soft')
  const all=button('Replace all',()=>replaceHit(true),'soft')
  let matches=[],index=-1,revision=-1,updates,truncated
  const close=()=>{
    search.stop();pane.holder.replaceChildren();pane.matches=[];pane.refresh();pane.ink.focus()
  }
  const switcher=ib('Toggle replace',replace?'down':'right',()=>openFind(pane,!replace))
  const go=(step,fromCursor=false)=>{
    if(!matches.length)return
    if(doc.rev!==revision){update();return}
    if(!fromCursor)index=cr('navigator.move',index,step,matches.length).index
    else {
      const cursor=pane.range().start
      const i=matches.findIndex(m=>m.start>=cursor)
      index=i<0?0:i
    }
    const m=matches[index]
    pane.select(m.start,m.end,true,false)
    status.textContent=(index+1)+' / '+matches.length+(truncated?'+':'')
  }
  async function update(){
    pane.findText=query.value;pane.replacement=replacement.value
    const rev=doc.rev
    all.disabled=change.disabled=true
    const data=await search.run({[doc.path]:doc.source},query.value,opts,replacement.value)
    if(!data||doc!==pane.doc||!query.isConnected||rev!==doc.rev)return
    revision=rev;index=-1;matches=pane.matches=data.hits||[]
    updates=data.updates;truncated=data.truncated
    status.textContent=data.error||(!query.value?'':'No matches')
    status.title=data.error||''
    all.disabled=!matches.length||!!truncated;change.disabled=!matches.length
    if(matches.length)go(0,true)
    pane.refresh()
  }
  async function replaceHit(every){
    if(doc.rev!==revision)return update()
    if(!matches[index])return
    const m=matches[index]
    if(every){
      if(truncated)return
      const {start,end,text}=changeSpan(doc.source,updates[doc.path])
      pane.edit(start,end,text)
    }else pane.edit(m.start,m.end,m.insert)
    await update()
    replacement.focus()
  }
  const first=box('findRow',switcher,query,status,...options,
    ib('Previous match','up',()=>go(-1)),ib('Next match','down',()=>go(1)),ib('Close find','x',close))
  pane.holder.replaceChildren(first)
  if(replace)pane.holder.append(box('findRow replaceRow',replacement,change,all))
  query.oninput=replacement.oninput=()=>update().catch(fault)
  pane.holder.onkeydown=e=>{
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close()}
    if(e.key==='Enter'&&!e.isComposing){
      e.preventDefault()
      if(e.target===query)go(e.shiftKey?-1:1)
      if(e.target===replacement)replaceHit(e.metaKey||e.ctrlKey).catch(fault)
    }
  }
  query.focus();query.select();update().catch(fault)
}

let fileSearchState
function projectSearch() {
  if(fileSearchState?.space!==S.space){
    fileSearchState?.engine.stop()
    fileSearchState={space:S.space,options:{},query:'',replace:'',filter:'',engine:finder(),ticket:0}
  }
  const state=fileSearchState
  const query=field('Find in files',state.query,'Search for text')
  const replace=field('Replace in files',state.replace,'Replace with')
  const filter=field('Files to include',state.filter,'Files, e.g. *.cradle')
  const count=small(''),list=box('searchHits'),opts=optionButtons(state.options,()=>schedule())
  const preview=button('Review replacements',async()=>{
    if(state.generation!==S.generation||!state.plan)return work()
    await previewFiles('Replace in files',state.plan,{intent:'replace'})
  },'soft','swap')
  const toggle=ib(S.replaceMode?'Hide replace':'Show replace',S.replaceMode?'down':'right',()=>dispatch(S.replaceMode?'search':'replaceAll'))
  preview.disabled=true
  const root=box('sideScroll searchProject',row(toggle,query),S.replaceMode&&replace,
      row(...opts,grow(),ib('Refresh results','refresh',()=>work())),filter,S.replaceMode&&preview,count,list)
  function schedule(){
    state.query=query.value;state.replace=replace.value;state.filter=filter.value
    state.ticket++;state.engine.stop()
    clearTimeout(state.timer);preview.disabled=true
    state.timer=setTimeout(work,150)
  }
  function message(text){count.textContent=text;list.replaceChildren()}
  async function work(){
    if(!root.isConnected)return
    const op=++state.ticket,generation=S.generation,scope=S.space
    const stale=()=>op!==state.ticket||!root.isConnected||scope!==S.space
    preview.disabled=true
    const needle=query.value
    if(!needle)return message('Search text inside this project.')
    message('Searching…')
    try{
      const filters=filter.value.split(',').map(s=>s.trim().toLowerCase()).filter(Boolean)
      const files=Object.create(null)
      let size=0
      for(const [path,doc] of scope.docs){
        if(filters.length&&!filters.some(f=>f.startsWith('*.')?path.toLowerCase().endsWith(f.slice(1)):path.toLowerCase().includes(f)))continue
        const item=doc.loaded?doc:await loadDoc(path,scope)
        if(stale())return
        size+=enc.encode(item.source).length
        if(size>16*1024*1024)throw Error('Over 16 MB. Add a file filter.')
        files[path]=item.source
      }
      const data=await state.engine.run(files,needle,state.options,S.replaceMode?replace.value:'')
      if(stale()||!data)return
      if(data.error)return message(data.error)
      if(generation!==S.generation)return schedule()
      const {hits,updates,truncated}=data
      state.generation=generation;state.plan=updates
      preview.disabled=truncated||!hits.length||!Object.keys(updates).some(p=>files[p]!==updates[p])
      count.textContent=hits.length+(truncated?'+':'')+' results in '+new Set(hits.map(m=>m.path)).size+' files'+(truncated?' · Narrow the search':'')
      let folder=null,prior='',shown=0
      for(const hit of hits){
        if(shown++>=500){list.append(small('Showing the first 500 matches.'));break}
        const d=scope.docs.get(hit.path),line=d.row(hit.start)
        if(hit.path!==prior){
          const head=el('summary','clip',icon(fileGlyph(hit.path)),fileName(hit.path))
          head.title=hit.path
          folder=el('details','hitFile',head);folder.open=true;list.append(folder);prior=hit.path
        }
        const before=d.source.slice(Math.max(d.starts[line],hit.start-36),hit.start).trimStart()
        const after=d.source.slice(hit.end,Math.min(d.end(line),hit.end+80))
        const item=button('',async()=>{
          if(state.generation!==generation||S.generation!==generation)return work()
          await navigate(hit)
        },'hit')
        item.title=hit.path+':'+(line+1)
        item.append(small(String(line+1)),el('code','clip',before,el('mark','',d.source.slice(hit.start,Math.min(hit.start+128,hit.end))),after))
        folder.append(item)
      }
    }catch(e){if(!stale())message(errorText(e))}
  }
  for(const input of [query,replace,filter]){
    input.oninput=schedule
    input.onkeydown=e=>{
      if(e.key==='Enter'){e.preventDefault();clearTimeout(state.timer);work().catch(fault)}
      if(e.key==='Escape'){e.preventDefault();S.active.ink.focus()}
    }
  }
  queueMicrotask(work);return root
}
