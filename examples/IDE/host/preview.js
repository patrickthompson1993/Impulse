// A screen is an exported Cradle view. It can return one component, or a
// record of components. Each live revision runs in its own disposable worker.
// Only typed values cross this boundary. Workspace strings never become HTML.
function viewPlan(entry,records,symbols) {
  const root=records.get(entry.type)
  if(!root)return null
  const prefix=entry.name.slice(0,-4)
  const stateType=entry.params[0]?.type
  const exported=d=>d&&['pub','tool'].includes(d.kind)&&!d.effects?.length
  const first=stateType?symbols.get(prefix+'initial'):null
  if(stateType&&(!exported(first)||first.type!==stateType||first.params.length))return null
  const valid=type=>{
    const expected=EMBED.shapes[shortName(type)],record=records.get(type)
    return Array.isArray(expected)&&record&&expected.every(([name,t])=>
      record.fields.some(field=>field.name===name&&field.type===t))
  }
  const single=valid(entry.type)
  const items=single?[{name:'',type:entry.type}]:root.fields
  if(!items.length||items.length>32||items.some(f=>!valid(f.type)))return null
  const layout=cr('preview.layout',items.map(f=>({key:f.name,kind:shortName(f.type)})))
  if(layout.some(d=>d.renderer==='unknown'))return null
  const actions=[]
  for(const {key} of layout){
    const name=prefix+(key?'on'+titleCase(key):'update'),fn=symbols.get(name)
    if(stateType&&exported(fn)&&fn.params.length===2&&fn.params[0].type===stateType&&fn.type===stateType)
      actions.push({key,name,type:fn.params[1].type})
  }
  const screen={view:entry.name,initial:first?.name||'',actions}
  const shape=(type,seen=[])=>{
    if(!type||seen.includes(type))return type
    if(type.endsWith('[]'))return [shape(type.slice(0,-2),seen)]
    const row=records.get(type)
    return row?[type,...row.fields.map(f=>[f.name,shape(f.type,[...seen,type])])]:type
  }
  return {entry,stateType,layout,screen,compatibility:JSON.stringify([shape(stateType),actions])}
}

// Locate the exact literal in a view. Only an unambiguous record constructor
// is editable. Strings, comments and nested calls cannot introduce fields.
function componentSource(plan,item,source) {
  const {start,end,path}=plan.entry
  const tokens=[]
  const scan=/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\/|[A-Za-z_]\w*|(?:\d+\.)?\d+(?:[eE][+-]?\d+)?|\S/g
  for(const m of source.slice(start,end).matchAll(scan)){
    if(m[0].startsWith('//')||m[0].startsWith('/*'))continue
    tokens.push({word:m[0],start:start+m.index,end:start+m.index+m[0].length})
  }
  const word=i=>tokens[i]?.word
  const hits=[]
  for(let i=0;i<tokens.length;i++){
    if(word(i)!==item.kind||word(i+1)!=='{')continue
    const k=word(i-1)==='.'?i-2:i
    if(item.key&&(word(k-1)!==':'||word(k-2)!==item.key))continue
    hits.push({start:tokens[k].start,i})
  }
  if(hits.length!==1)return {location:plan.entry,fields:new Map()}
  const hit=hits[0],fields=new Map()
  let depth=0,a=hit.i+2,stop=tokens[hit.i].end
  for(let i=a;i<tokens.length;i++){
    const w=word(i)
    if(!depth&&(w===','||w==='}')){
      if(i>a){
        const key=word(a),short=i===a+1,b=short?a:a+2
        if(short||word(a+1)===':'){
          const raw=source.slice(tokens[b].start,tokens[i-1].end)
          const literal=/^(?:"(?:\\.|[^"\\])*"|true|false|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(raw)
          fields.set(key,{path,start:tokens[b].start,end:tokens[i-1].end,raw,short,literal})
        }
      }
      if(w==='}'){stop=tokens[i].end;break}
      a=i+1
    }else if(['(','[','{'].includes(w))depth++
    else if([')',']','}'].includes(w))depth--
  }
  return {location:{path,start:hit.start,end:stop},fields}
}

