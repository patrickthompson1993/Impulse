
let checkTimer,repairTimer,lastEditAt
function scheduleCheck(delay){
  lastEditAt=performance.now()
  clearTimeout(repairTimer)
  S.checkToken++
  S.pending=true
  clearTimeout(checkTimer)
  checkTimer=setTimeout(()=>checkProject().catch(fault),delay)
}
const symbolNamed=name=>S.symbols.find(d=>d.name===name)
const shortName=name=>name?.split('.').at(-1)||''
const paramsOf=s=>(s.inputs||[]).map(p=>Array.isArray(p)?{name:p[0],type:showType(p[1])}:p)
function definitionsOf(meta,context){
  const lookups=new Map()
  const toChar=(path,span)=>{
    if(!span)return spanAt(0)
    const text=context.sources[path]||''
    if(!lookups.has(path)){
      const map=[],nonASCII=/[^\x00-\x7f]/.test(text)
      if(nonASCII){
        let byte=0,index=0
        for(const c of text){
          map[byte]=index
          byte+=c.length>1?4:c.charCodeAt(0)<128?1:c.charCodeAt(0)<2048?2:3
          index+=c.length
        }
        map[byte]=index
      }
      lookups.set(path,nonASCII?map:null)
    }
    const map=lookups.get(path)
    return map?spanAt(map[span.start]??0,map[span.end]??0):span
  }
  const classes=Object.entries(meta.classes||{}).map(([name,c])=>({...c,name,kind:c.interface?'interface':'class'}))
  const records=(meta.records||[]).map(d=>({...d,kind:'record'}))
  const source=[...meta.definitions,...(meta.dataDefinitions||[]),...classes,...records]
  return source.map(s=>{
    const project=s.project??(s.name.includes('.')?s.name.split('.')[0]:'')
    const path=context.byName[project]||Object.values(context.byName)[0]
    const doc=S.space.docs.get(path)
    const range=toChar(path,s.span)
    const params=paramsOf(s)
    const signature=shortName(s.name)+(s.signature||'('+params.map(p=>p.name+': '+p.type).join(', ')+') -> '+showType(s.type))
    const runnable=!['record','class','interface'].includes(s.kind)
    return {...s,...range,params,project,path,signature,runnable,line:doc.row(range.start)+1}
  })
}
function testsOf(report,ctx){
  // Index declarations in a single pass per module, including escaped names.
  const locations=new Map()
  return (report?.tests||[]).map(item=>{
    const parts=/^(?:(.+?)\.)?test:(.*)$/s.exec(item.name)
    const name=parts?parts[2]:item.name,project=parts?.[1]||''
    const path=ctx.byName[project]||ctx.path,doc=S.space.docs.get(path)
    if(!locations.has(path)){
      const index=new Map()
      for(const match of doc.source.matchAll(/^[ \t]*(test\s+("(?:\\.|[^"\\\n])*"))/gm)){
        const offset=match.index+match[0].length-match[1].length
        try{index.set(JSON.parse(match[2]),offset)}catch{}
      }
      locations.set(path,index)
    }
    const start=locations.get(path).get(name)??Math.max(0,doc.source.indexOf('test '+JSON.stringify(name)))
    return {...item,full:item.name,name,project,path,start,line:doc.row(start)+1}
  })
}
function diagnostic(error,context){
  const path=context?.byName[error?.project||'']||context?.path||activePath()
  const doc=S.space.docs.get(path)
  const range=error?.span?charRange(doc?.source||'',error.span):spanAt(doc?.range(error?.line||1,error?.column||1)||0)
  return {...error,path,...range,line:error?.line||(doc?.row(range.start)||0)+1,
    message:error?.message||'The compiler could not check this program.',code:error?.code||'PROJECT'}
}
async function checkProject(force=false){
  try{return await checkSources(force)}
  finally{if(!S.pending)plugins.schedule()}
}
async function checkSources(force){
  clearTimeout(repairTimer)
  clearTimeout(checkTimer)
  const token=++S.checkToken,path=activePath(),started=performance.now()
  let ctx=null,info=null
  S.pending=true
  if(isJvm(path))return jvm.check(token,path,started)
  try{
    ctx=await readContext(path)
    if(token!==S.checkToken)return false
    if(!force&&ctx&&ctx.revision===S.context?.revision&&S.checked) {
      S.pending=false;statusBar();updateRightPreview()
      if(pinnedRun&&!pinnedRun.revision&&!pinnedRun.error)updateValues().catch(fault)
      return !!S.checked.ok
    }
    if(ctx)info=await ask({method:'compile',files:ctx.files})
  }catch(e){info={ok:false,error:{message:errorText(e)}}}
  if(token!==S.checkToken)return false
  S.pending=false
  if(!ctx||ctx.key!==S.context?.key) {
    S.symbols=[];S.selected='';S.targets=[];S.result=null;S.trace=null;S.lastGood=null
    S.repl=[];S.replKey=null;S.usages=[]
  }
  S.context=ctx;S.checked=info;S.tests=ctx?testsOf(info?.report,ctx):[]
  S.problems=info?.error?[diagnostic(info.error,ctx)]:[]
  if(info?.ok&&ctx){
    S.lastGood=ctx
    S.symbols=definitionsOf(info,ctx)
    S.targets=cr('language.targets',S.symbols.filter(s=>s.runnable).map(s=>({name:s.name,project:s.project,kind:s.kind||'node',arguments:s.params.length})),ctx.byPath[path]||'')
    if(!S.targets.includes(S.selected))S.selected=S.targets[0]||''
    for(const test of S.tests)if(!test.passed){
      S.problems.push({...test,end:test.start+4,message:'Test failed · '+test.name,code:'TEST',hint:test.message||'Open Tests and inspect the calculation.'})
    }
    S.debugger.sync({symbols:S.symbols.filter(d=>d.runnable),revision:info.revision,files:ctx.sources})
  }else S.debugger.sync({symbols:[],revision:null,files:{}})
  if(ctx)measure('checks',performance.now()-started)
  renderBar();renderTabs();renderSide(true);renderDock(true);renderRight();statusBar()
  for(const pane of S.panes)pane.refresh()
  if(pinnedRun)updateValues().catch(fault)
  performance.clearMarks('impulse.checked')
  performance.mark('impulse.checked')
  const issue=S.problems[0]
  if(S.prefs.autoFix&&issue?.replacement&&!dialog.open){
    repairTimer=setTimeout(()=>{
      if(S.prefs.autoFix&&token===S.checkToken&&!S.active?.composing&&!dialog.open)
        quickFix(issue,true).catch(fault)
    },kernel.repairDelay(lastEditAt==null?0:performance.now()-lastEditAt))
  }
  return !!info?.ok
}
async function checked(force=false) {
  if(force||S.pending||!S.context||S.generation!==S.context.generation)await checkProject(force)
  if(!S.checked?.ok){
    if(S.problems.length)showPanel('bottom','problems',true)
    else notify('Open a Cradle source file or project to run it.')
    return false
  }
  return true
}
function pushOutput(title,value,kind='',ms,target={}){
  const log={title,value,kind,ms,at:new Date(),context:S.context?.key,generation:S.generation,revision:S.checked?.revision,...target}
  S.logs.push(log)
  if(S.logs.length>120)S.logs.shift()
  if(S.layout.bottom==='output')renderDock()
  return log
}
async function runTarget(name,args=[],show=true,debug=false){
  if(!await checked())return
  const entry=symbolNamed(name)
  if(!entry)throw Error('Pick a run target first.')
  S.selected=name;S.runArgs[name]=args
  renderBar()
  if(debug){
    showPanel('bottom','debug',true)
    await S.debugger.start(name,args);return
  }
  const t=performance.now(),rev=S.generation,ctx=S.context
  const response=await ask(entry.data?{method:'invoke',name,args}:{method:'run',symbol:name,args})
  if(S.generation!==rev||ctx!==S.context)return
  if(response.error)throw Error(response.error.message)
  const elapsed=performance.now()-t,value=entry.data?response.value:response.result
  if(value===undefined)throw Error('This target cannot be evaluated by the browser runtime.')
  S.result={name,args,value,elapsed,revision:S.checked.revision}
  pushOutput(name+'('+args.map(x=>JSON.stringify(x)).join(', ')+')',value,'ok',elapsed,{name,args})
  if(show)showPanel('bottom','output',true)
  await updateTrace(entry,args)
}
async function updateTrace(entry,args) {
  const ctx=S.context,revision=S.generation
  const trace=await ask(entry.data?{method:'dataTrace',name:entry.name,args}:{method:'trace',symbol:entry.name,args})
  if(ctx!==S.context||S.generation!==revision)return
  S.trace=trace
  renderRight(true)
}
function defaultValue(p) {
  if(p.type==='text')return ''
  if(p.type==='bool')return false
  if(p.type.endsWith('[]'))return []
  if(/^(number|f\d+|[ui]\d+)$/.test(p.type))return 2
  return {}
}
async function runNamed(name=S.selected,debug=false,configure=false){
  if(isJvm(activePath()))return jvm.action(configure?'configure':debug?'debug':'run',name)
  if(!await checked())return
  const entry=symbolNamed(name||S.selected)
  if(!entry)throw Error('Choose a callable function.')
  if(configure||entry.params.length&&!S.runArgs[entry.name])return showArguments(entry,debug)
  return runTarget(entry.name,S.runArgs[entry.name]||[],true,debug)
}
function showArguments(entry,debug,profile=null){
  if(profile&&(!entry||entry.signature!==profile.signature||!S.targets.includes(entry.name)))
    throw Error('The saved function signature changed. Save new inputs for the current function.')
  const which=dropdown('Run target',S.targets,entry.name,name=>showArguments(symbolNamed(name),debug))
  const body=box('modalBody stack runForm',which,highlighted(entry.signature))
  const inputs=entry.params.map((p,i)=>{
    const value=profile?.args[i]??S.runArgs[entry.name]?.[i]??defaultValue(p)
    const input=field(p.name,p.type==='text'?value:JSON.stringify(value),'JSON')
    body.append(el('label','stack',p.name+' · '+p.type,input))
    return input
  })
  const parse=()=>inputs.map((inp,i)=>{
    const p=entry.params[i]
    if(p.type==='text')return inp.value
    try{return JSON.parse(inp.value)}catch{inp.focus();throw Error('Enter a '+p.type+' value for '+p.name+'.')}
  })
  body.prepend(profileControls(profile,()=>({target:entry.name,signature:entry.signature,args:parse()}),
    saved=>showArguments(saved?symbolNamed(saved.target):entry,debug,saved)))
  const apply=async execute=>{
    const args=parse()
    S.runArgs[entry.name]=args;S.selected=entry.name;closeDialog();renderBar()
    if(execute)await runTarget(entry.name,args,true,debug)
  }
  const run=button(debug?'Debug':'Run',()=>apply(true),'primary',debug?'bug':'play')
  body.onkeydown=e=>{if(e.key==='Enter'&&inputs.includes(e.target)&&!e.isComposing)run.click()}
  modal('Run configuration',body,box('modalFoot',button('Set target',()=>apply(false),'soft'),run))
  if(inputs[0])inputs[0].select()
}
async function runTests(checkOnly=false){
  const ok=await checked(true)
  if(!ok)return
  const report=S.checked.report
  if(checkOnly){
    pushOutput('Check · '+S.context.path,report.ok?S.symbols.length+' symbols checked. '+S.tests.length+' tests passed.':report.failed+' tests failed.',report.ok?'ok':'bad',S.checked.ms)
    showPanel('bottom',report.ok?'output':'problems',true)
  }else showPanel('bottom','test',true)
}
function breakpoints(){
  const rows=[]
  for(const doc of S.space.docs.values())if(doc.loaded||doc._breakpoints)
    for(const [line,attrs] of doc.breakpoints)rows.push({path:doc.path,line,...attrs})
  return rows
}
function toggleBreakpoint(path,line,condition,enabled=true,options={}) {
  const doc=S.space.docs.get(path)
  if(!doc)return
  if(condition==null)doc.breakpoints.delete(line)
  else doc.breakpoints.set(line,{...doc.breakpoints.get(line),...options,condition,enabled})
  for(const pane of S.panes)pane.refresh()
  S.debugger?.refresh()
  if(isJvm(path))jvm.syncBreakpoints()
  if(S.layout.side==='targets')renderSide()
}
function toggleLine(path=activePath(),line=current()?.row(S.active.range().start)+1) {
  const doc=S.space.docs.get(path)
  if(doc)toggleBreakpoint(path,line,doc.breakpoints.has(line)?null:'')
}
function pointMenu(e,path,line){
  const p=S.space.docs.get(path).breakpoints.get(line)
  const jvmPoint=/\.(java|kt)$/.test(path)
  menu(e,[[p?'Remove breakpoint':'Add breakpoint','dot',()=>toggleLine(path,line)],
  ...(jvmPoint?[[p?.logMessage?'Edit logpoint…':'Log message…','code',()=>jvm.editPoint(path,line,'log')],
    ['Every N hits…','knobs',()=>jvm.editPoint(path,line,'hits')]]:[]),
  ['Edit condition…','code',async()=>{
    if(jvmPoint)return jvm.editPoint(path,line,'condition')
    const next=await promptDialog('Conditional breakpoint','Condition',p?.condition||'','Set breakpoint','value > 0')
    if(next!==null)toggleBreakpoint(path,line,next)
  }],...(p?[[p.enabled?'Disable breakpoint':'Enable breakpoint','eye',()=>toggleBreakpoint(path,line,p.condition,!p.enabled)]]:[])])
}
