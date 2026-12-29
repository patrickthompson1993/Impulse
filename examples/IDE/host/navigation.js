// Stay bound to the EditBuffer so moves and renames don't lose a location.
// Only coordinates are retained. We never persist disk-backed source here.
let visits=[],lastJump=null
function resetVisits(){visits=[];lastJump=null}
function trackVisit(pane,edited=false){
  if(!pane?.doc||!pane.proj)return
  const {start,end}=pane.range()
  addVisit(pane.doc,start,end,edited)
}
function addVisit(doc,start,end,edited){
  if(S.space?.docs.get(doc.path)!==doc)return
  const row=doc.row(start)
  // One entry per line and kind. A new visit should not erase the last edit.
  const i=visits.findIndex(v=>v.doc===doc&&v.edited===edited&&doc.row(v.start)===row)
  if(i!==-1)visits.splice(i,1)
  visits.unshift({doc,start,end,edited})
  if(visits.length>96)visits.length=96
}
function fileSymbols(doc){
  if(!doc)return []
  if(pluginLanguages.get(doc.path))return pluginLanguages.definitions(doc)
  return isJvm(doc.path)?jvm.symbols(doc.path):S.symbols.filter(s=>s.path===doc.path)
}
function markEdit(doc,start,end,size){
  pluginLanguages.changed(doc,doc.row(start),doc.row(start+size))
  if(S.space?.docs.get(doc.path)!==doc)return
  for(const v of visits)if(v.doc===doc){
    v.start=kernel.move(v.start,start,end,size)
    v.end=kernel.move(v.end,start,end,size)
  }
  lastJump=null
  addVisit(doc,start+size,start+size,true)
}
function validVisit(v){return v.doc.loaded&&S.space.docs.get(v.doc.path)===v.doc}
async function jumpToEdit(){
  const recent=visits.filter(v=>v.edited&&validVisit(v))
  if(!recent.length)return notify('No edits yet in this project')
  const now=locationNow(),same=lastJump&&now?.path===lastJump.doc.path&&now.start===lastJump.start
  const next=recent[same?(recent.indexOf(lastJump)+1)%recent.length:0]
  await navigate({path:next.doc.path,start:next.start})
  lastJump=next
}