const previewSkin = [
  ':host{display:block;min-width:0;width:100%;height:100%}',
  '.sheet{position:relative;display:grid;align-content:center;gap:2px;padding:16px;min-height:100%;overflow:hidden;background:radial-gradient(ellipse 100% 66% at 50% 14%,color-mix(in srgb,var(--aura) 16%,transparent),transparent 85%),var(--ground)}',
  '.sheet:not(.multi){min-height:256px;background:radial-gradient(var(--dots) .8px,transparent 1px) center/13px 13px,radial-gradient(ellipse 100% 64% at center,color-mix(in srgb,var(--aura) 13%,transparent),transparent),var(--ground)}',
  '.sheet.multi .render{--ua-wave-height:43px;--ua-play-size:51px}',
  '.render{width:100%;max-width:550px;justify-self:center;border-radius:10px}',
  '.render[data-kind=Artwork]{margin:4px 0 8px}',
  '.render[data-kind=Artwork] .umCover{box-shadow:0 12px 30px color-mix(in srgb,var(--tone) 20%,#0003)}',
  '.pPick{position:absolute;inset:0;z-index:9;display:flex;align-items:start;justify-content:start;border-radius:10px;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--tone) 48%,transparent);cursor:crosshair}',
  '.pPick span{background:var(--tone);color:#15151c;font:600 11px/1.7 Space,system-ui;padding:0 7px;border-radius:6px}',
  '.pPick:hover,.pPick[aria-pressed=true]{background:color-mix(in srgb,var(--tone) 9%,transparent);box-shadow:inset 0 0 0 2px var(--tone)}',
  '@media(prefers-reduced-motion:no-preference){.sheet.playing .umDisc{animation:pDrift 5.5s ease-in-out infinite alternate}.sheet.playing .umRange{animation:pHaze 7s ease-in-out infinite alternate}@keyframes pDrift{to{translate:0 -14%;filter:brightness(1.22)}}@keyframes pHaze{to{scale:1.09;translate:3% 1%}}}'
].join('\n')

