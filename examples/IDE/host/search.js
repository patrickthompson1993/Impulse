// Keep native strings in the editor. Cradle's compiled kernel ranks matches
// and identifies initials for symbols like HttpRequest, HTTPServer and x_y.
function initialLetters(label,positions){
  let key=''
  for(let i=0;i<label.length;i++){
    if(!kernel.wordStart(label.charCodeAt(i-1)||0,label.charCodeAt(i),label.charCodeAt(i+1)||0))continue
    key+=label[i].toLowerCase();positions?.push(i)
  }
  return key
}
function searchGaps(name,key,positions){
  if(key.length<3||key.length>80||key.length>name.length)return -1
  let after=0,first=0
  for(let i=0;i<key.length;i++){
    const index=name.indexOf(key[i],after)
    if(index<0)return -1
    if(!i)first=index
    positions?.push(index)
    after=index+1
  }
  return after-first-key.length
}
function navigationLabel(item,key){
  const title=item.entry.title
  if(!key)return span('clip',title)
  const label=span('clip',''),positions=[],at=item.lower.indexOf(key)
  if(at>=0){
    label.append(title.slice(0,at),el('mark','',title.slice(at,at+key.length)),title.slice(at+key.length))
  }else{
    if(item.initials?.startsWith(key)){
      initialLetters(title,positions);positions.length=key.length
    }else if(searchGaps(item.lower,key,positions)<0)return span('clip',title)
    let start=0
    for(const i of positions){
      label.append(title.slice(start,i),el('mark','',title[i]||''));start=i+1
    }
    label.append(title.slice(start))
  }
  return label
}
function palette(opened='everywhere') {
  const restoreSelection=commandSelection(),space=S.space
  const covered=new Set(),known=new Set()
  const symbolKey=s=>s.path+'\0'+s.line+'\0'+shortName(s.name)
  const status=small(),toggle=button('Pause',()=>{
    if(paused){paused=false;draw(true)}
    else{paused=true;stop();toggle.textContent='Resume';status.textContent='Index paused'}
    q.focus()
  },'soft')
  const indexing=box('symbolIndex',status,toggle)
  indexing.hidden=true
  let pending=false,done=false,paused=false,explicit=false,request=0,timer
  function stop(){pending=false;request++;clearTimeout(timer)}
  function seek(enabled){
    indexing.hidden=!enabled
    if(!enabled){if(pending)stop();return}
    if(done||pending||paused)return
    const id=++request
    const valid=()=>id===request&&space===S.space&&q.isConnected
    pending=true
    toggle.hidden=false;toggle.textContent='Pause'
    status.textContent='Indexing symbols…'
    const publish=({items:batch,total,ready,skipped,reused},complete=false)=>{
      if(!valid())return
      let added=false
      for(const s of batch){
        const key=symbolKey(s)
        if(known.has(key))continue
        known.add(key)
        items.push({kind:'symbol',symbol:s,entry:{title:s.name,detail:s.path+' · '+s.line,recent:rank('symbol',-1,s.path===activePath())}})
        added=true
      }
      status.textContent=(complete?ready+' indexed':ready+' / '+total)+(skipped?' · '+skipped+' skipped':'')
      status.title=reused+' from cache. '+(skipped?'Some files exceeded limits or could not be read.':'Unopened files stay closed.')
      if(added)draw(true)
    }
    timer=setTimeout(async()=>{
      try{
        const stats=await workspaceSymbols.scan(covered,valid,publish)
        if(!valid())return
        pending=false
        if(!stats){seek(true);return}
        done=true
        toggle.hidden=true
        publish(stats,true)
      }catch(error){
        if(!valid())return
        pending=false;paused=true;toggle.textContent='Retry'
        status.textContent='Index interrupted';status.title=errorText(error)
      }
    },live==='symbol'?0:90)
  }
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
  // Resolve a glyph only for a mounted result. Requesting 50,000 individual
  // icons from the Cradle runtime delayed opening the palette before typing.
  const prepared=new Set()
  function prepare(kind){
    if(prepared.has(kind))return
    prepared.add(kind)
    if(kind==='quick'){
      const active=activePath()
      for(const path of S.space.docs.keys()){
        const split=path.lastIndexOf('/')+1
        items.push({kind,path,entry:{title:path.slice(split),detail:split?path.slice(0,split):S.space.name,
          recent:rank('quick',lastByName.get(path)??-1,path===active)}})
      }
    }else if(kind==='bookmarks'){
      for(const d of S.space.docs.values())if(d.loaded)for(const line of d.bookmarks)if(line<=d.starts.length){
        const path=d.path
        add('bookmarks',d.line(line-1).trim()||'(blank)',path+':'+line,0,'bookmark',()=>navigate({path,line}))
      }
    }else if(kind==='symbol'){
      if(pluginLanguages.get(activePath()))covered.add(activePath())
      for(const s of pluginLanguages.definitions(current()))add('symbol',shortName(s.name),s.path+' · '+s.line,rank('symbol',-1,true),symbolGlyph(s),()=>navigate(s))
      for(const s of S.symbols){
        if(isJvm(s.path))covered.add(s.path)
        else known.add(symbolKey(s))
        add('symbol',shortName(s.name),s.path+' · '+s.line,rank('symbol',-1,s.path===activePath()),symbolGlyph(s),()=>navigate(s))
      }
    }else if(kind==='actions'){
      for(const c of commandList)add('actions',c.title,c.group+' · '+c.id,rank('actions',S.commands.indexOf(c.id)),c.icon,()=>dispatch(c.id),keys(commandKey(c)))
    }
  }
  let live=opened,selected=0,list=[],loc
  const launch=index=>{
    const item=list[index]
    if(!item)return
    closeDialog()
    if(item.kind==='actions')restoreSelection()
    Promise.resolve(item.kind==='quick'?(loc?navigate({path:item.path,...loc}):openDoc(item.path)):item.symbol?workspaceSymbols.open(item.symbol,space):item.run(loc)).catch(fault)
  }
  let revealRow
  const select=(n,reveal=true,manual=true)=>{
    if(manual)explicit=true
    results.querySelector('[aria-selected="true"]')?.setAttribute('aria-selected','false')
    selected=n
    if(!list[n]){q.removeAttribute('aria-activedescendant');hint.textContent='No matches';return}
    if(reveal)revealRow?.(n,false)
    const b=results.querySelector('#choice'+n)
    if(!b)return
    q.setAttribute('aria-activedescendant',b.id)
    b.setAttribute('aria-selected','true')
    hint.textContent=(n+1)+' of '+list.length
    if(reveal)b.scrollIntoView({block:'nearest'})
  }
  const change=mode=>{
    opened=mode
    q.value=q.value.replace(/^[>@#]\s*/,'')
    draw();q.focus()
  }
  for(const mode of modes)tabs.append(button(cr('navigator.scope',mode,'').title,()=>change(mode),'scopeTab'))
  function draw(refreshed=false){
    if(refreshed!==true)explicit=false
    const chosen=explicit&&list[selected]
    const scope=cr('navigator.scope',opened,q.value)
    live=scope.kind;q.placeholder=scope.hint
    for(let i=0;i<modes.length;i++)tabs.children[i].classList.toggle('selected',modes[i]===live)
    let term=q.value.replace(/^[>@#]\s*/,'').trim()
    const line=['everywhere','quick'].includes(live)&&term.match(/:(\d+)(?::(\d+))?$/)
    loc=line&&{line:Number(line[1]),column:Number(line[2])||1}
    if(line)term=term.slice(0,line.index)
    const eligible=new Set(modes.filter(k=>cr('navigator.include',line?'quick':live,k)))
    for(const kind of eligible)prepare(kind)
    const key=term.toLowerCase(),words=key.split(/\s+/).filter(Boolean)
    seek(!line&&cr('navigator.scan',live,key.length))
    const matches=[]
    for(const item of items){
      if(!eligible.has(item.kind))continue
      const {title,detail,recent}=item.entry
      if(!key){
        item.score=recent
      }else{
        const name=item.lower??=title.toLowerCase()
        const literal=name.includes(key)
        const acronym=!literal&&words.length===1&&key.length>1&&
            (item.initials??=initialLetters(title)).startsWith(key)
        const multipart=!literal&&!acronym&&words.every(word=>name.includes(word)||
          (item.full??=(detail+(detail.endsWith('/')?'':'/')+title).toLowerCase()).includes(word))
        const gaps=!literal&&!acronym&&!multipart&&words.length===1?searchGaps(name,key):-1
        item.score=kernel.relevance(name===key,name.startsWith(key),literal,acronym,multipart,gaps,recent)
        if(!item.score)continue
      }
      matches.push(item)
    }
    list=matches.sort((a,b)=>b.score-a.score)
    selected=chosen?Math.max(0,list.indexOf(chosen)):0
    results.disconnectRows?.();results.disconnectRows=null
    results.onscroll=null;results.onkeydown=null
    results.classList.remove('virtualList')
    results.replaceChildren();results.scrollTop=0
    revealRow=rowsIn(results,list,(it,i)=>{
      const b=button('',()=>launch(i),'match',it.kind==='quick'?fileGlyph(it.path):it.symbol?symbolGlyph(it.symbol):it.glyph)
      b.setAttribute('role','option');b.id='choice'+i;b.tabIndex=-1
      b.setAttribute('aria-selected',String(i===selected))
      b.setAttribute('aria-setsize',String(list.length))
      b.setAttribute('aria-posinset',String(i+1))
      b.append(navigationLabel(it,key),span('clip dim',it.entry.detail),grow())
      if(it.shortcut)b.append(el('kbd','',it.shortcut))
      b.onpointermove=()=>{if(i!==selected)select(i,false)}
      return b
    },'Search results',null,34)
    results.setAttribute('role','listbox')
    if(!list.length)results.append(blank('No matches',scope.kind==='bookmarks'?'Toggle a bookmark on a line to find it here.':'Try a shorter search.'))
    select(selected,true,false)
  }
  q.oninput=draw
  q.onkeydown=e=>{
    if(e.isComposing)return
    const dir=e.key==='ArrowDown'?1:e.key==='ArrowUp'?-1:0
    if(dir){e.preventDefault();select(cr('navigator.move',selected,dir,list.length).index)}
    if(['PageUp','PageDown','Home','End'].includes(e.key)&&list.length&&!e.shiftKey&&!e.altKey){
      const page=Math.max(1,Math.floor(results.clientHeight/34)-1)
      const index=({PageUp:selected-page,PageDown:selected+page,Home:0,End:list.length-1})[e.key]
      e.preventDefault();select(bounded(index,0,list.length-1))
    }
    if(e.key==='Enter'){e.preventDefault();launch(selected)}
    if(e.key==='Tab'){e.preventDefault();change(modes[cr('navigator.move',modes.indexOf(live),e.shiftKey?-1:1,modes.length).index])}
  }
  modal('Search everywhere',box('palette',tabs,box('lookup',icon('search'),q),results),
    box('modalFoot',hint,indexing,grow(),small('↑ ↓  Select    ↵  Open    Tab  Switch    @  Symbols')),'paletteModal')
  finishDialog=()=>{stop();results.disconnectRows?.()}
  draw();q.focus()
}

// RegExp is isolated from the UI and compiler. Interrupt long-running
// expressions by terminating just this search, including on a new query.
function finderWorker() {
  self.onmessage=({data})=>{
    const {files,query,options,replace,limit,mode='editor',offsets,budget:byteBudget}=data
    const hits=[],updates=Object.create(null),counts=Object.create(null),masks=Object.create(null)
    let truncated=false
    try{
      const raw=options.pattern?query:query.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&')
      const matcher=new RegExp(options.word?'\\b(?:'+raw+')\\b':raw,options.exact?'gmu':'gimu')
      let budget=byteBudget??8*1024*1024
      for(const [path,source] of Object.entries(files)){
        if(mode==='index'){
          masks[path]=searchGrams(source,data.sizes[path])
          continue
        }
        const segments=[]
        let position=0,count=0,line=0,lineStart=0
        for(const match of source.matchAll(matcher)){
          if(mode==='count'){count++;continue}
          if(mode==='page'&&count++<(offsets[path]||0))continue
          if(mode!=='replace'&&hits.length===limit){truncated=true;break}
          const start=match.index,end=start+match[0].length
          if(mode==='page'){
            // Only materialize visible excerpts. Avoid allocating a line table
            // (or a multi-megabyte match) to draw a 100-row page.
            let nl
            while((nl=source.indexOf('\n',lineStart))>=0&&nl<start){line++;lineStart=nl+1}
            const before=source.slice(Math.max(lineStart,start-36),start).trimStart()
            const matchText=source.slice(start,Math.min(start+128,end))
            const after=source.slice(end,end+80).split('\n',1)[0]
            hits.push({path,start,end,line,before,matchText,after});continue
          }
          const insert=options.pattern?replace.replace(/\$(\$|&|\d\d?|<[^>]+>)/g,(literal,k)=>{
            if(k==='$')return '$'
            if(k==='&')return match[0]
            if(k.startsWith('<'))return match.groups?.[k.slice(1,-1)]??literal
            return +k>0&&+k<match.length?match[+k]??'':literal
          }):replace
          budget-=insert.length
          if(budget<0)throw Error('This replacement adds too much text. Narrow the search.')
          if(mode==='editor')hits.push({path,start,end,insert})
          if(mode==='replace'&&++count>100000)throw Error('Narrow the search to fewer replacements in '+path+'.')
          segments.push(source.slice(position,start),insert)
          position=end
        }
        if(mode==='count'){
          counts[path]=count
          if(Object.hasOwn(data.sizes||{},path))masks[path]=searchGrams(source,data.sizes[path])
        }
        if(truncated)break
        if(segments.length){
          const changed=segments.join('')+source.slice(position)
          if(mode==='replace'&&changed.length>4*1024*1024)throw Error(path+' would exceed the file size limit.')
          if(mode!=='replace'||changed!==source)updates[path]=changed
        }
      }
      self.postMessage({hits,updates,counts,masks,truncated,budget})
    }catch(e){self.postMessage({error:e.message})}
  }
}
function finder(){
  let currentJob,worker
  const stop=()=>{currentJob?.();currentJob=null;worker?.terminate();worker=null}
  const run=(files,query,options,replace='',limit=5000,extra={})=>new Promise(resolve=>{
    if(currentJob)stop()
    if(!query&&extra.mode!=='index'){resolve({hits:[],updates:{}});return}
    if(!worker){
      const url=URL.createObjectURL(new Blob([searchGrams.toString()+'\n;('+finderWorker.toString()+')()'],{type:'text/javascript'}))
      try{worker=new Worker(url)}finally{URL.revokeObjectURL(url)}
    }
    const instance=worker
    const done=v=>{
      if(currentJob!==cancel)return
      clearTimeout(timer);currentJob=null
      if(!extra.reuse||!v||v.error){instance.terminate();worker=null}
      resolve(v)
    }
    const cancel=()=>done(null)
    const timer=setTimeout(()=>done({error:'Search timed out. Simplify the expression.'}),1800)
    currentJob=cancel
    worker.onerror=()=>done({error:'Could not start search.'})
    worker.onmessage=e=>done(e.data)
    try{worker.postMessage({files,query,options,replace,limit,...extra})}
    catch(error){done({error:errorText(error)})}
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

// File counts are cheap to retain even when a query matches millions of lines.
// Materialize only the visible page and build replacements only on request.
let fileSearchState
function resetFileSearch(){
  if(!fileSearchState)return
  clearTimeout(fileSearchState.timer)
  fileSearchState.ticket++
  fileSearchState.engine.stop()
  textCache.close(fileSearchState)
  fileSearchState=null
}
// Searching unopened files must not turn every file into an editor buffer.
// Keep only a bounded working set of text. Counts and disk versions survive
// eviction, so opening page 500 never has to rescan pages 1 through 499.
function invalidateFileSearch(space,paths=null,direct=false){
  const state=fileSearchState
  if(state?.space!==space)return
  state.ticket++;state.engine.stop()
  textCache.invalidate(state)
  state.symbolRevision=(state.symbolRevision||0)+1
  if(!paths){
    state.symbols=null
    state.recent.clear();state.characters=0;state.cache=new WeakMap()
    state.grams.clear();state.gramBytes=0;textCache.reset(state)
  }else{
    const changed=new Set(paths)
    for(const path of direct?changed:space.docs.keys()){
      const doc=space.docs.get(path)
      let part=path,affected=direct||changed.has('')
      while(part&&!affected){
        affected=changed.has(part)||changed.has(part+'/')
        part=dirname(part).slice(0,-1)
      }
      if(!affected)continue
      if(doc){state.symbols?.delete(doc);state.cache?.delete(doc);forgetTextIndex(state,doc)}
      const item=state.recent.get(path)
      if(item){state.characters-=item.source.length;state.recent.delete(path)}
    }
  }
  state.refresh?.()
  state.storage?.update?.()
}
function* searchChunks(space,paths){
  const stride=space.kind==='native'?64:16
  let chunk=[],size=0
  for(const path of paths){
    const doc=space.docs.get(path)
    const length=doc?.loaded?doc.source.length:doc?.size??131072
    if(chunk.length&&(chunk.length>=stride||size+length>2*1024*1024)){
      yield chunk;chunk=[];size=0
    }
    chunk.push(path);size+=length
  }
  if(chunk.length)yield chunk
}
async function searchRead(state,paths,countOnly,valid,request=null){
  const out=[],need=[],space=state.space
  for(const path of paths){
    const doc=space.docs.get(path)
    if(!doc)return null
    const item={doc,path,rev:doc.rev,version:doc.version,diskStamp:doc.loaded?doc.diskStamp:null}
    out.push(item)
    const cached=countOnly&&state.cache.get(doc)
    // Standalone inspection passes share this reader without a search index.
    const index=request&&state.grams.get(doc)
    if(index&&(index.rev!==doc.rev||index.loaded!==doc.loaded))forgetTextIndex(state,doc)
    if(cached&&cached.rev===doc.rev&&cached.loaded===doc.loaded)Object.assign(item,cached)
    else if(request&&canSkipText(state.grams.get(doc),request.keys,request.options.exact)){
      item.count=0;request.skippedByIndex++
    }
    else if(doc.loaded)item.source=doc.source
    else{
      const copy=state.recent.get(path)
      if(copy?.doc===doc){
        item.source=copy.source;item.version=copy.version;item.diskStamp=copy.diskStamp
        state.recent.delete(path);state.recent.set(path,copy)
      }else need.push(item)
    }
  }
  if(need.length){
    const data=await readGroup(space,need.map(e=>e.path))
    if(!valid())return null
    for(const [i,item] of need.entries()){
      const {path,doc}=item
      const entry=data[i]
      if(entry.status==='rejected'){item.error=errorText(entry.reason);continue}
      const {text,version}=entry.value,source=text.replace(/\r\n?/g,'\n')
      item.version=version;item.source=source;item.diskStamp=entry.value.diskStamp||null
      const old=state.recent.get(path)
      if(old){state.recent.delete(path);state.characters-=old.source.length}
      state.recent.set(path,{doc,source,version,diskStamp:item.diskStamp});state.characters+=source.length
      while(state.characters>12*1024*1024||state.recent.size>10000){
        const first=state.recent.keys().next().value
        state.characters-=state.recent.get(first).source.length
        state.recent.delete(first)
      }
    }
  }
  return out
}
function fileMatcher(input){
  const rules=input.toLowerCase().split(',').map(s=>s.trim()).filter(Boolean).map(value=>{
    const exclude=value.startsWith('!')
    const pattern=exclude?value.slice(1):value
    const parts=pattern.split('*').filter(Boolean)
    function matches(path){
      if(!pattern.includes('*'))return path.includes(pattern)
      const name=pattern.includes('/')?path:fileName(path)
      if(!pattern.startsWith('*')&&!name.startsWith(parts[0]))return false
      if(!pattern.endsWith('*')&&!name.endsWith(parts.at(-1)))return false
      let index=0
      for(const part of parts){
        const at=name.indexOf(part,index)
        if(at<0)return false
        index=at+part.length
      }
      return true
    }
    return {exclude,matches}
  })
  const include=rules.filter(r=>!r.exclude),exclude=rules.filter(r=>r.exclude)
  return value=>{
    const path=value.toLowerCase()
    return (!include.length||include.some(r=>r.matches(path)))&&!exclude.some(r=>r.matches(path))
  }
}
function projectSearchState() {
  if(fileSearchState?.space!==S.space){
    resetFileSearch()
    fileSearchState={space:S.space,options:{},query:'',replace:'',filter:'',scope:'project',engine:finder(),ticket:0,grams:new Map(),gramBytes:0,characters:0,recent:new Map(),page:0}
    textCache.init(fileSearchState)
  }
  return fileSearchState
}
function projectSearch(){
  const state=projectSearchState(),replaceMode=S.replaceMode,pageSize=100
  const query=field('Find in files',state.query,'Search for text')
  const replace=field('Replace in files',state.replace,'Replace with')
  const filter=field('Files to include',state.filter,'*.kt, *.java, !build/')
  filter.title='Comma-separated paths and wildcards. Prefix exclusions with !'
  const scopePick=dropdown('Search scope',[['project','Project'],['open','Open files'],['folder','Current directory'],['dirty','Unsaved changes']],state.scope,value=>{
    state.scope=value;schedule()
  })
  const count=small(''),list=box('searchHits'),opts=optionButtons(state.options,()=>schedule())
  count.setAttribute('aria-live','polite')
  const pager=box('row searchPager'),warning=box('searchWarning')
  const preview=button('Review replacements',()=>review(),'soft','swap')
  const toggle=ib(replaceMode?'Hide replace':'Show replace',replaceMode?'down':'right',()=>dispatch(replaceMode?'search':'replaceAll'))
  preview.disabled=true
  const root=box('sideScroll searchProject',row(toggle,query),replaceMode&&replace,
      row(...opts,grow(),ib('Manage search index','box',manageTextIndex),ib('Refresh results','refresh',()=>work(true))),scopePick,filter,replaceMode&&preview,count,warning,pager,list)
  let result=null
  state.refresh=()=>{if(root.isConnected)schedule()}
  function schedule(){
    state.page=0
    state.query=query.value;state.replace=replace.value;state.filter=filter.value
    state.ticket++;state.engine.stop()
    clearTimeout(state.timer);preview.disabled=true
    state.timer=setTimeout(work,150)
  }
  function message(text){count.textContent=text;list.replaceChildren();pager.replaceChildren();warning.replaceChildren()}
  const obsolete=r=>!r||r.op!==state.ticket||!root.isConnected||state.space!==S.space
  const stale=r=>obsolete(r)||r.generation!==S.generation
  function fail(r,e){
    if(obsolete(r))return
    state.engine.stop()
    r.error=true;message(errorText(e));preview.disabled=true
  }
  const pause=()=>new Promise(resolve=>setTimeout(resolve,0))
  async function work(force=false){
    if(!root.isConnected)return
    clearTimeout(state.timer);state.engine.stop()
    const space=S.space
    const r={op:++state.ticket,generation:S.generation,needle:query.value,options:{...state.options},
      replacement:replace.value,excluded:new Set(),total:0,files:[],skipped:[],page:0,loading:false}
    result=r
    preview.disabled=true
    if(!r.needle)return message('Search text inside this project.')
    message('Searching…')
    try{
      // A full refresh bypasses memory and storage, including an in-flight restore.
      if(force)textCache.invalidate(state)
      else await state.storage.ready
      if(obsolete(r))return
      const open=new Set(S.panes.flatMap(p=>p.tabs)),directory=dirname(activePath()||'')
      const accepts=fileMatcher(filter.value),paths=[]
      for(const [path,doc] of space.docs){
        if(state.scope==='open'&&!open.has(path)||state.scope==='dirty'&&!doc.dirty||
            state.scope==='folder'&&!path.startsWith(directory)||!accepts(path))continue
        paths.push(path)
      }
      const key=JSON.stringify([r.needle,r.options])
      if(force){state.recent.clear();state.characters=0;state.grams.clear();state.gramBytes=0;textCache.reset(state)}
      r.keys=r.options.pattern?null:searchGrams(r.needle)
      r.skippedByIndex=0
      if(force||key!==state.key){state.key=key;state.cache=new WeakMap()}
      let done=0,lastYield=performance.now()
      for(const chunk of searchChunks(space,paths)){
        if(obsolete(r))return
        const loaded=await searchRead(state,chunk,true,()=>!stale(r),r)
        if(obsolete(r))return
        if(!loaded||stale(r))return schedule()
        const files=Object.create(null),sizes=Object.create(null)
        for(const item of loaded){
          if(item.error)r.skipped.push(item.path+' · '+item.error)
          else if(item.count===undefined){
            files[item.path]=item.source
            if(!state.grams.has(item.doc)&&item.source.length<=512*1024)
              sizes[item.path]=searchMask(space.docs.size,item.source.length)
          }
        }
        if(Object.keys(files).length){
          const data=await state.engine.run(files,r.needle,r.options,'',0,{mode:'count',reuse:true,sizes})
          if(obsolete(r)||!data)return
          if(data.error)throw Error(data.error)
          if(stale(r))return schedule()
          for(const item of loaded)if(Object.hasOwn(data.counts,item.path)){
            const {doc,path,rev,version,source}=item
            item.count=data.counts[path];item.length=source.length
            if(Object.hasOwn(data.masks,path))indexText(state,doc,rev,data.masks[path],item.diskStamp)
            state.cache.set(doc,{rev,version,loaded:doc.loaded,count:item.count,length:item.length})
          }
        }
        for(const {doc,path,version,rev,count:found,length} of loaded){
          if(!found)continue
          r.files.push({doc,path,rev,version,length,count:found,offset:r.total})
          r.total+=found
        }
        done+=chunk.length
        if(performance.now()-lastYield>36){
          count.textContent='Searched '+done+' of '+paths.length
          await pause();lastYield=performance.now()
        }
      }
      if(obsolete(r))return
      if(stale(r))return schedule()
      textCache.schedule(state);state.storage.update?.()
      const files=n=>n+(n===1?' file':' files')
      count.textContent=r.total+(r.total===1?' result in ':' results in ')+files(r.files.length)
      count.title=files(r.skippedByIndex)+' ruled out by the text index · '+state.gramBytes.toLocaleString()+' bytes in memory'
      if(r.skipped.length){
        const more=el('details','',el('summary','',r.skipped.length+' files skipped · review disabled'))
        for(const reason of r.skipped.slice(0,8))more.append(small(reason))
        warning.append(more)
      }
      if(space.truncated&&state.scope==='project')warning.append(small('Only listed files were searched. Open a subfolder to include omitted files.'))
      await show(r,state.page)
    }catch(e){fail(r,e)}
    finally{if(r.op===state.ticket)state.engine.stop()}
  }
  function current(entry){
    const doc=S.space.docs.get(entry.path)
    return !!doc&&(doc===entry.doc?doc.rev===entry.rev:
      !entry.doc.loaded&&doc.loaded&&doc.version===entry.version&&!doc.dirty)
  }
  function updatePreview(r){
    preview.disabled=stale(r)||r.error||r.loading||r.skipped.length>0||!r.total||r.excluded.size===r.files.length
    preview.textContent='Review replacements'+(r.excluded.size?' · '+(r.files.length-r.excluded.size)+' files':'')
  }
  async function review(){
    const r=result
    if(stale(r))return work()
    if(preview.disabled)return
    r.loading=true;updatePreview(r)
    const plan=Object.create(null)
    try{
      const selected=r.files.filter(e=>!r.excluded.has(e.path))
      const size=selected.reduce((sum,e)=>sum+e.length,0)
      if(size>25000000||selected.length>500)throw Error('Select up to 500 files and 25 million characters for a single diff. Narrow the file filter or uncheck files.')
      let budget=8*1024*1024
      const byPath=new Map(selected.map(e=>[e.path,e]))
      for(const paths of searchChunks(S.space,byPath.keys())){
        const files=Object.create(null)
        const loaded=await loadDocs(paths,state.space)
        for(const [i,item] of loaded.entries()){
          if(item.status==='rejected')throw item.reason
          const entry=byPath.get(paths[i])
          if(!current(entry)||stale(r)||item.value.version!==entry.version)return work(true)
          files[entry.path]=item.value.source
        }
        const data=await state.engine.run(files,r.needle,r.options,r.replacement,0,{mode:'replace',budget,reuse:true})
        if(obsolete(r)||!data)return
        if(data.error)throw Error(data.error)
        budget=data.budget
        for(const [path,source] of Object.entries(data.updates)){
          if(enc.encode(source).length>4*1024*1024)throw Error(path+' would exceed 4 MiB.')
          plan[path]=source
        }
      }
      if(stale(r)||!selected.every(current))return work()
      await previewFiles('Replace in files',plan,{intent:'replace'})
    }catch(e){if(!obsolete(r))notify(errorText(e),'bad')}
    finally{
      if(r.op===state.ticket){state.engine.stop();r.loading=false;updatePreview(r)}
    }
  }
  async function show(r,page){
    if(r.loading||obsolete(r))return
    if(stale(r))return work()
    r.loading=true;updatePreview(r)
    const pages=Math.ceil(r.total/pageSize)
    const from=Math.max(0,Math.min(pages-1,page))*pageSize
    try{
      const visible=new Map(),hits=[]
      for(const entry of r.files){
        if(entry.offset+entry.count<=from)continue
        if(entry.offset>=from+pageSize)break
        if(!current(entry))return work()
        visible.set(entry.path,entry)
      }
      for(const chunk of searchChunks(S.space,visible.keys())){
        const loaded=await searchRead(state,chunk,false,()=>!stale(r))
        if(obsolete(r))return
        if(stale(r)||!loaded)return schedule()
        const files=Object.create(null),offsets=Object.create(null)
        for(const {path,source,version,error} of loaded){
          if(error)throw Error(error)
          const entry=visible.get(path)
          if(version!==entry.version||!current(entry))return work(true)
          files[path]=source
          offsets[path]=Math.max(0,from-entry.offset)
        }
        const data=await state.engine.run(files,r.needle,r.options,'',pageSize-hits.length,{mode:'page',offsets,reuse:true})
        if(!data||obsolete(r))return
        if(stale(r))return schedule()
        if(data.error)throw Error(data.error)
        hits.push(...data.hits)
      }
      if(obsolete(r))return
      state.engine.stop()
      list.replaceChildren();pager.replaceChildren()
      state.page=r.page=from/pageSize
      if(pages>1){
        const at=field('Search results page',r.page+1,'','number')
        at.min=1;at.max=pages
        at.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();show(r,Math.trunc(Number(at.value)||1)-1)}}
        const previous=ib('Previous results page','left',()=>show(r,r.page-1))
        const next=ib('Next results page','right',()=>show(r,r.page+1))
        previous.disabled=from===0;next.disabled=from+pageSize>=r.total
        pager.append(previous,small('Page'),at,small('of '+pages),grow(),next)
      }
      let folder=null,prior=''
      for(const hit of hits){
        const {line,before,matchText,after}=hit
        if(hit.path!==prior){
          const head=el('summary','clip',icon(fileGlyph(hit.path)),fileName(hit.path))
          head.title=hit.path
          if(replaceMode){
            const include=el('input')
            include.type='checkbox';include.checked=!r.excluded.has(hit.path)
            include.setAttribute('aria-label','Replace in '+hit.path)
            include.onclick=e=>e.stopPropagation()
            include.onchange=()=>{
              if(r.loading){include.checked=!include.checked;return}
              if(include.checked)r.excluded.delete(hit.path);else r.excluded.add(hit.path)
              updatePreview(r)
            }
            head.prepend(include)
          }
          folder=el('details','hitFile',head);folder.open=true;list.append(folder);prior=hit.path
        }
        const item=button('',async()=>{
          if(stale(r))return work()
          const doc=await loadDoc(hit.path,state.space)
          if(stale(r)||!current(visible.get(hit.path))||doc.version!==visible.get(hit.path).version)return work(true)
          await navigate({path:hit.path,start:hit.start,end:hit.end})
        },'hit')
        item.title=hit.path+':'+(line+1)
        item.append(small(String(line+1)),el('code','clip',before,el('mark','',matchText),after))
        folder.append(item)
      }
      list.scrollTop=0
    }catch(e){fail(r,e)}
    finally{r.loading=false;if(!obsolete(r))updatePreview(r)}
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

function releaseSearchBuffer(state,before,doc){
  const entry=state.grams.get(before)
  const copy=state.recent.get(doc.path)
  if(copy?.doc===before){state.characters-=copy.source.length;state.recent.delete(doc.path)}
  if(!entry)return
  forgetTextIndex(state,before)
  if(entry.stamp&&entry.stamp===doc.diskStamp&&before.size===doc.size)
    indexText(state,doc,doc.rev,{bits:entry.bits,unicode:entry.unicode},entry.stamp,entry.restored)
}
async function manageTextIndex(){
  const state=projectSearchState(),s=state.storage
  await s.ready
  if(state!==fileSearchState)return
  const name=el('strong','',state.space.name)
  const summary=el('strong'),detail=small(''),notice=small(''),status=small('')
  const filter=field('Files to index',state.filter,'All files · *.kt, *.java, !build/')
  const bar=el('progress')
  bar.setAttribute('aria-label','Indexed files')
  Object.assign(bar.style,{width:'100%',height:'10px',accentColor:'var(--accent)'})
  status.setAttribute('role','status')
  const toggle=button('',async()=>{
    if(s.busy||s.closed||s.running)return
    s.busy=true;update()
    try{await textCache.configure(state,!s.epoch)}
    catch(error){s.status=errorText(error)}
    finally{s.busy=false;update()}
  },'secondary')
  const run=button('',()=>{
    if(s.busy||s.closed)return
    if(s.running)textCache.pause(state)
    else textCache.build(state,filter.value)
  },'primary')
  const body=box('modalBody stack',row(name,grow(),summary),bar,detail,filter,notice,status)
  function update(){
    const count=state.grams.size,total=state.space.docs.size
    bar.max=Math.max(1,total);bar.value=count
    summary.textContent=count.toLocaleString()+' of '+total.toLocaleString()+' files'
    detail.textContent=s.restored.toLocaleString()+' reused from disk · '+(state.gramBytes/1048576).toFixed(2)+' of 24 MiB in memory'
    notice.textContent=s.db?
      (s.epoch?'Saved on this device. ':'Memory only. Enable saving only for trusted folders. ')+
      'The saved index keeps paths, file stamps and letter patterns that may reveal words. It excludes file contents and unsaved edits. Entries expire after 30 days of inactivity.':
      'In memory for this session. The desktop app can also save an index locally for trusted folders.'
    status.textContent=s.error||s.status||(s.corrupt?'Unreadable entries skipped. Rebuild to replace them.':'Search always checks possible matches. Unindexed files are searched normally.')
    toggle.textContent=s.epoch?'Turn off and clear':'Save for this folder'
    toggle.disabled=s.busy||s.running;filter.disabled=s.busy||s.running
    run.textContent=s.running?'Pause indexing':'Build index'
    run.disabled=!!s.busy
  }
  update()
  modal('Search index',body,box('modalFoot',s.db&&toggle,grow(),button('Done',closeDialog,'secondary'),run))
  s.update=update
  finishDialog=()=>{if(s.update===update)s.update=null}
}