// The preview never mounts a document in the editor or changes its cursor.
// Only tokenize the visible excerpt, even for very large files.
function sourceExcerpt(doc,start,end=start,radius=5){
  const row=doc.row(start),from=Math.max(0,row-radius),to=Math.min(doc.starts.length,row+radius+1)
  const block=box('sourceExcerpt')
  for(let i=from;i<to;i++){
    const source=doc.line(i),base=doc.starts[i]
    const left=i===row?Math.max(0,start-base-65):0
    const code=el('code')
    if(left)code.append('…')
    paintLine(code,source.slice(left,left+420),[{start:start-base-left,end:end-base-left,cls:'navMark'}],false,doc,i)
    if(source.length>left+420)code.append('…')
    const item=box('excerptLine'+(i===row?' here':''),span('excerptNo',String(i+1)),code)
    block.append(item)
  }
  return block
}
function showNavigator(mode='recents'){
  const origin=S.active,editor=current(),space=S.space
  trackVisit(origin)
  const modes={recents:'Recent files',locations:'Locations',edits:'Edits',structure:'Structure'}
  const query=field('Filter locations','','Search files, lines and symbols')
  const tabs=box('scopeTabs'),list=box('navList'),preview=box('navPreview'),hint=small('')
  const open=button('Open',()=>go(false),'primary')
  const split=button('Open in split',()=>go(true),'secondary','split')
  const body=box('navBody',tabs,box('lookup',icon('search'),query),box('navGrid',list,preview))
  const foot=box('modalFoot',hint,grow(),split,open)
  let choice=0,items=[]
  list.id='locationOptions';list.setAttribute('role','listbox')
  query.setAttribute('role','combobox');query.setAttribute('aria-controls',list.id);query.setAttribute('aria-expanded','true')
  for(const [id,name] of Object.entries(modes)){
    const b=button(name,()=>{mode=id;query.value='';draw();query.focus()},'scopeTab')
    b.dataset.mode=id;tabs.append(b)
  }
  function entries(){
    if(mode==='structure'){
      if(!editor)return []
      const symbols=fileSymbols(editor).map(s=>({
        doc:editor,start:s.start,end:s.end,title:shortName(s.name),detail:s.signature||s.kind,glyph:symbolGlyph(s)
      }))
      for(const test of S.tests)if(test.path===editor.path)symbols.push({
        doc:editor,start:test.start,end:test.start+4,title:test.name,detail:test.passed?'Passing test':'Failed test',glyph:'test'
      })
      return symbols.sort((a,b)=>a.start-b.start)
    }
    const seen=new Set(),out=[]
    for(const v of visits)if(validVisit(v)&&(mode!=='edits'||v.edited)){
      const {doc,start}=v,row=doc.row(start),files=mode==='recents',key=files?doc.path:doc.path+'\n'+row
      if(seen.has(key))continue
      seen.add(key)
      const name=fileName(doc.path),line=doc.line(row).trim().slice(0,180)
      out.push({...v,title:files?name:line||'(empty line)',detail:files?doc.path:name+'  ·  '+(row+1),
        glyph:files?fileGlyph(doc.path):v.edited?'pencil':'clock'})
    }
    if(mode==='recents'&&out.length>1&&out[0].doc===editor)out.push(out.shift())
    return out
  }
  async function go(other){
    const entry=items[choice]
    if(!entry||space!==S.space||!validVisit(entry))return
    const {doc,start,end}=entry
    if(doc.rev!==entry.rev){draw();return}
    closeDialog()
    if(other){
      const pane=await splitView(doc.path,'',origin)
      pane?.select(start,end)
    }else await navigate({path:doc.path,start,end})
  }
  function select(index){
    list.children[choice]?.setAttribute('aria-selected','false')
    choice=index
    const item=items[index],b=list.children[index]
    if(!item||!b)return
    b.setAttribute('aria-selected','true')
    query.setAttribute('aria-activedescendant',b.id)
    b.scrollIntoView({block:'nearest'})
    const {doc,start,end}=item
    const title=box('navPath',icon(fileGlyph(doc.path)),span('',doc.path),grow(),small('Line '+(doc.row(start)+1)))
    title.title=doc.path
    if(doc.dirty)title.append(span('navChanged','Modified'))
    preview.replaceChildren(title,sourceExcerpt(doc,start,end,7))
  }
  function draw(){
    const all=entries(),term=query.value.trim().toLowerCase()
    const words=term.split(/\s+/)
    items=term?all.filter(v=>{
      const haystack=(v.title+' '+v.detail+' '+v.doc.path).toLowerCase()
      return words.every(w=>haystack.includes(w))
    }):all
    const total=items.length
    items=items.slice(0,200)
    for(const tab of tabs.children){
      tab.classList.toggle('selected',mode===tab.dataset.mode)
      tab.setAttribute('aria-pressed',String(mode===tab.dataset.mode))
    }
    query.placeholder=mode==='structure'?'Find a declaration or test':mode==='recents'?'Filter by file name or path':'Find a line of code or file'
    query.removeAttribute('aria-activedescendant')
    list.replaceChildren();preview.replaceChildren()
    hint.textContent=(total>200?'200 of ':'')+total+' '+(total===1?'result':'results')+'   ·   ↑ ↓  choose   ·   ⇧ Enter  split'
    open.disabled=split.disabled=!total
    if(!total){
      const empty=term?'No matches':mode==='edits'?'Edit a line to find it here':mode==='structure'?'No declarations in this file':'No recent locations'
      list.append(box('navEmpty',empty));return
    }
    items.forEach((v,i)=>{
      v.rev=v.doc.rev
      const b=button('',()=>{select(i);return go(false)},'navOption',v.glyph)
      b.append(box('navText',span('',v.title),small(v.detail)))
      if(v.doc.dirty)b.append(span('navDot','●'))
      b.title=v.doc.path+':'+(v.doc.row(v.start)+1)
      b.setAttribute('role','option');b.setAttribute('aria-selected','false')
      b.id='navItem'+i;b.tabIndex=-1
      b.onpointermove=e=>{if(e.pointerType==='mouse'&&choice!==i)select(i)}
      list.append(b)
    })
    choice=0;select(0)
  }
  query.oninput=draw
  query.onkeydown=e=>{
    if(e.isComposing)return
    if(e.key==='Enter'){e.preventDefault();go(e.shiftKey).catch(fault);return}
    if(['ArrowUp','ArrowDown'].includes(e.key)&&items.length){
      e.preventDefault()
      select(cr('navigator.move',choice,e.key==='ArrowUp'?-1:1,items.length).index)
    }
  }
  modal('Navigate',body,foot,'navigatorDialog')
  draw();query.focus()
}