function createLivePreview(host) {
  let closed=false,epoch=0,queue=Promise.resolve(),wanted='',ready=false
  let current=null,base=null,inspecting=false,pick=null,light=false,physics
  let tape=null,last=null,compareHistory=null,menuKey='',autoPick='',revision=0
  const controls=cr('preview.tools'),buttons=new Map()
  const nav=box('pvNav'),tools=box('pvTools'),alert=box('pvWarn'),tray=box('pvTray')
  const info=box('pvInfo'),timeline=box('pvTimeline'),details=box('pvDetails')
  const state=box('pvState')
  const scroller=box('pvScroll',tray,box('pvFooter',info,timeline),details,state)
  let stateOpen=null
  const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  const slotModel=(item,result)=>item.key?result.model[item.key]:result.model
  const enabled=()=>!closed&&ready&&!S.pending&&current&&S.context?.revision===current.ctx.revision
  const recording=()=>tape?.recording===true
  const stamp=()=>{const stamp=performance.now();return ()=>performance.now()-stamp}
  const valueText=v=>typeof v==='string'?v:JSON.stringify(v)
  const summary=v=>compactSample(valueText(v))
  const testable=()=>current&&(!current.plan.stateType||tape?.cursor||last)
  const activeTape=()=>tape?.steps.length?tape:last
  function warn(message,issue){
    alert.hidden=!message
    alert.replaceChildren()
    if(message){
      alert.append(icon('warning'),span('',message))
      if(issue)alert.append(button('Show',()=>navigate(issue),'pvLink'))
    }
  }
  function lock(message,issue){
    ready=false
    tray.inert=true
    host.dataset.status='held'
    warn((current?'Last good view · ':'')+message,issue)
    refresh()
  }
  function mount(){
    host.replaceChildren(nav,tools,alert,scroller)
    host.classList.add('liveUi')
    alert.hidden=true
    for(const tool of controls){
      const b=button(tool.name,()=>schedule(()=>toggle(tool.name)),'pvMode',tool.icon)
      b.title=tool.hint;b.dataset.mode=tool.name
      buttons.set(tool.name,b)
      tools.append(b)
    }
    tools.append(ib('Reset preview','refresh',()=>schedule(reset)))
  }
  function schedule(fn){
    if(!enabled())return
    const token=epoch
    queue=queue.then(async()=>{
      if(token!==epoch||closed||!ready)return
      try{await fn(token)}
      catch(e){if(token===epoch&&!closed)warn(errorText(e)+(e.hint?' '+e.hint:''))}
    })
    return queue
  }
  function disposable(ctx,plan){
    const engine=new Compiler(wasmEngine)
    const page=box('pvCanvas'),caption=box('pvCaption'),shell=box('pvShell',caption,page)
    const shadow=page.attachShadow({mode:'open'}),sheet=box('sheet')
    shadow.append(el('style','',EMBED.sheet+'\n'+previewSkin),sheet)
    return {engine,ctx,plan,caption,page,shell,sheet,slots:[],result:null}
  }
  function dispose(v){
    if(!v)return
    v.engine.dispose()
    unmount(v)
    v.shell.remove()
  }
  function unmount(v){
    for(const slot of v.slots)slot.control.destroy?.()
    v.slots.length=0
    v.sheet.replaceChildren()
  }
  async function invoke(v,origin,steps=[],compile=false){
    await v.engine.ready
    const res=await v.engine.call({method:'screen',files:compile?v.ctx.files:undefined,screen:v.plan.screen,origin,steps})
    for(const item of v.plan.layout){
      try{renderKit.validate(item.kind,slotModel(item,res))}
      catch(e){throw Error((item.key||item.kind)+' · '+errorText(e)+(e.hint?' '+e.hint:''))}
    }
    return res
  }
  function draw(v,result){
    v.result=result
    if(!v.slots.length){
      for(const item of v.plan.layout){
        const slot=box('render')
        slot.dataset.kind=item.kind;slot.dataset.slot=item.key
        slot.style.height=item.height+'px'
        v.sheet.append(slot)
        const send=value=>gesture(item.key,value)
        const render={control:'mountControl',music:'mountMusic',display:'mountDisplay'}[item.renderer]
        let control
        if(item.renderer==='kinetic'){
          physics??=new WebAssembly.Instance(new WebAssembly.Module(from64(EMBED.dynamics)),{math:Math}).exports
          control=renderKit.kineticRenderer(slot,item.kind,physics,false)
        }else control=renderKit[render](slot,item.kind,send,false)
        v.slots.push({item,slot,control})
      }
    }
    v.sheet.classList.toggle('multi',v.slots.length>1)
    v.sheet.classList.toggle('playing',v.slots.some(({item})=>slotModel(item,result).playing))
    v.sheet.classList.toggle('light',light)
    for(const {item,slot,control} of v.slots){
      const model=slotModel(item,result)
      const color=renderKit.colorFor(model.color||model.options?.[model.selected]||'mint')
      slot.style.setProperty('--tone',color)
      if(slot===v.sheet.firstChild)v.sheet.style.setProperty('--aura',color)
      control.paint(model,result.state)
    }
    v.page.dataset.view=v.plan.screen.view
  }

  function resetCapture(){
    dispose(base)
    base=null;tape=null;last=null;compareHistory=null
    inspecting=false;pick=null;stateOpen=null
  }
  function originOf(result){
    return eq(result.state,result.first)?undefined:result.state
  }
  function prefixOf(capture){
    return capture.steps.slice(0,capture.cursor)
  }
  function rememberStep(before,step){
    if(!step){last=null;return}
    last={origin:eq(before,current.result.first)?undefined:before,steps:[step],cursor:1}
  }
  function available(){
    const records=new Map(S.checked.records?.map(r=>[r.name,r]))
    const symbols=new Map(S.symbols.map(s=>[s.name,s]))
    return S.symbols.filter(s=>s.data&&shortName(s.name)==='view'&&['pub','tool'].includes(s.kind)
      &&s.params.length<=1&&!s.effects?.length)
      .map(d=>viewPlan(d,records,symbols)).filter(Boolean)
  }
  function empty(){
    if(current){dispose(current);current=null;resetCapture()}
    host.dataset.status='empty';host.classList.remove('comparing')
    nav.replaceChildren();tools.hidden=true;tray.hidden=true
    info.hidden=true;details.hidden=true;timeline.hidden=true;menuKey=''
    warn('')
    const sample=button('Open Live UI',async()=>{
      if(!await workspaceGuard())return
      const space=sampleSpace('Live UI')
      space.id+=':'+crypto.randomUUID()
      await mountWorkspace(space)
    },'primary','display')
    const explain=blank('Preview a Cradle view',
      'Export view() for a static component, or view(state), initial() and update(state, input) for an interactive one.',sample)
    const site=button('Open Website preview',()=>showPanel('right','site'),'pvLink','globe')
    nav.append(box('pvEmpty',explain,site))
  }
  function choose(plans,plan){
    const key=plans.map(p=>p.entry.name).join('/')+'|'+plan.entry.name
    if(menuKey===key)return
    menuKey=key
    const menu=dropdown('Preview component',plans.map(p=>[p.entry.name,fileName(p.entry.path).replace(/\.cradle$/,'')+' · '+shortName(p.entry.type)]),
      plan.entry.name,name=>{
        autoPick=name
        navigate(symbolNamed(name)).then(sync).catch(fault)
      })
    const theme=ib('Switch preview theme','spark',()=>{
      light=!light
      current?.sheet.classList.toggle('light',light)
      base?.sheet.classList.toggle('light',light)
      theme.setAttribute('aria-pressed',String(light))
    })
    theme.setAttribute('aria-pressed',String(light))
    nav.replaceChildren(menu,theme,ib('Reveal view in code','code',()=>navigate(symbolNamed(menu.value))))
  }
  async function sync(){
    // Honour inputs already accepted by the old revision, even if the user
    // starts typing before the worker finishes reducing those inputs.
    await queue
    if(closed||S.pending)return
    const ctx=S.context
    if(S.problems.length||ctx&&(!S.checked?.ok||!S.checked.report?.ok)){
      ++epoch;wanted=''
      const problem=S.problems[0]
      return lock(problem?.message||'Fix the errors before running the preview.',problem)
    }
    const plans=ctx?available():[]
    if(current&&ctx?.key===current.ctx.key&&!plans.some(p=>p.entry.name===current.plan.entry.name)&&
        activePath()===current.plan.entry.path&&symbolNamed(current.plan.entry.name)){
      ++epoch;wanted=''
      return lock('Check the view type, exported initial function and component fields.',symbolNamed(current.plan.entry.name))
    }
    if(!plans.length){
      ++epoch;wanted=''
      return empty()
    }
    const plan=plans.find(p=>p.entry.path===activePath())||
      plans.find(p=>p.entry.name===autoPick)||plans.find(p=>p.entry.name===current?.plan.entry.name)||plans[0]
    autoPick=''
    const key=ctx.revision+'|'+plan.entry.name
    choose(plans,plan)
    if(wanted===key){
      if(ready)for(const n of info.querySelectorAll('.pvLink'))n.disabled=!testable()
      return
    }
    wanted=key
    const token=++epoch,elapsed=stamp()
    ready=false;tray.inert=true;tray.hidden=false;tools.hidden=false;info.hidden=false
    host.dataset.status='checking'
    const same=!!current&&current.ctx.key===ctx.key&&current.plan.entry.name===plan.entry.name
    const compatible=!!same&&plan.compatibility===current.plan.compatibility
    warn('')
    if(!current)info.replaceChildren(small('Preparing view…'))
    let candidate=disposable(ctx,plan)
    try{
      // Do not replace the visible screen until compilation, evaluation and
      // component validation have all succeeded for this exact revision.
      let result=await invoke(candidate,undefined,[],true)
      if(token!==epoch)return
      const capture=tape?.cursor?tape:compareHistory?.cursor?compareHistory:null
      const policy=cr('preview.resume',same,compatible,!!capture,eq(result.first,current?.result.first),capture?.cursor||0)
      let replayed
      if(policy==='replay'){
        replayed=prefixOf(capture)
        result=await invoke(candidate,capture.origin,replayed)
      }else if(policy==='keep'&&!eq(result.first,current.result.state)){
        result=await invoke(candidate,current.result.state)
      }
      if(token!==epoch)return
      if(S.pending||ctx.revision!==S.context?.revision){wanted='';return}
      if(policy==='fresh'||policy==='reset')resetCapture()
      else if(pick&&!plan.layout.some(i=>i.key===pick))pick=null
      const old=current
      // The renderer is keyed by type and field, so a valid source edit can
      // retain DOM focus, animation phase and kinetic state across compiles.
      if(compatible&&eq(plan.layout,old.plan.layout)){
        old.engine.dispose()
        old.engine=candidate.engine;old.ctx=ctx;old.plan=plan
        current=old
      }else{
        dispose(old);current=candidate;tray.append(current.shell)
      }
      candidate=null
      draw(current,result)
      current.version=++revision
      rememberStep(result.previous,replayed?.at(-1))
      ready=true;tray.inert=false;host.dataset.status='ready'
      if(policy==='reset')warn('The initial state or input types changed. Preview reset.')
      current.note=policy==='replay'?'Replayed '+replayed.length:policy==='keep'?'State kept':''
      refresh()
      measure('preview',elapsed())
      performance.clearMarks('impulse.preview')
      performance.mark('impulse.preview')
    }catch(e){
      if(token===epoch){wanted='';lock(errorText(e),plan.entry)}
    }finally{dispose(candidate)}
  }
  // An action commits as a pair or not at all. A bad edit on the right must
  // never advance the reference on the left. The queue preserves fast input.
  async function exchange(origin,steps,otherOrigin,token){
    const [a,b]=await Promise.all([invoke(current,origin,steps),base?invoke(base,otherOrigin,steps):null])
    if(closed||!ready||token!==epoch)return false
    warn('')
    if(b)draw(base,b)
    draw(current,a)
    current.note=''
    rememberStep(a.previous,steps.at(-1))
    return true
  }
  function gesture(key,value){
    if(inspecting||!enabled())return
    const elapsed=stamp()
    schedule(async token=>{
      const action=current.plan.screen.actions.find(a=>a.key===key)
      if(!action){
        draw(current,current.result)
        warn('Export '+(key?'on'+titleCase(key):'update')+' to handle this input.',current.plan.entry)
        return
      }
      const step={key,value}
      if(recording()&&tape.cursor>=64){
        draw(current,current.result)
        return warn('Recording holds 64 actions. Save a test or clear the recording.')
      }
      try{
        if(!await exchange(current.result.state,[step],base?.result.state,token))return
      }catch(e){
        if(enabled()&&token===epoch){draw(current,current.result);if(base)draw(base,base.result)}
        throw e
      }
      if(recording()){
        tape.steps.splice(tape.cursor++,Infinity,step)
      }else if(tape)tape.cursor=0
      if(base){
        const h=compareHistory
        h.steps.splice(h.cursor++,Infinity,step)
        if(h.cursor>64){
          h.steps.length=0;h.cursor=0
          h.origin=current.result.state;h.other=base.result.state
          warn('Compare kept the new states as its starting point after 64 actions.')
        }
      }
      refresh()
      measure('gesture',elapsed())
      performance.clearMarks('impulse.gesture')
      performance.mark('impulse.gesture')
    })
  }
  async function scrub(cursor,token){
    const steps=tape.steps.slice(0,cursor)
    if(!await exchange(tape.origin,steps,tape.other,token))return
    tape.cursor=cursor
    if(base)compareHistory={origin:tape.origin,other:tape.other,steps:steps.slice(),cursor}
    current.note=cursor?'Replayed '+cursor:'At start'
    refresh()
  }
  async function reset(token){
    if(!await exchange(undefined,[],undefined,token))return
    tape=null
    if(base)compareHistory={steps:[],cursor:0}
    refresh()
  }
  async function toggle(mode){
    const token=epoch
    if(mode==='Record'){
      if(recording())tape.recording=false
      else{
        if(tape?.steps.length&&tape.cursor<tape.steps.length)return warn('Replay the full sequence or clear it before recording more.')
        inspecting=false;pick=null
        tape??={steps:[],cursor:0,origin:originOf(current.result),other:base?originOf(base.result):undefined}
        tape.recording=true
      }
    }else if(mode==='Inspect'){
      inspecting=!inspecting
      if(inspecting&&tape)tape.recording=false
      if(!inspecting)pick=null
    }else if(mode==='Compare'){
      if(base){
        dispose(base);base=null;compareHistory=null
        if(tape)delete tape.other
      }else{
        const ref=disposable(current.ctx,current.plan)
        try{
          const result=await invoke(ref,current.result.state,[],true)
          if(!enabled()||token!==epoch)return
          ref.version=current.version
          tray.prepend(ref.shell);draw(ref,result);base=ref
          if(tape)tape.other=tape.origin
          const at=originOf(result)
          compareHistory=tape?.cursor?{origin:tape.origin,other:tape.origin,steps:prefixOf(tape),cursor:tape.cursor}
            :{steps:[],cursor:0,origin:at,other:at}
        }finally{if(base!==ref)dispose(ref)}
      }
    }
    warn('');refresh()
  }

  function refresh(){
    const running=ready&&!!current
    const states={Record:recording(),Inspect:inspecting,Compare:!!base}
    for(const [name,b] of buttons){
      b.setAttribute('aria-pressed',String(states[name]))
      b.disabled=!running||name==='Record'&&!current.plan.screen.actions.length
    }
    tools.lastChild.disabled=!running
    host.classList.toggle('comparing',!!base)
    if(!current)return
    for(const view of [current,base].filter(Boolean)){
      view.caption.hidden=!base
      if(base)view.caption.replaceChildren(span('',view===base?'Baseline':'Current'),small('v'+view.version))
      for(const slot of view.slots){
        if(!inspecting||view===base){
          if(slot.cover){slot.cover.remove();slot.cover=null}
          for(const c of slot.slot.children)c.inert=false
          continue
        }
        if(!slot.cover){
          for(const c of slot.slot.children)c.inert=true
          const item=slot.item
          const choose=button('',()=>schedule(async()=>{
            pick=item.key
            refresh()
            const source=componentSource(current.plan,item,current.ctx.sources[current.plan.entry.path])
            await navigate(source.location)
            if(details.isConnected)details.scrollIntoView({block:'nearest'})
          }),'pPick')
          choose.append(span('',item.key||item.kind))
          choose.setAttribute('aria-label','Inspect '+(item.key||item.kind))
          slot.slot.append(choose)
          slot.cover=choose
        }
        slot.cover.setAttribute('aria-pressed',String(pick===slot.item.key))
      }
    }
    const label=running?(inspecting?'Pick a control':current.note||'Live'):'Paused'
    const make=button(current.plan.stateType?'Make test':'Test view',()=>schedule(captureTest),'pvLink','test')
    make.disabled=!enabled()||!testable()
    make.title=make.disabled?'Interact with the preview first':'Review a test of the current state and visible fields'
    const row=box('row',span('pvStatus',el('i'),label),grow(),make)
    info.replaceChildren(row)
    showState(row)
    if(base)compare()
    renderTimeline()
    properties()
  }
  function showState(row){
    const type=current.plan.stateType
    const {state:now,previous}=current.result
    state.replaceChildren()
    state.hidden=!type||!(stateOpen??(!base&&!inspecting))
    if(!type)return
    const toggle=button(shortName(type),()=>{
      stateOpen=state.hidden
      state.hidden=!stateOpen
      toggle.setAttribute('aria-expanded',String(!state.hidden))
      if(!state.hidden)state.scrollIntoView({block:'nearest'})
    },'pvType','code')
    toggle.setAttribute('aria-label','Show state for '+shortName(type))
    toggle.setAttribute('aria-expanded',String(!state.hidden))
    toggle.title='State after the last input. Changed values show the previous value too.'
    row.insertBefore(toggle,row.querySelector('.grow'))
    const record=now&&typeof now==='object'&&!Array.isArray(now)
    const fields=record?Object.entries(now):[['value',now]]
    for(const [key,value] of fields){
      const prior=record?previous?.[key]:previous
      const changed=prior!==undefined&&!eq(prior,value)
      const cell=box('pvCell',small(key),grow(),changed&&span('pvOld',summary(prior)+' → '),code(summary(value)))
      cell.title=key+' = '+(changed?valueText(prior)+' → ':'')+valueText(value)
      cell.classList.toggle('changed',changed)
      state.append(cell)
    }
  }
  function compare(){
    const fields=[]
    const flatten=(record,key,entries)=>{
      if(record&&typeof record==='object'&&!Array.isArray(record)){
        for(const [k,v] of Object.entries(record))flatten(v,key?key+'.'+k:k,entries)
      }else entries.set(key,valueText(record))
    }
    const left=new Map(),right=new Map()
    flatten(base.result.model,'',left);flatten(current.result.model,'',right)
    for(const field of new Set([...left.keys(),...right.keys()])){
      fields.push({field,before:left.get(field)??'—',after:right.get(field)??'—'})
    }
    const changed=cr('preview.differences',fields)
    const group=box('pvDiff')
    if(changed.length){
      group.append(small(changed.length+' changed '+(changed.length===1?'property':'properties')))
      for(const {field,before,after} of changed){
        const row=button('',()=>{
          const item=current.plan.layout.find(i=>!i.key||field.startsWith(i.key+'.'))
          if(item&&enabled())return navigate(componentSource(current.plan,item,current.ctx.sources[current.plan.entry.path])
            .fields.get(field.split('.').at(-1))||current.plan.entry)
        },'pvDifference')
        row.append(code(field),el('del','',before),span('','→'),el('ins','',after))
        row.title=field+' · '+before+' → '+after
        group.append(row)
      }
    }else group.append(small('Same output. Edit the source or try either preview.'))
    info.append(group)
  }
  function renderTimeline(){
    const capture=activeTape()
    timeline.replaceChildren()
    timeline.hidden=!tape&&!last
    if(tape){
      const to=n=>schedule(token=>scrub(n,token))
      const n=tape.cursor,len=tape.steps.length
      const prev=ib('Previous action','left',()=>to(n-1))
      const next=ib('Next action','right',()=>to(n+1))
      const replay=button('Replay',()=>to(len),'pvLink','play')
      prev.disabled=!ready||n===0;next.disabled=!ready||n===len;replay.disabled=!ready||!len
      const summary=span('pvCount',recording()?'Recording':'Recorded',' · '+n+'/'+len)
      const clear=ib('Clear recording','trash',()=>schedule(()=>{tape=null;last=null;refresh()}))
      timeline.append(box('row pvStep',summary,grow(),prev,next,replay,clear))
      if(!len)timeline.append(small('Try a control to record its input.'))
      else{
        const track=box('pvTrack')
        const add=(i,text)=>{
          const b=button(text,()=>to(i),'pvStepItem')
          b.setAttribute('aria-current',String(i===n))
          b.disabled=!ready
          b.title=text
          track.append(b)
        }
        add(0,'Start')
        tape.steps.forEach((s,i)=>add(i+1,(s.key||'update')+' '+summaryValue(s.value)))
        timeline.append(track)
        const item=track.children[n]
        track.scrollLeft=Math.max(0,item.offsetLeft-track.clientWidth+item.offsetWidth)
      }
    }
    if(capture?.cursor){
      const {key,value}=capture.steps[capture.cursor-1]
      const fn=current.plan.screen.actions.find(a=>a.key===key)
      if(!fn)return
      const step=button(shortName(fn.name)+'(…, '+summaryValue(value)+')',()=>navigate(symbolNamed(fn.name)),'pvAction','code')
      const trace=button('Trace input',async()=>{
        if(!enabled())return
        const entry=symbolNamed(fn.name),previous=current.result.previous
        if(!entry||previous===undefined)return
        await navigate(entry)
        return chooseLiveRun({name:fn.name,args:[previous,value]})
      },'pvLink','pulse')
      step.disabled=!ready
      trace.disabled=!ready||current.result.previous===undefined
      timeline.append(box('row',step,grow(),trace))
    }
    timeline.inert=!ready
  }
  function summaryValue(value){
    const s=JSON.stringify(value)
    return s.length>22?s.slice(0,21)+'…':s
  }
  function properties(){
    details.replaceChildren()
    const item=inspecting&&current.plan.layout.find(x=>x.key===pick)
    details.hidden=!item
    if(!item)return
    details.inert=!ready
    const entry=current.plan.entry,source=current.ctx.sources[entry.path]
    const {location,fields}=componentSource(current.plan,item,source)
    const model=slotModel(item,current.result),version=current.version
    details.append(box('row',el('strong','',item.kind),small(item.key),grow(),
      button('Go to source',()=>navigate(location),'pvLink','code')))
    for(const [name,value] of Object.entries(model)){
      const place=fields.get(name)
      const goto=button(name,()=>navigate(place||location),'pvProp')
      goto.title=place?'Go to '+name:'Locate view'
      if(!place||Array.isArray(value)||!['boolean','string','number'].includes(typeof value)){
        const cell=code(summary(value))
        cell.title=valueText(value)
        details.append(box('pvField',goto,cell))
        continue
      }
      const bool=typeof value==='boolean',color=name==='color',num=typeof value==='number'
      const input=bool?dropdown('Edit '+name,['true','false'],String(value),()=>{}):
        field('Edit '+name,String(value),'',num?'number':'text')
      if(num)input.step='any'
      const apply=button(place.literal?'Edit':'Override',()=>schedule(async()=>{
        if(!enabled()||version!==current.version||source!==S.space.docs.get(entry.path)?.source)
          throw Error('The source changed. Inspect this control again.')
        const next=bool?input.value==='true':num?input.valueAsNumber:input.value
        if(num&&!Number.isFinite(next))throw Error('Enter a finite number.')
        const raw=JSON.stringify(next)
        if(raw.length>4096)throw Error('Choose a shorter value or edit the source directly.')
        renderKit.validate(item.kind,{...model,[name]:next})
        const after=source.slice(0,place.start)+(place.short?name+': ':'')+raw+source.slice(place.end)
        return previewFiles((place.literal?'Edit ':'Replace expression for ')+item.kind+'.'+name,{[entry.path]:after})
      }),'pvLink')
      apply.title=place.literal?'Review this edit':'Review replacing '+place.raw+' with a constant'
      input.onkeydown=e=>{
        if(e.key==='Enter'){e.stopPropagation();e.preventDefault();apply.click()}
      }
      const wrapper=box('pvInput',input)
      if(color){
        const picker=field('Choose color',renderKit.colorFor(value),'','color')
        picker.oninput=()=>{input.value=picker.value}
        input.oninput=()=>{picker.value=renderKit.colorFor(input.value)}
        wrapper.prepend(picker)
      }
      const line=box('pvField',goto,wrapper,apply)
      if(!place.literal){
        const expr=button(place.raw,()=>navigate(place),'pvExpression')
        expr.title='Computed property · '+place.raw
        line.append(expr)
      }
      details.append(line)
    }
    const fn=current.plan.screen.actions.find(a=>a.key===item.key)
    if(fn)details.append(button('Go to '+shortName(fn.name),()=>navigate(symbolNamed(fn.name)),'pvLink','function'))
  }
  async function captureTest(){
    const {plan,result,ctx}=current
    const {entry,screen,stateType}=plan
    const captured=tape?.cursor?tape:last
    const inputs=(captured?prefixOf(captured):[]).map(step=>{
      const action=screen.actions.find(h=>h.key===step.key)
      return {name:shortName(action.name),value:dataLiteral(action.type,step.value)}
    })
    const initial=!stateType?'':captured?.origin===undefined?'initial()':dataLiteral(stateType,captured.origin)
    const checks=[]
    for(const item of plan.layout){
      for(const [name,value] of Object.entries(slotModel(item,result)))
        checks.push('screen.'+(item.key?item.key+'.':'')+name+' == '+JSON.stringify(value))
    }
    const state=stateType?dataLiteral(stateType,result.state):''
    if(JSON.stringify([initial,inputs,state,checks]).length>60000)throw Error('Choose a shorter recording to capture the whole screen.')
    const body=cr('preview.snapshot',initial,inputs,state,checks)
    const title='Live UI · '+fileName(entry.path).replace(/\.cradle$/,'')+
      (inputs.length?' · '+inputs.length+' action'+(inputs.length===1?'':'s'):' · view')
    let n=1,name=title
    while(S.tests.some(t=>t.name===name))name=title+' ('+(++n)+')'
    const snippet='test '+JSON.stringify(name)+' {\n'+body+'\n}\n'
    const text=ctx.sources[entry.path]
    if(!enabled()||S.space.docs.get(entry.path)?.source!==text)throw Error('The source changed. Try once the new view is ready.')
    return previewFiles('Add interaction test',{[entry.path]:text.trimEnd()+'\n\n'+snippet})
  }
  mount()
  return {sync,destroy(){
    closed=true;++epoch
    dispose(current);dispose(base)
    current=base=last=tape=compareHistory=null
    host.replaceChildren()
  }}
}
