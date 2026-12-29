/**
 * Trace Impulse. The compiler supplies immutable observations and isolated
 * replay experiments. Debugger.cradle orders those observations, evaluates
 * typed predicates and chooses every stepping target. This adapter connects
 * browser controls and compiler locations to that protocol.
 */
function createDebugger({host,ask,cr,navigate=()=>{},breakpoints=()=>[],toggleBreakpoint,onLocation=()=>{}}) {
  const call=(name,...args)=>cr('debug.'+name,...args)
  const el=(tag,cls,...children)=>{
    const node=document.createElement(tag)
    if(cls)node.className=cls
    node.append(...children.filter(c=>c!=null && c!==false))
    return node
  }
  const box=(cls,...children)=>el('div',cls,...children)
  const text=(cls,value)=>el('span',cls,value)
  const note=value=>el('p','pd-note',value)
  const hint=(node,value)=>{
    node.title=value
    node.setAttribute('aria-label',value)
    return node
  }
  const button=(title,action,content=title,cls='')=>{
    const node=hint(el('button',cls,content),title)
    node.type='button'
    node.onclick=action
    return node
  }
  const field=(name,value='',placeholder='')=>{
    const node=hint(el('input','pd-input'),name)
    node.type='text'
    node.autocomplete='off'
    node.spellcheck=false
    node.placeholder=placeholder
    node.value=value
    return node
  }
  const shapes={
    start:'M6 3.5 20 12 6 20.5Z',stop:'M5 5H19V19H5Z',
    previous:'M4 4v16M20 5 9 12l11 7Z',continue:'M20 4v16M4 5l11 7-11 7Z',
    back:'M9 5 3 11l6 6M3 11h11a5 5 0 0 1 5 5v3',
    into:'M12 3v12m-5-5 5 5 5-5M8 20h8',
    over:'M3 14a9 9 0 0 1 17-4m-6 2 7 1 1-7M10 20h4',
    out:'M12 16V4m-5 5 5-5 5 5M8 20h8',
    reset:'M4 4v6h6M4 10a8.5 8.5 0 1 1 .2 5',
    close:'M6 6l12 12M18 6 6 18',plus:'M5 12h14M12 5v14'
  }
  const icon=(title,key,action,cls='')=>{
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg')
    const path=document.createElementNS(svg.namespaceURI,'path')
    svg.setAttribute('viewBox','0 0 24 24')
    svg.setAttribute('aria-hidden','true')
    path.setAttribute('d',shapes[key])
    svg.append(path)
    return button(title,action,svg,'pd-icon '+cls)
  }
  const compact=(x,limit=90)=>{
    const raw=typeof x==='string' ? x : JSON.stringify(x) ?? '—'
    const line=raw.replace(/\s+/g,' ')
    return line.length>limit ? line.slice(0,limit-1)+'…' : line
  }
  const display=value=>value===undefined?'—':JSON.stringify(value)
  const nameOf=path=>path?.split('/').at(-1)||''
  const sourceLabel=location=>nameOf(location.path)+':'+location.line
  const listKey=site=>site.path+'\0'+site.line
  const params=symbol=>(symbol?.params || symbol?.inputs || []).map((item,i)=>
    Array.isArray(item)?{name:item[0],type:item[1]}:
      {name:item.name||'arg'+i,type:item.type||item.ty||'number'})
  const defaultValue=type=>type.endsWith('[]')?[]:type==='bool'?false:type==='text'?'':/^(f64|number|f32|i32|i64)$/.test(type)?0:{}
  const initialArgs=def=>def?.args ?? params(def).map(input=>defaultValue(input.type))
  const defaultSymbol=()=>symbols.find(def=>def.name==='motion.main') ||
    symbols.find(def=>/(^|\.)main$/.test(def.name)) || symbols[0]

  let symbols=[],files={},revision,byName=new Map(),indexes=new Map()
  let trace=null,points=[],depths=[],cursor=0,stops=[],stopSites=new Map(),markers=[]
  let target='',args=[],left='Timeline',right='Watch',busy=false,disposed=false,generation=0
  let experiment=null,rowPath=null,rowRequest=0,edit=null,costs=[]
  const watches=[]
  const savedInputs=new Map()
  let inputDraft=[],watchDraft=''
  const panel=box('pd')
  const top=box('pd-top')
  const alert=box('pd-message')
  const body=box('pd-body')
  const timeline=box('pd-left'),inspector=box('pd-center'),tools=box('pd-right')
  const select=hint(el('select','pd-select'),'Debug target')
  const range=hint(el('input','pd-scrub'),'Trace position')
  const count=text('pd-count','')
  const result=button('Jump to final result',()=>step('last'),'','pd-result')
  const run=icon('Start trace','start',runInputs,'pd-accent')
  const end=icon('Stop trace','stop',stop,'pd-red')
  const reset=icon('Clear override','reset',()=>replay(null),'pd-gold')
  const actions=new Map([
    ['previous','Previous breakpoint'],['back','Step back'],['into','Step into'],
    ['over','Step over'],['out','Step out'],['continue','Continue to breakpoint']
  ].map(([mode,title])=>[mode,icon(title,mode,()=>step(mode),mode==='continue'?'pd-accent':'')]))
  range.type='range'
  range.min='0'
  range.step='1'
  range.oninput=()=>go(Number(range.value))
  range.onchange=()=>showSource()
  alert.hidden=true
  alert.setAttribute('role','status')
  panel.setAttribute('aria-label','Trace Impulse debugger')
  top.append(select,run,end,reset,box('pd-divider'),...actions.values(),range,count,result)
  body.append(timeline,inspector,tools)
  panel.append(top,alert,body)
  host.replaceChildren(panel)

  function message(msg='',error=false) {
    alert.hidden=!msg
    alert.classList.toggle('pd-error',error)
    alert.replaceChildren(text('',msg),icon('Dismiss message','close',()=>message()))
  }
  let pausedAt=null
  function pauseAt(site=null){
    if(pausedAt===site)return
    pausedAt=site
    onLocation(site?.path?{...site}:null)
  }
  async function showSource(site=stopSites.get(cursor)||points[cursor]?.site) {
    if(!site?.path)return
    const ticket=generation
    try{await navigate(site)}
    catch(error){if(!disposed&&ticket===generation)message(error.message||String(error),true)}
  }

  // Compiler spans are bytes. Editor offsets are UTF-16. Cache exact UTF-8
  // boundaries once per document so repeated row calculations are cheap.
  function location(def,span,entry=false){
    const path=def?.path||''
    const source=files[path]
    const origin={path,line:def?.line||1,symbol:def?.name}
    if(!span || typeof source!=='string')return origin
    let doc=indexes.get(path)
    if(!doc) {
      const lines=[0],encoded=/[^\x00-\x7f]/.test(source)
      const offsets=encoded ? new Uint32Array(new TextEncoder().encode(source).length+1) : null
      let byte=0
      for(let i=0;i<source.length;){
        const c=source.codePointAt(i)
        if(offsets)offsets[byte]=i
        byte+=c<128?1:c<2048?2:c<65536?3:4
        i+=c>65535?2:1
        if(c===10)lines.push(i)
      }
      if(offsets)offsets[byte]=source.length
      indexes.set(path,doc={lines,offsets})
    }
    const {lines,offsets}=doc
    let start=offsets?offsets[span.start]:span.start
    let end=offsets?offsets[span.end]:span.end
    if(!Number.isInteger(start)||!Number.isInteger(end)||start>end||end>source.length)return origin
    if(entry&&!def.nameSpan){
      const name=def.name.split('.').at(-1)
      const words=source.slice(start,end).split('\n',1)[0].matchAll(/[A-Za-z_]\w*/g)
      const offset=[...words].find(match=>match[0]===name)?.index
      if(offset!=null){start+=offset;end=start+name.length}
    }
    let lo=0,hi=lines.length
    while(lo<hi){
      const mid=(lo+hi)>>1
      if(lines[mid]<=start)lo=mid+1
      else hi=mid
    }
    return {...origin,line:lo,start,end}
  }

  // Split a call on its own line from entry into the called function. The
  // caller still sees its own inputs, stack and already-computed locals.
  function scalarPoints(events,snapshots){
    const frames=new Map(events.map(event=>[event.index,event]))
    const children=new Map(),stack=[]
    const order=call('timeline',events.map(({index,entry,depth})=>({index,entry,depth})))
    const points=order.map((node,i)=>{
      const event=frames.get(node.frame),def=byName.get(event.symbol)
      const onEntry=node.phase==='enter'
      const site=location(def,onEntry?def?.nameSpan||def?.span:def?.resultSpan||def?.span,onEntry)
      const parent=stack[node.depth-1]
      if(onEntry)stack[node.depth]=i
      const entry=stack[node.depth]??i
      const point={...node,i,parent,entry,site,event,def,label:event.symbol,variables:new Map(),extra:[]}
      if(onEntry&&parent!==undefined){
        const list=children.get(parent)||[]
        list.push(point)
        children.set(parent,list)
      }
      stack.length=node.depth+(onEntry?1:0)
      return point
    })
    const before=new Map(),callers=new Set(),writes=new Map()
    const insert=(i,point)=>{
      if(!before.has(i))before.set(i,[])
      before.get(i).push(point)
    }
    for(const write of snapshots?.bindings||[]){
      if(!writes.has(write.entry))writes.set(write.entry,[])
      writes.get(write.entry).push(write)
    }
    for(const p of points){
      if(p.phase!=='return')continue
      const entry=points[p.entry]
      if(!entry)continue
      entry.returnIndex=p.i
      const calls=children.get(entry.i)||[]
      const blocks=p.def?.blocks||[]
      const locals=writes.get(p.event.entry)||[]
      const names=new Map((p.def?.bindings||[]).map(([name,index])=>[index,name]))
      const callLines=new Map()
      let k=0
      // "before" is an entry ordinal, not a return ordinal. Walking the
      // observed children in order places assignments after any nested calls
      // in their expression, including repeated calls to the same function.
      const applyWrites=(index,next=Infinity)=>{
        while(k<locals.length&&locals[k].before<=next){
          const write=locals[k++]
          const name=names.get(write.slot)
          const block=blocks[write.block]
          if(!name||!block)continue
          const site=location(p.def,block.span)
          // A call reads the old state. A condition on the assigned name
          // belongs to the write that follows it, once per iteration.
          const pending=callLines.get(site.line)
          if(pending){
            for(const call of pending)call.destination=name
            callLines.delete(site.line)
          }
          p.variables.set(name,write.value)
          insert(index,{...entry,phase:'bind',site,label:name,assignment:name,write,
            afterCall:!!pending,variables:new Map(p.variables)})
        }
      }
      const sites=snapshots?[]:blocks.map((block,i)=>({block,i}))
        .filter(({block})=>block.kind==='call'||block.kind==='wire')
      // Fall back for compiler versions without debug metadata. Without a
      // loop, scalar instructions run once in checked block order.
      const exact=!p.def?.repeat&&calls.length===sites.length&&
        calls.every((child,i)=>child.label===sites[i].block.label)
      for(const [ordinal,child] of calls.entries()){
        applyWrites(child.i,child.event.entry)
        const index=snapshots?.sites[child.event.entry-1]
        const matches=snapshots?(index==null?[]:[{block:blocks[index],i:index}]):
          exact?[sites[ordinal]]:sites.filter(({block})=>block.label===child.label)
        if(matches.length!==1)continue
        const {block,i}=matches[0]
        if(!block)continue
        const callsite=location(p.def,block.span)
        if(block.kind==='call'&&callsite.path&&callsite.line!==entry.site.line&&callsite.line!==p.site.line){
          const pending=callLines.get(callsite.line)||[]
          const point={...entry,phase:'call',site:callsite,label:child.label,variables:new Map(p.variables)}
          insert(child.i,point)
          callers.add(child.i)
          pending.push(point)
          callLines.set(callsite.line,pending)
        }
        if(snapshots)continue
        if(!exact&&calls.filter(other=>other.label===child.label).length!==1)continue
        for(const [label,index] of p.def.bindings||[]){
          if(i===index)p.variables.set(label,child.event.value)
        }
      }
      applyWrites(p.i)
      // A bounded trace may omit a later state update. Never present an
      // earlier loop iteration as the final value of that slot.
      if(snapshots?.omitted)for(const [slot] of p.def?.repeat?.updates||[])
        p.variables.delete(names.get(slot))
    }
    if(!before.size)return points
    const expanded=[],mapped=[]
    for(const p of points){
      if(before.has(p.i))expanded.push(...before.get(p.i))
      mapped[p.i]=expanded.length
      expanded.push(p)
    }
    return expanded.map((p,i)=>{
      const caller=callers.has(p.entry)?mapped[p.entry]-1:mapped[p.parent]
      return {...p,i,parent:caller,entry:mapped[p.entry],returnIndex:mapped[p.returnIndex]}
    })
  }

  function expressionPoints(steps) {
    const points=steps.map((event,i)=>{
      const def=byName.get(event.symbol)
      const site=location(def,event.span)
      const source=files[site.path]?.slice(site.start,site.end)
      const op=typeof event.op==='string'?event.op:Object.keys(event.op||{})[0]
      const label=source?compact(source,100):op||event.symbol
      return {event,def,site,label,i,phase:'expression',depth:event.depth,op,variables:new Map(),extra:[]}
    })
    const ancestors=[]
    for(let i=points.length-1;i>=0;i--){
      const p=points[i]
      while(ancestors.length&&points[ancestors.at(-1)].depth>=p.depth)ancestors.pop()
      p.parent=ancestors.at(-1)
      ancestors.push(i)
    }
    return points
  }

  function valueOf(p){
    if(!p||p.phase==='enter'||p.phase==='call')return undefined
    if(p.phase==='bind')return p.write.value
    if(p.phase==='return')return p.event.value
    if(!trace.omitted&&p.i===points.length-1)return trace.value
    if(['number','bool','text'].includes(p.event.type)){
      try{return JSON.parse(p.event.value)}catch{}
    }
    return p.event.value
  }
  function scope(p){
    const local=Object.create(null)
    const values=p.phase==='expression'?p.event.symbol===target?args:[]:p.event.args
    if(values){
      local.args=values
      params(p.def).forEach((param,i)=>{if(i<values.length)local[param.name]=values[i]})
    }
    for(const [key,value] of p.variables)local[key]=value
    local.depth=p.depth
    local.step=p.i+1
    local.symbol=p.event.symbol
    local.result=valueOf(p)
    if(!Object.hasOwn(local,'value'))local.value=local.result
    if(p.phase==='return')local.computed=p.event.computed
    return local
  }
  // Watches never evaluate source. The only accepted grammar is an own-
  // property path, or a path compared with a literal or another path.
  const path=/^(?:\$root\.|\$parent\.)?[A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[\d+\])*$/
  const grammar='Use a name or comparison, such as speed > 1, result == 0 or args[0].score >= 4.'
  function parseWatch(raw){
    const source=raw.trim()
    const match=source.match(/^([\w$.[\]]+)\s*(==|!=|>=|<=|>|<)\s*(.+)$/)
    const lhs=match?match[1]:source
    if(!path.test(lhs))throw Error(grammar)
    if(!match)return {lhs}
    const [, ,relation,rhs]=match
    try {
      const literal=JSON.parse(rhs)
      if(['string','boolean'].includes(typeof literal)||Number.isFinite(literal))return {lhs,relation,literal}
    } catch {}
    if(path.test(rhs))return {lhs,relation,rhs}
    throw Error('Compare with a number, boolean, quoted text or a second path.')
  }
  function readPath(p,source){
    if(!p)return undefined
    if(source.startsWith('$parent.'))return readPath(points[p.parent],source.slice(8))
    let value
    if(source.startsWith('$root.')){
      value=Object.create(null)
      value.args=args
      params(byName.get(target)).forEach(({name},i)=>value[name]=args[i])
      source=source.slice(6)
    }else value=scope(p)
    for(const key of source.match(/[A-Za-z_]\w*|\d+/g)){
      if(value===null || value===undefined || !Object.hasOwn(value,key))return undefined
      value=value[key]
    }
    return value
  }
  const atom=value=>({
    kind:Number.isFinite(value)?'number':typeof value==='boolean'?'bool':typeof value==='string'?'text':'missing',
    numeric:Number.isFinite(value)?value:0,
    literal:typeof value==='boolean'||typeof value==='string'?String(value):''
  })
  const predicate=(query,p)=>({
    left:atom(readPath(p,query.lhs)),relation:query.relation||'==',
    right:atom(query.rhs?readPath(p,query.rhs):query.relation?query.literal:true)
  })
  function watchValue(query,p){
    if(!p)return undefined
    if(!query.relation)return readPath(p,query.lhs)
    const test=predicate(query,p)
    if([test.left,test.right].some(term=>term.kind==='missing'))return undefined
    return call('matches',[test])[0]
  }

  function resolveStops(){
    const locations=new Map()
    for(const p of points){
      const candidates=[{site:p.site,context:p},...p.extra]
      if(p.phase==='return'&&points[p.entry]?.site.line!==p.site.line){
        candidates.push({site:points[p.entry].site,context:p,onlyOutput:true})
      }
      for(const candidate of candidates){
        const key=listKey(candidate.site)
        if(!locations.has(key))locations.set(key,[])
        locations.get(key).push({...candidate,i:p.i})
      }
    }
    stopSites.clear()
    markers=(breakpoints()||[]).map(bp=>{
      const marker={...bp,condition:(bp.condition||'').trim(),enabled:bp.enabled!==false,hits:[],error:''}
      const candidates=locations.get(listKey(bp))||[]
      let query=null
      try{if(marker.condition)query=parseWatch(marker.condition)}
      catch(error){marker.error=error.message;return marker}
      const terms=query?[query.lhs,query.rhs].map(term=>term?.split(/[.[]/,1)[0]):[]
      const relevant=candidates.filter(({context:p,onlyOutput})=>{
        const useReturn=terms.includes('result')||terms.includes('computed')||
          (terms.includes('value')&&!params(p.def).some(field=>field.name==='value'))
        if(onlyOutput)return useReturn
        const header=p.site.line===points[p.entry]?.site.line
        if(p.phase==='bind'&&header&&!terms.includes(p.assignment))return false
        if(p.phase==='bind'&&p.afterCall&&!terms.includes(p.assignment)&&!useReturn)return false
        if(p.phase==='call'&&(useReturn||(p.destination&&terms.includes(p.destination))))return false
        if(p.phase==='return'&&header&&!useReturn)return false
        return p.phase!=='enter'||!useReturn
      })
      const passes=query?call('matches',relevant.map(({context})=>predicate(query,context))):null
      for(const [k,{i,site}] of relevant.entries()){
        if(!passes||passes[k]){
          marker.hits.push(i)
          if(marker.enabled)stopSites.set(i,site)
        }
      }
      if(trace&&!candidates.length)marker.error='No recorded event at this line.'
      return marker
    })
    stops=[...stopSites.keys()].sort((a,b)=>a-b)
  }
  function updateMarker(site,condition,enabled=true){
    if(!toggleBreakpoint)return
    const bp=markers.find(bp=>listKey(site)===listKey(bp))
    if(condition===undefined)condition=bp?null:''
    toggleBreakpoint(site.path,site.line,condition,enabled)
    refresh()
  }

  function clear(){
    pauseAt()
    trace=null;points=[];depths=[];cursor=0;stops=[];costs=[]
    rowPath=null;experiment=null;edit=null
    rowRequest++;generation++;busy=false
    message()
  }
  function setTarget(name,inputs){
    const def=byName.get(name)
    target=name
    select.value=name
    args=structuredClone(inputs??savedInputs.get(name)??initialArgs(def))
    inputDraft=params(def).map(({type},i)=>type==='text'?args[i]:display(args[i]))
  }
  function sync({symbols:defs=[],revision:next,files:source={}}){
    if(disposed)return
    const stale=revision!==next
    symbols=defs.filter(s=>s.name&&!['class','record','interface'].includes(s.kind))
    byName=new Map(symbols.map(s=>[s.name,s]))
    files=source
    if(stale){
      indexes.clear()
      clear()
    }
    revision=next
    const selected=byName.get(target)||defaultSymbol()
    if(!byName.has(target))clear()
    select.replaceChildren(...symbols.map(def=>{
      const item=el('option','',def.name)
      item.value=def.name
      return item
    }))
    if(selected){
      if(target!==selected.name||stale){
        const saved=savedInputs.get(selected.name)
        if(saved&&saved.length!==params(selected).length)savedInputs.delete(selected.name)
        setTarget(selected.name)
      }
      select.value=target
    }else target=''
    if(!trace)right='Inputs'
    refresh()
  }
  select.onchange=()=>{
    clear()
    setTarget(select.value)
    right='Inputs'
    refresh()
  }
  function stop(){
    clear()
    right='Inputs'
    left='Timeline'
    refresh()
  }
  function destroy(){
    clear()
    disposed=true
    panel.remove()
    savedInputs.clear()
    indexes.clear()
  }
  function refresh(){
    if(disposed)return
    resolveStops()
    draw()
  }
  function go(index,reveal=false){
    if(!points.length||disposed||busy)return
    cursor=Math.max(0,Math.min(points.length-1,index))
    edit=null
    draw(true)
    if(reveal)showSource()
  }
  function step(mode='into'){
    if(!points.length||busy)return
    if(['continue','previous'].includes(mode))resolveStops()
    let next=call('seek',depths,cursor,mode,stops)
    if(mode==='over'&&points[cursor]?.phase==='call'&&points[next]?.phase==='bind'&&
        listKey(points[cursor].site)===listKey(points[next].site)&&!stopSites.has(next))
      next=call('seek',depths,next,mode,stops)
    go(next,true)
  }
  function runToCursor(path,line){
    if(!points.length||busy)return false
    resolveStops()
    const key=listKey({path,line}),sites=new Map()
    for(const p of points){
      const site=[p.site,...p.extra.map(e=>e.site)].find(s=>listKey(s)===key)
      if(site)sites.set(p.i,site)
    }
    const next=call('cursorStop',cursor,[...sites.keys()],stops)
    if(next<0)return false
    if(!stopSites.has(next))stopSites.set(next,sites.get(next))
    go(next,true)
    return true
  }
  function resume(){
    if(!trace)return runInputs()
    step('continue')
  }
  async function start(symbol=target,values){
    if(disposed)return false
    const name=typeof symbol==='string'?symbol:symbol?.name
    if(!byName.has(name)){
      message('Choose a checked function before starting a trace.',true)
      return false
    }
    clear()
    setTarget(name,values)
    return replay(null)
  }
  async function replay(change){
    const symbol=byName.get(target)
    if(!symbol||disposed)return false
    const ticket=++generation
    const data=!!symbol.data
    const verb=data?'dataTrace':'trace'
    busy=true
    rowRequest++
    edit=null
    message()
    draw()
    try{
      const result=await ask({method:verb,symbol:target,args,...(!data&&{debug:true}),...change})
      if(ticket!==generation||disposed)return false
      if(result?.ok===false||result?.error)throw Error(result.error?.message||'The compiler could not record this trace.')
      if(revision&&result.revision&&result.revision!==revision)throw Error('Source changed. Check the project and start a new trace.')
      const next=data?expressionPoints(result.steps):scalarPoints(result.events,result.debug)
      trace=result
      experiment=change
      rowPath=null
      points=next
      depths=points.map(p=>p.depth)
      costs=[]
      busy=false
      savedInputs.set(target,structuredClone(args))
      resolveStops()
      const selection=change?.inject?
        points.find(p=>p.phase==='return'&&p.frame===change.inject[0]):
        change?.replaceInput?points.find(p=>p.phase==='enter'&&p.event.entry===change.replaceInput[0]):null
      cursor=selection?.i??(stops.length?call('seek',depths,-1,'continue',stops):0)
      if(result.truncated||result.omitted){
        message(data?result.omitted+' expressions omitted. Final result is complete.':
          'Showing the first '+result.events.length+' completed calls of '+result.calls+'. Final result is complete.')
      }else if(result.debug?.omitted){
        message('Showing the first '+result.debug.bindings.length+' variable updates. Final result is complete.')
      }else if(!stops.length&&markers.some(marker=>marker.enabled&&marker.error)){
        const issue=markers.find(marker=>marker.enabled&&marker.error)
        message(sourceLabel(issue)+' · '+issue.error+' Open Breaks for details.')
      }
      if(!points.length)message('Evaluation returned a result without intermediate steps.')
      if(!change){left='Timeline';right=data&&Array.isArray(result.value)?'Rows':'Watch'}
      draw()
      showSource()
      return true
    }catch(error){
      if(disposed||ticket!==generation)return false
      busy=false
      if(!trace)right='Inputs'
      message(error.message||String(error),true)
      draw()
      return false
    }
  }

  function tabs(labels,selected,change){
    const bar=box('pd-tabs')
    for(const label of labels){
      const tab=button(label,()=>change(label),label)
      tab.setAttribute('aria-pressed',String(selected===label))
      bar.append(tab)
    }
    return bar
  }
  function selectRight(name){
    right=name
    drawTools()
  }
  function draw(stepping=false){
    const current=points[cursor]
    const last=points.length-1
    const inactive=!current||busy
    select.disabled=!symbols.length||busy
    run.disabled=busy||!target
    end.disabled=!busy&&!trace
    reset.hidden=!experiment
    reset.disabled=busy
    range.disabled=inactive||last<1
    range.max=String(Math.max(0,last))
    range.value=String(cursor)
    range.setAttribute('aria-valuetext',current?
      (cursor+1)+' of '+points.length+', '+current.phase+' '+current.event.symbol:'No trace')
    count.textContent=busy?'Tracing…':current?(cursor+1)+' / '+points.length:'Ready'
    for(const [key,b] of actions)b.disabled=inactive||(['back','previous'].includes(key)?!cursor:cursor===last)
    const value=trace?.steps?trace.value:trace?.result
    result.textContent=trace?(experiment?compact(display(trace.original),15)+' → ':'')+compact(display(value),36):''
    result.title='Final result · '+compact(display(value),500)
    result.hidden=!trace
    result.disabled=inactive
    result.classList.toggle('pd-gold',!!experiment)
    drawTimeline()
    drawFrame()
    if(!stepping||right==='Watch')drawTools()
  }

  let renderedList=null
  function drawTimeline(){
    const bar=tabs(['Timeline','Stack','Work'],left,tab=>{left=tab;drawTimeline()})
    const wrap=box('pd-items')
    const current=points[cursor]
    if(!current){
      wrap.append(note(busy?'Recording compiler events…':'Start a trace to inspect a call and its return.'))
      renderedList=null
    }else if(left==='Work'){
      if(!costs.length){
        const work=trace.steps?
          trace.steps.map(event=>({name:event.symbol,operations:1})):
          trace.events.map(event=>({name:event.symbol,operations:event.ownOperations}))
        costs=call('costs',[...new Set(work.map(item=>item.name))],work)
      }
      wrap.append(note(trace.steps?'Recorded expressions by function':'Own operations · excludes callees'))
      for(const row of costs){
        const jump=button('Inspect work in '+row.name,()=>{
          left='Timeline'
          go(points.findIndex(point=>point.event.symbol===row.name),true)
        },'','pd-cost')
        jump.style.setProperty('--amount',100*row.total/Math.max(1,costs[0].total)+'%')
        jump.append(text('pd-cut',row.name),text('pd-value',row.total))
        wrap.append(jump)
      }
      renderedList=null
    }else if(left==='Stack'){
      wrap.append(note(trace.steps?'Enclosing expressions':'Active calls · innermost first'))
      for(let p=current;p;p=points[p.parent]){
        const target=p
        const name=p.phase==='call'||p.phase==='bind'?p.event.symbol:p.label
        const row=button('Inspect '+name,()=>go(target.i,true),'','pd-stack')
        row.append(text('pd-cut',name),text('pd-line',sourceLabel(p.site)))
        wrap.append(row)
      }
      renderedList=null
    }else{
      if(!renderedList||renderedList.points!==points||renderedList.hits!==stops){
        const rows=points.map(p=>{
          const row=button('Step '+(p.i+1)+' · '+p.phase+' '+p.label,()=>go(p.i,true),'','pd-event')
          const phase=text('pd-phase',p.phase==='enter'?'↳':p.phase==='return'?'↰':
            p.phase==='call'?'→':p.phase==='bind'?'=':'·')
          row.dataset.phase=p.phase
          row.style.setProperty('--depth',String(Math.min(p.depth,7)))
          if(stopSites.has(p.i))row.classList.add('pd-hit')
          row.append(text('pd-index',p.i+1),phase,text('pd-cut',p.label))
          if(p.phase==='return'||p.phase==='bind')row.append(text('pd-value',compact(display(valueOf(p)),13)))
          return row
        })
        wrap.append(...rows)
        renderedList={points,hits:stops,wrap,rows,previous:null}
        timeline.replaceChildren(bar,wrap)
      }
      const {rows,previous}=renderedList
      previous?.removeAttribute('aria-current')
      const row=rows[cursor]
      row.setAttribute('aria-current','step')
      renderedList.previous=row
      const list=renderedList.wrap
      if(row.offsetTop<list.scrollTop || row.offsetTop+row.offsetHeight>list.scrollTop+list.clientHeight)
        list.scrollTop=row.offsetTop-list.clientHeight/2+row.offsetHeight/2
      return
    }
    timeline.replaceChildren(bar,wrap)
  }

  function addWatch(source,fromInput=false){
    try{
      const raw=source.trim()
      const query=parseWatch(raw)
      if(!watches.some(w=>w.raw===raw))watches.push({raw,query})
      if(fromInput)watchDraft=''
      if(alert.classList.contains('pd-error'))message()
      selectRight('Watch')
      return true
    } catch(error){
      message(error.message,true)
      return false
    }
  }
  function runInputs(){
    try{
      const values=params(byName.get(target)).map(({type},i)=>readInput(inputDraft[i],type))
      return start(target,values)
    }catch(error){
      selectRight('Inputs')
      message(error.message,true)
      return false
    }
  }
  function readInput(raw,type) {
    if(type==='text')return raw
    if(!raw.trim())throw Error('Enter a '+type+' value.')
    if(type==='bool'){
      if(!['true','false'].includes(raw.trim()))throw Error('A bool must be true or false.')
      return raw.trim()==='true'
    }
    if(['number','f64','f32','i32','i64'].includes(type)){
      const value=Number(raw)
      if(!Number.isFinite(value))throw Error('Enter a finite number.')
      return value
    }
    try{
      const value=JSON.parse(raw)
      if(!value||typeof value!=='object'||Array.isArray(value)!==type.endsWith('[]'))throw Error()
      return value
    }catch{throw Error('Enter '+type+' as '+(type.endsWith('[]')?'a JSON array.':'a JSON object.'))}
  }
  function editValue(p,label,value,index){
    edit={i:p.i,label,value,index}
    drawFrame()
    const input=inspector.querySelector('input')
    input.focus()
    input.select()
  }
  function editor(p){
    const {label,value,index}=edit
    const input=field('Replacement for '+label,String(value))
    const run=button('Apply temporary value',()=>{
      try{
        const next=readInput(input.value,typeof value==='boolean'?'bool':'number')
        replay(index===-1?{inject:[p.event.index,next]}:{replaceInput:[p.event.entry,index,next]})
      }catch(error){message(error.message,true)}
    },'Replay','pd-cta')
    const cancel=()=>{edit=null;drawFrame()}
    input.onkeydown=e=>{
      if(e.key==='Enter')run.click()
      if(e.key==='Escape'){e.stopPropagation();cancel()}
    }
    return box('pd-inline',input,run,icon('Cancel replacement','close',cancel))
  }
  function valueRow(p,name,value,kind='',index=null){
    const displayValue=display(value)
    const item=text('pd-value',compact(displayValue,240))
    item.title=compact(displayValue,4096)
    const key=text('pd-key',name)
    key.title=name
    const row=box('pd-variable',key,item)
    if(kind)row.append(text('pd-type',kind==='f64'?'number':kind))
    const editable=index!==null&&(typeof value==='boolean'||Number.isFinite(value))
    if(editable){
      const replace=button('Override '+name,()=>editValue(p,name,value,index),'Edit','pd-mini')
      replace.disabled=busy
      row.append(replace)
    }
    if(path.test(name))row.append(icon('Watch '+name,'plus',()=>addWatch(name)))
    if(!value||typeof value!=='object')return row
    const details=el('details','pd-tree')
    const summary=el('summary','','Inspect '+name+' · '+(Array.isArray(value)?value.length+' items':Object.keys(value).length+' fields'))
    details.append(summary)
    let keys
    const more=offset=>{
      keys??=Object.keys(value)
      const end=Math.min(offset+32,keys.length)
      for(const key of keys.slice(offset,end)){
        const sub=name+(Array.isArray(value)?'['+key+']':'.'+key)
        details.append(valueRow(p,sub,value[key]))
      }
      if(end<keys.length){
        const next=button('More fields of '+name,()=>{next.remove();more(end)},'More…','pd-mini')
        details.append(next)
      }
    }
    details.ontoggle=()=>{if(details.open&&details.children.length===1)more(0)}
    return box('pd-record-value',row,details)
  }
  function markerButton(site){
    const selected=markers.find(marker=>listKey(marker)===listKey(site))
    const dot=button((selected?'Remove':'Add')+' breakpoint at '+sourceLabel(site),()=>{
      updateMarker(site)
      selectRight('Breaks')
    },selected?'●':'○','pd-dot')
    dot.setAttribute('aria-pressed',String(!!selected))
    return dot
  }
  function drawFrame(){
    const p=points[cursor]
    const site=stopSites.get(cursor)||p?.site
    pauseAt(site)
    const def=byName.get(target)
    if(!p){
      const sig=def?target+'('+params(def).map(v=>v.name+': '+v.type).join(', ')+')':'No checked function'
      const description=busy?'Waiting for the local compiler.':def?'Edit the inputs, then start a trace.':'Check a CRADLE function to begin.'
      inspector.replaceChildren(box('pd-session',text('pd-cut',sig),note(description)))
      return
    }
    const event=p.event,data=p.phase==='expression'
    const locationButton=button('Go to '+sourceLabel(site),()=>showSource(),sourceLabel(site),'pd-source')
    locationButton.disabled=!site?.path
    const phase=stopSites.has(p.i)?'Break':p.phase==='enter'?'Enter':p.phase==='call'?'Call':
      p.phase==='bind'?'Set':data?p.op:'Return'
    const header=box('pd-current',text('pd-phase',phase),text('pd-cut',event.symbol),locationButton)
    if(toggleBreakpoint&&site.path)header.append(markerButton(site))
    const pane=box('pd-items pd-values')
    const source=site.start==null?'':files[site.path]?.slice(site.start,site.end)
    if(source&&p.phase!=='enter'){
      const line=button('Reveal expression',()=>showSource(),compact(source,170),'pd-expr')
      line.title=source
      pane.append(line)
    }
    if(edit?.i===p.i)pane.append(editor(p))
    if(data){
      pane.append(valueRow(p,'result',valueOf(p),event.type))
      if(event.event)pane.append(note(compact(event.event)))
      if(event.symbol===target)params(p.def).forEach((v,i)=>{
        pane.append(valueRow(p,v.name,args[i],v.type))
      })
    }else{
      const fields=params(p.def)
      if(p.phase==='return')pane.append(valueRow(p,'result',event.value,p.def?.type,-1))
      if(experiment?.inject?.[0]===event.index&&p.phase==='return')
        pane.append(valueRow(p,'computed',event.computed,p.def?.type))
      const mutable=p.def?.repeat?.updates
      const local=(name,value)=>{
        const isState=mutable?.some(([slot])=>p.def.bindings.some(([key,i])=>i===slot&&key===name))
        pane.append(valueRow(p,name,value,isState?'state':'let'))
      }
      if(p.assignment)local(p.assignment,p.write.value)
      event.args.forEach((arg,i)=>{
        const field=fields[i]||{name:'args['+i+']',type:typeof arg}
        pane.append(valueRow(p,field.name,arg,field.type,i))
      })
      for(const [name,value] of p.variables)if(name!==p.assignment)local(name,value)
      if(!event.args.length&&p.phase==='enter')pane.append(note('No arguments. Step into the calculation or over to its result.'))
      if(p.phase==='return')pane.append(note(event.ownOperations+' own ops · '+event.sourceBytes+' source bytes'))
    }
    if(experiment)pane.append(note('Temporary replay. Reset to see the original run.'))
    inspector.replaceChildren(header,pane)
  }

  function drawTools(){
    const labels=['Watch','Breaks','Inputs']
    if(trace?.steps&&Array.isArray(trace.value))labels.push('Rows')
    if(!labels.includes(right))right='Watch'
    const pane=box('pd-items pd-tools')
    tools.replaceChildren(tabs(labels,right,selectRight),pane)
    if(right==='Watch'){
      const input=field('Watch expression',watchDraft,'speed, result, args[0]…')
      input.oninput=()=>watchDraft=input.value
      const add=()=>{if(addWatch(input.value,true))tools.querySelector('input')?.focus()}
      input.onkeydown=event=>{if(event.key==='Enter')add()}
      pane.append(box('pd-inline',input,icon('Add watch','plus',add)))
      if(!watches.length)pane.append(note('Add a path or comparison. Use $parent.mass for the caller and $root.args[0] for the first input.'))
      for(const [index,watch] of watches.entries()){
        const value=watchValue(watch.query,points[cursor])
        const result=text('pd-value',compact(display(value),75))
        result.title=value===undefined?'Unavailable at this step':compact(display(value),2048)
        const remove=icon('Remove watch '+watch.raw,'close',()=>{watches.splice(index,1);drawTools()})
        pane.append(box('pd-variable',text('pd-key',watch.raw),result,remove))
      }
    }else if(right==='Breaks'){
      if(!markers.length)pane.append(note('Set a breakpoint in the editor or use the circle by the current location.'))
      for(const marker of markers){
        const label=sourceLabel(marker)
        const enabled=hint(el('input','pd-enabled'),'Enable '+label)
        enabled.type='checkbox'
        enabled.checked=marker.enabled
        enabled.disabled=!toggleBreakpoint
        enabled.onchange=()=>updateMarker(marker,marker.condition,enabled.checked)
        const jump=button('Go to breakpoint '+label,()=>showSource(marker),label,'pd-cut')
        const visits=button('Visit next hit at '+label,()=>{
          go(marker.hits.find(i=>i>cursor)??marker.hits[0],true)
        },marker.hits.length+(marker.hits.length===1?' hit':' hits'),'pd-mini')
        visits.disabled=!marker.hits.length
        const row=box('pd-break',enabled,jump,visits)
        if(toggleBreakpoint)row.append(icon('Remove '+label,'close',()=>updateMarker(marker,null)))
        pane.append(row)
        const input=field('Condition for '+label,marker.condition,'Always · e.g. speed > 2')
        input.disabled=!toggleBreakpoint
        const save=()=>{
          try{
            const condition=input.value.trim()
            if(condition)parseWatch(condition)
            updateMarker(marker,condition,marker.enabled)
          }catch(error){message(error.message,true)}
        }
        input.onkeydown=e=>{if(e.key==='Enter')save()}
        pane.append(box('pd-inline',input,toggleBreakpoint&&button('Save condition for '+label,save,'Set','pd-mini')))
        if(marker.error)pane.append(note(marker.error))
      }
    }else if(right==='Inputs'){
      const def=byName.get(target)
      if(!def)return
      const fields=params(def)
      const form=el('form','pd-form')
      const inputs=fields.map(({name,type},i)=>{
        const structured=typeof defaultValue(type)==='object'
        const input=structured?hint(el('textarea','pd-input'),'Input '+name):field('Input '+name)
        input.spellcheck=false
        input.value=inputDraft[i]
        input.oninput=()=>inputDraft[i]=input.value
        input.disabled=busy
        const key=text('pd-key',name)
        key.title=type
        form.append(el('label',structured?'pd-record':'pd-arg',key,input))
        return input
      })
      const submit=el('button','pd-cta','Run with inputs')
      submit.type='submit'
      submit.disabled=busy
      form.onsubmit=event=>{
        event.preventDefault()
        runInputs()
      }
      if(!inputs.length)form.append(note('This function takes no inputs.'))
      form.append(submit)
      pane.append(form)
    }else if(right==='Rows')drawRows(pane)
  }

  async function showRow(index){
    const ticket=++rowRequest
    const id=generation
    rowPath={index,busy:true}
    drawTools()
    try{
      const result=await ask({method:'explainRow',symbol:target,args,index})
      if(ticket!==rowRequest||id!==generation||disposed)return
      if(result?.ok===false||result?.error)throw Error(result.error?.message||'Could not trace this row.')
      if(revision&&result.revision&&result.revision!==revision)throw Error('Check the current source and run again.')
      rowPath={index,result}
      if(right==='Rows')drawTools()
    }catch(error){
      if(ticket!==rowRequest||id!==generation||disposed)return
      rowPath=null
      message(error.message,true)
      if(right==='Rows')drawTools()
    }
  }
  function drawRows(pane){
    const rows=trace.value
    if(!rows.length){pane.append(note('The result list is empty.'));return}
    if(!rowPath){
      // Draw large result lists in pages. Row identity is the actual output
      // index, even for duplicate records and stable sorts.
      const page=offset=>{
        const next=offset+50
        for(let index=offset;index<Math.min(next,rows.length);index++){
          const value=display(rows[index])
          const item=button('Explain row '+(index+1),()=>showRow(index),'','pd-row')
          item.append(text('pd-index',index+1),text('pd-cut',compact(value)))
          item.title=compact(value,2048)
          pane.append(item)
        }
        if(next<rows.length){
          const more=button('More rows',()=>{more.remove();page(next)},'More rows','pd-mini')
          pane.append(more)
        }
      }
      page(0)
      return
    }
    const {index,result}=rowPath
    pane.append(button('Back to results',()=>{rowPath=null;rowRequest++;drawTools()},'‹ Results · row '+(index+1),'pd-mini'))
    if(!result){pane.append(note('Finding the input row…'));return}
    pane.append(el('pre','pd-json',compact(display(rows[index]),2048)))
    for(const stage of result.path||[]){
      const site=location(byName.get(stage.symbol),stage.span)
      const remap=[stage.inputIndex,stage.outputIndex].filter(Number.isInteger).map(n=>'#'+(n+1)).join(' → ')
      const title=stage.action+' '+remap
      const item=button('Reveal '+title,()=>showSource(site),'','pd-stage')
      item.append(text('pd-phase',title),text('pd-cut',stage.source||stage.symbol))
      pane.append(item)
      if(stage.calculations?.length){
        const details=el('details','pd-calc',el('summary','',stage.calculations.length+(stage.calculations.length===1?' calculation':' calculations')))
        for(const event of stage.calculations){
          const site=location(byName.get(event.symbol),event.span)
          const label=files[site.path]?.slice(site.start,site.end)||event.symbol
          const value=button('Reveal calculation '+label,()=>showSource(site),'','pd-row')
          value.append(text('pd-cut',compact(label,80)),text('pd-value',compact(event.value,60)))
          details.append(value)
        }
        pane.append(details)
      }
    }
    if(result.omitted)pane.append(note(result.omitted+(result.omitted===1?' calculation':' calculations')+' omitted.'))
  }

  // The workbench owns debugger shortcuts so user key bindings apply while
  // the timeline, source editor or another tool window has focus.
  refresh()
  return {
    sync,start,step,runToCursor,resume,stop,destroy,refresh,
    get active(){return busy||!!trace},
    get current(){
      const p=points[cursor]
      return p?{index:cursor,total:points.length,phase:p.phase,symbol:p.event.symbol,depth:p.depth,
        site:{...(stopSites.get(cursor)||p.site)},value:valueOf(p)}:null
    }
  }
}
