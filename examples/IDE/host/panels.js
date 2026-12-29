
const symbolGlyph=s=>s.kind==='record'||s.kind==='class'?'box':s.kind==='tool'?'spark':s.kind==='node'&&!s.params.length?'dot':'function'
const row=(...children)=>box('row',...children)
const label=(...children)=>box('caption',...children)
const rule=()=>el('hr')
const token=(value,cls='')=>span('tag '+cls,value)
const pretty=value=>typeof value==='number'?Number(value.toPrecision(8)).toString():fmt(value)??''
const elapsed=ms=>ms<.01?'<0.01 ms':ms.toFixed(ms<10?2:1)+' ms'
const buttonCmd=(id,title='',glyph='',cls='')=>{
  const entry=actionItem(id)
  const b=ib((title||entry[0])+(entry[3]?'  '+keys(entry[3]):''),glyph||entry[1],entry[2],cls)
  b.dataset.command=id
  return b
}
function renderBar(){
  const top=$('#bar')
  const chooser=button(S.space.name,switchWorkspace,'workspace','folder')
  chooser.append(icon('down'))
  chooser.title=S.space.root||'Switch local project'
  const search=button('Search everywhere',()=>palette('everywhere'),'globalSearch','search')
  search.append(grow(),el('kbd','',keys('Mod P')))
  const nav=box('topLeft',
    buttonCmd('actions','Main menu','menu','menuBtn'),button('',()=>dispatch('help'),'brand'),chooser,
    buttonCmd('back','','back','navArrow'),buttonCmd('forward','','forward','navArrow'))
  nav.firstChild.onclick=e=>mainMenu(e.currentTarget)
  nav.querySelector('.brand').append(mark(),span('brandText','Impulse'))
  nav.querySelector('.brand').title='About Impulse for Cradle'
  const config=button(S.selected||'Select target',e=>{
    const items=(S.targets||[]).map(name=>[name,name===S.selected?'check':'function',()=>{
      S.selected=name;renderBar();renderRight()
    }])
    const saved=runProfiles().map(p=>[p.name,'save',()=>chooseRunProfile(p)])
    menu(e.currentTarget,[['Run configuration…','knobs',()=>dispatch('configure')],...saved,null,...items])
  },'target')
  config.append(icon('down'));config.title='Run configurations'
  const run=buttonCmd('run','Run '+(S.selected||'program'),'play','go')
  const live=buttonCmd('liveValues','','pulse','valuesBtn')
  live.setAttribute('aria-pressed',String(!!pinnedRun))
  live.append(span('valuesLabel','Live'))
  const tools=box('runTools',config,run,buttonCmd('debug','','bug','debugBtn'),buttonCmd('test','','test','testBtn'),isJvm(activePath())?buttonCmd('jvm','JVM tools','box','valuesBtn'):live)
  if(jvm.running)tools.append(buttonCmd('stop','Stop process','stop','danger'))
  top.replaceChildren(nav,search,box('topRight',tools,span('topDivide'),buttonCmd('toggleSidebar','','sidebar','layoutBtn'),buttonCmd('toggleBottom','','bottom','layoutBtn'),buttonCmd('settings','','settings')))
}
function renderRails(){
  for(const [selector,key,items] of [['#rail','left',S.views.left],['#tools','right',S.views.right]]){
    const target=$(selector),active=key==='left'?S.layout.side:S.layout.right
    target.replaceChildren()
    for(const item of items){
      const b=ib(item.label,item.glyph,()=>showPanel(key,item.action),'railItem')
      b.classList.toggle('active',active===item.action)
      b.setAttribute('aria-pressed',String(active===item.action));b.dataset.tool=item.action
      target.append(b)
    }
    target.append(grow())
    if(key==='left')target.append(buttonCmd('terminal','','terminal','railItem'),buttonCmd('help','Shortcuts and help','info','railItem'))
    else target.append(buttonCmd('zen','Focus mode','expand','railItem'))
  }
}
function showPanel(area,key,force=false){
  const orig=S.layout
  S.layout=cr('frame.show',S.layout,area,key,force,innerWidth)
  if(area==='bottom')S.maximizing=!!S.layout.bottom&&S.maximizing
  if(S.zen)S.zen=false
  renderLayout()
  if(area==='bottom'&&['terminal','repl'].includes(S.layout.bottom))$('#dockBody input, #dockBody .ptyInput')?.focus()
  if(area==='left'){
    if(S.layout.side==='search')$('#side input')?.focus()
    if(S.layout.side==='git'&&orig.side!=='git')refreshGit().catch(fault)
    if(force&&S.layout.side==='git')$('#side .vc')?.focus()
  }
}
function applySizes(){
  const root=$('#ide').style,p=S.prefs
  root.setProperty('--side',bounded(p.sidebar,174,Math.max(174,innerWidth*.43))+'px')
  root.setProperty('--inspector',bounded(p.inspector,234,Math.max(234,innerWidth*.44))+'px')
  root.setProperty('--dock',bounded(p.dock,108,Math.max(108,innerHeight-320))+'px')
  root.setProperty('--outline',bounded(p.outline,65,Math.max(85,innerHeight-340))+'px')
  root.setProperty('--split',bounded(p.zoom*100,23,77)+'%')
  root.setProperty('--size',p.font+'px');root.setProperty('--lh',themeMetrics().height+'px')
  root.setProperty('--indent',p.indent)
  impulseThemes.apply()
  document.documentElement.classList.toggle('reduce',p.reduced)
}
function installGrip(grip,kind) {
  const horizontal=grip.classList.contains('horizontal')
  grip.setAttribute('role','separator');grip.setAttribute('aria-orientation',horizontal?'vertical':'horizontal')
  grip.setAttribute('aria-label','Resize '+kind)
  grip.tabIndex=0
  const delta=(initial,shift)=>{
    if(kind==='zoom')S.prefs.zoom=bounded(initial+shift/Math.max(1,horizontal?$('#editors').clientWidth:$('#editors').clientHeight),.23,.77)
    else S.prefs[kind]=bounded(initial+shift*(kind==='sidebar'?1:-1),kind==='sidebar'?174:kind==='inspector'?234:85,horizontal?innerWidth*.44:Math.max(108,innerHeight-300))
    applySizes()
  }
  grip.onpointerdown=e=>{
    e.preventDefault()
    const x=e.clientX,y=e.clientY,start=S.prefs[kind]
    grip.setPointerCapture(e.pointerId)
    grip.onpointermove=ev=>delta(start,horizontal?ev.clientX-x:ev.clientY-y)
    grip.onlostpointercapture=()=>{grip.onpointermove=null;storage.set('settings',S.prefs)}
  }
  grip.onkeydown=e=>{
    if(!['ArrowDown','ArrowUp','ArrowLeft','ArrowRight'].includes(e.key))return
    e.preventDefault();delta(S.prefs[kind],['ArrowDown','ArrowRight'].includes(e.key)?12:-12);storage.set('settings',S.prefs)
  }
  grip.ondblclick=()=>{S.prefs[kind]=defaults[kind];applySizes();storage.set('settings',S.prefs)}
}
function renderLayout(){
  const l=S.layout
  $('#ide').classList.toggle('zen',S.zen)
  $('#ide').classList.toggle('maximized',S.maximizing)
  $('#editors').classList.toggle('split',l.split)
  for(const [name,key] of [['side',l.side],['right',l.right],['dock',l.bottom]]){
    $('#'+name).hidden=$('#'+name+'Grab').hidden=!key
  }
  applySizes();renderBar();renderRails();renderTabs()
  renderSide();renderDock();renderRight();statusBar()
}
function statusPosition(pane,start,end){
  const item=$('#position')
  if(!item||!pane.doc)return
  const row=pane.doc.row(start)
  item.textContent='Ln '+(row+1)+', Col '+(start-pane.doc.starts[row]+1)+(end>start?'  ('+(end-start)+')':'')
}
function statusBar(){
  if(!S.space)return
  const problems=S.problems.length
  const status=$('#status')
  const pos=button('',()=>dispatch('line'),'pos');pos.id='position'
  const summary=S.pending?'Checking…':problems?problems+' problem'+(problems===1?'':'s'):isJvm(activePath())?jvm.status():S.checked?.ok?'No problems':'Ready'
  const branch=S.git?.branch|| (disk()?'Local folder':'Local workspace')
  const info=S.checked?.report
  status.replaceChildren(button(branch,()=>dispatch('git'),'workspaceState','branch'),
    button(summary,()=>dispatch('problems'),problems?'danger':'verified',problems?'error':'check'),
    info?button(info.passed+'/'+S.tests.length+' tests',()=>showPanel('bottom','test',true),'testStatus','test'):'',
    grow(),S.zen?button('Exit focus mode',()=>dispatch('zen'),'success','collapse'):'',
    pos,button('Spaces '+S.prefs.indent,()=>dispatch('settings'),'indent'),
    span('encoding','UTF-8'),span('encoding',current()?.eol==='\r\n'?'CRLF':'LF'),
    button(current()?cr('projects.kind',activePath()):'Cradle',()=>dispatch('docs'),'fileKind',fileGlyph(activePath()||'main.cradle')),
    button(S.checked?.ms!=null?elapsed(S.checked.ms):'Metrics',()=>showMetrics(),'speed','pulse'))
  if(current()){const {start,end}=S.active.range();statusPosition(S.active,start,end)}
  document.title=(dirty().length?'● ':'')+(activePath()?fileName(activePath())+' — ':'')+S.space.name+' — Impulse for Cradle'
}
// Group paths once. Walking every project file for each open folder becomes
// quadratic in deep workspaces. Keep icons and DOM creation out of this pass.
function projectRows(){
  const space=S.space,docs=space.docs,dirs=foldersOf(space)
  let cache=space.treeCache
  if(cache?.docs!==docs||cache?.dirs!==dirs||cache.count!==docs.size||cache.dirCount!==dirs.size||cache.name!==space.name){
    const groups=new Map([['',[]]])
    function add(path,folder=false){
      const parent=dirname(path),key=folder?path+'/':path
      if(folder&&groups.has(key))return
      if(!groups.has(parent))add(parent.slice(0,-1),true)
      if(folder)groups.set(key,[])
      groups.get(parent).push({path:key,name:path.slice(parent.length),folder})
    }
    for(const file of docs.keys())add(file)
    for(const dir of dirs)add(dir,true)
    cache=space.treeCache={docs,dirs,groups,sorted:new Set(),count:docs.size,dirCount:dirs.size,name:space.name}
  }
  // Focus, diagnostics and dirty flags change every edit. Keep those out of
  // the structural cache. A new file map also invalidates same-size renames.
  if(cache.open?.size===S.expanded.size&&[...S.expanded].every(p=>cache.open.has(p)))return cache.items
  const items=[],positions=new Map()
  function visit(group,parent,depth){
    if(!cache.sorted.has(group)){
      group.sort((a,b)=>Number(b.folder)-Number(a.folder)||a.name.localeCompare(b.name))
      if(depth)cache.sorted.add(group)
    }
    for(const [index,row] of group.entries()){
      const open=row.folder&&S.expanded.has(row.path)
      const rank=items.push({...row,parent,depth,open,index,count:group.length})-1
      positions.set(row.path,rank)
      if(open)visit(cache.groups.get(row.path),rank,depth+1)
    }
  }
  visit([{path:'',name:space.name,folder:true}],-1,0)
  Object.assign(cache,{open:new Set(S.expanded),items,positions})
  return items
}
function drawTree(tree,old,focus){
  const items=projectRows(),currentPath=activePath()
  const same=old?.project===S.space
  const positions=S.space.treeCache.positions
  const selected=currentPath?(positions.get(currentPath)??-1):-1
  const restore=focus!=null&&same?(positions.get(focus)??-1):-1
  const errors=new Set(S.problems.map(p=>p.path))
  tree.project=S.space
  tree.dataset.active=currentPath
  function make({path,name,folder,depth,open,index,count}){
    const b=button('',()=>{
      if(folder){
        open?S.expanded.delete(path):S.expanded.add(path)
        renderSide()
        return
      }
      return openDoc(path).then(()=>{if(innerWidth<740)showPanel('left','')})
    },'treeEntry '+(!path?'treeRoot':folder?'folderRow':'fileRow'))
    b.style.paddingLeft=(8+depth*15)+'px'
    b.title=path||name
    b.dataset.path=path
    b.setAttribute('role','treeitem')
    b.setAttribute('aria-level',depth+1)
    b.setAttribute('aria-posinset',index+1)
    b.setAttribute('aria-setsize',count)
    b.append(folder?icon(open?'down':'right'):span('treeSpace'),icon(!path?'box':folder?open?'folderOpen':'folder':fileGlyph(path)),span('clip',name))
    if(folder)b.setAttribute('aria-expanded',String(open))
    else {
      const doc=S.space.docs.get(path)
      b.dataset.doc=path
      b.classList.toggle('dirty',doc?.dirty)
      b.classList.toggle('selected',path===currentPath)
      b.setAttribute('aria-selected',String(path===currentPath))
      if(doc?.external)b.append(grow(),icon('warning'))
      else if(errors.has(path))b.append(grow(),icon('error'))
    }
    b.oncontextmenu=e=>{
      e.preventDefault()
      if(path)fileMenu(e,path,folder)
      else menu(e,['new',...structureOptions(),'saveAll','export'])
    }
    return b
  }
  tree.setAttribute('role','tree')
  const reveal=rowsIn(tree,items,make,'Project files',restore>=0?restore:selected)
  tree.addEventListener('keydown',e=>{
    if(e.altKey||e.metaKey||e.ctrlKey||!['ArrowRight','ArrowLeft'].includes(e.key))return
    const rank=Number(e.target.dataset.rank),item=items[rank]
    if(!item)return
    e.preventDefault()
    if(e.key==='ArrowRight'){
      if(item.folder&&!item.open)e.target.click()
      else if(items[rank+1]?.parent===rank)reveal(rank+1)
    }else if(item.open)e.target.click()
    else if(item.parent>=0)reveal(item.parent)
  })
  if(same)tree.scrollTop=old.scrollTop
  if(restore>=0)reveal(restore)
  else if(!same||old.active!==currentPath)reveal(selected,false)
  else reveal(-1,false)
}
// Use the editor's Cradle viewport math for lists that span many screens.
// Keep a focused entry mounted when the user scrolls with the trackpad.
function rowsIn(parent,items,make,name,cursor=null,height=28) {
  const virtual=items.length>96,tree=cursor!==null
  if(!virtual&&!tree){
    for(const [i,item] of items.entries())parent.append(make(item,i))
    return
  }
  const rows=new Map()
  const content=virtual?box('rowWindow'):parent
  if(virtual){
    content.style.height=(height*items.length)+'px'
    parent.classList.add('virtualList')
    parent.append(content)
  }
  parent.setAttribute('aria-label',name)
  if(!tree)parent.setAttribute('role','group')
  function tabStop(index){
    // The tree has one tab stop, even when its selection is scrolled away.
    if(!tree)return
    for(const [i,node] of rows){
      const order=i===index?0:-1
      if(node.tabIndex!==order)node.tabIndex=order
    }
  }
  const update=()=>{
    const top=parent.scrollTop
    const first=virtual?kernel.viewportStart(top,height):0
    const end=virtual?kernel.viewportEnd(top,height,parent.clientHeight||500,items.length):items.length
    let next=null
    for(const [row,node] of rows){
      if(row>=first&&row<end)continue
      if(node===document.activeElement){
        if(row>=end)next=node
      }else{node.remove();rows.delete(row)}
    }
    for(let i=end-1;i>=first;i--){
      let node=rows.get(i)
      if(!node){
        node=make(items[i],i)
        node.dataset.rank=i
        if(virtual){node.style.top=(i*height)+'px';if(height!==28)node.style.height=height+'px'}
        content.insertBefore(node,next)
        rows.set(i,node)
      }
      next=node
    }
    tabStop(rows.has(cursor)?cursor:bounded(Math.floor(top/height),first,end-1))
  }
  function reveal(index,focus=true){
    if(index>=0&&index<items.length){
      const top=index*height
      if(top<parent.scrollTop)parent.scrollTop=top
      else {
        const bottom=top+height+(tree?12:0) // tree padding above and below
        if(bottom>parent.scrollTop+parent.clientHeight)parent.scrollTop=bottom-parent.clientHeight
      }
    }
    update()
    if(focus)rows.get(index)?.focus({preventScroll:true})
  }
  if(tree)parent.addEventListener('focusin',e=>{
    cursor=Number(e.target.dataset.rank)
    tabStop(cursor)
  })
  parent.onkeydown=e=>{
    if(e.metaKey||e.ctrlKey||e.altKey)return
    const index=Number(e.target.dataset.rank)
    if(!Number.isInteger(index))return
    const page=Math.max(1,Math.floor(parent.clientHeight/height)-1)
    const i=({ArrowDown:index+1,ArrowUp:index-1,Home:0,End:items.length-1,PageDown:index+page,PageUp:index-page})[e.key]
    if(!Number.isInteger(i))return
    e.preventDefault()
    reveal(bounded(i,0,items.length-1))
  }
  if(virtual){
    parent.onscroll=update
    const resize=new ResizeObserver(()=>{
      if(!parent.isConnected)resize.disconnect()
      else update()
    })
    resize.observe(parent)
    parent.disconnectRows=()=>resize.disconnect()
  }
  if(!tree)update()
  return reveal
}
function outline(){
  const defs=fileSymbols(current()).slice().sort((a,b)=>a.start-b.start)
  const content=box('outline',box('subhead',icon('outline'),'Structure',grow(),buttonCmd('structure','','search')))
  const scroll=box('outlineScroll')
  rowsIn(scroll,defs,s=>{
    const item=button(shortName(s.name),()=>navigate(s),'symbolEntry',symbolGlyph(s))
    item.append(grow(),small(showType(s.type||s.kind)))
    item.title=s.signature
    return item
  },'File structure')
  if(!defs.length)scroll.append(small('No symbols in this file'))
  content.append(scroll)
  return content
}
function renderSide(quiet=false){
  const side=$('#side'),key=S.layout.side
  if(!key)return
  if(quiet&&['search','git','history'].includes(key)&&side.querySelector('input:focus,textarea:focus'))return
  const previous=side.querySelector('.tree')
  const old=previous&&{project:previous.project,active:previous.dataset.active,scrollTop:previous.scrollTop}
  const focus=previous?.contains(document.activeElement)?document.activeElement.dataset.path:null
  for(const list of side.querySelectorAll('.virtualList'))list.disconnectRows?.()
  const oldOutline=side.querySelector('.outlineScroll')
  const oldTop=oldOutline?.dataset.path===activePath()?oldOutline.scrollTop:0
  const oldTests=side.querySelector('.testChoices')?.scrollTop||0
  const head=box('panelHead',el('strong','',cr('frame.heading','left',key)),grow())
  if(key==='explorer')head.append(buttonCmd('new','New file','addFile'),ib('Project options','more',e=>menu(e.currentTarget,['openFile','openFolder','newProject','switch','saveAll','export',null,...structureOptions(),null,['Collapse folders','collapse',()=>{S.expanded=new Set(['']);renderSide()}]])))
  head.append(ib('Hide tool window','minus',()=>showPanel('left','')))
  side.replaceChildren(head)
  if(key==='explorer'){
    const tree=box('tree'),handle=box('grab vertical')
    installGrip(handle,'outline')
    side.append(tree,handle,outline());drawTree(tree,old,focus)
    const scroll=side.querySelector('.outlineScroll')
    scroll.dataset.path=activePath();scroll.scrollTop=oldTop
  }else if(key==='targets'){
    const list=box('sideScroll stack')
    list.append(button('Run configuration',()=>dispatch('configure'),'soft','knobs'))
    for(const name of S.targets||[]){
      const sym=symbolNamed(name),item=button(name,()=>runNamed(name),'choice','play')
      item.title='Run '+(sym?.signature||name);list.append(item)
    }
    list.append(label('Breakpoints'))
    for(const b of breakpoints()){
      const details=[b.logMessage&&'Log '+b.logMessage,b.condition&&'if '+b.condition,b.hitCount&&'every '+b.hitCount+' hits'].filter(Boolean)
      const item=button([fileName(b.path),b.line,...details].join(' · '),()=>navigate(b),'choice','dot')
      item.title=item.textContent
      list.append(row(item,ib('Edit breakpoint','edit',e=>pointMenu(e,b.path,b.line))))
    }
    if(!breakpoints().length)list.append(small('Click the gutter or press F9.'))
    side.append(list)
  }else if(key==='tests'){
    side.append(testList(true))
    const tests=side.querySelector('.testChoices')
    if(tests)tests.scrollTop=oldTests
  }
  else if(key==='search')side.append(projectSearch())
  else if(key==='history')side.append(localHistory())
  else if(key==='git')side.append(versionControl())
}
function testList(compact=false){
  if(isJvm(activePath()))return jvm.testList(compact)
  const list=box('testList'+(compact?' compact':''))
  if(!S.checked?.ok)return blank('Check the program first','Fix any compiler errors to run its tests.',button('Check',()=>dispatch('check'),'soft','check'))
  const report=S.checked.report
  const count=report.passed+' of '+S.tests.length+' passed'
  list.append(box('summaryLine',span(report.ok?'success':'danger',count),grow(),!compact&&small(report.executed+' executed · '+report.reused+' reused'),buttonCmd('test','Rerun tests','refresh')))
  const choices=box('testChoices')
  list.append(choices)
  rowsIn(choices,S.tests,t=>{
    const b=button(t.name,()=>navigate(t),'testRow '+(t.passed?'passed':'failed'),t.passed?'check':'error')
    if(!compact)b.append(grow(),small(fileName(t.path)+' · '+t.line))
    b.title=t.full
    b.oncontextmenu=e=>{e.preventDefault();menu(e,[['Show live values','pulse',()=>chooseLiveRun({name:t.full,test:true})],['Go to test','test',()=>navigate(t)]])}
    return b
  },'Test results')
  return list
}
function renderDock(quiet=false) {
  const key=S.layout.bottom,tabs=$('#dockTabs'),body=$('#dockBody')
  if(!key)return
  const views=S.views.bottom.filter(v=>v.action!=='pluginView'||plugins.hasPanel||key==='pluginView')
  const controls=views.map(view=>{
    const b=button(view.label,()=>showPanel('bottom',view.action,true),'toolTab'+(view.action===key?' active':''),view.glyph)
    b.dataset.panel=view.action
    if(view.action==='problems'&&S.problems.length)b.append(token(S.problems.length,'danger'))
    return b
  })
  tabs.replaceChildren(box('tabstrip',...controls),grow(),
    ib('More panels','more',e=>menu(e.currentTarget,views.map(v=>[v.label,v.glyph,()=>showPanel('bottom',v.action,true)]))),
    ib(S.maximizing?'Restore panel':'Maximize panel',S.maximizing?'collapse':'expand',()=>{S.maximizing=!S.maximizing;renderLayout()}),
    ib('Hide results','x',()=>showPanel('bottom','')))
  if(key==='pluginView'){
    body.dataset.tool=key
    if(!plugins.hasPanel)body.replaceChildren()
    return plugins.panel(body)
  }
  if(quiet&&['terminal','repl'].includes(key)&&body.dataset.tool===key)return
  const testTop=body.querySelector('.testChoices')?.scrollTop||0
  body.dataset.tool=key
  body.replaceChildren()
  if(key==='jvm'||key==='debug'&&(isJvm(activePath())||jvm.debugging))return jvm.panel(body,key)
  if(key==='debug')body.append(S.debugHost)
  if(key==='test'){
    body.append(testList())
    const list=body.querySelector('.testChoices')
    if(list)list.scrollTop=testTop
  }
  if(key==='output'&&isJvm(activePath())&&!S.logs.length)return jvm.panel(body,key)
  if(key==='output')body.append(outputList())
  if(key==='problems'){
    if(!S.problems.length)body.append(blank('No problems','Diagnostics appear here as you type.'))
    for(const issue of S.problems){
      const title=button(issue.code+'  '+issue.message,()=>navigate(issue),'problem','error')
      title.append(grow(),small(fileName(issue.path)+' · '+issue.line))
      body.append(box('issue',title,issue.hint&&small(issue.hint),(issue.plugin?issue.fixable:issue.replacement)&&button('Review fix',()=>quickFix(issue),'soft','bulb')))
    }
  }
  if(key==='usages'){
    if(!S.usages.length)body.append(blank('Find usages','Select a name and press Shift F12.'))
    const sites=S.usages
    const page=start=>{
      body.replaceChildren()
      if(sites.length>100){
        const prev=button('Previous',()=>page(start-100),'soft'),next=button('Next',()=>page(start+100),'soft')
        prev.disabled=start===0;next.disabled=start+100>=sites.length
        body.append(row(small((start+1)+'–'+Math.min(start+100,sites.length)+' of '+sites.length),grow(),prev,next))
      }
      for(const site of sites.slice(start,start+100)){
        const doc=S.space.docs.get(site.path)
        const b=button(fileName(site.path)+' · '+site.line,()=>navigate(site),'usage','link')
        b.append(code(doc?.loaded?doc.line(site.line-1).trim():site.path));body.append(b)
      }
    }
    if(sites.length)page(0)
  }
  if(key==='terminal'||key==='repl')body.append(consolePanel(key))
}
function outputList(){
  if(!S.logs.length)return blank('Run a function','Choose a target in the toolbar or use the gutter.',button('Run',()=>dispatch('run'),'primary','play'))
  const list=box('outputList')
  for(const item of [...S.logs].reverse()){
    const entry=box('runEntry')
    entry.append(box('runHeading',icon(item.kind==='bad'?'error':'play'),code(item.title),
      small(item.at.toLocaleTimeString()),grow(),item.ms!=null&&token(elapsed(item.ms)),
      ib('Copy output','copy',()=>copyText(fmt(item.value))),ib('Clear output','trash',()=>{S.logs=[];renderDock()})))
    if(Array.isArray(item.value)&&item.value.length&&item.value[0]?.constructor===Object)
      entry.append(recordsTable(item.value,item))
    else entry.append(el('pre','runResult '+(item.kind==='bad'?'danger':''),pretty(item.value)))
    if(item.kind==='ok'){
      const tests=S.checked?.report
      entry.append(box('runFoot',icon('check'),'Completed',span('dotSep','·'),item.generation!==S.generation?'Source has changed':tests?.ok?tests.passed+' tests passed':'Check tests',grow(),item.name&&item.context===S.context?.key&&button('Live values',()=>chooseLiveRun(item),'textBtn','eye'),button('Trace Impulse',()=>showPanel('right','trace',true),'textBtn','pulse')))
    }
    list.append(entry)
  }
  return list
}

