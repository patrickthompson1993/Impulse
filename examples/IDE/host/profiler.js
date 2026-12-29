// SPDX-License-Identifier: Apache-2.0
// Session-only reports. The compiler worker and JFR reader strip arguments,
// output, local variables and source before crossing into this viewer.
const profiler=(()=>{
  const CRADLE='impulse.cradle.1',JFR='impulse.jfr.1'
  const waitNames=['Monitor entry','Monitor wait','Park','Sleep']
  const waitTints=['var(--gold)','var(--violet)','var(--blue)','var(--muted)']
  const nanos=n=>ms(n/1e6)
  const history=[]
  let next=1,pending=null,showing=null,duration=10,mode='auto',lastTarget=''
  const count=n=>Number(n).toLocaleString(undefined,{maximumFractionDigits:0})
  const events=n=>count(n)+(n===1?' event':' events')
  const decimal=(n,d=1)=>Number(n.toFixed(d)).toLocaleString(undefined,{maximumFractionDigits:d})
  const pct=n=>n<0?'—':decimal(n)+'%'
  const signed=n=>(n>0?'+':n<0?'−':'')+decimal(Math.abs(n))
  const share=(n,total)=>total?100*n/total:0
  function ms(n){
    if(n<0)return '—'
    if(!n)return '0 ms'
    if(n<.001)return decimal(n*1e6)+' ns'
    if(n<1)return decimal(n*1e3)+' μs'
    if(n<1000)return decimal(n,2)+' ms'
    return decimal(n/1e3,2)+' s'
  }
  function bytes(n){
    if(n<0)return '—'
    const order=bounded(Math.floor(Math.log2(n||1)/10),0,4)
    return decimal(n/1024**order,order?1:0)+' '+['B','KiB','MiB','GiB','TiB'][order]
  }
  function route(raw){
    return raw.format===JFR?'JDK Flight Recorder':raw.route==='wasm'?'WebAssembly':'Compiler worker'
  }
  function tag(label,title){
    const node=span('prTag',label)
    if(title)node.title=title
    return node
  }
  function msg(text,cls=''){
    return el('p','prNote '+cls,text)
  }
  function control(label,node){
    return el('label','field',label,node)
  }
  function inputError(target,message){
    target.setAttribute('role','alert')
    target.textContent=message
    target.hidden=!message
  }
  function unmount(){
    if(dialog.open&&dialog.classList.contains('prDialog'))closeDialog()
    pending?.dispose()
    pending=null;showing=null;history.length=0;lastTarget='';next=1
  }
  function open(){
    if(history.length)return view(history.find(item=>item.id===showing)||history[0])
    return setup()
  }
  async function setup(){
    const space=S.space
    const java=isJvm(activePath())
    if(!java&&activePath()?.endsWith('.cradle')){
      await checked()
      if(S.space!==space)return
    }
    const able=java?supportsHost('jvm'):!!S.targets?.length&&S.checked?.ok
    const body=box('modalBody prSetup')
    const back=history.length?button('Recordings',open,'secondary','back'):button('Cancel',closeDialog,'secondary')
    const start=button(java?'Start JFR':'Record',record,'primary','play')
    start.disabled=!able||java&&jvm.running
    const error=box('prError')
    error.hidden=true
    const foot=box('modalFoot',importButton(),grow(),back,start)
    const hero=box('prHero',icon('pulse'),box('',
      el('strong','',java?'Profile the running application':'Measure a Cradle function'),
      msg(java?'Record stacks, allocations, thread waits, CPU load and memory in the launched JVM.':
        'Time warmed batches in an isolated worker, then inspect a separate trace of one call.')))
    body.append(hero)
    let entry,inputs=[]
    if(java){
      if(!able)body.append(msg('JFR recording requires Impulse for Mac. Open an exported recording to explore it here.','warning'))
      else if(jvm.running)body.append(msg('Stop the current JVM process first, then reopen the profiler.','warning'))
      const timer=dropdown('Recording limit',[3,10,30,60].map(n=>[n,n+' seconds']),duration,value=>duration=Number(value))
      body.append(control('Recording limit',timer),
        msg('Uses the current JVM run configuration. A Gradle project builds first. Only the application JVM is recorded.'),
        msg('The app runs until it exits or reaches the limit. Stop ends the process and discards the recording.','prHint'))
      if(able)foot.insertBefore(button('Configure',()=>{closeDialog();return jvm.configure()},'soft','knobs'),back)
    }else if(able){
      const chosen=[lastTarget,S.selected,...S.targets].find(name=>S.targets.includes(name))
      const target=dropdown('Profile target',S.targets,chosen,setTarget)
      const engine=dropdown('Execution engine',[
        ['auto','Automatic · prefer direct WebAssembly'],
        ['wasm','Direct WebAssembly export'],
        ['worker','Compiler worker · include dispatch']
      ],mode,value=>mode=value)
      const args=box('prArguments')
      function setTarget(name){
        entry=symbolNamed(name)
        inputs=entry.params.map((p,i)=>{
          const value=S.runArgs[name]?.[i]??defaultValue(p)
          const input=field(p.name,p.type==='text'?value:JSON.stringify(value),p.type==='text'?'Text':'JSON')
          input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();start.click()}}
          return input
        })
        args.replaceChildren(highlighted(entry.signature),...inputs.map((input,i)=>
          control(entry.params[i].name+' · '+entry.params[i].type,input)))
        inputError(error,'')
      }
      setTarget(chosen)
      body.append(control('Function',target),args,control('Execution engine',engine),
        msg('Use plain text for strings and JSON for other inputs. Only pure functions can be repeated. Arguments and return values stay out of the report.','prHint'))
    }else body.append(msg('Open a checked Cradle function or a Java or Kotlin project to record. You can also open an existing report.','warning'))
    const generation=S.generation
    body.append(error)
    modal('New recording',body,foot,'prDialog prSetupDialog')
    async function record(){
      if(S.space!==space||generation!==S.generation)return inputError(error,'Source changed. Reopen the profiler to use the current version.')
      if(java){closeDialog();return jvm.profile(duration)}
      let args
      try{
        args=inputs.map((input,i)=>{
          if(entry.params[i].type==='text')return input.value
          try{return JSON.parse(input.value)}catch{
            input.focus()
            throw Error('Enter valid JSON for '+entry.params[i].name+' ('+entry.params[i].type+').')
          }
        })
      }catch(err){return inputError(error,errorText(err))}
      inputError(error,'')
      const worker=pending=new Compiler(wasmEngine)
      const cancel=button('Cancel recording',closeDialog,'secondary','stop')
      const busy=box('prBusy',icon('pulse'),el('strong','','Recording '+entry.name),msg('Compiling, warming up and measuring batches…'))
      modal('Profiler',busy,box('modalFoot',cancel),'prDialog prSetupDialog')
      finishDialog=()=>{worker.dispose('Recording cancelled.');if(pending===worker)pending=null}
      cancel.focus()
      try{
        await worker.ready
        const raw=await worker.call({method:'profile',files:S.context.files,name:entry.name,args,mode})
        if(pending!==worker||space!==S.space)return
        lastTarget=entry.name
        receive(raw,generation,0)
      }catch(err){
        if(pending!==worker||space!==S.space)return
        modal('Recording stopped',box('modalBody',msg(errorText(err),'warning')),
          box('modalFoot',button('Close',closeDialog,'secondary'),button('Change settings',setup,'primary','knobs')),
          'prDialog prSetupDialog')
      }finally{
        worker.dispose()
        if(pending===worker)pending=null
      }
    }
  }

  // Reports can be opened offline. Rebuild the whitelist, including nested
  // arrays, so exporting an imported file never forwards unrelated fields.
  function parseReport(text){
    const raw=JSON.parse(text)
    const check=ok=>{if(!ok)throw Error('This is not a supported Impulse recording. Open an exported JSON report.')}
    const integer=(value,min=0,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(value)&&value>=min&&value<=max
    const number=value=>Number.isFinite(value)&&value>=0&&value<=Number.MAX_SAFE_INTEGER
    const label=value=>typeof value==='string'&&value.length<=2048
    const list=(items,limit,test)=>Array.isArray(items)&&items.length<=limit&&items.every(test)
    const tuple=(item,n)=>Array.isArray(item)&&item.length===n
    const pick=(object,keys)=>Object.fromEntries(keys.split(' ').map(key=>[key,object[key]]))
    check(raw&&label(raw.entry)&&raw.entry.length)
    if(raw.format===JFR){
      const report=pick(raw,'format entry wallMs limitSeconds limited bucketMs spanMs samples nativeSamples allocationEvents allocatedBytes dropped trimmed frames stacks types bins points')
      check(['wallMs','limitSeconds','spanMs','samples','nativeSamples','allocationEvents','allocatedBytes','dropped','trimmed'].every(key=>number(report[key])))
      check(typeof report.limited==='boolean'&&report.bucketMs===250&&[3,10,30,60].includes(report.limitSeconds))
      check(list(report.types,6000,label)&&list(report.frames,6000,f=>
        tuple(f,4)&&label(f[0])&&label(f[1])&&label(f[2])&&integer(f[3],-2,0x7fffffff)))
      check(list(report.stacks,8000,s=>list(s,96,id=>integer(id,0,report.frames.length-1))))
      check(report.stacks.reduce((n,s)=>n+s.length,0)<=135000)
      check(list(report.bins,500,(b,i)=>tuple(b,13)&&integer(b[0],0,124750)&&b[0]%250===0&&
        (!i||report.bins[i-1][0]<b[0])&&b.every((v,k)=>k===5?(b[6]>0?number(v)&&v<=2:v===-1):
          integer(v,k>=7&&k<=9?-1:0))))
      check(list(report.points,30000,p=>tuple(p,7)&&integer(p[0],0,report.bins.length-1)&&integer(p[1],0,2)&&
        integer(p[2],-1)&&integer(p[3],-1,report.stacks.length-1)&&integer(p[4],-1,report.types.length-1)&&
        integer(p[5],1)&&integer(p[6])))
      check(integer(report.points.reduce((s,p)=>s+p[5],0))&&integer(report.points.reduce((s,p)=>s+p[6],0)))
      if('waits' in raw){
        check(list(raw.waits,6000,w=>tuple(w,8)&&integer(w[0])&&integer(w[1],1)&&w[0]+w[1]<=125e9&&
          integer(w[2],0,3)&&integer(w[3],-1)&&integer(w[4],-1)&&integer(w[5],0,report.stacks.length-1)&&
          integer(w[6],-1,report.types.length-1)&&integer(w[7],0,1)))
        check(integer(raw.droppedWaits))
        report.waits=raw.waits
        report.droppedWaits=raw.droppedWaits
      }
      return report
    }
    check(raw.format===CRADLE)
    const report=pick(raw,'format entry route data series iterations compileMs loadMs memoryBefore memoryAfter moduleBytes work failed truncated traceAvailable')
    check(['worker','wasm'].includes(report.route)&&['truncated','traceAvailable','data'].every(key=>typeof report[key]==='boolean'))
    check(['compileMs','loadMs','memoryBefore','memoryAfter','moduleBytes','failed'].every(key=>number(report[key])))
    check(integer(report.iterations,1,524288)&&list(report.series,160,n=>number(n)&&n>=1e-12&&n<=60000)&&report.series.length)
    check(list(report.work,512,item=>item&&label(item.symbol)&&integer(item.count,1,1e9)&&integer(item.operations,0,1e9)&&
      (report.data?integer(item.span?.start)&&integer(item.span?.end,item.span.start):
        list(item.path,256,label)&&item.path.at(-1)===item.symbol)))
    if(!report.data)check(new Set(report.work.flatMap(item=>item.path)).size<=512)
    report.work=report.work.map(item=>({
      ...pick(item,'symbol operations count'),...report.data?{span:pick(item.span,'start end')}:{path:item.path}
    }))
    return report
  }
  function importButton(){
    return button('Open JSON',()=>{
      const owner=S.space
      const file=el('input')
      file.type='file';file.accept='application/json,.json'
      file.onchange=async()=>{
        try{
          const chosen=file.files[0]
          if(!chosen)return
          if(chosen.size>4194304)throw Error('Open a recording up to 4 MiB.')
          const raw=parseReport(await chosen.text())
          if(S.space===owner)receive(raw,null,null,true)
        }catch(err){
          if(S.space!==owner)return
          const text=err instanceof SyntaxError?'This file is not valid JSON.':errorText(err)
          const setupError=dialog.querySelector('.prSetup .prError')
          const notices=dialog.querySelector('.prNotices')
          if(setupError)inputError(setupError,text)
          else if(notices){
            const error=notices.querySelector('[role="alert"]')||msg('','warning')
            inputError(error,text)
            notices.append(error)
          }else notify(text,'bad')
        }
      }
      file.click()
    },'textBtn','folder')
  }
  function receive(raw,generation,exit,imported=false){
    if(!raw||![JFR,CRADLE].includes(raw.format))throw Error('The profiler did not return a supported recording.')
    const report={raw,generation,exit,imported,id:String(next++),time:new Date().toLocaleTimeString()}
    history.unshift(report)
    if(history.length>6)history.pop()
    if(!dialog.open||dialog.classList.contains('prDialog')){
      view(report)
    }else{
      showing=report.id
      notify('Recording ready. Open Profiler to view it.','ok')
    }
  }
  const stale=report=>!report.imported&&S.generation!==report.generation
  function sourceLookup(report){
    if(stale(report))return ()=>null
    if(report.raw.format===CRADLE){
      const symbols=new Map(S.symbols.map(symbol=>[symbol.name,symbol]))
      // The compiler reports offsets in UTF-8 bytes, the editor uses UTF-16.
      // Build a single boundary map per non-ASCII document, not per expression.
      const indices=new Map()
      function expression(doc,span){
        const source=doc.source
        if(!indices.has(doc)){
          let map=null
          if(/[^\x00-\x7f]/.test(source)){
            map=new Int32Array(enc.encode(source).length+1).fill(-1)
            let pos=0
            for(let i=0;i<source.length;){
              map[pos]=i
              const cp=source.codePointAt(i)
              i+=cp>0xffff?2:1
              pos+=cp<128?1:cp<2048?2:cp<=0xffff?3:4
            }
            map[pos]=source.length
          }
          indices.set(doc,map)
        }
        const map=indices.get(doc)
        return map?{start:map[span.start],end:map[span.end]}:span
      }
      return (name,span)=>{
        const symbol=symbols.get(name)
        const doc=S.space.docs.get(symbol?.path)
        if(!doc?.loaded)return null
        const {start,end}=span?expression(doc,span):symbol
        if(span&&!(start>=symbol.start&&end<=symbol.end&&end>start))return null
        return {doc,path:symbol.path,start,end,line:doc.row(start)+1,rev:doc.rev}
      }
    }
    // Resolve only exact package + file matches. Never guess between sibling
    // modules with identical names. Kotlin file facades append "Kt".
    const files=new Map()
    for(const doc of S.space.docs.values()){
      if(!doc.loaded||!/\.(java|kt)$/.test(doc.path))continue
      const pkg=/^\s*package\s+([\w$.]+)/m.exec(doc.source)?.[1]||''
      const base=fileName(doc.path).replace(/\.(kt|java)$/,'')
      const name=(pkg?pkg+'.':'')+base
      for(const key of doc.path.endsWith('.kt')?[name,name+'Kt']:[name])
        files.set(key,files.has(key)?null:doc)
    }
    return (name,line)=>{
      const doc=files.get(name.split('$')[0])
      if(!doc||line<=0||line>doc.starts.length)return null
      const start=doc.range(line),end=doc.end(line-1)
      return {doc,path:doc.path,start,end,line,rev:doc.rev}
    }
  }
  function objectName(name){
    if(!name?.startsWith('['))return name||'Unresolved type'
    const dims=name.match(/^\[+/)[0].length,base=name.slice(dims)
    const primitive={I:'int',D:'double',F:'float',B:'byte',Z:'boolean',S:'short',C:'char',J:'long'}
    return (Object.hasOwn(primitive,base)?primitive[base]:base.replace(/^L|;$/g,''))+'[]'.repeat(Math.min(dims,255))
  }

  const weights=metric=>metric==='wait'?nanos:metric==='alloc'||metric==='types'?bytes:count
  const prettyThread=id=>Number(id)<0?'Unknown thread':'Thread '+id
  const timingOf=values=>cr('profiler.timing',values)
  const memoryOf=bins=>cr('profiler.memory',bins.map(b=>({
    cpu:b[5],observations:b[6],resident:b[7],before:b[8],after:b[9],
    collections:b[10],pause:b[11],longest:b[12]
  })))
  function prepare(report){
    const raw=report.raw,java=raw.format===JFR,lookup=sourceLookup(report)
    const lines=java?raw.frames.map(([owner,method,descriptor,line])=>({
      key:JSON.stringify([owner,method,descriptor]),name:owner+'.'+method,descriptor,
      loc:lookup(owner,line),line
    })):null
    if(!java){
      const entries=new Map()
      const at=(name,span)=>{
        const key=JSON.stringify([name,span?.start,span?.end])
        if(!entries.has(key)){
          const loc=lookup(name,span)
          const site=span?(loc?' · line '+loc.line+':'+(loc.start-loc.doc.range(loc.line)+1):' · byte '+span.start):''
          entries.set(key,{key,name:name+site,loc})
        }
        return entries.get(key)
      }
      return {raw,java,timing:timingOf(raw.series),
        work:raw.work.map(item=>({...item,frames:raw.data?[at(item.symbol,item.span)]:item.path.map(name=>at(name))}))}
    }
    // JFR events may arrive out of order and quiet periods have no events.
    // Preserve the time axis with a gap, never invented CPU or heap values.
    const buckets=raw.bins.map(b=>Math.floor(b[0]/raw.bucketMs))
    const waits=(raw.waits||[]).map(([start,duration,kind,thread],id)=>({id,start,duration,kind,thread}))
    const unit=raw.bucketMs*1e6
    const length=waits.reduce((n,w)=>Math.max(n,Math.ceil((w.start+w.duration)/unit)),(buckets.at(-1)??0)+1)
    const bins=Array.from({length},(_,i)=>[i*raw.bucketMs,0,0,0,0,-1,0,-1,-1,-1,0,0,0])
    raw.bins.forEach((b,i)=>bins[buckets[i]]=b)
    return {raw,java,bins,buckets,lines,waits,unit,memory:memoryOf(bins),
      threads:[...new Set([...raw.points.map(point=>point[2]),...waits.map(w=>w.thread)])].sort((a,b)=>a-b),
      paths:raw.stacks.map(stack=>stack.map(id=>lines[id]).reverse())}
  }

  // Aggregate equal paths before walking them. Inclusive cost counts a
  // recursive method just once per sample. The flame graph keeps every level.
  function aggregate(source,state,withTree=false){
    const {java,raw}=source
    const {metric,thread,start,end,reverse}=state
    const kind=metric==='java'?0:metric==='native'?1:2
    const rows=new Map(),root={total:0,children:new Map(),depth:0}
    const shape={rows,root,events:0,series:java?source.bins.map(()=>0):raw.series}
    let branchCount=0
    const increment=(map,key,value)=>map.set(key,(map.get(key)||0)+value)
    function accept(path,weight,events){
      if(!path.length)return
      root.total+=weight
      shape.events+=events
      const seen=new Set()
      let parent=withTree?root:null,caller=null
      for(let at=0;at<path.length;at++){
        const frame=path[at],key=frame.key
        let row=rows.get(key)
        if(!row){
          row={...frame,total:0,own:0,count:0,sites:new Map(),callers:new Map(),callees:new Map()}
          rows.set(key,row)
        }
        if(!seen.has(key)){
          row.total+=weight
          seen.add(key)
        }
        if(at===path.length-1){
          row.own+=weight
          row.count+=events
        }
        if(frame.loc){
          increment(row.sites,frame.loc,weight)
          if(!row.loc||row.sites.get(frame.loc)>row.sites.get(row.loc))row.loc=frame.loc
        }
        if(caller){
          increment(row.callers,caller.key,weight)
          increment(caller.callees,key,weight)
        }
        caller=row
        if(!parent)continue
        const branch=reverse?path[path.length-1-at]:frame
        let child=parent.children.get(branch.key)
        if(!child){
          if(++branchCount>50000){
            parent=null
            shape.reduced=true
            continue
          }
          child={frame:branch,total:0,terminal:0,children:new Map(),parent,depth:parent.depth+1}
          parent.children.set(branch.key,child)
        }
        child.total+=weight
        if(at===path.length-1)child.terminal+=weight
        parent=child
      }
    }
    if(metric==='wait'){
      const {waits,unit}=source
      const category=Number(state.waitKind)
      const lower=start*unit,upper=Math.min(end+1,shape.series.length)*unit
      // The time plot always spans the recording. Distribute long waits over
      // their actual time intervals, including any quiet intermediate bins.
      for(const w of waits){
        if(category>=0&&category!==w.kind||thread!=='all'&&thread!==String(w.thread))continue
        const edge=w.start+w.duration
        for(let i=Math.floor(w.start/unit);i*unit<edge;i++)
          shape.series[i]+=Math.min(edge,(i+1)*unit)-Math.max(w.start,i*unit)
      }
      const spans=cr('profiler.blocked',waits,lower,upper,category,thread==='all'?-2:Number(thread))
      shape.threads=new Map()
      for(const {id,weight} of spans){
        const event=waits[id]
        const [,,,,peer,stack,type,timedOut]=raw.waits[id]
        const path=source.paths[stack]
        accept(path?.length?path:[{key:'?',name:'Stack unavailable'}],weight,1)
        let row=shape.threads.get(event.thread)
        if(!row){
          row={thread:event.thread,events:[],amounts:[0,0,0,0],total:0}
          shape.threads.set(event.thread,row)
        }
        row.events.push({...event,weight,peer,path,type,timedOut})
        row.amounts[event.kind]+=weight
        row.total+=weight
      }
    }else if(java){
      const grouped=new Map()
      for(const [bin,type,tid,stack,object,events,bytes] of raw.points){
        if(type!==kind||thread!=='all'&&thread!==String(tid))continue
        const tick=source.buckets[bin],weight=kind===2?bytes:events
        shape.series[tick]+=weight
        if(tick<start||tick>end)continue
        const key=metric==='types'?stack+':'+object:stack
        let entry=grouped.get(key)
        if(!entry){
          entry={stack,object,weight:0,events:0}
          grouped.set(key,entry)
        }
        entry.weight+=weight;entry.events+=events
      }
      for(const item of grouped.values()){
        const stack=source.paths[item.stack]
        let path=stack?.length?stack:[{key:'?',name:'Stack unavailable'}]
        if(metric==='types'){
          const name=objectName(raw.types[item.object])
          path=[...path,{key:'type:'+name,name,type:true}]
        }
        accept(path,item.weight,item.events)
      }
    }else{
      for(const item of source.work)accept(item.frames,metric==='calls'?item.count:item.operations,item.count)
    }
    return shape
  }
  function compatible(a,b){
    return a!==b&&a.raw.entry===b.raw.entry&&a.raw.format===b.raw.format&&
      a.raw.route===b.raw.route&&a.raw.data===b.raw.data
  }
  const optionsFor=source=>source.java?
    [['java','Java stacks'],['native','Native stacks'],['alloc','Allocation sites'],['types','Object types'],
      ...(source.raw.waits?[['wait','Threads & locks']]:[]),['memory','Memory & GC']]:
    source.raw.data?[['ops','Expression sites']]:[['ops','Operations'],['calls','Calls']]
  function comparison(current,baseline){
    const entries=[]
    function add(row,prior,removed=false){
      entries.push({...row,id:entries.length,prior,removed})
    }
    for(const row of current.rows.values())add(row,baseline?.rows.get(row.key)?.own||0)
    if(baseline)for(const row of baseline.rows.values())if(!current.rows.has(row.key))
      add({...row,total:0,own:0,count:0,sites:new Map(),callers:new Map(),callees:new Map(),loc:null},row.own,true)
    return entries
  }
  function view(report){
    const {raw}=report,source=prepare(report),java=source.java
    const choices=optionsFor(source)
    const state={
      metric:java?(raw.samples?'java':raw.nativeSamples?'native':raw.allocationEvents?'alloc':raw.waits?.length?'wait':'memory'):'ops',
      sort:'own',descending:true,query:'',local:false,view:'hot',thread:'all',reverse:false,
      waitKind:'-1',waitThread:null,waitOrder:'total',
      memoryChart:source.memory?.resident>=0?'resident':'cpu',
      start:0,end:java?source.bins.length-1:raw.series.length-1,limit:150,selected:null
    }
    if(state.metric==='wait')state.view='threads'
    let baseline=null,model,prior,entries,zoom,memory,timing,queryTask
    const peers=history.filter(item=>compatible(report,item))
    const pretty=item=>'#'+item.id+' · '+item.raw.entry+' · '+item.time+(item.imported?' · file':'')
    const selected=dropdown('Recording',history.map(item=>[item.id,pretty(item)]),report.id,
      key=>view(history.find(item=>item.id===key)))
    const compare=dropdown('Compare recording',[['','No comparison'],...peers.map(item=>[item.id,pretty(item)])],'',key=>{
      baseline=key?prepare(peers.find(item=>item.id===key)):null
      if(!baseline&&state.sort==='change')state.sort='own'
      resetRange();rebuild()
    })
    compare.disabled=!peers.length
    compare.title=peers.length?'Compare this recording against another full run of this target.':'Record the same target and engine again to compare.'
    const download=ib('Export recording as JSON','download',()=>{
      const text=JSON.stringify(parseReport(JSON.stringify(raw)))
      return saveFile('impulse-profile-'+report.id+'.json',text,'application/json')
    })
    const remove=ib('Remove recording','trash',()=>{
      history.splice(history.indexOf(report),1)
      if(history.length)view(history[0])
      else setup()
    })
    const toolbar=box('prToolbar',selected,icon('compare'),compare,grow(),importButton(),download,remove,button('New recording',setup,'primary','play'))
    const notices=box('prNotices')
    const summary=box('prStats')
    const metrics=box('prTabs')
    const filters=box('prFilters')
    const graph=box('prPlot')
    const main=box('prMain')
    const message=box('prContext')
    const container=box('prContent',toolbar,notices,summary,box('prMetricRow',metrics,filters),graph,main,message)
    const thread=java?dropdown('Sample thread',[['all','All threads'],...source.threads.map(id=>[id,prettyThread(id)])],
      'all',value=>{state.thread=value;rebuild()}):null
    const waitFilter=java?dropdown('Wait category',[['-1','All waits'],...waitNames.map((name,i)=>[i,name])],
      state.waitKind,value=>{state.waitKind=value;rebuild()}):null
    const charts={
      resident:['Resident memory',b=>b[7],bytes],
      cpu:['JVM CPU load',b=>b[6]?100*b[5]:-1,pct],
      before:['Heap before GC',b=>b[8],bytes],
      after:['Heap after GC',b=>b[9],bytes],
      pause:['GC pauses',b=>b[11],nanos],
      longest:['Longest GC pause',b=>b[12],nanos]
    }
    const chart=java?dropdown('Memory and CPU chart',Object.entries(charts).map(([key,[name]])=>[key,name]),
      state.memoryChart,value=>{state.memoryChart=value;rebuild()}):null
    let filterInput=null
    showing=report.id
    modal('Profiler  ·  '+route(raw),container,null,'prDialog prReport')
    finishDialog=()=>{clearTimeout(queryTask)}
    for(const [value,label] of choices){
      const tab=button(label,()=>{
        Object.assign(state,{metric:value,query:'',local:false,sort:'own',descending:true,
          view:value==='wait'?'threads':'hot',selected:null,reverse:false})
        rebuild()
      },'prTab')
      tab.dataset.metric=value
      metrics.append(tab)
    }
    function resetRange(){
      state.start=0;state.end=(java?source.bins.length:raw.series.length)-1
      state.thread='all'
      if(thread)thread.value='all'
      state.waitKind='-1'
      if(waitFilter)waitFilter.value='-1'
    }
    function rebuild(){
      clearTimeout(queryTask)
      for(const tab of metrics.children)tab.setAttribute('aria-pressed',String(tab.dataset.metric===state.metric))
      const mem=state.metric==='memory',wait=state.metric==='wait'
      const partial=state.start>0||state.end<(java?source.bins.length:raw.series.length)-1
      const narrowed=partial||state.thread!=='all'&&!mem
      if(java){
        memory=partial?memoryOf(source.bins.slice(state.start,state.end+1)):source.memory
      }else timing=partial?timingOf(raw.series.slice(state.start,state.end+1)):source.timing
      const value=java?ms(raw.wallMs)+(raw.limited?' · limit reached':report.exit?' · exit '+report.exit:' · app runtime'):
        count(raw.iterations*raw.series.length)+' timed calls'
      const tags=[tag(value)]
      if(report.imported)tags.push(msg('Opened from file. Check that source matches.','warning'))
      if(stale(report))tags.push(msg('Source changed. Record again to jump to code.','warning'))
      if(raw.dropped||raw.trimmed||raw.truncated)tags.push(msg(
        java?count(raw.dropped)+' events omitted · '+count(raw.trimmed)+' truncated stacks':'Trace truncated. Counts show the captured portion.','warning'))
      if(raw.droppedWaits)tags.push(msg(count(raw.droppedWaits)+' wait events omitted','warning'))
      if(raw.failed)tags.push(msg(count(raw.failed)+' project tests failed','warning'))
      if(baseline)tags.push(msg('Compared with '+(narrowed?'the full baseline':'a full run')+'. Check that inputs match.'))
      notices.replaceChildren(...tags)
      filters.replaceChildren(...(mem?[chart]:wait?[waitFilter,thread]:java?[thread]:[]))
      if(narrowed||wait&&state.waitKind!=='-1')filters.append(button('Reset filters',()=>{resetRange();rebuild()},'textBtn','refresh'))
      function tile(name,n,prev,fmt,title){
        const label=fmt(n)
        const delta=prev!=null&&prev>=0&&n>=0?prev===0?(n===0?'0%':'new'):signed(100*(n-prev)/prev)+'%':''
        const node=box('prStat',small(name),box('row',el('strong','',label),delta&&span('prDelta',delta)))
        node.title=title+(delta?' · baseline '+fmt(prev):'')
        return node
      }
      if(java){
        const before=baseline?.memory
        summary.replaceChildren(
          tile('JVM CPU',memory.cpu,before?.cpu,pct,'Mean JVM user + system load across all processors and all threads'),
          tile('Peak resident',memory.resident,before?.resident,bytes,'Highest recorded process resident set'),
          tile('Heap at GC',memory.heap,before?.heap,bytes,'Highest used heap observed before or after garbage collection'),
          tile('Last after GC',memory.after,before?.after,bytes,'Last used heap observed after garbage collection'),
          tile('GC pauses',memory.pause,before?.pause,n=>ms(n/1e6),'Sum of recorded garbage collection pause times'))
      }else{
        const before=baseline?.timing
        summary.replaceChildren(
          tile('Median per call',timing.median,before?.median,ms,'Median of warmed batch means, including the call boundary'),
          tile('P95 per call',timing.p95,before?.p95,ms,'95th percentile of batch means, not individual call times'),
          tile('Mean throughput',1000/timing.mean,before?1000/before.mean:null,n=>count(n)+'/s','Calls per second over all measured batches'),
          tile('Compile & test',raw.compileMs,baseline?.raw.compileMs,ms,'Initial project compile and test request in the isolated worker'),
          tile('Compiler memory',raw.memoryAfter,baseline?.raw.memoryAfter,bytes,'Reserved compiler WebAssembly memory after timing. Application heap is not measured.'))
      }
      if(mem){
        const [name,reading,formatter]=charts[state.memoryChart]
        graph.replaceChildren(timeline(source.bins.map(reading),formatter,name,baseline?.bins.map(reading)))
        memoryView()
        message.replaceChildren(msg('JVM process metrics cover every thread. No heap reading is inferred between garbage collections. A dash means no observation.'))
        return
      }
      model=aggregate(source,state,state.view==='flame'||state.view==='tree')
      prior=baseline&&(!wait||baseline.raw.waits)?aggregate(baseline,{...state,thread:'all',start:0,end:Infinity}):null
      entries=comparison(model,prior)
      zoom=model.root
      const metricLabel={java:'Java samples',native:'Native samples',alloc:'Estimated allocation',types:'Estimated allocation',wait:'Total thread wait'}
      graph.replaceChildren(timeline(model.series,java?weights(state.metric):ms,java?metricLabel[state.metric]:'Batch mean per call',prior?.series))
      if(!entries.some(row=>row.key===state.selected))state.selected=null
      state.limit=150
      const description=java?
        wait?'Completed waits ≥ 1 ms. Overlapping waits add across threads. A parked or sleeping thread can be idle by design.':
        state.metric==='alloc'||state.metric==='types'?
          'JFR sample weights estimate allocated bytes. They do not measure retained objects.':
          state.metric==='native'?'Samples at native method boundaries can include waiting. These are JVM stacks, not native CPU time.':
          'Self counts leaf samples. Inclusive counts each sampled stack containing the method once.':
        raw.data?'Recorded expression evaluations from one separate trace. Batch timing covers the whole call.':
        'Interpreter operations and calls come from one separate trace. They are not per-function timings.'
      message.replaceChildren(msg(description))
      if(prior&&state.view==='hot')message.append(msg('Δ pp = change in self share, in percentage points.'))
      if(wait&&baseline&&!prior)message.append(msg('The baseline has no wait recording.','warning'))
      body()
    }

    function timeline(values,format,title,baseline){
      const first=state.start,last=state.end
      const range=values.slice(first,last+1)
      const peak=Math.max(0,...values,...(baseline||[]))
      const label=i=>java?ms(i*raw.bucketMs):'Batch '+(i+1)
      const edge=i=>label(java?i+1:i)
      const scale=box('prScale',span('',label(0)),grow(),span('',edge(values.length-1)))
      const total=java?state.metric==='memory'?Math.max(-1,...range):range.reduce((a,b)=>a+b,0):timing.mean
      const subtitle=java?(state.metric==='memory'?'peak':events(model.events))+' · '+raw.bucketMs+' ms bins':
        count(range.length)+' × '+count(raw.iterations)+' calls'
      const detail=box('prReadout',span('prChartLabel',title),el('strong','',format(total)),small(subtitle))
      const caption=small('')
      function summary(){
        caption.textContent=first||last!==values.length-1?
          label(first)+' – '+edge(last)+' · Enter to reset':'Drag to select · Enter to reset'
      }
      summary()
      const canvas=box('prBars')
      const selection=box('prSelection')
      canvas.setAttribute('role','slider')
      canvas.setAttribute('aria-label',title+' time range')
      canvas.setAttribute('aria-valuemin','1')
      canvas.setAttribute('aria-valuemax',String(values.length))
      canvas.setAttribute('aria-valuenow',String(last+1))
      canvas.setAttribute('aria-valuetext',label(first)+' to '+edge(last))
      canvas.tabIndex=0
      function select(lo,hi){
        selection.style.left=(100*lo/values.length)+'%'
        selection.style.width=(100*(hi-lo+1)/values.length)+'%'
        selection.hidden=lo===0&&hi===values.length-1
      }
      function update(lo,hi){
        if(lo===first&&hi===last)return
        state.start=lo;state.end=hi
        rebuild()
      }
      function at(e){
        const rect=canvas.getBoundingClientRect()
        return bounded(Math.floor((e.clientX-rect.left)/rect.width*values.length),0,values.length-1)
      }
      function bars(array,cls){
        const layer=box(cls)
        for(const value of array){
          const bar=el('i')
          if(value>0&&peak>0)bar.style.height='max(2px,'+100*value/peak+'%)'
          if(value<0)bar.className='missing'
          layer.append(bar)
        }
        return layer
      }
      if(baseline)canvas.append(bars(baseline,'prGhost'))
      canvas.append(bars(values,'prSamples'),selection)
      select(first,last)
      let anchor=null
      canvas.onpointerdown=e=>{
        if(e.button!==0)return
        anchor=e.shiftKey?first:at(e)
        canvas.setPointerCapture(e.pointerId)
        canvas.onpointermove(e)
      }
      canvas.onpointermove=e=>{
        const index=at(e),value=values[index]
        if(anchor!=null){
          select(Math.min(index,anchor),Math.max(index,anchor))
          caption.textContent=label(Math.min(index,anchor))+' – '+edge(Math.max(index,anchor))
        }else caption.textContent=label(index)+' · '+format(value)
      }
      canvas.onpointerup=e=>{
        if(anchor==null)return
        const index=at(e),start=anchor
        anchor=null
        // A single click restores the full range after a one-bin selection.
        if(start===index&&first===last&&first===index)update(0,values.length-1)
        else update(Math.min(index,start),Math.max(index,start))
      }
      canvas.onpointercancel=()=>{anchor=null;select(first,last)}
      canvas.onpointerleave=summary
      canvas.onkeydown=e=>{
        if(!['ArrowRight','ArrowLeft','Home','End','Enter'].includes(e.key))return
        e.preventDefault()
        const to=e.key==='Home'?0:e.key==='End'?values.length-1:bounded(last+(e.key==='ArrowRight'?1:-1),0,values.length-1)
        if(e.key==='Enter')update(0,values.length-1)
        else update(e.shiftKey?Math.min(first,to):to,e.shiftKey?Math.max(first,to):to)
        graph.querySelector('.prBars')?.focus()
      }
      const legend=box('prLegend',baseline&&span('','Baseline · normalized width'),grow(),caption)
      return box('prTimeline',detail,box('prChart',legend,canvas,scale))
    }
    function memoryView(){
      const table=el('table','prMemoryTable')
      const header=el('tr')
      const fields=[
        ['Offset',b=>ms(b[0])],['JVM CPU',b=>b[6]?pct(b[5]*100):'—'],['Resident',b=>bytes(b[7])],
        ['Before GC',b=>bytes(b[8])],['After GC',b=>bytes(b[9])],['Collections',b=>count(b[10])],
        ['GC pauses',b=>ms(b[11]/1e6)],['Longest',b=>ms(b[12]/1e6)]
      ]
      for(const [name] of fields)header.append(el('th','',name))
      const rows=el('tbody')
      table.append(el('thead','',header),rows)
      for(const bin of source.bins.slice(state.start,state.end+1))
        rows.append(el('tr','',...fields.map(([,format])=>el('td','',format(bin)))))
      const summary=box('prMemoryStats',
        el('strong','','Garbage collection'),
        small(count(memory.collections)+' collections'),
        small(ms(memory.longest/1e6)+' longest pause'),
        grow(),msg('Peak per bin · last after GC'))
      main.replaceChildren(box('prMemory',summary,box('prScroll',table)))
    }
    const drawer=box('prInspect')
    const content=box('prCenter')
    const table=box('prResults')
    const sortLabel=(label,key)=>label+(state.sort===key?state.descending?' ↓':' ↑':'')
    const format=()=>weights(state.metric)
    const types=()=>state.metric==='types'
    const leafLabel=()=>state.metric==='calls'?'Calls':state.metric==='ops'&&raw.data?'Hits':'Self'
    const extraLabel=()=>java?'Events':'Calls'
    const labelFor=()=>java?types()?'Object type':'Method':raw.data?'Expression':'Function'
    const canCompare=()=>!!(prior?.root.total&&model.root.total)
    function body(){
      const waits=state.metric==='wait'
      if(!entries.length||!model.root.total&&!prior?.root.total){
        const note=waits?'Only completed waits of at least 1 ms are recorded. Select another thread or a longer interval.':
          java?state.metric==='native'?'No native method stack was sampled. Select Java stacks or try a workload that calls native methods.':
          state.metric==='java'?'Try a longer CPU-bound run. Very short programs may exit before the first sample.':
          'No sampled allocations in this window. Try a longer run or choose another thread.':
          'Timing is available above. This call did not yield traceable operations.'
        main.replaceChildren(blank(waits?'No waits in this selection':'No samples in this selection',note,
          button('Reset filters',()=>{resetRange();rebuild()},'soft','refresh')))
        return
      }
      const controls=box('prViewBar')
      function switcher(key,label,symbol){
        const node=button(label,()=>{state.view=key;rebuild()},'prViewButton',symbol)
        node.setAttribute('aria-pressed',String(state.view===key))
        return node
      }
      if(waits)controls.append(switcher('threads','Threads','pulse'))
      controls.append(switcher('hot','Hotspots','list'))
      if(!raw.data)controls.append(switcher('flame','Flame graph','wave'),switcher('tree','Call tree','nodes'))
      controls.append(grow())
      if(state.view==='hot'){
        filterInput=field('Filter hotspots',state.query,java?'Filter methods or types':'Filter by name','search')
        filterInput.maxLength=400
        filterInput.className='prQuery'
        filterInput.oninput=()=>{
          state.query=filterInput.value;state.limit=150
          clearTimeout(queryTask)
          queryTask=setTimeout(()=>{if(state.view==='hot')renderRows()},entries.length>500?100:0)
        }
        filterInput.onkeydown=e=>{
          if(e.key==='Enter')table.querySelector('.prItem')?.focus()
          if(e.key==='Escape'&&filterInput.value){e.preventDefault();filterInput.value='';filterInput.oninput()}
        }
        if(java&&!types()){
          const local=field('Project only','','','checkbox')
          local.checked=state.local
          local.onchange=()=>{state.local=local.checked;state.limit=150;renderRows()}
          controls.append(el('label','row prCheck',local,'Project only'))
        }
        controls.append(filterInput)
      }else if(state.view==='threads'){
        controls.append(dropdown('Order threads by',[['total','Total wait'],['longest','Longest wait'],
          ['count','Event count'],['entry','Monitor contention']],state.waitOrder,key=>{state.waitOrder=key;threads()}))
      }else{
        const direction=dropdown('Stack direction',[['forward','From callers'],['reverse','From leaves']],
          state.reverse?'reverse':'forward',key=>{state.reverse=key==='reverse';rebuild()})
        controls.append(direction)
      }
      main.replaceChildren(content,drawer)
      content.replaceChildren(controls,table)
      if(state.view==='hot')renderRows()
      else if(state.view==='threads')threads()
      else if(state.view==='tree')tree()
      else flame()
    }
    function choose(row){
      state.selected=row.key
      for(const node of table.querySelectorAll('.prItem'))node.setAttribute('aria-pressed',String(node.dataset.index===String(row.id)))
      inspect(row)
    }
    function renderRows(){
      // Cradle ranks the same model for keyboard search and column sorting.
      const rows=entries.filter(row=>!types()||row.type).map(row=>({
        id:row.id,name:row.name.slice(0,400),own:row.own,total:row.total,
        count:row.count,prior:row.prior,local:!!row.loc
      }))
      // Keep each request well below the compiler input limit even for long
      // generated class names. Preserve Cradle's order across chunks.
      const ranked=[]
      for(let i=0;i<rows.length;i+=1200)
        ranked.push(...cr('profiler.ranking',rows.slice(i,i+1200),model.root.total,prior?.root.total||0,
          state.query,state.local,state.sort,state.descending))
      if(rows.length>1200)ranked.sort((a,b)=>a.order-b.order)
      const cols=box('prColumns')
      const list=box('prList prScroll')
      cols.append(span('',labelFor()+' · '+count(ranked.length)))
      function header(key,label,help){
        const buttonNode=button(sortLabel(label,key),()=>{
          state.descending=state.sort===key?!state.descending:true;state.sort=key;renderRows()
          table.querySelector('[data-order="'+key+'"]')?.focus()
        },'prSort')
        buttonNode.dataset.order=key
        buttonNode.title=help
        cols.append(buttonNode)
      }
      header('own',leafLabel(),'Sort by cost attributed to the leaf')
      if(!raw.data&&!types())header('total','Inclusive','Sort by cost in this frame and descendants')
      if(['ops','alloc','types','wait'].includes(state.metric)&&!raw.data)
        header('count',extraLabel(),'Sort by number of recorded leaf '+extraLabel().toLowerCase())
      if(prior)header('change','Δ pp','Change in share of self cost (percentage points)')
      table.style.setProperty('--pr-count',cols.children.length-1)
      table.replaceChildren(cols,list)
      if(!ranked.length){
        list.append(blank('No matching '+labelFor().toLowerCase()+'s','Try a shorter name or clear filters.',
          button('Clear filters',()=>{state.query='';state.local=false;body()},'soft')))
        drawer.replaceChildren()
        return
      }
      let current=ranked.find(item=>entries[item.id].key===state.selected)||ranked[0]
      const append=(from,to)=>{
        for(const rank of ranked.slice(from,to)){
          const row=entries[rank.id]
          const node=button('',()=>choose(row),'prItem')
          node.dataset.index=String(row.id)
          node.setAttribute('aria-pressed',String(current.id===row.id))
          node.title=row.name+(row.descriptor||'')+' · '+pct(rank.share)+' self'
          const meter=span('prMeter')
          meter.style.width=bounded(rank.share,0,100)+'%'
          const name=span('prName',meter,row.loc&&span('prSourceMark'),span('clip',row.name),small(pct(rank.share)))
          node.append(name,span('',format()(row.own)))
          if(!raw.data&&!types())node.append(span('',format()(row.total)))
          if(['ops','alloc','types','wait'].includes(state.metric)&&!raw.data)node.append(span('',count(row.count)))
          if(prior)node.append(span(canCompare()?rank.change>0?'prUp':rank.change<0?'prDown':'':'',canCompare()?signed(rank.change):'—'))
          node.ondblclick=()=>row.loc&&jump(row.loc)
          node.onkeydown=e=>{
            if(e.key==='ArrowDown'||e.key==='ArrowUp'){
              e.preventDefault()
              const other=e.key==='ArrowDown'?node.nextElementSibling:node.previousElementSibling
              other?.focus()
              if(other?.classList.contains('prItem'))other.click()
            }
            if(e.key==='Enter'&&row.loc){e.preventDefault();jump(row.loc)}
          }
          list.append(node)
        }
        if(to<ranked.length){
          const more=button('Show more · '+count(ranked.length-to)+' remaining',()=>{
            more.remove()
            state.limit=to+150;append(to,state.limit)
            list.children[to]?.focus()
          },'prMore textBtn')
          list.append(more)
        }
      }
      append(0,state.limit)
      choose(entries[current.id])
    }
    function threads(){
      // Thread IDs only identify a thread inside one recording. Compare stack
      // frames across recordings, never the aggregate for two unrelated IDs.
      const rows=[...model.threads.values()]
      if(!rows.length){
        table.replaceChildren(blank('No current waits','Switch to Hotspots to inspect the baseline.'))
        drawer.replaceChildren()
        return
      }
      const score=row=>state.waitOrder==='longest'?row.events[0].weight:
        state.waitOrder==='count'?row.events.length:state.waitOrder==='entry'?row.amounts[0]:row.total
      rows.sort((a,b)=>score(b)-score(a)||a.thread-b.thread)
      const start=state.start*source.unit,end=(state.end+1)*source.unit
      const tick=value=>100*(value-start)/(end-start)+'%'
      const chip=kind=>{
        const marker=span('prDot')
        marker.style.background=waitTints[kind]
        return marker
      }
      const legend=box('prWaitLegend')
      waitNames.forEach((name,kind)=>legend.append(span('row',chip(kind),name)))
      const head=box('prThreadHead',span('','Thread · '+count(rows.length)),
        box('row',span('',nanos(start)),grow(),span('',nanos(end))),span('','Total wait'))
      const scroll=box('prScroll prThreadList')
      table.replaceChildren(legend,head,scroll)
      const first=model.threads.get(state.waitThread)||rows[0]
      function filter(tid,slot){
        state.thread=thread.value=String(tid)
        state.waitThread=tid
        if(slot){
          state.start=Math.floor(slot.start/source.unit)
          state.end=Math.ceil((slot.start+slot.duration)/source.unit)-1
          state.waitKind=waitFilter.value=String(slot.kind)
          state.view='hot'
          state.local=false
          state.query=''
          state.selected=projectFrame(slot)?.key
        }
        rebuild()
      }
      function projectFrame(slot){
        return slot.path?.findLast(frame=>frame.loc)||slot.path?.at(-1)
      }
      function describe(slot){
        const {kind,peer,type,timedOut}=slot
        const parts=[]
        if(type>=0)parts.push(objectName(raw.types[type]))
        if(peer>=0)parts.push((kind===0?'Previous owner ':'Notifier ')+prettyThread(peer))
        if(timedOut)parts.push('Timed out')
        if(slot.weight<slot.duration)parts.push(nanos(slot.duration)+' full wait')
        return parts.join(' · ')
      }
      function eventHeader(slot){
        return box('row prWaitHeader',chip(slot.kind),el('strong','',waitNames[slot.kind]),grow(),
          span('',nanos(slot.weight)))
      }
      function showEvent(row,slot){
        const from=nanos(slot.start)+' – '+nanos(slot.start+slot.duration)
        const back=button('Back to waits',()=>chooseThread(row),'textBtn','back')
        const title=box('prIdentity',small(prettyThread(row.thread)+' · '+from),eventHeader(slot))
        const info=describe(slot)
        if(info)title.append(msg(info))
        const controls=box('prWaitControls',button('Focus interval',()=>filter(row.thread,slot),'soft','target'))
        const loc=projectFrame(slot)?.loc
        if(loc)controls.append(button('Go to source',()=>jump(loc),'textBtn','forward'))
        if(slot.peer>=0&&source.waits.some(w=>w.thread===slot.peer)){
          const label=(slot.kind===0?'Previous owner':'Notifier')+' · '+prettyThread(slot.peer)
          controls.append(button(label,()=>{
            resetRange()
            filter(slot.peer)
          },'textBtn','forward'))
        }
        const stack=box('prWaitStack',small('Call stack · leaf first'))
        for(const frame of (slot.path||[]).slice().reverse()){
          const label=frame.name+(frame.line>0?':'+frame.line:'')
          const item=frame.loc?button(label,()=>jump(frame.loc),'prWaitFrame'):code(label)
          item.title=frame.descriptor||label
          stack.append(item)
        }
        if(!slot.path?.length)stack.append(msg('Stack unavailable for this event.'))
        drawer.replaceChildren(back,title,controls,stack)
        drawer.scrollTop=0
        back.focus({preventScroll:true})
      }
      function chooseThread(row){
        state.waitThread=row.thread
        for(const element of scroll.querySelectorAll('.prThread'))
          element.setAttribute('aria-pressed',String(element.dataset.thread===String(row.thread)))
        const selected=box('prIdentity',small('Selected thread'),code(prettyThread(row.thread)),
          msg(nanos(row.total)+' across '+events(row.events.length)+' · '+nanos(row.events[0].weight)+' longest'))
        const one=state.thread!=='all'
        const control=button(one?'Show all threads':'Filter to thread',()=>filter(one?'all':row.thread),'soft','pulse')
        const list=box('prWaitEvents',small('Longest waits first'))
        drawer.replaceChildren(selected,control,list)
        function page(offset){
          const visible=row.events.slice(offset,offset+40)
          for(const slot of visible){
            const frame=projectFrame(slot),info=describe(slot)
            const item=button('',()=>showEvent(row,slot),'prWaitEvent')
            item.append(eventHeader(slot),small(nanos(slot.start)+' · '+(frame?.name||'Stack unavailable')))
            if(info)item.append(msg(info))
            item.title='Inspect the event and call stack'
            list.append(item)
          }
          if(offset+visible.length<row.events.length){
            const more=button('More waits',()=>{more.remove();page(offset+visible.length)},'textBtn')
            list.append(more)
          }
        }
        page(0)
        drawer.scrollTop=0
      }
      function append(from){
        for(const row of rows.slice(from,from+140)){
          const lane=box('prThreadLane')
          const node=button('',()=>chooseThread(row),'prThread')
          node.dataset.thread=row.thread
          node.setAttribute('aria-pressed',String(state.waitThread===row.thread))
          node.append(span('clip',prettyThread(row.thread)),lane,span('',nanos(row.total)))
          node.title=waitNames.map((name,i)=>name+' '+nanos(row.amounts[i])).join(' · ')
          for(const event of row.events){
            const segment=span('prThreadEvent')
            segment.style.left=tick(Math.max(event.start,start))
            segment.style.width=100*event.weight/(end-start)+'%'
            segment.style.background=waitTints[event.kind]
            segment.title=waitNames[event.kind]+' · '+nanos(event.weight)+' at '+nanos(event.start)
            lane.append(segment)
          }
          node.onkeydown=e=>{
            if(e.key!=='ArrowUp'&&e.key!=='ArrowDown')return
            e.preventDefault()
            const sibling=e.key==='ArrowUp'?node.previousElementSibling:node.nextElementSibling
            sibling?.focus()
            if(sibling?.classList.contains('prThread'))sibling.click()
          }
          scroll.append(node)
        }
        if(from+140<rows.length){
          const more=button('More threads',()=>{more.remove();append(from+140)},'prMore textBtn')
          scroll.append(more)
        }
      }
      append(0)
      chooseThread(first)
    }

    function tree(){
      if(!model.root.total){
        drawer.replaceChildren()
        table.replaceChildren(blank('No current samples','Switch back to Hotspots to inspect the comparison.'))
        return
      }
      const expanded=new Set(),links=new Map(),ordered=new Map()
      const heading=box('prBreadcrumb prTreeBar')
      const columns=box('prTreeCols',span('',state.reverse?'Leaf → caller':'Caller → callee'),
        span('','Branch'),span('','Ends here'),span('','Share'))
      const scroll=box('prScroll prTreeScroll')
      const list=box('prTree')
      list.role='tree'
      list.setAttribute('aria-label','Call tree')
      scroll.append(columns,list)
      table.replaceChildren(heading,scroll)
      if(model.reduced)scroll.append(msg('The tree reached 50,000 branches. Narrow the selection or use Hotspots to inspect all samples.','warning'))
      let selected,visible,limit=250
      function children(parent){
        if(!ordered.has(parent))ordered.set(parent,[...parent.children.values()].sort((a,b)=>b.total-a.total))
        return ordered.get(parent)
      }
      function select(node,focus=false){
        if(!node||!links.has(node))return
        const old=links.get(selected)
        if(old){old.tabIndex=-1;old.setAttribute('aria-selected','false')}
        selected=node
        const link=links.get(node)
        link.tabIndex=0
        link.setAttribute('aria-selected','true')
        state.selected=node.frame.key
        inspect(model.rows.get(state.selected))
        if(focus)link.focus()
      }
      function toggle(node){
        if(!node.children.size){select(node,true);return}
        if(expanded.has(node))expanded.delete(node)
        else expanded.add(node)
        render(node,true)
      }
      function keydown(event,node,index){
        const key=event.key
        if(!['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End'].includes(key))return
        event.preventDefault()
        event.stopPropagation()
        if(key==='ArrowLeft')return expanded.has(node)?toggle(node):select(node.parent,true)
        if(key==='ArrowRight')return expanded.has(node)?select(children(node)[0],true):toggle(node)
        const next=key==='Home'?0:key==='End'?visible.length-1:index+(key==='ArrowUp'?-1:1)
        select(visible[next],true)
      }
      function render(preferred,focus=false){
        const oldTop=scroll.scrollTop
        visible=[]
        links.clear()
        const fragment=document.createDocumentFragment()
        function show(parent){
          for(const node of children(parent)){
            if(visible.length>limit)return
            const index=visible.push(node)-1
            if(index===limit)break
            const branch=share(node.total,model.root.total)
            const meter=span('prMeter')
            meter.style.width=branch+'%'
            const name=box('prName',meter,span('prArrow',node.children.size?icon(expanded.has(node)?'down':'right'):''),
              node.frame.loc&&span('prSourceMark'),span('clip',shortName(node.frame.name)))
            name.style.paddingLeft=6+Math.min(node.depth-1,15)*13+'px'
            const row=button('',()=>toggle(node),'prTreeItem')
            row.role='treeitem'
            row.tabIndex=-1
            row.setAttribute('aria-level',node.depth)
            row.setAttribute('aria-selected','false')
            if(node.children.size)row.setAttribute('aria-expanded',String(expanded.has(node)))
            row.title=node.frame.name+' · '+format()(node.total)+' · '+pct(branch)
            row.onfocus=()=>select(node)
            row.onkeydown=event=>keydown(event,node,index)
            row.append(name,span('',format()(node.total)),span('',format()(node.terminal)),span('',pct(branch)))
            links.set(node,row)
            fragment.append(row)
            if(expanded.has(node))show(node)
          }
        }
        show(model.root)
        if(visible.length>limit){
          visible.pop()
          fragment.append(button('Show more branches',()=>{limit+=250;render(selected)},'prMore textBtn'))
        }
        list.replaceChildren(fragment)
        scroll.scrollTop=oldTop
        select(links.has(preferred)?preferred:visible[0],focus)
      }
      function hottest(){
        expanded.clear()
        let node=children(model.root)[0]
        while(node?.children.size){
          expanded.add(node)
          node=children(node)[0]
        }
        render(node)
        scroll.scrollTop=0
      }
      heading.append(button('Expand hottest path',hottest,'textBtn','expand'),
        button('Collapse all',()=>{expanded.clear();render();scroll.scrollTop=0},'textBtn','collapse'),
        grow(),small(format()(model.root.total)+' in all stacks'))
      hottest()
    }

    function flame(){
      const head=box('prBreadcrumb')
      const trail=[]
      for(let node=zoom;node?.frame;node=node.parent)trail.unshift(node)
      function focusNode(node){
        zoom=node
        if(node.frame)state.selected=node.frame.key
        flame()
      }
      head.append(button('All stacks',()=>focusNode(model.root),'textBtn','back'))
      for(const node of trail.slice(-3)){
        const crumb=button(shortName(node.frame.name),()=>focusNode(node),'prCrumb')
        crumb.title=node.frame.name
        head.append(icon('forward'),crumb)
      }
      head.append(grow(),small(format()(zoom.total)+' · '+pct(share(zoom.total,model.root.total))))
      const scroll=box('prScroll prFlame')
      const canvas=box('prFrames')
      scroll.append(canvas)
      table.replaceChildren(head,scroll)
      if(!zoom.total){scroll.replaceChildren(blank('No current samples','Switch back to Hotspots to inspect the comparison.'));return}
      // Preserve actual widths. Very narrow branches can be inspected after
      // zooming their parent. Limit DOM creation for highly diverse traces.
      const minimum=100/Math.max(280,scroll.clientWidth)
      let deepest=0,nodes=0,hidden=false
      const width=100/zoom.total
      function draw(parent,left,depth){
        const children=[...parent.children.values()].sort((a,b)=>b.total-a.total)
        let offset=left
        for(const child of children){
          if(child.total*width>=minimum&&nodes<3000)drawFrame(child,offset,depth)
          else if(child.total>0)hidden=true
          offset+=child.total*width
        }
      }
      function drawFrame(node,x,depth){
        const f=node.frame
        const btn=button(shortName(f.name),()=>focusNode(node),'prFrame')
        btn.style.left=x+'%'
        btn.style.width=(node.total*width)+'%'
        btn.style.top=(depth*30)+'px'
        btn.style.setProperty('--pr-tint',f.type?'var(--gold)':f.loc?'var(--accent)':'var(--blue)')
        btn.style.setProperty('--pr-intensity',(24+Math.round(35*node.total/zoom.total))+'%')
        btn.title=f.name+' · '+format()(node.total)+' · '+pct(share(node.total,model.root.total))
        btn.setAttribute('aria-label','Focus '+btn.title)
        btn.onfocus=()=>inspect(model.rows.get(f.key))
        canvas.append(btn)
        deepest=Math.max(depth,deepest)
        nodes++
        draw(node,x,depth+1)
      }
      if(zoom.frame)drawFrame(zoom,0,0)
      else draw(zoom,0,0)
      canvas.style.height=((deepest+1)*30)+'px'
      scroll.append(msg('Width shows inclusive cost. Select a frame to zoom.'+(hidden?' Zoom in to reveal narrow branches.':'')))
      if(model.reduced)scroll.append(msg('This graph reached 50,000 branches. Narrow the selection to see omitted branches. Hotspots includes every captured sample.','warning'))
      const selected=zoom.frame||model.rows.get(state.selected)||[...model.rows.values()].sort((a,b)=>b.own-a.own)[0]
      if(selected)inspect(model.rows.get(selected.key))
    }

    async function jump(loc){
      if(stale(report)||loc.doc.rev!==loc.rev||S.space.docs.get(loc.path)!==loc.doc){
        notify('The source changed. Record again to jump to the current code.','bad')
        return
      }
      closeDialog()
      await navigate({path:loc.path,start:loc.start,end:loc.end,line:loc.line})
    }
    function inspect(row){
      if(!row)return
      const before=prior?.rows.get(row.key)
      const self=share(row.own,model.root.total),inclusive=share(row.total,model.root.total)
      const delta=self-share(before?.own||0,prior?.root.total||0)
      const title=row.type?'Object type':java?'Stack frame':raw.data?'Expression':'Function'
      const metric=(name,amount,fraction)=>box('prFact',small(name),el('strong','',format()(amount)),small(pct(fraction)))
      const facts=box('prFacts',metric(leafLabel(),row.own,self))
      if(!row.type&&!raw.data)facts.append(metric('Inclusive',row.total,inclusive))
      const identity=box('prIdentity',small(title),code(row.name),row.descriptor&&small(row.descriptor))
      drawer.replaceChildren(identity,facts)
      if(prior){
        const text=row.removed?'Only in the baseline':!before?'Only in this run':canCompare()?
          signed(delta)+' pp · '+format()(before.own)+' baseline self':'No samples to compare'
        drawer.append(msg(text,'prComparison'))
      }
      if(row.loc){
        const source=box('prSource')
        const locations=[...row.sites].sort((a,b)=>b[1]-a[1])
        const where=loc=>fileName(loc.path)+':'+loc.line
        function show(loc){
          const open=button('Go to source',()=>jump(loc),'textBtn','target')
          const picker=locations.length>1?
            dropdown('Sampled line',locations.map(([site,amount],i)=>[i,where(site)+' · '+format()(amount)]),
              locations.findIndex(item=>item[0]===loc),i=>show(locations[i][0])):
            span('clip',where(loc))
          picker.title=loc.path+':'+loc.line
          source.replaceChildren(box('row',picker,grow(),open),sourceExcerpt(loc.doc,loc.start,loc.end,2))
        }
        show(row.loc)
        drawer.append(source)
      }else if(!row.removed&&!row.type){
        drawer.append(msg(stale(report)?'The recorded source has changed.':'No unambiguous project source location for this frame.'))
      }
      function links(label,items){
        if(!items.size)return
        const group=box('prLinks',small(label))
        const sorted=[...items].sort((a,b)=>b[1]-a[1])
        for(const [key,weight] of sorted.slice(0,24)){
          const target=entries.find(entry=>entry.key===key)
          if(!target)continue
          const link=button('',()=>{
            if(state.view==='hot'){
              state.query='';state.local=false;state.selected=key
              if(target.type!==row.type&&types()&&!target.type){
                state.metric='alloc';rebuild()
              }else body()
              table.querySelector('.prItem[aria-pressed="true"]')?.scrollIntoView({block:'nearest'})
            }else inspect(target)
          },'prLink')
          link.title=target.name
          link.append(span('clip',target.name),grow(),span('',format()(weight)))
          group.append(link)
        }
        if(sorted.length>24)group.append(small(count(sorted.length-24)+' more paths in Flame graph'))
        drawer.append(group)
      }
      links(row.type?'Allocation sites':'Callers',row.callers)
      links('Callees',row.callees)
      if(!java)drawer.append(box('prRuntime',small('Recording details'),
        msg('Fastest batch mean '+ms(timing.minimum)+' · slowest '+ms(timing.maximum)),
        msg('Compiler memory '+bytes(raw.memoryBefore)+' → '+bytes(raw.memoryAfter)+' reserved. The application heap is not measured.'),
        raw.route==='wasm'&&msg('WebAssembly module '+bytes(raw.moduleBytes)+' · load and verify '+ms(raw.loadMs)),
        msg(raw.route==='wasm'?'Measured direct WebAssembly calls, including the JS boundary.':'Worker timing includes compiler dispatch and serialization.')))
      drawer.scrollTop=0
    }
    rebuild()
  }
  return {open,receive,unmount}
})()
