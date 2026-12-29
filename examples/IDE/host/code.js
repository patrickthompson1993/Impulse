
// Keep compiler byte positions at the boundary. Both panes and the source
// index use UTF-16 so an emoji in a comment cannot move the intended edit.
async function quickFix(issue=null,automatic=false) {
  if(!automatic&&isJvm(activePath())&&!issue?.plugin&&jvm.quickFix)return jvm.quickFix(issue)
  if(!issue&&S.pending)await checkProject()
  const ctx=S.context
  issue=issue||S.problems[0]
  if(issue?.plugin)return automatic?undefined:plugins.fix(issue)
  if(!issue?.replacement||!ctx){
    if(automatic)return
    if(S.checked?.typeEdits?.length)return fillTypes()
    if(issue){await navigate(issue);return showPanel('bottom','problems')}
    return notify('No fixes available at this revision.')
  }
  if(!S.problems.includes(issue)||ctx.generation!==S.generation)return
  const candidate=Object.create(null)
  const src=ctx.sources[issue.path]
  if(!src)return
  if(automatic){
    if(!S.lastGood||S.lastGood.key!==ctx.key||S.suppressRepair===S.generation)return
    // The compiler additionally checks exact test bodies, a test that
    // exercises the repair and the original public and tool surface.
    const trial=await ask({method:'preview',files:ctx.files,baseline:S.lastGood.files,repair:true})
    if(!trial.repair||ctx!==S.context||ctx.generation!==S.generation||dialog.open)return
    for(const [key,text] of Object.entries(trial.repair.files))candidate[ctx.byName[key]]=text
  }else candidate[issue.path]=src.slice(0,issue.start)+issue.replacement+src.slice(issue.end)
  await previewFiles('Replace '+src.slice(issue.start,issue.end)+' with '+issue.replacement,candidate,{automatic})
}
async function fillTypes(){
  if(!await checked())return
  const edits=S.checked.typeEdits||[],ctx=S.context
  if(!edits.length)return notify('All available types are written out.')
  const updates={...ctx.sources}
  for(const edit of [...edits].sort((a,b)=>b.span.start-a.span.start)){
    const path=ctx.byName[edit.project||''],{start,end}=charRange(ctx.sources[path],edit.span)
    updates[path]=updates[path].slice(0,start)+edit.replacement+updates[path].slice(end)
  }
  await previewFiles('Write '+edits.length+' inferred type'+(edits.length===1?'':'s'),updates)
}
function signatureEditor(ctx,ref,request){
  const info=ref.signature(ctx.sources,request.path,request.start)
  if(!info.ok)throw Error(info.message)
  const rows=box('signatureRows'),sample=el('code','signatureSample')
  const error=span('danger'),status=span('muted')
  error.setAttribute('role','alert')
  const items=info.parameters.map(p=>({...p,input:field('Name for '+p.name,p.name)}))
  const preview=button('Preview changes',review,'primary','diff')
  const reset=button('Reset',()=>{items.sort((a,b)=>a.index-b.index);for(const p of items)p.input.value=p.name;render()},'textBtn')
  const describe=()=>{
    error.textContent=''
    sample.textContent=info.name+'('+items.map(p=>(p.input.value.trim()||'…')+(p.type?': '+p.type:'')).join(', ')+')'
    preview.disabled=!items.some((p,i)=>p.index!==i||p.input.value.trim()!==p.name)
  }
  function move(i,delta){
    const dest=i+delta
    if(dest<0||dest>=items.length)return
    const [moved]=items.splice(i,1)
    items.splice(dest,0,moved)
    render()
    moved.input.focus()
  }
  function render(){
    rows.replaceChildren()
    items.forEach((p,i)=>{
      const up=ib('Move '+p.name+' up','up',()=>move(i,-1))
      const down=ib('Move '+p.name+' down','down',()=>move(i,1))
      up.disabled=!i;down.disabled=i===items.length-1
      const position=span('muted',String(i+1))
      p.input.oninput=describe
      p.input.onkeydown=e=>{
        if(e.altKey&&['ArrowUp','ArrowDown'].includes(e.key)){
          e.preventDefault();move(i,e.key==='ArrowUp'?-1:1)
        }else if(e.key==='Enter'&&!preview.disabled&&!e.isComposing){e.preventDefault();preview.click()}
      }
      rows.append(box('signatureRow',position,p.input,el('code','muted',p.type||'inferred'),up,down))
    })
    describe()
  }
  async function review(){
    if(ctx!==S.context||ctx.generation!==S.generation){
      error.textContent='The file changed. Reopen Change Signature to use the latest code.'
      preview.disabled=true
      return
    }
    const parameters=items.map(p=>({name:p.input.value.trim(),index:p.index}))
    const change=ref.plan(ctx.sources,{...request,parameters})
    if(!change.ok){error.textContent=change.message;return}
    await previewFiles('Change signature · '+info.name,change.files)
  }
  status.textContent=info.uses+' use'+(info.uses===1?'':'s')+' across '+info.files+' file'+(info.files===1?'':'s')
  render()
  modal('Change signature · '+info.name,box('modalBody signatureBody',
    box('row',span('muted',info.path),grow(),status),sample,rows,
    span('muted',keys('Alt ArrowUp')+' / '+keys('Alt ArrowDown')+' to reorder. Names update in the function body.'),
    info.linked&&span('signatureWarning','This function is shared. Check callers outside the workspace before saving.'),error),
    box('modalFoot',reset,grow(),button('Cancel',closeDialog,'secondary'),preview),'signatureDialog')
  items[0].input.select()
}

