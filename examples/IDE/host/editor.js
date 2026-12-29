
// Each pane owns its caret, folds and scroll offsets. The text and undo
// journal belong to the underlying file and are shared across views.
const themeMetrics=()=>({size:S.prefs.font,height:Math.round(S.prefs.font*S.prefs.spacing)})
const spanAt=(start,end=start)=>({start,end})
// A browser can defer restoring a textarea selection until after the task
// closing a modal. Commands need the original range synchronously.
function commandSelection(){
  const pane=S.active,doc=pane?.doc
  if(!doc)return ()=>{}
  const {ink,proj}=pane,rev=doc.rev
  const {selectionStart,selectionEnd,selectionDirection}=ink
  return ()=>{
    if(S.active!==pane||pane.doc!==doc||doc.rev!==rev||pane.proj!==proj)return
    ink.focus({preventScroll:true})
    ink.setSelectionRange(selectionStart,selectionEnd,selectionDirection)
  }
}
function textColumn(text) {
  let width=0
  for(const c of text)width+=c==='\t'?S.prefs.indent-width%S.prefs.indent:1
  return width
}
function scrollIntoView(pane) {
  const {ink,proj}=pane
  const at=ink.selectionDirection==='backward'?ink.selectionStart:ink.selectionEnd
  const row=rowOf(proj.starts,at), {height}=themeMetrics()
  const top=row*height+10,left=textColumn(proj.text.slice(proj.starts[row],at))*pane.cell()
  if(top<ink.scrollTop+height)ink.scrollTop=Math.max(0,top-height*3)
  else if(top+height*1.5>ink.scrollTop+ink.clientHeight)ink.scrollTop=top-ink.clientHeight+height*4
  if(left<ink.scrollLeft)ink.scrollLeft=Math.max(0,left-28)
  else if(left+15>ink.scrollLeft+ink.clientWidth)ink.scrollLeft=left-ink.clientWidth+36
}
class Pane {
  constructor(){
    this.doc=null;this.folds=new Map();this.tabs=[];this.pins=new Set();this.views=new Map()
    this.matches=[];this.multi=[];this.fields=[];this.pool=[]
    this.strip=box('tabs');this.crumb=box('crumb')
    this.live=box('liveStrip');this.live.hidden=true
    this.ink=el('textarea','ink')
    const input=this.ink
    input.wrap='off';input.spellcheck=false;input.autocapitalize='off'
    input.autocomplete='off';input.setAttribute('autocorrect','off');input.setAttribute('data-gramm','false')
    input.setAttribute('aria-label','Source editor')
    this.paint=box('paint')
    this.paint.setAttribute('aria-hidden','true')
    this.gutter=box('gutter')
    this.layer=box('sourceLayer',this.paint,input)
    this.minimap=el('canvas','minimap')
    this.surface=box('editSurface',this.gutter,this.layer,this.minimap)
    this.holder=box('searchContainer')
    this.empty=box('emptyPane')
    this.root=box('pane',this.strip,this.crumb,this.live,this.holder,this.surface,this.empty)
    $('#editors').append(this.root)
    this.focus=()=>{if(S.active!==this){clearAssist();trackVisit(S.active);S.active=this;trackVisit(this);renderTabs();renderSide();checkProject().catch(fault)}this.caret()}
    input.onfocus=this.focus
    input.onblur=()=>{if(!$('#suggest').matches(':hover'))clearAssist()}
    input.onscroll=()=>{this.refresh();if(S.active===this)scrollAssist(this)}
    input.onselect=()=>this.selectionChanged()
    input.onpointerdown=e=>{this.multi=[];this.fields=[];clearAssist();this.pointer=e.metaKey||e.ctrlKey}
    input.onclick=e=>{this.selectionChanged();if(this.pointer)dispatch('definition')}
    input.onmousemove=e=>this.hover(e)
    input.onmouseleave=()=>{clearTimeout(this.hoverDelay);this.hoverAt=-1;hideTip()}
    input.oncontextmenu=e=>{e.preventDefault();this.focus();menu(e,['definition','peek','references','hierarchy','affectedTests','documentation','contextGuide',null,'liveTemplates','surround','changeSignature','rename','extractVariable','extractFunction','inlineConstant','quickFix','format','arrows',null,'comment','fold','bookmark','breakpoint','runToCursor',null,'eval','run','liveValues','debug'])}
    input.onkeydown=e=>{if(!e.isComposing)this.key(e)}
    input.onkeyup=()=>this.selectionChanged()
    input.onbeforeinput=e=>{
      if(e.inputType.startsWith('history')){e.preventDefault();this.rewind(e.inputType==='historyRedo');return}
      this.before=this.range()
      // Keep the whole paste in one edit. Some WebKit/Chromium builds
      // issue a layout pass per newline on large native text insertions.
      if(!e.isComposing&&e.cancelable&&!this.multi.length&&e.inputType.startsWith('insert')){
        const text=e.dataTransfer?.getData('text/plain')??e.data
        if(text?.length>8192){
          const {start,end}=this.before
          this.before=null
          e.preventDefault()
          this.edit(start,end,text.replace(/\r\n?/g,'\n'))
          return
        }
      }
      if(this.multi.length&&!e.isComposing&&e.cancelable){
        const replace=e.inputType==='insertFromPaste'?e.dataTransfer?.getData('text/plain')??e.data:e.data
        if(typeof replace==='string'||e.inputType.startsWith('delete')){
          e.preventDefault();this.multiple(replace||'');return
        }
      }
    }
    input.oninput=e=>this.onInput(e)
    input.oncompositionend=()=>{this.composing=false;this.refresh();scheduleCheck(0)}
    input.oncompositionstart=()=>{this.composing=true;clearAssist()}
    input.onwheel=e=>{if(e.ctrlKey||e.metaKey){e.preventDefault();changeZoom(e.deltaY<0?1:-1)}}
    this.gutter.onwheel=e=>{e.preventDefault();input.scrollTop+=e.deltaY}
    this.minimap.onpointerdown=e=>{
      this.minimap.setPointerCapture(e.pointerId);this.jumpMap(e)
    }
    this.minimap.onpointermove=e=>{if(this.minimap.hasPointerCapture(e.pointerId))this.jumpMap(e)}
    this.resize=new ResizeObserver(()=>this.refresh())
    this.resize.observe(this.surface)
    this.mount(null)
  }
  destroy(){this.resize.disconnect();clearTimeout(this.hoverDelay);this.root.remove();this.doc=null}
  cell(){
    if(this.measuredFont!==S.prefs.font||!this.charSize){
      const ruler=span('ruler','0'.repeat(100));this.surface.append(ruler)
      this.charSize=ruler.getBoundingClientRect().width/100;ruler.remove()
      this.measuredFont=S.prefs.font
    }
    return this.charSize||S.prefs.font*.602
  }
  jumpMap(e){
    const r=this.minimap.getBoundingClientRect()
    this.ink.scrollTop=(e.clientY-r.top)/r.height*this.ink.scrollHeight-this.ink.clientHeight/2
  }
  range(){
    const {ink,proj}=this
    return proj?spanAt(proj.real(ink.selectionStart),proj.real(ink.selectionEnd)):spanAt(0)
  }
  mount(doc){
    if(this.doc){
      this.doc.view={...this.range(),scrollTop:this.ink.scrollTop,scrollLeft:this.ink.scrollLeft}
      this.views.set(this.doc.path,{...this.doc.view,folds:this.folds,rev:this.doc.rev})
    }
    clearAssist()
    this.doc=doc;this.fields=[];this.multi=[];this.matches=[];this.folds=new Map()
    this.holder.replaceChildren()
    valueStrip(this)
    this.empty.hidden=!!doc;this.crumb.hidden=this.surface.hidden=!doc
    this.empty.replaceChildren()
    if(!doc){
      this.proj=null
      this.empty.append(blank('Impulse for Cradle','',button('Open project',switchWorkspace,'soft','folder'),button('New file',()=>addFile(),'soft','plus')))
      return
    }
    const view=this.views.get(doc.path)||doc.view
    if(view.rev===doc.rev)this.folds=view.folds
    this.ink.setAttribute('aria-label','Edit '+doc.path)
    this.sync(view)
    this.ink.scrollTop=view.scrollTop;this.ink.scrollLeft=view.scrollLeft
    this.ink.focus({preventScroll:true})
    this.refresh()
  }
  sync(selection,external=false) {
    if(!this.doc)return
    if(external){this.folds.clear();this.multi=[];this.fields=[]}
    this.proj=projectText(this.doc,this.folds)
    const {ink,proj}=this
    const x=ink.scrollLeft,y=ink.scrollTop
    if(ink.value!==proj.text)ink.value=proj.text
    if(selection)ink.setSelectionRange(proj.visible(selection.start),proj.visible(selection.end))
    ink.scrollTop=y;ink.scrollLeft=x
    this.refresh()
  }
  select(start,end=start,reveal=true,focus=true){
    if(!this.doc)return
    const was=this.folds.size
    for(const item of this.proj.items)if(start<=item.end&&end>item.start)this.folds.delete(item.row)
    if(was!==this.folds.size)this.sync()
    if(focus)this.ink.focus({preventScroll:true})
    this.ink.setSelectionRange(this.proj.visible(start),this.proj.visible(end))
    if(reveal)scrollIntoView(this)
    this.caret()
  }
  caret(){
    if(!this.doc||S.active!==this)return
    const {start,end}=this.range()
    this.previous=start+'-'+end
    this.refresh();statusPosition(this,start,end)
    if(this.fields.length&&!this.fields.some(f=>start>=f.start&&end<=f.end))this.fields=[]
  }
  selectionChanged(){
    const {start,end}=this.range()
    if(this.previous===start+'-'+end||!this.doc)return
    if(this===S.active){if(!this.composing)clearAssist();this.caret()}
  }
  onInput(e){
    const startInput=performance.now()
    requestAnimationFrame(()=>measure('frame',performance.now()-startInput))
    const {proj,ink}=this
    const patch=changeSpan(proj.text,ink.value,ink.selectionStart)
    const start=proj.real(patch.start),end=proj.real(patch.end)
    const after=spanAt(ink.selectionStart+start-patch.start,ink.selectionEnd+start-patch.start)
    this.edit(start,end,patch.text,after,e.inputType==='insertText'?'typing':'edit',this.before,true)
    this.before=null
  }
  edit(start,end,text,after=spanAt(start+text.length),mode='edit',before=this.range(),native=false){
    const doc=this.doc
    if(!doc)return
    before=before||this.range()
    const change=this.fields.length&&fieldChange(this.fields,doc.source,start,end,text,after)
    if(change){
      ;({start,end,text,after}=change)
      if(change.mirrored){native=false;mode='edit'}
    }
    const first=doc.row(start),last=doc.row(end)
    if(!doc.apply(start,end,text,before,after,mode))return
    clearAssist()
    this.fields=change?change.next:[]
    this.multi=[];this.matches=[]
    if(this.folds.size){
      const delta=doc.row(start+text.length)-last, folds=new Map()
      for(const [a,b] of this.folds){
        if(a>last)folds.set(a+delta,b+delta)
        else if(b<first||a===first&&first===last&&!delta)folds.set(a,b)
      }
      this.folds=folds
    }
    if(native&&!this.proj.items.length)this.proj=projectText(doc,this.folds)
    else this.sync(after)
    if(!native)scrollIntoView(this)
    const assist=mode==='typing'&&wantsCompletion(this,text,after.start)
    onChanged(doc,this,assist)
    this.caret()
    if(assist)scheduleComplete(this,text)
  }
  rewind(redo=false,skipStructural=false) {
    const doc=this.doc, key=redo?'redo':'undo'
    if(!doc)return
    const record=doc[key].at(-1)
    if(!record)return
    const batch=record.group?.docs||[doc]
    if(batch.some(d=>d[key].at(-1)?.group!==record.group)){
      notify('Undo the newer edits in related files first.');return
    }
    if(!skipStructural&&record.group?.rewind)return record.group.rewind(this,redo).catch(e=>notify(errorText(e),'bad'))
    for(const d of batch){
      const pos=d.rewind(redo)
      for(const pane of S.panes)if(pane.doc===d)pane.sync(pos,true)
      onChanged(d,null)
    }
    if(!redo)S.suppressRepair=S.generation
    this.ink.focus();scrollIntoView(this);this.caret()
  }
  key(e) {
    if(!this.doc||e.defaultPrevented)return
    if(handleAssistKey(e))return
    if(e.metaKey||e.altKey||e.ctrlKey)return
    const {start,end}=this.range(),doc=this.doc,row=doc.row(start)
    const input=doc.source, key=e.key
    if(key==='Escape'){
      if(this.multi.length||this.fields.length){this.multi=[];this.fields=[];this.refresh();e.preventDefault()}
      else if(this.holder.childElementCount){this.holder.replaceChildren();this.matches=[];this.refresh();e.preventDefault()}
      return
    }
    if(key==='Tab'){
      e.preventDefault()
      if(this.fields.length)return nextTemplateStop(this,e.shiftKey)
      if(!e.shiftKey&&expandAbbreviation(this))return
      if(start!==end||e.shiftKey){this.lines(e.shiftKey?'outdent':'indent');return}
      const col=textColumn(input.slice(doc.starts[row],start))
      this.edit(start,end,' '.repeat(kernel.nextIndent(col,S.prefs.indent)-col));return
    }
    if(key==='Enter'){
      e.preventDefault()
      const before=input.slice(doc.starts[row],start),after=input.slice(end,doc.end(doc.row(end)))
      const patch=cr('editing.newline',before,after,S.prefs.indent)
      this.edit(start,end,patch.insert,spanAt(start+patch.left,start+patch.right));return
    }
    if(key==='Backspace'&&start===end){
      if(S.prefs.pairs&&start>0&&input[end]&&cr('editing.pair',input[start-1])===input[end]){
        e.preventDefault();this.edit(start-1,end+1,'');return
      }
      const leader=input.slice(doc.starts[row],start)
      if(leader.length&&/^ +$/.test(leader)){
        e.preventDefault();this.edit(start-((leader.length-1)%S.prefs.indent+1),end,'');return
      }
    }
    if(!S.prefs.pairs||this.multi.length||key.length!==1||!'(){}[]"'.includes(key))return
    if(start===end&&input[start]===key&&')]}\"'.includes(key)&&input[start-1]!=='\\'){
      e.preventDefault();this.select(start+1);return
    }
    const pair=cr('editing.pair',key)
    if(!pair||start===end&&(/[\w]/.test(input[start]||'')||input[start-1]==='\\'))return
    e.preventDefault()
    const insert=cr('editing.surround',key,input.slice(start,end))
    this.edit(start,end,insert,spanAt(start+1,end+1))
    if(key==='('&&S.prefs.complete)scheduleComplete(this,'(')
  }

