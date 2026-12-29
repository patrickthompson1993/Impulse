
const commandKey=item=>S.prefs.shortcuts?.[item.id]??item.keys
function actionItem(id){
  const item=commandList.find(a=>a.id===id)
  return item?[item.title,item.icon,()=>dispatch(id),commandKey(item)]:[titleCase(id),'dot',()=>dispatch(id)]
}
function mainMenu(anchor){
  const groups=[...new Set(commandList.map(c=>c.group))]
  menu(anchor,[...groups.map(name=>[name,'right',()=>menu(anchor,commandList.filter(c=>c.group===name).map(c=>c.id))]),null,'actions','settings','help'])
}
async function copyText(value){
  if(navigator.clipboard)try{await navigator.clipboard.writeText(value);notify('Copied','ok');return}catch{}
  const area=el('textarea');area.value=value;area.readOnly=true
  modal('Copy selection',box('modalBody',area));area.select()
}
function changeZoom(amount) {
  S.prefs.font=amount?bounded(S.prefs.font+amount,10,32):defaults.font
  storage.set('settings',S.prefs)
  applySizes()
  for(const pane of S.panes)pane.refresh()
}
function showMetrics() {
  const data=box('modalBody stack',row('Start to ready',grow(),code(elapsed(timing.startup))))
  for(const [key,title] of [['checks','Project check'],['live','Live values after check'],['preview','Live UI refresh'],['gesture','Live UI action'],['completion','Completion response'],['paint','Render visible code'],['frame','Input to next frame']]){
    const values=timing[key].slice().sort((a,b)=>a-b)
    const p=q=>elapsed(values[Math.max(0,Math.ceil(values.length*q)-1)])
    data.append(rule(),row(title,grow(),small(values.length+' samples')))
    if(values.length)data.append(row(small('Median'),code(p(.5)),grow(),small('p95'),code(p(.95))))
  }
  data.append(small('Local measurements from this session. Frame timing measures the next animation callback. Check time includes the worker and test results. Live UI measures updates through the DOM change, before display.'))
  modal('Performance',data,box('modalFoot',button('Export JSON',()=>saveFile('impulse-timings.json',fmt(timing),'application/json'),'soft','download')))
}
async function dispatch(id) {
  try{
    hideMenu();clearAssist()
    const pane=S.active,doc=current(),l=S.layout
    if(id!=='actions'&&id!=='everywhere')S.commands=[id,...S.commands.filter(c=>c!==id)].slice(0,24)
    if(id==='remotes'||id==='github')return await openRepository(id==='github'?'GitHub':'Remotes')
    if(id==='repository'||id==='conflicts')return await openRepository(id==='conflicts'?'Conflicts':'')
    if(id==='connections')return await openConnections()
    if(id==='profiler')return await profiler.open()
    if(id==='services'||id==='database'||id==='httpClient')return await services.open(id)
    if(['plugins','visualStudio','newPlugin','tryPlugin','inspectPlugin','inspectProject'].includes(id)||id.startsWith('plugin.'))return await plugins.action(id)
    if(id==='newShell')return await macTerminal.open()
    if(jvm.handles(id))return await jvm.action(id)
    if(['quick','actions','everywhere','symbol','bookmarks'].includes(id))return palette(id)
    if(['duplicate','moveUp','moveDown','removeLine','comment','indent','outdent'].includes(id))return pane.lines(id)
    if(['rename','changeSignature','extractVariable','extractFunction','inlineConstant','format','arrows'].includes(id))return await refactorCommand(id)
    if(['definition','references','peek','documentation'].includes(id))return await symbolAction(id)
    switch(id){
      case 'new':return await addFile()
      case 'newFolder':return await addFolder()
      case 'restoreFile':return await restoreFile()
      case 'newProject':return await newProject()
      case 'openFolder':case 'openFile':return await pickWorkspace(id==='openFolder')
      case 'switch':return await switchWorkspace()
      case 'save':return await saveDocs(S.space.kind==='local'?dirty():[doc])
      case 'saveAll':return await saveDocs(dirty())
      case 'saveAs':if(doc)return await saveFile(fileName(doc.path),doc.text);break
      case 'export':return await exportProject()
      case 'close':return await closeTab(pane,doc?.path)
      case 'snapshot':return await labelSnapshot(doc)
      case 'pinTab':return togglePin()
      case 'closeUnpinned':return await closeOthers(pane,'')
      case 'recents':case 'locations':case 'structure':return showNavigator(id)
      case 'expandSelection':case 'shrinkSelection':case 'matchingBrace':return selectStructure(pane,id)
      case 'liveTemplates':case 'surround':return showTemplateLibrary(id==='surround')
      case 'hierarchy':case 'affectedTests':return await showHierarchy(id==='hierarchy'?'callers':'tests')
      case 'lastEdit':return await jumpToEdit()
      case 'closeOthers':return await closeOthers()
      case 'reopen':if(S.closed.length)return await openDoc(S.closed.shift());break
      case 'undo':case 'redo':return pane.rewind(id==='redo')
      case 'selectNext':case 'selectAllMatches':return pane.addMatch(id==='selectAllMatches')
      case 'find':case 'replace':return openFind(pane,id==='replace')
      case 'searchIndex':return manageTextIndex()
      case 'search':case 'replaceAll': S.replaceMode=id==='replaceAll';return showPanel('left','search',true)
      case 'fold':return pane.fold()
      case 'unfoldAll':if(doc){const loc=pane.range();pane.folds.clear();pane.sync(loc);pane.ink.focus()}return
      case 'complete':case 'signature':return await offer(pane,id==='signature'?'signature':'explicit')
      case 'quickFix':return await quickFix()
      case 'types':return await fillTypes()
      case 'line':{
        if(!doc)return
        const value=await promptDialog('Go to line','Line and optional column',String(doc.row(pane.range().start)+1),'Go','12:4')
        if(!value)return
        const [line,column]=value.split(':').map(Number)
        if(!Number.isInteger(line)||column!==undefined&&!Number.isInteger(column))throw Error('Use a line number or line:column.')
        return await navigate({path:doc.path,line,column})
      }
      case 'back':case 'forward':return await travel(id==='back')
      case 'nextProblem':{
        if(!S.problems.length)return notify('No problems')
        S.problemIndex=((S.problemIndex??-1)+1)%S.problems.length
        return await navigate(S.problems[S.problemIndex])
      }
      case 'bookmark':if(doc){
        const n=doc.row(pane.range().start)+1
        if(doc.bookmarks.has(n))doc.bookmarks.delete(n);else doc.bookmarks.add(n)
        pane.refresh();notify((doc.bookmarks.has(n)?'Bookmarked ':'Cleared bookmark on ')+'line '+n)
      }return
      case 'runToCursor':
        if(!S.debugger?.active)return notify('Start a debugging session with F5.')
        if(!doc||!S.debugger.runToCursor(doc.path,doc.row(pane.range().start)+1))
          return notify('This line does not run again in the current trace.')
        return
      case 'stepOver':case 'stepInto':case 'stepOut':case 'stepBack':case 'stop':
        if(!S.debugger?.active)return notify('Start a debugging session with F5.')
        if(id==='stop')return S.debugger.stop()
        return await S.debugger.step(id.slice(4).toLowerCase())
      case 'debug':if(S.debugger?.active)return await S.debugger.resume()
        return await runNamed(S.selected,true)
      case 'run':case 'configure':return await runNamed(S.selected,id==='debug',id==='configure')
      case 'liveValues':return await showValues()
      case 'test':case 'check':return await runTests(id==='check')
      case 'build':return await buildTarget()
      case 'breakpoint':return toggleLine()
      case 'eval':return await evaluateSelection()
      case 'restart':return await restartRepl()
      case 'inspector':return showPanel('right',l.right?'':'trace')
      case 'exportDocs':{
        if(!await checked())return
        const docs=await ask({method:'docs',markdown:true})
        if(!docs.markdown)throw Error(docs.error?.message||'No reference returned')
        return await saveFile('Reference.md',docs.markdown,'text/markdown')
      }
      case 'splitRight':case 'splitDown':return await splitView(doc?.path,id==='splitDown'?'down':'right')
      case 'moveToSplit':return await moveTab(pane,doc?.path)
      case 'nextGroup':return S.panes.find(p=>p!==pane)?.ink.focus()
      case 'split':return S.panes.length>1?removeSplit():await splitView(doc?.path)
      case 'toggleSidebar':return showPanel('left',l.side?'':'explorer')
      case 'toggleBottom':return showPanel('bottom',l.bottom?'':'output')
      case 'zen':S.zen=!S.zen;S.maximizing=false;renderLayout();pane.ink.focus();return
      case 'zoomIn':case 'zoomOut':case 'zoomReset':return changeZoom(id==='zoomIn'?1:id==='zoomOut'?-1:0)
      case 'settings':return settings()
      case 'themes':return impulsePreferences.preferences('colors')
      case 'keys':return shortcutSettings()
      case 'guide':return guide()
      case 'contextGuide':return guideAtCaret()
      case 'performance':return showMetrics()
      case 'help':return help()
      default:for(const [area,views] of Object.entries(S.views))if(views.some(v=>v.action===id))return showPanel(area,id,true)
    }
  }catch(e){fault(e)}
}
function keyString(e){
  const primary=apple?e.metaKey:e.ctrlKey
  const mods=[primary?'Mod':'',e.ctrlKey&&apple?'Ctrl':'',e.altKey?'Alt':'',e.shiftKey?'Shift':''].filter(Boolean)
  let key=({Space:'Space',Backslash:'Backslash',Backquote:'Backquote',Slash:'/',Minus:'-',Equal:'=',Comma:',',BracketLeft:'[',BracketRight:']'})[e.code]||
    (/^(Digit|Key)/.test(e.code)?e.code.replace(/^(Digit|Key)/,''):e.key)
  return [...mods,key].join(' ')
}
let lastShift=0
function keyHandler(e) {
  // A handled chord (such as Shift+Tab) is never a bare double-Shift.
  if(e.key!=='Shift'||e.metaKey||e.ctrlKey||e.altKey)lastShift=0
  if(!S.active||e.defaultPrevented||e.isComposing||dialog.open)return
  if(e.key==='Escape'){
    if(!$('#menus').hidden){hideMenu();return}
    if(S.zen){dispatch('zen');return}
    if(S.maximizing){S.maximizing=false;renderLayout();return}
    S.active.ink.focus();return
  }
  if(e.key==='Shift'){
    if(e.altKey||e.metaKey||e.ctrlKey||e.repeat)return
    if(!e.repeat&&lastShift&&performance.now()-lastShift<330){e.preventDefault();dispatch('everywhere');lastShift=0}
    else lastShift=performance.now()
    return
  }
  lastShift=0
  if(!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.shiftKey&&!/^F\d+$/.test(e.key))return
  const key=keyString(e)
  if(e.ctrlKey&&e.key==='Tab'){
    const p=S.active
    e.preventDefault()
    if(p.tabs.length)openDoc(cr('workbench.cycle',p.tabs,p.doc.path,e.shiftKey?-1:1)).catch(fault)
    return
  }
  const cmd=commandList.find(c=>commandKey(c)===key||!apple&&commandKey(c).replace('Ctrl ','Mod ')===key)
    || (key==='F12' && commandList.find(c=>c.id==='definition' && commandKey(c)===c.keys))
  if(!cmd)return
  if(e.target.matches('input,textarea:not(.ink),select')&&!['save','saveAll','quick','actions','openFolder','openFile','search'].includes(cmd.id))return
  e.preventDefault();dispatch(cmd.id)
}
async function boot(){
  await Promise.all([loadEngine(),syncMacShortcuts()])
  impulseThemes.init()
  S.views={left:cr('frame.activity'),right:cr('frame.inspectors'),bottom:cr('frame.results')}
  for(const [id,key] of [['side','sidebar'],['right','inspector'],['dock','dock']])installGrip($('#'+id+'Grab'),key)
  applySizes()
  window.addEventListener('keydown',keyHandler)
  window.addEventListener('cradle-command',e=>dispatch(e.detail))
  window.addEventListener('cradle-before-leave',e=>{if(dirty().length)e.preventDefault()})
  window.addEventListener('cradle-open',e=>mountWorkspace(nativeSpace(e.detail)).catch(fault))
  if(!host)window.addEventListener('beforeunload',e=>{if(dirty().length){e.preventDefault();e.returnValue=''}})
  let startup=null, openError=''
  if(host){
    try{startup=nativeSpace(await host.request('workspace'))}
    catch(error){openError=errorText(error)}
  }
  const prior=storage.get('recent')
  let recent=null
  if(!startup&&prior)recent=await savedProjects('get',prior).catch(()=>null)
  const example=({'#java':'Java','#kotlin':'Kotlin','#gradle':'Gradle','#maven':'Maven','#arrows':'Arrows','#live-ui':'Live UI','#website':'Website'})[location.hash]
  const initial=startup||(example&&EMBED.starters[example]?(recent?.name===example?restoreProject(recent):Object.assign(sampleSpace(example),{id:'local:'+example+':'+crypto.randomUUID()})):(recent?restoreProject(recent):sampleSpace()))
  await mountWorkspace(initial,!startup&&!recent)
  window.addEventListener('resize',()=>{applySizes();hideMenu();clearAssist()})
  window.addEventListener('focus',()=>{if(disk())checkDisk(null,windows).catch(fault)})
  document.addEventListener('selectionchange',()=>{if(S.active?.ink===document.activeElement)S.active.selectionChanged()})
  $('#boot').remove()
  timing.startup=performance.now()-startedAt
  performance.mark('impulse.ready')
  window.cradleWorkbench=Object.freeze({ready:true,dispatch,metrics:()=>structuredClone(timing)})
  plugins.start().catch(fault)
  if(windows) window.dispatchEvent(new Event('impulse-ready'))
  if(openError)confirmDialog('Could not open the requested project',
    openError+' The editor is showing '+S.space.name+'.','Choose a folder','Stay here')
    .then(choose=>{if(choose)return pickWorkspace(true)}).catch(fault)
}
boot().catch(err=>{
  console.error(err)
  $('#boot').replaceChildren(el('strong','','Impulse could not start'),el('pre','',errorText(err)),button('Try again',()=>location.reload(),'primary'))
})