async function refactorCommand(kind){
  const doc=current()
  if(!doc||!isSource(doc.path))return notify('Open a Cradle source file to refactor.')
  const {start,end}=S.active.range()
  if(!await checked())return
  const ctx=S.context
  if(current()!==doc)return
  const ref=createRefactor(cr,ctx.byName)
  const request={path:doc.path,start,end,kind}
  let title=actionItem(kind)[0].replace(/(?:…|\.{3})$/,'')
  if(kind==='changeSignature')return signatureEditor(ctx,ref,request)
  if(kind==='rename'){
    const found=ref.analyze(ctx.sources,doc.path,start)
    if(!found.can.includes('rename'))throw Error(found.message)
    request.name=await promptDialog(title+' '+found.name,'New name · '+found.usages.length+' use(s)',found.name,'Preview changes')
    if(!request.name||request.name===found.name)return
    title='Rename '+found.name+' to '+request.name
  }else if(kind.startsWith('extract')){
    if(start===end)throw Error('Select the expression to extract first.')
    request.name=await promptDialog(title,kind==='extractFunction'?'Function name':'Variable name',kind==='extractFunction'?'calculate':'value','Preview changes')
    if(!request.name)return
  }
  if(ctx!==S.context||ctx.generation!==S.generation)throw Error('The file changed. Select the expression again.')
  const change=ref.plan(ctx.sources,request)
  if(!change.ok)throw Error(change.message)
  if(!change.edits.length)return notify(change.message)
  await previewFiles(title,change.files)
}
async function symbolAction(id){
  if(isJvm(activePath()))return jvm.symbol(id)
  const pane=S.active,doc=pane?.doc
  if(pluginLanguages.get(doc?.path))return pluginLanguages.symbol(doc,pane.range().start,id)
  if(!doc||!isSource(doc.path))return notify('Select a name in a Cradle file.')
  const {start}=pane.range(),word=getWord(doc.source,start)
  if(S.pending||!S.context)await checkProject()
  const ctx=S.context
  if(!ctx||current()!==doc)return
  const found=createRefactor(cr,ctx.byName).analyze(ctx.sources,doc.path,start)
  const answer=await languageAt(pane,word.end)
  if(ctx!==S.context||ctx.generation!==S.generation||doc!==current())return
  const hover=answer.hover
  let place=found.definition
  if(!place&&hover?.origin?.span){
    const path=ctx.byName[hover.origin.project||'']
    if(path)place={path,...charRange(ctx.sources[path],hover.origin.span)}
  }
  if(!place&&id!=='documentation')return notify(found.message||'Select a declared name.')
  if(id==='definition')return navigate(place)
  if(id==='references'){
    S.usages=found.usages
    showPanel('bottom','usages',true)
    if(!found.usages.length)notify('No references found in these modules.')
    return
  }
  const name=found.name||hover?.label||word.word
  const symbol=S.symbols.find(s=>s.path===place?.path&&shortName(s.name)===name&&place.start>=s.start&&place.start<=s.end)
  const target=place&&S.space.docs.get(place.path)
  const text=symbol?target.source.slice(symbol.start,symbol.end):target?target.line(target.row(place.start)):''
  if(!text&&!hover&&id==='documentation')return guideAtCaret()
  if(!text&&!hover)return notify('Select a function, type or parameter.')
  const view=box('modalBody stack symbolView')
  if(target)view.append(row(token(found.kind||hover?.kind||'symbol'),small(place.path+' · '+(target.row(place.start)+1)),grow(),small(found.usages.length+' uses')))
  if(id==='documentation'&&hover){
    view.append(highlighted(hover.label+' '+(hover.detail||hover.type||'')))
    if(hover.documentation)view.append(span('',hover.documentation))
    if(hover.example)view.append(label('Passing example'),highlighted(hover.insert+'('+hover.example.arguments.join(', ')+')'),small(hover.example.test))
  }
  if(text)view.append(highlighted(text))
  if(symbol){
    const inspect=await ask({method:'inspect',symbol:symbol.name})
    if(ctx!==S.context||ctx.generation!==S.generation)return
    for(const [heading,names] of [['Calls',symbol.uses],['Called by',symbol.callers],['Affected tests',inspect.tests||[]]]){
      if(!names?.length)continue
      const section=box('symbolLinks')
      for(const n of names){
        const loc=symbolNamed(n)||S.tests.find(t=>t.full===n)
        section.append(loc?button(n,()=>{closeDialog();return navigate(loc)},'textBtn','link'):small(String(n)))
      }
      view.append(label(heading),section)
    }
  }
  const foot=box('modalFoot',button('Close',closeDialog,'secondary'))
  if(id==='documentation')foot.prepend(button('Language guide',guideAtCaret,'textBtn','book'),grow())
  if(symbol)foot.prepend(button('Call hierarchy',()=>showHierarchy('callers',symbol.name),'textBtn','branch'))
  if(place)foot.append(button('Go to definition',()=>{closeDialog();return navigate(place)},'primary','link'))
  modal((id==='peek'?'Peek · ':'Documentation · ')+name,view,foot)
}
function recordsTable(rows,item){
  const columns=Object.keys(rows[0]),wrap=box('recordTable')
  const table=el('table'),header=el('tr','',el('th','','#'))
  for(const key of columns)header.append(el('th','',key))
  const body=el('tbody')
  table.append(el('thead','',header),body);wrap.append(table)
  let from=0
  const addRows=()=>{
    const next=Math.min(from+75,rows.length)
    for(;from<next;from++){
      const index=from,record=rows[index]
      const tr=el('tr','',el('td','',String(index+1)))
      for(const column of columns){
        const data=record[column]
        const text=pretty(data)
        const td=el('td',typeof data==='number'?'numeric':'',text.length>256?text.slice(0,256)+'…':text)
        td.title=text;tr.append(td)
      }
      tr.tabIndex=0;tr.title='Trace row '+(index+1)
      bind(tr,()=>inspectRecord(item,index))
      tr.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();tr.click()}}
      body.append(tr)
    }
    if(from<rows.length)wrap.append(button('Show more · '+(rows.length-from)+' remaining',e=>{e.currentTarget.remove();addRows()},'textBtn'))
  }
  addRows();return wrap
}
function dataLiteral(type,value){
  if(type.endsWith('[]'))return '['+value.map(v=>dataLiteral(type.slice(0,-2),v)).join(', ')+']'
  const definition=S.checked.records?.find(d=>d.name===type||shortName(d.name)===shortName(type))
  if(!definition)return JSON.stringify(value)
  return shortName(definition.name)+' { '+definition.fields.map(f=>f.name+': '+dataLiteral(f.type,value[f.name])).join(', ')+' }'
}
async function addRowTest(item,index){
  if(item.generation!==S.generation||item.revision!==S.checked?.revision)throw Error('Run this function again before creating a test.')
  const entry=symbolNamed(item.name)
  const args=entry.params.map((p,i)=>dataLiteral(p.type,item.args[i])).join(', ')
  const result=dataLiteral(entry.type.slice(0,-2),item.value[index])
  const expr=shortName(entry.name)+(entry.kind==='node'?'':'('+args+')')
  const base='Keep '+shortName(entry.name)+' row '+(index+1)
  let name=base,attempt=1
  while(S.tests.some(t=>t.name===name))name=base+' ('+(++attempt)+')'
  const snippet='test '+JSON.stringify(name)+' {\n    '+expr+'['+index+'] == '+result+'\n}\n'
  if(enc.encode(snippet).length>65536)throw Error('Use fewer inputs to keep this test small.')
  closeDialog()
  await previewFiles('Add row test',{[entry.path]:S.context.sources[entry.path].trimEnd()+'\n\n'+snippet})
}
// Compiler spans are UTF-8 byte ranges. Decode only the requested slices
// while drawing the trace and convert to editor offsets on navigation.
function rowCalculations(item){
  const ctx=S.context,bytes=new Map()
  function site(event){
    const path=ctx.byName[event.project||'']||symbolNamed(event.symbol)?.path
    const source=ctx.sources[path]
    if(typeof source!=='string'||!event.span)return
    if(!bytes.has(path))bytes.set(path,enc.encode(source))
    const {start,end}=event.span,data=bytes.get(path)
    if(!(start>=0&&start<end&&end<=data.length))return
    const expression=dec.decode(data.subarray(start,end))
    return {expression,open:()=>{
      if(item.generation!==S.generation||item.revision!==S.checked?.revision)
        return notify('Run again to see this expression in the current code.')
      closeDialog()
      return navigate({path,...charRange(source,event.span)})
    }}
  }
  function calculation(event){
    const target=site(event)
    const entry=target?button('',target.open,'rowCalc'):box('rowCalc')
    const expression=target?.expression||event.type
    const value=pretty(event.value)
    entry.append(span('rowOwner',event.symbol),code(expression),span('rowEquals','→'),code(value))
    entry.title=event.symbol+'\n'+expression+' → '+value
    return entry
  }
  function render(section,events){
    const kinds=events.map(({op},index)=>({index,kind:typeof op==='string'?op:Object.keys(op)[0]}))
    const picks=cr('values.highlights',kinds)
    const count=events.length
    const list=el('details','',el('summary','',(picks.length?'All ':'')+count+(count===1?' calculation':' calculations')))
    const focus=box('rowHighlights',picks.map(i=>calculation(events[i])))
    list.ontoggle=()=>{
      focus.hidden=list.open
      if(list.open&&list.childElementCount===1)list.append(...events.map(calculation))
    }
    if(picks.length)section.append(focus)
    section.append(list)
  }
  return {site,render}
}
async function inspectRecord(item,index){
  const record=item.value[index]
  const view=box('modalBody stack symbolView',label('Output row '+(index+1)),highlighted(fmt(record)))
  const foot=box('modalFoot',button('Copy row',()=>copyText(fmt(record)),'secondary','copy'))
  if(item.name&&item.generation===S.generation&&S.checked?.revision===item.revision){
    const trace=await ask({method:'explainRow',name:item.name,args:item.args,index})
    if(item.generation!==S.generation)return
    if(trace.ok){
      const calculations=rowCalculations(item)
      for(const step of trace.path){
        const target=calculations.site(step)
        const heading=row(token(step.action),step.symbol,grow())
        if(target)heading.append(button('Open source',target.open,'textBtn','link'))
        const section=box('rowTraceStep',heading,highlighted(step.source))
        if(step.value!==undefined)section.append(code(pretty(step.value)))
        if(step.calculations?.length)calculations.render(section,step.calculations)
        view.append(section)
      }
      if(trace.omitted)view.append(small(trace.omitted+(trace.omitted===1?' calculation':' calculations')+' omitted.'))
      foot.append(button('Add row test',()=>addRowTest(item,index),'primary','plus'))
    }else view.append(small(trace.error?.message||'No row trace available.'))
  }else view.append(small('Run again to trace this row against current code.'))
  modal('Trace Impulse · '+(record.title||record.name||'Row '+(index+1)),view,foot)
}