let sculpture=null,sculptureHost=null,inspectorTicket=0
const currentSymbol=()=>{
  const doc=current(),offset=S.active?.range().start??0
  return S.symbols.find(s=>s.path===doc?.path&&offset>=s.start&&offset<=s.end)||symbolNamed(S.selected)
}
function symbolButton(name,extra=''){
  const def=symbolNamed(name)
  if(!def)return code(name)
  const b=button(name,()=>navigate(def),'symbolEntry',symbolGlyph(def))
  if(extra)b.append(grow(),small(extra))
  b.title=def.signature
  return b
}
let mountedPreview
function updateRightPreview(){
  const preview=mountedPreview
  if(!preview)return
  Promise.resolve(preview.surface.sync()).catch(error=>{
    if(mountedPreview===preview)fault(error)
  })
}
function renderRight(strike=false){
  const right=$('#right'),key=S.layout.right,ticket=++inspectorTicket
  if(!key||key!=='trace'){
    sculpture?.destroy();sculpture=null;sculptureHost=null
  }
  const visual=key==='preview'||key==='site'
  if(mountedPreview){
    if(mountedPreview.key===key&&mountedPreview.space===S.space){
      updateRightPreview()
      return
    }
    mountedPreview.surface.destroy()
    mountedPreview=null
  }
  right.classList.toggle('visualInspector',visual)
  if(!key)return
  const head=box('panelHead',icon(S.views.right.find(v=>v.action===key)?.glyph),el('strong','',cr('frame.heading','right',key)),grow(),
    ib('Hide inspector','minus',()=>showPanel('right','')))
  const body=box('rightBody')
  right.replaceChildren(head,body)
  if(visual){
    body.className='previewBody'
    body.setAttribute('aria-label',cr('frame.heading','right',key))
    const create=key==='site'?(typeof createSitePreview==='function'&&createSitePreview):(typeof createLivePreview==='function'&&createLivePreview)
    if(create){
      mountedPreview={key,space:S.space,surface:create(body)}
      updateRightPreview()
    }else body.append(blank('Preview unavailable','Rebuild Impulse to include this tool.'))
    return
  }
  if(isJvm(activePath()))return jvm.inspector(body,key)
  if(key==='trace'){
    if(!sculptureHost){
      sculptureHost=box('sculpture')
      if(typeof createSculpture==='function')sculpture=createSculpture(sculptureHost)
    }
    body.append(sculptureHost)
    const pin=pinnedRun,trace=pin?pin.trace:S.trace
    const events=trace?.events||trace?.steps||[]
    const run=pin||S.result
    if(strike)sculpture?.strike(typeof run?.value==='number'?run.value:2)
    if(pin&&!events.length){
      body.append(box('traceTitle',span(pin.error?'danger':'dim',pin.summary)))
      return
    }
    if(!events.length){
      body.append(blank('Trace a run','Inspect the values that pass between functions.',button('Run and trace',()=>dispatch('run'),'primary','play')))
      return
    }
    const scalar=!!trace?.events,steps=events.slice(0,150)
    const spread=scalar?steps.reduce((n,s)=>Math.max(n,s.ownOperations),1):1
    const result=pin?.test?(pin.failed?'Failed':'Passed'):scalar?pretty(trace.result):events.length+' steps'
    const titleText=pin?(pin.test?'Live test':'Live run'):'Result'
    const summary=box('traceValue'+(pin?.failed?' failedLive':''),box('traceTitle',span('dim',titleText),grow(),small(elapsed(run.elapsed))),row(el('strong','',result),grow(),code(pin?.label||run.name)))
    summary.title=pin?.label||run.name
    body.append(summary)
    const title=box('subhead',icon('nodes'),scalar?'Call path':'Operations',grow(),token(events.length))
    body.append(title)
    const path=box('tracePath')
    for(const [index,s] of steps.entries()){
      const def=symbolNamed(s.symbol)||S.tests.find(t=>t.full===s.symbol)
      const str=scalar?pretty(s.value):s.value
      const b=button('',()=>def&&navigate(def),'traceStep')
      const dot=span('stepDot',String(index+1))
      const name=scalar?shortName(s.symbol):typeof s.op==='string'?s.op:s.op?.call||Object.keys(s.op||{})[0]||'value'
      b.append(dot,box('stepBody',row(code(name),grow(),span('stepValue clip',String(str).slice(0,32))),
        row(small(scalar?s.project||'local':s.symbol),grow(),small(scalar?s.ownOperations+' ops':showType(s.type)))))
      b.title=s.symbol+(scalar?' · '+s.sourceBytes+' source bytes':'')
      if(scalar)b.style.setProperty('--cost',Math.max(.02,s.ownOperations/spread)*100+'%')
      path.append(b)
    }
    body.append(path)
    if(events.length>150)body.append(small('Showing the first 150 events'))
    const source=scalar?[...new Map(events.map(s=>[s.symbol,s.sourceBytes])).values()].reduce((a,b)=>a+b,0):enc.encode(JSON.stringify(S.context.files)).length
    body.append(box('traceCost',icon('code'),small('Source context'),grow(),code(humanSize(source))),
      pin?.test?button('Inspect live values',inspectValues,'soft','eye'):button('Debug this run',()=>runTarget(run.name,run.args,true,true),'soft','bug'))
  }else if(key==='map'){
    body.append(label('Connected files'))
    for(const [name,path] of Object.entries(S.context?.byName||{})){
      body.append(button(name||fileName(path),()=>openDoc(path),'choice','box'))
      for(const link of S.checked?.links||[])if(link.from===name){
        const item=button(link.to,()=>openDoc(S.context.byName[link.to]),'connection','forward')
        item.append(grow(),token(link.kind));body.append(item)
      }
    }
    body.append(rule(),label('Symbols'))
    for(const s of S.symbols)body.append(symbolButton(s.name,s.uses?.length?s.uses.length+' calls':''))
  }else if(!S.checked?.ok){
    body.append(blank('No checked source','Open a Cradle file and resolve any errors.'))
  }else{
    inspector(key,body,ticket).catch(fault)
  }
}
async function inspector(key,body,ticket){
  const sym=currentSymbol()
  if(key==='assistant'){
    const workspace={revision:S.checked.revision,modules:S.context.files,links:S.checked.links,
      definitions:S.symbols.map(s=>({name:s.name,signature:s.signature,kind:s.kind,uses:s.uses,callers:s.callers,effects:s.effects})),
      tests:S.tests.map(t=>({name:t.full,passed:t.passed}))}
    const json=JSON.stringify(workspace)
    body.append(label('Connected source'),small('All linked Cradle modules. Export stays on this device until you share it.'))
    for(const [name,src] of Object.entries(workspace.modules)){
      const d=button(name||S.context.path,()=>openDoc(S.context.byName[name]),'choice','cradle')
      d.append(grow(),small(humanSize(enc.encode(src).length)));body.append(d)
    }
    body.append(rule(),label('MCP access'))
    const exposed=S.symbols.filter(s=>s.kind==='tool')
    if(!exposed.length)body.append(small('No tools exported'))
    for(const t of exposed)body.append(symbolButton(t.name,'tool'))
    body.append(el('p','','Start a local stdio server from the saved project directory.'),el('pre','fragment','cradle mcp '+JSON.stringify(S.context.path)),label('Context · '+humanSize(enc.encode(json).length)),
      button('Copy context',()=>copyText(json),'soft','copy'),button('Export context',()=>saveFile('context.json',json,'application/json'),'soft','download'))
    return
  }
  if(key==='docs'){
    body.append(label('Project reference'),button('Save Markdown',()=>dispatch('exportDocs'),'soft','download'),
      button('Language guide',()=>guide(),'soft','book'))
    for(const s of S.symbols){
      const section=el('details','docEntry',el('summary','',s.name))
      section.append(highlighted(s.signature),small([s.kind,...(s.effects||[])].join(' · ')),
        button('Go to source',()=>navigate(s),'textBtn','file'))
      if(s.uses?.length)section.append(label('Calls'),...s.uses.map(name=>symbolButton(name)))
      if(s===sym)section.open=true
      body.append(section)
    }
    return
  }
  if(!sym)return body.append(blank('Choose a declaration'))
  const picker=dropdown('Inspect symbol',S.symbols.map(d=>d.name),sym.name,async name=>{await navigate(symbolNamed(name));renderRight()})
  body.append(picker,highlighted(sym.signature))
  if(!sym.data&&sym.runnable){
    const out=await ask({method:'xray',symbol:sym.name})
    if(ticket!==inspectorTicket)return
    if(!out.error)body.append(label('Native lowering'),highlighted(out.nativeSource||''),small('Operations ≤ '+out.bound+' · '+out.sourceBytes+' source bytes'))
  } else body.append(label('Typed source'),highlighted(S.context.sources[sym.path].slice(sym.start,sym.end)))
  body.append(label('Effects'),small(sym.effects?.join(', ')||'Pure'),label('Called by'))
  for(const caller of sym.callers||[])body.append(symbolButton(caller))
  if(!sym.callers?.length)body.append(small('No direct callers'))
  body.append(label('Dependencies'))
  for(const used of sym.uses||[])body.append(symbolButton(used))
  if(!sym.uses?.length)body.append(small('No direct dependencies'))
}
