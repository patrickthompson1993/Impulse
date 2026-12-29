
let helpID=0,helpTimer,completion=null,assistView=null
const showType=t=>t==='f64'?'number':t||'unknown'
function hideTip(){$('#tip').hidden=true}
function clearAssist(){
  clearTimeout(helpTimer);helpID++
  completion=null;assistView=null;$('#suggest').hidden=true;hideTip()
}
function anchorAssist({ink}){
  assistView={ink,top:ink.scrollTop,left:ink.scrollLeft}
}
function scrollAssist({ink}){
  // The browser can deliver the scroll from a previous jump after we
  // requested completion at the new caret. Ignore that queued notification.
  if(assistView?.ink===ink && assistView.top===ink.scrollTop && assistView.left===ink.scrollLeft)return
  clearAssist()
}
function wantsCompletion(pane,inserted,at){
  if(pane.fields.length||pane.composing||!S.prefs.complete||!hasLanguage(pane.doc.path)||!/[\w.,(]$/.test(inserted))return false
  // Cradle ignores prefixes that start with a digit or exceed 96 bytes.
  // Keep suggestions for names such as gain2, and never scan a whole line.
  if(isSource(pane.doc.path)&&/\d$/.test(inserted)){
    const source=pane.doc.source
    let start=at
    while(start>0&&at-start<=96&&kernel.identifier(source.charCodeAt(start-1)))start--
    if(at-start>96||kernel.digit(source.charCodeAt(start)))return false
  }
  return true
}
function scheduleComplete(pane,character){
  if(!/[\w.,(]$/.test(character))return
  anchorAssist(pane)
  const signature=/[,(]$/.test(character)
  clearTimeout(helpTimer)
  helpTimer=setTimeout(()=>offer(pane,signature?'signature':'auto').catch(fault),kernel.completionDelay(pane.doc.source.length))
}
async function languageAt(pane,offset){
  const doc=pane.doc,source=doc.source
  const project=S.context?.byPath[doc.path]||''
  const t=performance.now()
  const answer=isJvm(doc.path)?jvm.complete(doc,offset):await ask({method:'complete',source,project,offset:byteOffset(source,offset)})
  measure('completion',performance.now()-t)
  return answer
}
function hintFor(pane,position,content) {
  const tip=$('#tip')
  tip.replaceChildren(content);tip.hidden=false
  const {x,y,top}=pane.xy(position)
  positionPopup(tip,x,y,top)
}
async function offer(pane=S.active,mode='explicit') {
  if(!pane?.doc||!hasLanguage(pane.doc.path))return
  pane.ink.focus({preventScroll:true})
  // Flush a selection still pending from a keyboard jump. Its delayed
  // DOM event must not invalidate this request at the same position.
  pane.selectionChanged()
  clearAssist()
  anchorAssist(pane)
  const token=helpID,doc=pane.doc,{start}=pane.range(),source=doc.source
  const answer=await languageAt(pane,start)
  if(token!==helpID||pane!==S.active||source!==doc.source||doc!==pane.doc||start!==pane.range().start)return
  const {signature,prefix='',span:where,expected}=answer
  if(mode==='signature'){
    if(signature){
      const args=box('signature',span('tok-fn',signature.name),'(')
      signature.parameters.forEach((p,i)=>args.append(i?', ':'',span(i===signature.active?'paramActive':'',p.name+': '+showType(p.type))))
      args.append(') -> ',span('tok-type',showType(signature.type)))
      hintFor(pane,start,box('stack',args,signature.documentation&&small(signature.documentation)))
    }
    return
  }
  const range=where?charRange(source,where):getWord(source,start)
  const list=[...(answer.items||[])]
  const candidates=source.slice(doc.starts[doc.row(range.start)],range.start).trim()?[]:
    templateCatalog(templateLang(doc.path)).filter(t=>t.label.startsWith(prefix)&&!t.body.includes('$SELECTION'))
  for(const tpl of candidates){
    const entry={label:tpl.label,insert:compileTemplate(tpl.body).text,kind:'snippet',detail:tpl.detail,documentation:'Live template · Tab to edit fields',template:tpl}
    if(prefix===tpl.label)list.unshift(entry);else list.push(entry)
  }
  if(mode==='auto'&&list.length===1&&list[0].insert===prefix)return
  if(!list.length){if(mode==='explicit')notify('No completions at the cursor.');return}
  const popup=$('#suggest')
  popup.setAttribute('role','listbox')
  const options=box('options'),description=box('detail')
  const model=completion={pane,range,list,index:0,doc,rev:doc.rev,options,description}
  for(const [index,item] of list.slice(0,120).entries()){
    const glyph={function:'function',keyword:'code',snippet:'braces',type:'type',module:'box',record:'type',method:'function'}[item.kind]||'dot'
    const option=button(item.label,()=>acceptSuggestion(index),'opt',glyph)
    option.setAttribute('role','option')
    option.append(item.example?span('tag success','Tested'):null||'',grow(),small(item.type||item.kind||''))
    option.onpointerdown=e=>e.preventDefault()
    option.onmouseenter=()=>selectSuggestion(index,false)
    options.append(option)
  }
  popup.onmousedown=e=>e.preventDefault()
  popup.replaceChildren(expected?box('expected',small('Expected '),code(showType(expected))):'',options,description)
  popup.hidden=false
  selectSuggestion(0)
  const {x,y,top}=pane.xy(model.range.start)
  positionPopup(popup,x,y,top)
}
function selectSuggestion(index,reveal=true) {
  if(!completion)return
  const model=completion,n=model.options.children.length
  model.options.children[model.index]?.setAttribute('aria-selected','false')
  model.index=(index+n)%n
  const active=model.options.children[model.index],item=model.list[model.index]
  active.setAttribute('aria-selected','true')
  if(reveal)active.scrollIntoView({block:'nearest'})
  const preview=item.example?item.insert:item.detail||item.insert
  model.description.replaceChildren(highlighted(preview||item.label),
    small(item.example?'Test · '+item.example.test:item.documentation||item.kind))
}
function acceptSuggestion(index){
  const model=completion
  if(!model)return
  const {doc,range,pane,rev}=model,item=model.list[index??model.index]
  clearAssist()
  if(doc!==pane.doc||doc.rev!==rev)return
  if(item.template)return insertTemplate(pane,item.template,range.start,range.end)
  const insert=item.insert||item.label,base=range.start
  const fields=(item.fields?.length?item.fields:item.selection?[item.selection]:[]).map(s=>{
    const p=charRange(insert,s)
    return spanAt(base+p.start,base+p.end)
  })
  pane.edit(base,range.end,insert,fields[0]||spanAt(base+insert.length))
  pane.fields=fields
  pane.ink.focus({preventScroll:true})
  if(fields.length)pane.select(fields[0].start,fields[0].end)
}
function handleAssistKey(e) {
  if(e.key==='Escape'&&(completion||!$('#tip').hidden)){e.preventDefault();clearAssist();return true}
  if(!completion)return false
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();selectSuggestion(completion.index+(e.key==='ArrowDown'?1:-1));return true}
  if((e.key==='Enter'||e.key==='Tab')&&!e.shiftKey&&!e.metaKey&&!e.altKey&&!e.ctrlKey){e.preventDefault();acceptSuggestion();return true}
  return false
}
async function showHover(pane,position) {
  const doc=pane.doc
  if(!doc||!hasLanguage(doc.path)||pane.hoverAt!==position)return
  const issue=S.problems.find(p=>p.path===doc.path&&p.start<=position&&p.end>=position)
  if(issue)return hintFor(pane,position,box('stack',span('danger',issue.message),issue.hint&&small(issue.hint)))
  const word=getWord(doc.source,position)
  if(!word.word)return
  const ticket=helpID
  try{
    const answer=await languageAt(pane,word.end)
    if(ticket!==helpID||pane.hoverAt!==position||pane.doc!==doc||completion)return
    const hover=answer.hover
    if(hover)hintFor(pane,word.start,box('stack',highlighted(hover.label+' '+(hover.detail||hover.type||'')),hover.documentation&&small(hover.documentation),hover.example&&small('Test · '+hover.example.test)))
  }catch{}
}