// Keep the exact previous selections, including a zero-width caret. A new
// selection, a changed revision or a different tab invalidates the path.
function selectStructure(pane,id){
  const doc=pane?.doc
  if(!doc)return
  const {start,end}=pane.range(),source=doc.source
  const row=doc.row(start),base=doc.starts[row],line=doc.line(row)
  if(id==='matchingBrace'){
    const pos=brackets(doc,row).find(t=>t.pos===start)||brackets(doc,row).find(t=>t.pos===start-1)
    const mate=pos?mateOf(doc,pos.pos):-1
    if(mate<0)return notify('Place the cursor next to a matched bracket.')
    remember();pane.select(mate);return
  }
  let trail=pane.structureTrail
  if(!trail||trail.doc!==doc||trail.rev!==doc.rev||start!==trail.start||end!==trail.end){
    trail=pane.structureTrail={doc,rev:doc.rev,start,end,steps:[]}
  }
  if(id==='shrinkSelection'){
    const prev=trail.steps.pop()
    if(prev){Object.assign(trail,prev);pane.select(prev.start,prev.end)}
    return
  }
  const choices=[],add=(first,last)=>{
    if(first>=0&&first<=start&&last>=end&&last>first&&last<=source.length)choices.push({first,last})
  }
  const word=getWord(source,start)
  add(word.start,word.end)
  if(line.length<=16384){
    const tokens=isJvm(doc.path)?jvmIndex.rowTokens(doc,row,line):lexLine(line)
    for(const match of line.matchAll(/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/g)){
      const from=base+match.index,to=from+match[0].length
      if(start<from||start>to)continue
      add(from,to)
      if(line[to-base]==='('&&brackets(doc,row).some(t=>t.pos===to)){
        const mate=mateOf(doc,to)
        if(mate>to)add(from,mate+1)
      }
    }
    for(const t of tokens){
      if(t.color==='str')add(base+t.start+1,base+t.end-1)
      if(t.color)add(base+t.start,base+t.end)
    }
  }
  // Scan outwards only as far as the nearest enclosing delimiters. Ignore
  // punctuation inside comments and literals, using the editor's own lexer.
  const stack=[]
  outer:for(let i=row;i>=0&&row-i<1000;i--){
    for(const token of brackets(doc,i).reverse()){
      if(token.pos>start)continue
      if(token.kind<0){if(token.pos<start)stack.push(-token.kind);continue}
      if(stack.at(-1)===token.kind){stack.pop();continue}
      if(stack.length)continue
      const right=mateOf(doc,token.pos)
      if(right<0||right+1<end)continue
      add(token.pos+1,right)
      add(token.pos,right+1)
      const left=source.slice(Math.max(doc.starts[i],token.pos-400),token.pos)
      const callee=left.match(/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/)
      if(callee)add(token.pos-callee[0].length,right+1)
      if(token.pos<start||right+1>end)break outer
    }
  }
  add(base+line.length-line.trimStart().length,base+line.trimEnd().length)
  add(base,doc.end(row))
  if(!S.pending&&S.checked?.ok)for(const s of S.symbols)if(s.path===doc.path)add(s.start,s.end)
  add(0,source.length)
  const {first,last}=cr('navigator.expand',choices,start,end)
  if(first===start&&last===end)return
  trail.steps.push({start,end})
  trail.start=first;trail.end=last
  pane.select(first,last)
}