  lines(operation){
    if(!this.doc)return
    const {start,end}=this.range(),doc=this.doc,raw=doc.source
    const first=doc.row(start),last=doc.row(Math.max(start,end-1)),a=doc.starts[first],b=doc.end(last)
    const text=raw.slice(a,b)
    if(operation==='duplicate'){
      const delta=text.length+1
      this.edit(b,b,'\n'+text,spanAt(start+delta,end+delta))
    } else if(operation==='removeLine'){
      this.edit(b===raw.length?Math.max(0,a-1):a,Math.min(raw.length,b+1),'',spanAt(a))
    } else if(operation==='moveUp'&&first>0) {
      const s=doc.starts[first-1],delta=a-s
      this.edit(s,b,text+'\n'+doc.line(first-1),spanAt(start-delta,end-delta))
    } else if(operation==='moveDown'&&last+1<doc.starts.length) {
      const next=doc.line(last+1),delta=next.length+1
      this.edit(a,doc.end(last+1),next+'\n'+text,spanAt(start+delta,end+delta))
    } else if(['indent','outdent','comment'].includes(operation)){
      const insert=cr('editing.transform',text,operation,S.prefs.indent,doc.path)
      const before=Math.max(0,insert.split('\n',1)[0].length-doc.line(first).length+start-a)
      const caret=start===end?spanAt(a+before):spanAt(a+before,end+(insert.length-text.length))
      this.edit(a,b,insert,caret)
    }
    this.ink.focus()
  }
  addMatch(all=false){
    const doc=this.doc
    if(!doc)return
    let {start,end}=this.range()
    if(start===end){
      const w=getWord(doc.source,start)
      if(!w.word)return
      start=w.start;end=w.end
      this.select(start,end)
      if(!all)return
    }
    const match=doc.source.slice(start,end),others=[]
    for(let pos=doc.source.indexOf(match);pos!==-1;pos=doc.source.indexOf(match,pos+match.length)){
      if((pos<start&&pos+match.length<=start)||pos>=end)others.push(spanAt(pos,pos+match.length))
      if(others.length>=5000){notify('Limited to 5,000 matches. Use Replace for more.');break}
    }
    if(all)this.multi=others
    else {
      const next=others.find(p=>p.start>=end&&!this.multi.some(q=>p.start===q.start))||others.find(p=>!this.multi.some(q=>p.start===q.start))
      if(next){this.multi.push(spanAt(start,end));this.select(next.start,next.end)}
    }
    this.refresh();notify((this.multi.length+1)+' selections')
  }
  multiple(text){
    const spans=[this.range(),...this.multi].sort((a,b)=>a.start-b.start)
    const start=spans[0].start, end=spans.at(-1).end
    const parts=[]
    let last=start
    for(const s of spans){parts.push(this.doc.source.slice(last,s.start),text);last=s.end}
    this.edit(start,end,parts.join(''))
  }
  fold(row=this.doc?.row(this.range().start)){
    if(!this.doc)return
    const sel=this.range()
    if(this.folds.has(row))this.folds.delete(row)
    else {
      const block=foldRange(this.doc,row)
      if(!block){notify('Move to a line that opens a block.');return}
      this.folds.set(...block)
    }
    this.sync(sel);this.ink.focus();this.caret()
  }
  xy(position){
    const area=this.ink.getBoundingClientRect(),index=this.proj.visible(position)
    const row=rowOf(this.proj.starts,index)
    const x=area.left+textColumn(this.proj.text.slice(this.proj.starts[row],index))*this.cell()-this.ink.scrollLeft
    const top=area.top+10+row*themeMetrics().height-this.ink.scrollTop
    return {x,y:top+themeMetrics().height+3,top}
  }
  hover(e) {
    clearTimeout(this.hoverDelay)
    if(e.buttons||this!==S.active||!this.doc||!$('#suggest').hidden)return
    const row=Math.floor((this.ink.scrollTop+e.offsetY-10)/themeMetrics().height)
    if(row<0||row>=this.proj.starts.length){this.hoverAt=-1;hideTip();return}
    const offset=Math.floor((this.ink.scrollLeft+e.offsetX)/this.cell())
    const start=this.proj.real(this.proj.starts[row]),src=this.doc.line(this.doc.row(start))
    let i=0,col=0
    while(col<=offset&&i<src.length){col+=src[i++]==='\t'?S.prefs.indent-col%S.prefs.indent:1}
    const pos=start+i-1
    if(offset>=col||this.hoverAt!==pos)hideTip()
    if(offset>=col){this.hoverAt=-1;return}
    this.hoverAt=pos
    this.hoverDelay=setTimeout(()=>showHover(this,pos),430)
  }
  refresh(){
    if(!this.doc||!this.proj||this.surface.hidden)return
    const t=performance.now(),doc=this.doc,{ink,proj}=this, size=themeMetrics()
    const lh=size.height,top=ink.scrollTop,left=ink.scrollLeft,lines=proj.starts.length
    const first=kernel.viewportStart(top,lh),last=kernel.viewportEnd(top,lh,ink.clientHeight,lines)
    const {start,end}=this.range(),selected=doc.row(start)
    const word=end>start&&end-start<64?doc.source.slice(start,end):''
    const matches=[...this.matches,...this.multi.map(p=>({...p,cls:'multi'}))]
    const marks=S.problems.filter(d=>d.path===doc.path)
    const symbols=isJvm(doc.path)?jvm.symbols(doc.path):S.symbols.filter(s=>s.path===doc.path)
    const values=isJvm(doc.path)?jvm.annotations(doc.path):pinnedRun?.lines.get(doc.path)
    const badges=typeof plugins==='undefined'?null:plugins.inline(doc)
    const heat=typeof profiler==='undefined'?null:profiler.lineMarks?.(doc)
    const grammar=pluginLanguages.get(doc.path)
    const brace=kernel.bracket(doc.source.charCodeAt(start))?start:start-1
    const mate=mateOf(doc,brace)
    const mini=S.prefs.minimap&&ink.clientWidth>=390
    this.minimap.hidden=!mini
    const gutterWidth=kernel.gutter(doc.starts.length)*this.cell()+53+(heat?.width||0)
    this.gutter.style.width=gutterWidth+'px'
    const offset=10+first*lh-top
    this.paint.style.transform='translate3d('+(-left)+'px,'+offset+'px,0)'
    if(!this.gutter.firstChild)this.gutter.append(box('numbers'))
    this.gutter.firstChild.style.transform='translateY('+offset+'px)'
    while(this.pool.length<last-first){
      const line=box('sourceLine'),margin=box('margin')
      this.pool.push({line,margin});this.paint.append(line);this.gutter.firstChild.append(margin)
    }
    for(let index=0;index<this.pool.length;index++){
      const item=this.pool[index],{line,margin}=item
      const view=index+first
      line.hidden=margin.hidden=view>=last
      if(view>=last)continue
      const startOfLine=proj.real(proj.starts[view]),row=doc.row(startOfLine)
      const no=row+1,text=doc.line(row),until=startOfLine+text.length
      const currentLine=selected===row
      const focusLine=S.currentLine?.line===no&&S.currentLine?.path===doc.path
      const rangeMarks=[]
      for(const f of this.fields)if(f.start<until&&f.end>startOfLine&&!f.final)
        rangeMarks.push({start:f.start-startOfLine,end:f.end-startOfLine,cls:f.mirror?'tplMirror':'tplStop'})
      for(const m of matches)if(m.start<until&&m.end>startOfLine)
        rangeMarks.push({start:m.start-startOfLine,end:m.end-startOfLine,cls:m.cls||'found'})
      const warning=marks.find(m=>m.line===no)
      if(warning)rangeMarks.push({start:warning.start-startOfLine,end:Math.max(warning.start+1,warning.end)-startOfLine,cls:'squiggle'})
      if(mate>=0)for(const pos of [brace,mate])if(pos>=startOfLine&&pos<until)
        rangeMarks.push({start:pos-startOfLine,end:pos+1-startOfLine,cls:'paired'})
      if(word&&/^\w+$/.test(word))for(let k=text.indexOf(word);k>=0;k=text.indexOf(word,k+word.length))
        if(k+startOfLine!==start)rangeMarks.push({start:k,end:k+word.length,cls:'echo'})
      const folded=this.folds.has(row)
      const active=focusLine?' stopped':currentLine?' current':''
      line.className='sourceLine'+active
      const inline=S.prefs.inline&&warning&&warning.message
      const annotations=values?.get(no)
      const widgets=badges?.get(no)
      const cache=[annotations,widgets,text,JSON.stringify(rangeMarks),folded,inline,S.prefs.highlight,doc.path,grammar,grammar?doc.rev:isJvm(doc.path)?doc.rev+':'+jvm.indexVersion:0]
      if(!item.cache||cache.some((v,i)=>v!==item.cache[i])){
        line.replaceChildren()
        paintLine(line,text,rangeMarks,!S.prefs.highlight||!canHighlight(doc.path),doc,row)
        if(folded)line.append(span('collapsed',' … '+(this.folds.get(row)-row)+' lines'))
        if(annotations)paintSamples(line,annotations)
        if(widgets)for(const w of widgets)line.append(pluginViews.badge(w))
        if(inline)line.append(span('inlineError',inline))
        item.cache=cache
      }
      const sym=symbols.find(s=>s.line===no&&s.runnable)
      const isTest=/^\s*test\s+"/.test(text)&&isSource(doc.path)
      const point=doc.breakpoints.get(no)
      const bookmark=doc.bookmarks.has(no)
      const markKey=[no,doc.path,text,folded,grammar?.id,warning||/[\[{]/.test(text)?doc.rev:0,!!warning,isTest,sym?.name,point?.enabled,point?.condition,point?.logMessage,point?.hitCount,bookmark,focusLine].join('|')
      margin.className='margin'+active
      if(item.markKey!==markKey||item.doc!==doc||warning!==item.warning||item.heat!==heat?.id){
        item.doc=doc;item.warning=warning;item.heat=heat?.id
        const title='line '+no
        const marker=ib((point?'Remove breakpoint on ':'Set breakpoint on ')+title,'dot',()=>toggleLine(doc.path,no),'point '+(point?(point.enabled?'set':'disabled'):''))
        if(point?.logMessage)marker.classList.add('jvmLogpoint')
        if(point)marker.title=[marker.title,point.condition&&'If '+point.condition,point.logMessage&&'Log '+point.logMessage,point.hitCount&&'Every '+point.hitCount+' hits'].filter(Boolean).join('\n')
        marker.oncontextmenu=e=>{e.preventDefault();pointMenu(e,doc.path,no)}
        const launch=warning?ib('Review problem on '+title,'bulb',()=>quickFix(warning),'hint'):
            focusLine?icon('forward'):sym?ib('Run '+sym.name,'play',()=>runNamed(sym.name),'linePlay'):
            isTest?ib('Run tests','test',()=>dispatch('test'),'lineTest'):bookmark?icon('bookmark'):span('linePlace')
        if(isTest)launch.oncontextmenu=e=>{
          e.preventDefault()
          const t=S.tests.find(t=>t.path===doc.path&&t.line===no)
          if(t)menu(e,[['Show live values','pulse',()=>chooseLiveRun({name:t.full,test:true})],['Run all tests','test',()=>dispatch('test')]])
        }
        const foldable=/[\[{]/.test(text)&&foldRange(doc,row)
        const fold=foldable?ib((folded?'Expand ':'Fold ')+title,folded?'right':'down',()=>this.fold(row),'fader'+(folded?' folded':'')):span('lineFold')
        const num=button(String(no),()=>this.select(doc.starts[row],Math.min(doc.end(row)+1,doc.source.length),false),'lineNo')
        num.title='Select '+title
        margin.replaceChildren(marker,launch,num,fold)
        if(heat)margin.prepend(heat.cell(no))
        for(const b of margin.querySelectorAll('button'))b.tabIndex=-1
        item.markKey=markKey
      }
    }
    if(mini)this.map(first,last)
    measure('paint',performance.now()-t)
  }
  map(first,last){
    const c=this.minimap,height=this.surface.clientHeight
    if(height<1)return
    const width=65,total=this.proj.starts.length,step=Math.max(1,Math.ceil(total/height))
    c.width=width;c.height=height
    const g=c.getContext('2d'),h=height/total
    g.fillStyle='#8792a7'
    for(let i=0;i<total;i+=step){
      const offset=this.proj.starts[i],length=rowEnd(this.proj.text,this.proj.starts,i)-offset
      g.fillRect(2,Math.round(i*h),Math.min(61,length*.75),1)
    }
    g.fillStyle='rgba(119,167,184,.26)'
    g.fillRect(0,first*h,width,(last-first)*h)
    g.fillStyle='#ff777e'
    for(const m of S.problems.filter(d=>d.path===this.doc.path))g.fillRect(0,(m.line-1)*h,width,2)
  }
}
function onChanged(doc,origin,assist=false) {
  S.generation++
  jvm.changed(doc)
  plugins.invalidate()
  invalidateValues()
  // Other views of this buffer only need the changed text and their own cursor.
  for(const pane of S.panes)if(pane!==origin&&pane.doc===doc&&origin)pane.sync(pane.range(),true)
  if(S.debugger?.active)S.debugger.stop()
  S.trace=null;S.currentLine=null
  for(const item of document.querySelectorAll('[data-doc]'))if(item.dataset.doc===doc.path)item.classList.toggle('dirty',doc.dirty)
  document.title=(dirty().length?'● ':'')+fileName(activePath())+' — Impulse for Cradle'
  const busy=S.pending||origin?.composing||!!compiler?.jobs?.size
  scheduleCheck(kernel.editDelay(doc.source.length,!!busy,assist))
}
function renderTabs(){
  for(const pane of S.panes){
    if(!pane.doc&&pane.tabs.length===0){pane.strip.replaceChildren();continue}
    const strip=box('tabstrip')
    strip.setAttribute('role','tablist')
    let selected
    for(const path of pane.tabs){
      const doc=S.space.docs.get(path)
      if(!doc)continue
      const active=path===pane.doc?.path,tab=box('tab'+(active?' active':'')+(doc.dirty?' dirty':''))
      const pinned=pane.pins.has(path)
      tab.classList.toggle('pinned',pinned)
      tab.dataset.doc=path;tab.title=doc.external?'External change · '+path:path
      const opener=button(fileName(path),()=>openDoc(path,pane),'tabLabel',fileGlyph(path))
      opener.setAttribute('role','tab');opener.setAttribute('aria-selected',String(active))
      const close=ib('Close '+path,'x',()=>closeTab(pane,path),'tabClose')
      tab.append(opener)
      if(doc.external)tab.append(ib('Compare external changes','warning',()=>compareDisk(doc)))
      if(pinned)tab.append(ib('Unpin '+path,'pin',()=>togglePin(pane,path),'tabPin'))
      else tab.append(close)
      strip.append(tab)
      tab.onauxclick=e=>{if(e.button===1)closeTab(pane,path).catch(fault)}
      tab.oncontextmenu=e=>{
        e.preventDefault()
        menu(e,[
          [pinned?'Unpin tab':'Pin tab','pin',()=>togglePin(pane,path)],null,
          ['Close','x',()=>closeTab(pane,path)],['Close others','collapse',()=>closeOthers(pane,path)],
          ['Close unpinned tabs','x',()=>closeOthers(pane,'')],null,
          ['Split right','split',()=>splitView(path,'right',pane)],['Split down','splitDown',()=>splitView(path,'down',pane)],
          ['Move to other group','swap',()=>moveTab(pane,path)],null,
          ['Copy path','copy',()=>copyText(path)]
        ])
      }
      tab.draggable=true;tab.ondragstart=e=>{e.dataTransfer.setData('text/x-impulse',path)}
      tab.ondragover=e=>e.preventDefault()
      tab.ondrop=e=>{
        e.preventDefault()
        const src=e.dataTransfer.getData('text/x-impulse')
        if(!pane.tabs.includes(src)||path===src)return
        const index=pane.tabs.indexOf(path)
        if(pane.pins.has(path)!==pane.pins.has(src))return
        pane.tabs.splice(pane.tabs.indexOf(src),1);pane.tabs.splice(index,0,src);renderTabs()
      }
      if(active)selected=tab
    }
    pane.root.classList.toggle('focused',pane===S.active)
    const tool=S.panes.length>1?ib('Close split','x',()=>removeSplit(pane)):ib('Split editor','split',()=>splitView(pane.doc?.path))
    pane.strip.replaceChildren(strip,tool,ib('Editor actions','more',e=>menu(e,['new','save','pinTab','closeOthers','closeUnpinned',null,'recents','locations','structure',null,'format','types','arrows',null,'splitRight','splitDown','moveToSplit','zen','settings'])))
    if(selected)selected.scrollIntoView({block:'nearest',inline:'nearest'})
    if(pane.doc){
      const pieces=pane.doc.path.split('/'),crumbs=[button(S.space.name,switchWorkspace,'crumbPart','box')]
      for(const [j,piece] of pieces.entries()){
        const folder=pieces.slice(0,j+1).join('/')+'/'
        crumbs.push(icon('right'),button(piece,()=>{
          S.expanded.add(folder);showPanel('left','explorer',true)
        },'crumbPart',j===pieces.length-1?fileGlyph(pane.doc.path):''))
      }
      pane.crumb.replaceChildren(...crumbs,grow(),ib('Find in this file','search',()=>openFind(pane)))
    }
  }
}
function togglePin(pane=S.active,path=activePath()){
  if(!pane.tabs.includes(path))return
  if(pane.pins.has(path))pane.pins.delete(path)
  else pane.pins.add(path)
  pane.tabs=cr('workbench.order',pane.tabs,[...pane.pins])
  renderTabs()
}
async function closeOthers(pane=S.active,path=activePath()) {
  const closing=cr('workbench.dismiss',pane.tabs,[...pane.pins],path)
  // Close the active file last to avoid mounting each file on the way out.
  closing.sort((a,b)=>Number(a===pane.doc?.path)-Number(b===pane.doc?.path))
  for(const item of closing){
    if(!S.panes.includes(pane)||pane.pins.has(item))break
    if(!await closeTab(pane,item))break
  }
}
function orientSplit(direction){
  const down=direction==='down',gap=$('#editors .grab')
  $('#editors').classList.toggle('stacked',down)
  gap.className='grab '+(down?'vertical':'horizontal')
  installGrip(gap,'zoom')
}
async function splitView(path,direction='',origin=S.active) {
  if(!path||!S.panes.includes(origin))return
  let pane=S.panes.find(p=>p!==origin)
  if(!pane){
    pane=new Pane()
    pane.root.before(box('grab'))
    S.panes.push(pane)
    S.layout=cr('frame.show',S.layout,'split','',true,innerWidth)
    if(innerWidth<1350)S.layout.right=''
    if(innerWidth<960)S.layout.side=''
    direction||='right'
  }
  if(direction)orientSplit(direction)
  renderLayout()
  // Duplicate the view, including the selection. Folds and scroll can then diverge.
  const range=origin.doc?.path===path?origin.range():null
  await openDoc(path,pane)
  if(!S.panes.includes(pane)||pane.doc?.path!==path)return
  if(range)pane.select(range.start,range.end)
  return pane
}
async function moveTab(origin,path){
  if(!origin.tabs.includes(path)||origin.tabs.length===1&&S.panes.length===1)return
  const target=await splitView(path,'',origin)
  if(!target||!origin.tabs.includes(path))return
  if(origin.pins.has(path)&&!target.pins.has(path))togglePin(target,path)
  await closeTab(origin,path,false)
  if(S.panes.includes(target))target.ink.focus({preventScroll:true})
}
function removeSplit(pane=S.active){
  if(S.panes.length!==2)return
  const other=S.panes.find(p=>p!==pane)
  for(const tab of pane.tabs)if(!other.tabs.includes(tab))other.tabs.push(tab)
  other.pins=new Set([...other.pins,...pane.pins])
  other.tabs=cr('workbench.order',other.tabs,[...other.pins])
  pane.destroy()
  $('#editors .grab')?.remove()
  $('#editors').classList.remove('stacked')
  S.panes=[other];S.active=other
  S.layout=cr('frame.show',S.layout,'split','',true,innerWidth)
  renderLayout();renderTabs();other.ink.focus();checkProject().catch(fault)
}
