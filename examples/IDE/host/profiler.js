// SPDX-License-Identifier: Apache-2.0
// Reports stay in memory unless the user saves a baseline or exports JSON.
// The worker and JFR reader omit arguments, locals, output and source.
const profiler=(()=>{
  const CRADLE='impulse.cradle.1',JFR='impulse.jfr.1',HEAP='impulse.heap.1',HPROF='impulse.hprof.1'
  const sampleUnit=20000000 // nanoseconds per diagnostic display bin
  const waitNames=['Monitor entry','Monitor wait','Park','Sleep']
  const waitTints=['var(--gold)','var(--violet)','var(--blue)','var(--muted)']
  const ioNames=['File read','File write','Socket read','Socket write']
  const ioTints=['var(--accent)','var(--blue)','var(--violet)','var(--gold)']
  const ioTitles={duration:'I/O duration',size:'Bytes transferred',count:'I/O operations'}
  const nanos=n=>ms(n/1e6)
  const count=n=>Number(n).toLocaleString(undefined,{maximumFractionDigits:0})
  const signals=[
    ['Java samples','Java','var(--accent)',count,'java'],
    ['Native samples','Native','var(--violet)',count,'native'],
    ['Estimated allocation','Allocation','var(--blue)',bytes,'alloc'],
    ['Total thread wait','Wait','var(--gold)',nanos,'wait'],
    ['Monitor contention','Entry','var(--red)',nanos,'wait']
  ]
  const history=[]
  let next=1,pending=null,showing=null,duration=10,mode='auto',lastTarget=''
  let pinned=null,nextPin=1,investigation=null
  const events=n=>count(n)+(n===1?' event':' events')
  const decimal=(n,d=1)=>Number(n.toFixed(d)).toLocaleString(undefined,{maximumFractionDigits:d})
  const pct=n=>n<0?'—':n>0&&n<.05?'<0.1%':n>99.95&&n<100?'>99.9%':decimal(n)+'%'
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
    if(raw.format===HPROF)return 'Heap dominators'
    if(raw.format===HEAP)return 'Heap histogram'
    if(raw.route==='native')return 'Native · Apple Clang'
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
  // A large recording can contain tens of thousands of short-lived threads.
  // Keep the picker bounded even when switching tabs or moving the time range.
  function reportPicker(label,pairs,initial,onChange){
    if(pairs.length<=512)return dropdown(label,pairs,initial,onChange)
    const keys=new Map(),names=new Map()
    const choices=pairs.map(([id,name])=>{
      const key=String(id)
      keys.set(key,name)
      names.set(name,key)
      return [name,name.toLowerCase()]
    })
    const empty=String(pairs[0][0])
    const input=field(label,'',keys.get(empty),'search')
    const list=el('datalist'),picker=box('prPicker',input,list)
    list.id=label==='Sample thread'?'prThreads':'prClasses'
    input.setAttribute('list',list.id)
    input.title=label+' · Type to search and press Enter to apply'
    let current
    function suggestions(){
      const query=input.value.trim().toLowerCase(),values=[]
      for(const [name,match] of choices){
        if(match.includes(query))values.push(new Option(name,name))
        if(values.length===50)break
      }
      list.replaceChildren(...values)
    }
    Object.defineProperty(picker,'value',{get:()=>current,set:value=>{
      current=String(value)
      input.value=current===empty?'':keys.get(current)||''
    }})
    function apply(){
      const query=input.value.trim()
      const key=!query?empty:names.get(query)??(keys.has(query)?query:null)
      if(key==null){
        picker.value=current
        notify('Choose an exact '+label.toLowerCase()+' or clear the search.','bad')
      }else if(key!==current){
        picker.value=key
        onChange(key)
      }else picker.value=current
    }
    input.onkeydown=e=>{
      if(e.key==='Escape'){
        e.stopPropagation();e.preventDefault()
        picker.value=current
      }else if(e.key==='Enter'&&!e.isComposing){
        e.stopPropagation();e.preventDefault()
        apply()
      }
    }
    input.oninput=e=>{
      suggestions()
      if(e.inputType==='insertReplacementText'&&names.has(input.value))apply()
    }
    input.onchange=apply
    input.onsearch=()=>{if(!input.value)apply()}
    input.onfocus=()=>{input.select();suggestions()}
    picker.value=initial
    suggestions()
    return picker
  }
  function inputError(target,message){
    target.setAttribute('role','alert')
    target.textContent=message
    target.hidden=!message
  }
  function unmount(){
    if(dialog.open&&dialog.classList.contains('prDialog'))closeDialog()
    pending?.dispose()
    pinned=null;investigation=null;pending=null;showing=null;history.length=0;lastTarget='';next=1
  }
  function open(){
    if(history.length)return view(history.find(item=>item.id===showing)||history[0])
    return setup()
  }
  const scalar=value=>Object.is(value,-0)?'-0':String(value)
  const callName=(name,args)=>name+'('+args.map(scalar).join(', ')+')'
  function limitText(ns){
    const [factor,unit]=ns>=1e6?[1e6,'ms']:ns>=1e3?[1e3,'μs']:[1,'ns']
    return Number((ns/factor).toPrecision(12))+' '+unit
  }
  function budgetIndex(){
    const result=new Map(),targets=new Set(S.targets)
    for(const item of S.checked?.budgets||[]){
      if(!targets.has(item.symbol)||!Number.isFinite(item.nanoseconds)||item.nanoseconds<=0)continue
      const call=callName(item.symbol,item.args),old=result.get(call)
      // Every declaration must hold. Keep only the strictest limit for
      // identical inputs, including its own declaration for the source jump.
      if(!old||item.nanoseconds<old.nanoseconds)result.set(call,{...item,call,key:old?.key??String(result.size)})
    }
    return result
  }
  function matchedBudget(index,entry,args){
    if(!index?.size||!args.every(value=>typeof value==='boolean'||Number.isFinite(value)))return null
    const found=index.get(callName(entry.name,args))
    if(!found)return null
    // Link to the checked declaration outside the portable report. Neither
    // hand-entered values nor literals from the source travel with the JSON.
    return {ns:found.nanoseconds,span:found.span,path:entry.path,rev:S.space.docs.get(entry.path)?.rev}
  }
  function budgetRow(report,stats){
    const target=report.budget
    if(!target)return null
    const {outcome,misses,batches}=cr('profiler.checkBudget',report.raw.series,target.ns)
    const row=box('prReview prBudget',
      el('strong',outcome==='within'?'prWithin':'prUp',
        {within:'Within budget',missed:'Budget missed',short:'Too few batches'}[outcome]),
      span('','Full median '+ms(stats.median)+' · target < '+limitText(target.ns)),
      el('small','',outcome==='short'?'Record at least 8 batches':count(misses)+' of '+count(batches)+' batches at or above the limit'))
    row.title='Median of all warmed wall-time batches in this engine. An overrun is a warning and never blocks a save.'
    if(!stale(report)){
      const doc=S.space.docs.get(target.path)
      if(doc&&doc.rev===target.rev&&target.span)row.append(grow(),button('Open budget',()=>{
        const range=charRange(doc.source,target.span)
        return goTo(report,{doc,rev:target.rev,path:target.path,...range,line:doc.row(range.start)+1})
      },'textBtn'))
    }
    return row
  }
  async function setup(){
    const space=S.space
    const java=isJvm(activePath())
    if(!java&&activePath()?.endsWith('.cradle')){
      await checked()
      if(S.space!==space)return
    }
    const able=java?supportsHost('jvm'):!!S.targets?.length&&S.checked?.ok
    const external=supportsHost('profile')
    const nativeTarget=external&&supportsHost('nativeProfile')
    if(!nativeTarget&&mode==='native')mode='auto'
    const limit=(label)=>control(label,dropdown(label,[3,10,30,60].map(n=>[n,n+' seconds']),duration,value=>duration=Number(value)))
    const body=box('modalBody prSetup')
    const back=history.length?button('Recordings',open,'secondary','back'):button('Cancel',closeDialog,'secondary')
    const start=button(java?'Start JFR':'Record',record,'primary','play')
    start.disabled=!able||java&&jvm.running
    const error=box('prError')
    error.hidden=true
    const foot=box('modalFoot',importButton(),baselinesButton(),grow(),back,start)
    const hero=box('prHero',icon('pulse'),box('',
      el('strong','',java?'Profile the running application':'Measure a Cradle function'),
      msg(java?'Record stacks, allocations, waits, slow I/O, CPU load and memory in the launched JVM.':
        nativeTarget?'Time warmed batches in a worker or sample a compiled Mac executable.':
        'Time warmed batches in an isolated worker, then inspect a separate trace of one call.')))
    body.append(hero)
    let entry,budgets,inputs=[]
    if(java){
      if(!able)body.append(msg('JFR recording requires the desktop app. Open an exported recording to explore it here.','warning'))
      else if(jvm.running)body.append(msg(external?'A JVM is already running. Use Attach to JVM below to sample it in place.':'Stop the current JVM process first, then reopen the profiler.','warning'))
      body.append(limit('Recording limit'),
        msg('Uses the current JVM run configuration. A Gradle project builds first. Only the application JVM is recorded.'),
        msg('Raw JFR data can contain file paths and socket addresses. Impulse excludes these fields from reports and deletes its temporary file.','prHint'),
        msg('The app runs until it exits or reaches the limit. Stop ends the process and discards the recording.','prHint'))
      if(able)foot.insertBefore(button('Configure',()=>{closeDialog();return jvm.configure()},'soft','knobs'),back)
    }else if(able){
      const chosen=[lastTarget,S.selected,...S.targets].find(name=>S.targets.includes(name))
      const target=dropdown('Profile target',S.targets,chosen,setTarget)
      const engine=dropdown('Execution engine',[
        ['auto','Automatic · prefer direct WebAssembly'],
        ['wasm','Direct WebAssembly export'],
        ['worker','Compiler worker · include dispatch'],
        ...(nativeTarget?[['native','Native executable · Apple Clang']]:[])
      ],mode,value=>{mode=value;updateEngine()})
      const args=box('prArguments')
      const hint=msg('','prHint')
      budgets=budgetIndex()
      let preset
      function syncBudget(){
        if(!preset)return
        let match
        // Limit live parsing to scalar entries that could match a budget.
        // A megabyte-scale JSON list should never be parsed on each edit.
        if(inputs.every((field,i)=>field.value.length<=128&&entry.params[i].type!=='text')){
          try{
            const values=inputs.map(field=>JSON.parse(field.value))
            if(values.every(value=>typeof value==='boolean'||Number.isFinite(value)))match=budgets.get(callName(entry.name,values))
          }catch{}
        }
        preset.value=match?.key??'custom'
      }
      if(budgets.size){
        const choices=[...budgets.values()]
        preset=reportPicker('Performance budget',[['custom','Custom inputs'],
          ...choices.map(item=>[item.key,item.call+' < '+limitText(item.nanoseconds)])],'custom',key=>{
          if(key==='custom'){
            inputs[0]?.focus()
            inputs[0]?.select()
            syncBudget()
            return
          }
          const item=choices[Number(key)]
          target.value=item.symbol
          setTarget(item.symbol,item.args)
        })
        args.addEventListener('input',syncBudget)
      }
      function updateEngine(){
        let problem=''
        if(mode==='native'){
          if(!['pub','tool'].includes(entry.kind))problem='Select a public function. Use export { '+shortName(entry.name)+' } to give it a native entry point.'
          else if(entry.parallel||(entry.effects||[]).some(effect=>effect!=='simulation'&&!effect.startsWith('host math ')))
            problem='Select a function without shared state, services or parallel effects.'
          else if(entry.params.length>64||![entry.type,...entry.params.map(p=>p.type)].every(type=>['bool','number','f64'].includes(type)))
            problem='Use up to 64 numeric or boolean inputs and a numeric or boolean return type.'
        }
        hint.textContent=mode==='native'?
          'Runs trusted code twice using Apple Command Line Tools. The release run measures wall time, CPU and peak memory. A second build samples instruction locations.':
          'Use plain text for strings and JSON for other inputs. Only pure functions can be repeated. Arguments and return values stay out of the report.'
        inputError(error,problem)
        start.disabled=!!problem
      }
      function setTarget(name,values){
        entry=symbolNamed(name)
        inputs=entry.params.map((p,i)=>{
          const value=S.runArgs[name]?.[i]??defaultValue(p)
          const input=field(p.name,values?scalar(values[i]):p.type==='text'?value:JSON.stringify(value),p.type==='text'?'Text':'JSON')
          input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();start.click()}}
          return input
        })
        args.replaceChildren(highlighted(entry.signature),...inputs.map((input,i)=>
          control(entry.params[i].name+' · '+entry.params[i].type,input)))
        syncBudget()
        updateEngine()
      }
      setTarget(chosen)
      if(preset)body.append(control('Performance budget',preset))
      body.append(control('Function',target),args,control('Execution engine',engine),hint)
    }else body.append(msg('Open a checked Cradle function or a Java or Kotlin project to record. You can also open an existing report.','warning'))
    const generation=S.generation
    if(external){
      const choices=box('prExternal',el('strong','','Running JVMs and saved recordings'))
      if(!java)choices.append(limit('Attach duration'))
      choices.append(box('row',button('Attach to JVM',()=>collect('attach'),'soft','pulse'),
        button('Heap histogram',()=>collect('histogram'),'soft'),button('Open JFR',()=>collect('open'),'soft','folder'),
        button('Open HPROF',()=>collect('heap'),'soft','folder')),
        msg('Choose a local process or file in the desktop app. A histogram can briefly pause the JVM. Open a heap dump to see what keeps objects alive.'))
      body.append(choices)
    }
    body.append(error)
    modal('New recording',body,foot,'prDialog prSetupDialog')
    async function collect(action,params={},budget=null){
      const session=crypto.randomUUID?.()||String(Date.now())
      const native=action==='native'
      const busy=box('prBusy',icon('pulse'),el('strong','',native?'Profile '+params.entry:action==='heap'?'Analyze a heap dump':action==='open'?'Open a JFR file':action==='attach'?'Attach to JVM':'Heap histogram'),
        msg(native?'Confirm in Impulse to build, measure and sample this snapshot. Cancel discards the recording.':
          action==='heap'?'Choose a local .hprof file. Impulse analyzes the object graph in a private copy and removes the copy afterward.':
          action==='open'?'Choose a local recording to analyze.':action==='attach'?
          'Choose a JVM to record for '+duration+' seconds. Cancel stops this recording and leaves the application running.':
          'Choose a JVM to collect counts and shallow sizes for all objects. This can briefly pause the application.'))
      const cancel=button('Cancel',closeDialog,'secondary','stop')
      modal('Profiler',busy,box('modalFoot',cancel),'prDialog prSetupDialog')
      const task=pending={dispose(){host.request('profile',{session,action:'cancel'}).catch(()=>{})}}
      finishDialog=()=>{if(pending===task){pending=null;task.dispose()}}
      cancel.focus()
      try{
        const data=await host.request('profile',{session,action,...action==='attach'?{seconds:duration}:params})
        if(pending!==task||space!==S.space)return
        if(!data){pending=null;return setup()}
        if(native){
          if(generation!==S.generation||!S.checked?.revision||S.checked.revision!==data.revision||params.entry!==data.entry)
            throw Error('The compiled snapshot differs from the editor. Check the compiler version and record again.')
          if(data.route!=='native'||!Array.isArray(data.work))throw Error('Missing native CPU samples.')
          const symbols=new Map(S.symbols.map(symbol=>[symbol.name,symbol]))
          // The Mac resolves addresses to slots. Only this revision of the
          // checked canvas can turn them into editor expression locations.
          for(const item of data.work){
            item.spans=item.path.map((name,i)=>symbols.get(name)?.blocks?.[item.slots[i]]?.span??null)
          }
          data.failed=S.tests.filter(test=>!test.passed).length
          lastTarget=params.entry
        }
        const raw=parseReport(JSON.stringify(data))
        finishDialog=null
        receive(raw,generation,0,action==='open'||action==='heap',budget)
        pending=null
      }catch(err){
        if(pending!==task||space!==S.space)return
        pending=null
        modal('Recording stopped',box('modalBody',msg(errorText(err),'warning')),
          box('modalFoot',button('Close',closeDialog,'secondary'),button('Change settings',setup,'primary','knobs')),
          'prDialog prSetupDialog')
      }
    }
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
      const budget=matchedBudget(budgets,entry,args)
      if(mode==='native'){
        const invalid=args.findIndex((value,i)=>entry.params[i].type==='bool'?typeof value!=='boolean':!Number.isFinite(value))
        if(invalid>=0){
          inputs[invalid].focus()
          return inputError(error,'Enter '+(entry.params[invalid].type==='bool'?'true or false':'a finite number')+' for '+entry.params[invalid].name+'.')
        }
        return collect('native',{files:S.context.files,entry:entry.name,arguments:args},budget)
      }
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
        receive(raw,generation,0,false,budget)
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
    if(raw.format===HPROF){
      const r=pick(raw,'format entry idBytes objects reachable edges roots unresolved skipped payload livePayload typeCount labels nodes ranked classes trimmedPaths')
      const limit=256*1024*1024
      check(r.entry==='Imported heap dump'&&[4,8].includes(r.idBytes)&&integer(r.objects,1,1500000)&&
        integer(r.reachable,1,r.objects)&&integer(r.edges,r.reachable,8000000)&&integer(r.roots,1,Math.min(500000,r.edges))&&
        integer(r.unresolved,0,limit)&&integer(r.skipped,0,limit)&&integer(r.payload,0,limit)&&
        integer(r.livePayload,0,r.payload)&&integer(r.typeCount,1,r.objects))
      check(list(r.labels,Math.min(10000,r.typeCount),name=>label(name)&&name.length<=166&&
        /^(?:class )?[A-Za-z0-9_$.]+(?:\[\])*$/.test(name))&&new Set(r.labels).size===r.labels.length)
      const type=id=>integer(id,0,r.labels.length-1),index=id=>integer(id,0,r.nodes.length-1)
      check(list(r.nodes,Math.min(18000,r.reachable),a=>tuple(a,8)&&type(a[0])&&integer(a[1],0,r.livePayload)&&
        integer(a[2],a[1],r.livePayload)&&integer(a[3],1,r.reachable)&&integer(a[4],-2,r.nodes.length-1)&&
        integer(a[5],-2,r.nodes.length-1)&&integer(a[6],a[5]===-1?0:9,a[5]===-1?8:18)&&integer(a[7],0,a[3]-1)))
      check(list(r.ranked,2000,index)&&r.ranked.length===Math.min(2000,r.reachable)&&new Set(r.ranked).size===r.ranked.length)
      check(list(r.classes,3000,a=>tuple(a,7)&&type(a[0])&&integer(a[1],1,r.objects)&&integer(a[2],0,a[1])&&
        integer(a[3],0,r.payload)&&integer(a[4],0,r.livePayload)&&integer(a[5],a[2],r.reachable)&&
        (a[2]?index(a[6])&&r.nodes[a[6]][0]===a[0]&&a[4]>=r.nodes[a[6]][2]:a[6]===-1&&a[4]===0&&a[5]===0)))
      check(r.classes.length===Math.min(3000,r.typeCount)&&new Set(r.classes.map(a=>a[0])).size===r.classes.length)
      for(const [column,total] of [[1,r.objects],[2,r.reachable],[3,r.payload]]){
        const sum=r.classes.reduce((n,a)=>n+a[column],0)
        check(r.classes.length===r.typeCount?sum===total:sum<=total)
      }
      // Parent domination is strict. Separately reject cycles in the path
      // to a GC root, without recursive traversal of user-supplied reports.
      const visited=new Uint8Array(r.nodes.length)
      let omitted=0
      for(const [i,a] of r.nodes.entries()){
        if(a[4]>=0)check(r.nodes[a[4]][3]>a[3]&&r.nodes[a[4]][2]>=a[2])
        if(a[4]===-2)omitted++
        if(a[5]===-2)omitted++
        if(a[5]===-1)check(a[4]===-1)
        if(visited[i])continue
        let at=i
        while(at>=0&&!visited[at]){visited[at]=1;at=r.nodes[at][5]}
        check(at<0||visited[at]===2)
        at=i
        while(at>=0&&visited[at]===1){visited[at]=2;at=r.nodes[at][5]}
      }
      check(r.trimmedPaths===omitted)
      return r
    }
    if(raw.format===HEAP){
      const report=pick(raw,'format entry instances bytes classCount classes')
      check(integer(report.instances,1)&&integer(report.bytes)&&integer(report.classCount,1,report.instances))
      check(list(report.classes,Math.min(16000,report.classCount),c=>
        tuple(c,3)&&label(c[0])&&c[0].length&&integer(c[1],1)&&integer(c[2])))
      check(report.classes.length&&new Set(report.classes.map(c=>c[0])).size===report.classes.length)
      const remaining=report.classCount-report.classes.length
      const total=i=>report.classes.reduce((sum,c)=>sum+c[i],0)
      check(remaining?report.instances>=total(1)+remaining&&report.bytes>=total(2):
        report.instances===total(1)&&report.bytes===total(2))
      return report
    }
    if(raw.format===JFR){
      const report=pick(raw,'format entry wallMs limitSeconds limited bucketMs spanMs samples nativeSamples allocationEvents allocatedBytes dropped trimmed frames stacks types bins points')
      check(['wallMs','limitSeconds','spanMs','samples','nativeSamples','allocationEvents','allocatedBytes','dropped','trimmed'].every(key=>number(report[key])))
      if('origin' in raw){
        check(['file','attached'].includes(raw.origin))
        report.origin=raw.origin
      }
      const file=report.origin==='file',unit=report.bucketMs
      check(typeof report.limited==='boolean'&&integer(unit,250,file?7500:250)&&unit%250===0&&
        (file?report.limitSeconds===0&&report.spanMs<=3600000:[3,10,30,60].includes(report.limitSeconds)))
      check(list(report.types,6000,label)&&list(report.frames,6000,f=>
        tuple(f,4)&&label(f[0])&&label(f[1])&&label(f[2])&&integer(f[3],-2,0x7fffffff)))
      check(list(report.stacks,8000,s=>list(s,96,id=>integer(id,0,report.frames.length-1))))
      check(report.stacks.reduce((n,s)=>n+s.length,0)<=135000)
      check(list(report.bins,500,(b,i)=>tuple(b,13)&&integer(b[0],0,499*unit)&&b[0]%unit===0&&
        (!i||report.bins[i-1][0]<b[0])&&b.every((v,k)=>k===5?(b[6]>0?number(v)&&v<=2:v===-1):
          integer(v,k>=7&&k<=9?-1:0))))
      check(list(report.points,30000,p=>tuple(p,7)&&integer(p[0],0,report.bins.length-1)&&integer(p[1],0,2)&&
        integer(p[2],-1)&&integer(p[3],-1,report.stacks.length-1)&&integer(p[4],-1,report.types.length-1)&&
        integer(p[5],1)&&integer(p[6])))
      check(integer(report.points.reduce((s,p)=>s+p[5],0))&&integer(report.points.reduce((s,p)=>s+p[6],0)))
      if('waits' in raw){
        check(list(raw.waits,6000,w=>tuple(w,8)&&integer(w[0])&&integer(w[1],1)&&w[0]+w[1]<=500*unit*1e6&&
          integer(w[2],0,3)&&integer(w[3],-1)&&integer(w[4],-1)&&integer(w[5],0,report.stacks.length-1)&&
          integer(w[6],-1,report.types.length-1)&&integer(w[7],0,1)))
        check(integer(raw.droppedWaits))
        report.waits=raw.waits
        report.droppedWaits=raw.droppedWaits
      }
      if('io' in raw){
        check(list(raw.io,6000,x=>tuple(x,7)&&integer(x[0],0,500*unit*1e6-1)&&integer(x[1],0,x[0])&&
          integer(x[2],0,3)&&integer(x[3],-1)&&integer(x[4],0,report.stacks.length-1)&&
          integer(x[5])&&integer(x[6],0,1)&&(!x[6]||x[2]%2===0&&x[5]===0)))
        check(integer(raw.io.reduce((sum,x)=>sum+x[5],0))&&integer(raw.droppedIO))
        report.io=raw.io
        report.droppedIO=raw.droppedIO
      }
      return report
    }
    check(raw.format===CRADLE)
    if(raw.route==='native'){
      const report=pick(raw,'format entry route series cpuSeries iterations compileMs peakRSS moduleBytes failed samples runnerSamples systemSamples unknownSamples work')
      const identifier=name=>typeof name==='string'&&/^(?:[a-zA-Z]\w{0,47}\.)?[a-zA-Z_]\w{0,159}$/.test(name)
      const location=s=>s===null||integer(s?.start,0,1048575)&&integer(s?.end,s.start+1,1048576)
      check(identifier(report.entry)&&number(report.compileMs)&&integer(report.peakRSS)&&integer(report.moduleBytes,1)&&integer(report.failed))
      check(integer(report.iterations,1,8388608)&&list(report.series,160,n=>number(n)&&n>0&&n<=15000)&&report.series.length)
      check(list(report.cpuSeries,160,n=>number(n)&&n<=15000)&&report.cpuSeries.length===report.series.length)
      check(['samples','runnerSamples','unknownSamples','systemSamples'].every(key=>integer(report[key],0,2048)))
      check(list(report.work,2048,item=>integer(item?.count,1,2048)&&list(item.path,128,identifier)&&item.path.length&&
        list(item.spans,128,location)&&item.path.length===item.spans.length))
      check(report.work.reduce((sum,item)=>sum+item.count,report.runnerSamples+report.unknownSamples+report.systemSamples)===report.samples)
      if('sampleMarks' in raw||'sampleSpanNs' in raw){
        const {sampleMarks:marks,sampleSpanNs:span}=raw
        check(integer(span,1,15e9)&&Array.isArray(marks)&&marks.length===report.samples)
        const totals=[report.unknownSamples,report.systemSamples,report.runnerSamples,...report.work.map(item=>item.count)]
        let last=0
        for(const point of marks){
          check(tuple(point,2)&&integer(point[0],last,span)&&integer(point[1],-3,report.work.length-1))
          last=point[0]
          check(--totals[point[1]+3]>=0)
        }
        check(totals.every(n=>n===0))
        report.sampleMarks=marks
        report.sampleSpanNs=span
      }
      if(['stackSamples','inlineSamples','partialStacks'].some(key=>key in raw)){
        const mapped=report.samples-report.runnerSamples-report.unknownSamples-report.systemSamples
        const linked=report.work.reduce((sum,item)=>sum+(item.path.length>1?item.count:0),0)
        check(integer(raw.stackSamples,0,linked)&&integer(raw.inlineSamples,0,linked)&&
          raw.stackSamples+raw.inlineSamples>=linked&&integer(raw.partialStacks,0,mapped))
        Object.assign(report,pick(raw,'stackSamples inlineSamples partialStacks'))
      }
      report.work=report.work.map(item=>({path:item.path,spans:item.spans.map(s=>s&&pick(s,'start end')),count:item.count}))
      check(JSON.stringify(report).length<=4194304)
      return report
    }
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
  function remember(raw,generation,exit,imported=false,budget=null,preserve=null){
    if(!raw||![JFR,CRADLE,HEAP,HPROF].includes(raw.format))throw Error('The profiler did not return a supported recording.')
    const report={raw,generation,exit,imported,budget,id:String(next++),time:new Date().toLocaleTimeString()}
    history.unshift(report)
    if(history.length>6){
      const index=history.length-(history.at(-1)===preserve?2:1)
      if(history.splice(index,1)[0]===pinned?.report)clearHeat()
    }
    return report
  }
  function receive(raw,generation,exit,imported=false,budget=null){
    const report=remember(raw,generation,exit,imported,budget)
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
        return {doc,path:symbol.path,start,end,line:doc.row(start)+1,rev:doc.rev,expression:!!span}
      }
    }
    // Resolve JVM binary names against the editor's declarations, including
    // package-private types, nested classes and Kotlin file facades. Cached
    // files can rule out a unique match, but cannot supply source text.
    const files=new Map(),declarations=new Map()
    const types=new Set(['class','record','interface','enum','object'])
    let budget=256*1024
    function bind(owner,doc){
      if(!files.has(owner))files.set(owner,doc)
      else if(files.get(owner)!==doc)files.set(owner,null)
    }
    for(const doc of S.space.docs.values()){
      if(!/\.(java|kt)$/.test(doc.path))continue
      let symbols=jvm.symbols(doc.path)
      // Opening an offline report can precede the first workspace scan.
      // Never start a workspace-sized synchronous reindex from this view.
      if(!symbols.length&&doc.loaded&&doc.source.length<=budget){
        budget-=doc.source.length
        symbols=jvmIndex.index(doc).symbols
      }
      for(const symbol of symbols){
        if(symbol.kind==='method'&&symbol.receiver)bind(symbol.receiver,doc)
        if(!types.has(symbol.kind))continue
        bind(symbol.name,doc)
        declarations.set(symbol.name,declarations.has(symbol.name)?null:symbol)
      }
    }
    const matches=new Map()
    const lookup=(name,line)=>{
      // A lambda or anonymous class can have only an enclosing declaration.
      const doc=files.get(files.has(name)?name:name.split('$')[0])
      if(!doc?.loaded){
        if(doc?.diskStamp&&(line>0||line==='type'&&declarations.has(name))&&!matches.has(doc.path))
          matches.set(doc.path,{doc,stamp:doc.diskStamp,size:doc.size})
        return null
      }
      if(line==='type'){
        const symbol=declarations.get(name)
        if(!symbol||symbol.path!==doc.path)return null
        const start=symbol.start,end=start+symbol.word.length
        if(doc.source.slice(start,end)!==symbol.word)return null
        return {doc,path:doc.path,start,end,line:doc.row(start)+1,rev:doc.rev}
      }
      if(line<=0||line>doc.starts.length)return null
      const start=doc.range(line),end=doc.end(line-1)
      return {doc,path:doc.path,start,end,line,rev:doc.rev}
    }
    lookup.matches=matches
    return lookup
  }
  // Opening an imported report never reads project files. The explicit load
  // action only accepts unambiguous declarations already in this project's
  // index. Report-provided strings never become filenames or disk requests.
  function offerSources(notices,report,matches,ready){
    notices.querySelector('.prLoadSources')?.remove()
    if(!matches?.size||!jvm.ensureSources||stale(report))return
    const space=S.space,generation=S.generation,active=current(),paths=[]
    let remaining=4*1024*1024
    for(const [path,{size}] of matches){
      if(!Number.isSafeInteger(size)||size<0||size>remaining)continue
      remaining-=size
      paths.push(path)
      if(paths.length>=64)break
    }
    const limit=count(paths.length)+(paths.length<matches.size?' of '+count(matches.size):'')
    const label='Load matched sources · '+limit
    const action=button(label,async()=>{
      const unchanged=()=>space===S.space&&generation===S.generation&&current()===active&&history.includes(report)
      const changed='Project changed. Reopen this recording to match sources.'
      const valid=(path,loaded)=>{
        const {doc,stamp,size}=matches.get(path),today=space.docs.get(path)
        return today?.diskStamp===stamp&&today.size===size&&(loaded?today.loaded&&!today.dirty:today===doc)
      }
      action.disabled=true
      action.textContent='Matching sources…'
      try{
        if(!unchanged()||!paths.every(path=>valid(path,false)))throw Error(changed)
        await jvm.ensureSources(paths)
        if(!action.isConnected)return
        if(!unchanged()||!paths.every(path=>valid(path,true)))throw Error(changed)
        ready()
      }catch(error){
        if(action.isConnected)action.replaceWith(msg(errorText(error),'warning'))
      }
    },'textBtn prLoadSources')
    action.disabled=!paths.length
    action.title=paths.length?'Read up to 64 matching Java and Kotlin files (4 MiB listed) to enable project filters and source jumps.':
      'Open files larger than 4 MiB directly in the editor.'
    notices.append(action)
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
  const cpuOf=values=>cr('profiler.processTime',values)
  const memoryOf=bins=>cr('profiler.memory',bins.map(b=>({
    cpu:b[5],observations:b[6],resident:b[7],before:b[8],after:b[9],
    collections:b[10],pause:b[11],longest:b[12]
  })))
  function prepare(report){
    const raw=report.raw,java=raw.format===JFR,lookup=sourceLookup(report)
    const lines=java?raw.frames.map(([owner,method,descriptor,line])=>({
      key:JSON.stringify([owner,method,descriptor]),name:owner+'.'+method,descriptor,
      loc:lookup(owner,line),line:line>0?line:-1
    })):null
    if(!java){
      const entries=new Map()
      const at=(name,span)=>{
        const key=JSON.stringify([name,span?.start,span?.end])
        if(!entries.has(key)){
          const loc=lookup(name,span)
          let site=''
          // Nested expressions can have the same starting column. Show
          // inclusive ranges so x*x and x*x + 1 remain distinguishable.
          if(span&&loc){
            const first=loc.start-loc.doc.range(loc.line)+1
            const row=loc.doc.row(loc.end-1)+1,last=loc.end-loc.doc.range(row)
            site=' · line '+loc.line+':'+first
            if(loc.end-loc.start>1)site+='–'+(row===loc.line?'':row+':')+last
          }else if(span)site=' · bytes '+span.start+'–'+(span.end-1)
          entries.set(key,{key,name:name+site,loc})
        }
        return entries.get(key)
      }
      if(raw.route==='native'){
        const work=raw.work.map(item=>({count:item.count,frames:item.path.map(name=>at(name)),
          sites:item.path.map((name,i)=>at(name,item.spans[i]))}))
        const external=new Map()
        for(const [id,name,n] of [[-2,'System libraries',raw.systemSamples],[-1,'Measurement loop',raw.runnerSamples],
          [-3,'Unresolved instructions',raw.unknownSamples]]){
          if(!n)continue
          const frames=[{name,key:'external:'+name,external:true}]
          external.set(id,work.length)
          work.push({count:n,frames,sites:frames})
        }
        const sampleBins=raw.sampleSpanNs?Math.ceil(raw.sampleSpanNs/sampleUnit):0
        if(sampleBins){
          for(const row of work)row.ticks=[]
          for(const [time,id] of raw.sampleMarks)
            work[id<0?external.get(id):id].ticks.push(Math.min(Math.floor(time/sampleUnit),sampleBins-1))
        }
        return {raw,java,work,sampleBins,timing:timingOf(raw.series),cpu:cpuOf(raw.cpuSeries)}
      }
      return {raw,java,timing:timingOf(raw.series),
        work:raw.work.map(item=>({...item,frames:raw.data?[at(item.symbol,item.span)]:item.path.map(name=>at(name))}))}
    }
    // JFR events may arrive out of order and quiet periods have no events.
    // Preserve the time axis with a gap, never invented CPU or heap values.
    const buckets=raw.bins.map(b=>Math.floor(b[0]/raw.bucketMs))
    const waits=(raw.waits||[]).map(([start,duration,kind,thread],id)=>({id,start,duration,kind,thread}))
    const transfers=(raw.io||[]).map(([finish,duration,kind,thread,,size],id)=>({id,finish,duration,kind,thread,size}))
    const unit=raw.bucketMs*1e6
    const last=transfers.reduce((n,x)=>Math.max(n,Math.floor(x.finish/unit)),buckets.at(-1)??0)
    const length=waits.reduce((n,w)=>Math.max(n,Math.ceil((w.start+w.duration)/unit)),last+1)
    const bins=Array.from({length},(_,i)=>[i*raw.bucketMs,0,0,0,0,-1,0,-1,-1,-1,0,0,0])
    raw.bins.forEach((b,i)=>bins[buckets[i]]=b)
    const classes=raw.types.map(objectName)
    const allocations=[...new Set(raw.points.filter(p=>p[1]===2).map(p=>classes[p[4]]||'Unresolved type'))].sort()
    return {raw,java,bins,buckets,lines,waits,transfers,unit,classes,allocations,memory:memoryOf(bins),matches:lookup.matches,
      hasProject:lines.some(frame=>frame.loc),
      threads:[...new Set([...raw.points.map(point=>point[2]),...waits.map(w=>w.thread),...transfers.map(x=>x.thread)])].sort((a,b)=>a-b),
      paths:raw.stacks.map(stack=>stack.map(id=>lines[id]).reverse())}
  }

  function distribute(wait,unit,visit,left=0,right=Infinity){
    const begin=Math.max(wait.start,left*unit),edge=Math.min(wait.start+wait.duration,(right+1)*unit)
    for(let i=Math.floor(begin/unit);i*unit<edge;i++)
      visit(i,Math.min(edge,(i+1)*unit)-Math.max(begin,i*unit))
  }

  // Keep sparse observations, never a thread × time × signal matrix. Even a
  // file with thousands of threads spends memory only on observed events.
  function threadActivity(source,state,chartOnly=false){
    const {start,end,thread,signal}=state
    const {unit,waits,raw}=source
    const blank=()=>[0,0,0,0,0]
    const result={series:source.bins.map(()=>0),events:0,rows:new Map(),totals:blank(),peaks:blank(),ranking:[]}
    const {series,rows,totals,peaks,ranking}=result
    function record(tid,kind,amount,events,point,wait){
      if(kind===signal)result.events+=events
      if(chartOnly)return
      let row=rows.get(tid)
      if(!row){
        row={id:tid,totals:blank(),events:blank(),points:[],waits:[]}
        rows.set(tid,row)
      }
      if(point)row.points.push(point)
      if(wait)row.waits.push(wait)
      row.totals[kind]+=amount
      row.events[kind]+=events
      totals[kind]+=amount
    }
    for(const point of raw.points){
      const [bin,kind,tid,,,events,bytes]=point
      if(thread!=='all'&&thread!==String(tid))continue
      const tick=source.buckets[bin],weight=kind===2?bytes:events
      if(kind===signal)series[tick]+=weight
      if(tick>=start&&tick<=end)record(tid,kind,weight,events,point)
    }
    if(signal>=3)for(const w of waits){
      if(thread!=='all'&&thread!==String(w.thread)||signal===4&&w.kind!==0)continue
      distribute(w,unit,(tick,ns)=>series[tick]+=ns)
    }
    if(chartOnly)return result
    if(waits.length){
      const spans=cr('profiler.blocked',waits,start*unit,(end+1)*unit,-1,thread==='all'?-2:Number(thread))
      for(const {id,weight} of spans){
        const w=waits[id]
        record(w.thread,3,weight,1,null,w)
        if(w.kind===0)record(w.thread,4,weight,1)
      }
    }
    result.buckets=row=>{
      const lanes=new Map()
      const add=(i,k,n)=>{
        const key=(i-start)*5+k
        lanes.set(key,(lanes.get(key)||0)+n)
      }
      for(const [bin,k,,,,events,bytes] of row.points)add(source.buckets[bin],k,k===2?bytes:events)
      for(const w of row.waits)distribute(w,unit,(tick,ns)=>{
        add(tick,3,ns)
        if(w.kind===0)add(tick,4,ns)
      },start,end)
      return lanes
    }
    let chunk=[]
    function rank(){
      if(chunk.length)ranking.push(...cr('profiler.threadRanking',chunk,totals[signal],signal))
      chunk=[]
    }
    for(const row of rows.values()){
      for(const [key,amount] of result.buckets(row))peaks[key%5]=Math.max(peaks[key%5],amount)
      const [javaSamples,nativeSamples,allocated,waiting,entering]=row.totals
      chunk.push({id:row.id,javaSamples,nativeSamples,allocated,waiting,entering})
      if(chunk.length===1200)rank()
    }
    rank()
    ranking.sort((a,b)=>b.amount-a.amount||a.id-b.id)
    return result
  }

  // Aggregate equal paths before walking them. Inclusive cost counts a
  // recursive method just once per sample. The flame graph keeps every level.
  // Retain the descriptor to distinguish overloads. JFR's negative line
  // numbers and zero represent unknown positions, never actual source lines.
  const lineKey=(frame,line)=>frame.key+'#'+line
  const projectKey=frame=>frame.methodKey?frame.key:lineKey(frame,frame.line)
  const projectLabel=frame=>frame.methodKey?frame.name:frame.name+(frame.line>0?':'+frame.line:' · no line')
  function pathsPerLine(source){
    if(!source.pathsPerLine){
      const mapped=source.lines.map(frame=>({...frame,methodKey:frame.key,
        key:lineKey(frame,frame.line),name:frame.name+(frame.line>0?':'+frame.line:' · no line')}))
      source.pathsPerLine=source.raw.stacks.map(stack=>stack.map(id=>mapped[id]).reverse())
    }
    return source.pathsPerLine
  }
  function aggregate(source,state,withTree=false,visit=null){
    const {java,raw}=source
    const {metric,thread,start,end,reverse,scope}=state
    const kind=metric==='java'?0:metric==='native'?1:2
    const rows=new Map(),root={total:0,children:new Map(),depth:0}
    const project=java&&state.view==='project'
    const shape={rows,root,events:0,mapped:0,series:java?source.bins.map(()=>0):raw.series}
    let branchCount=0
    const increment=(map,key,value)=>map.set(key,(map.get(key)||0)+value)
    // Match the method descriptor as well as its owner and name. Recursive
    // stacks retain every caller, anchored at the innermost matching frame.
    // A sample contributes once, even if it visits the same method repeatedly.
    const pivot=path=>!scope?(reverse?path.length-1:0):
      state.leaf?(path.at(-1)?.key===scope.key?path.length-1:-1):
      path.findLastIndex(frame=>frame.key===scope.key)
    const paths=state.byLine?pathsPerLine(source):source.paths
    const through=java&&scope?paths.map(path=>pivot(path)>=0):null
    // Attribute a stack once, to its deepest resolvable source line. A
    // library leaf is still measured there, never counted as project self.
    function attribute(path,weight,events){
      const at=path.findLastIndex(frame=>frame.loc)
      if(at===-1)return
      const frame=path[at],key=projectKey(frame)
      shape.mapped+=weight
      let row=rows.get(key)
      if(!row){
        row={...frame,key,name:projectLabel(frame),own:0,total:0,count:0,atLine:0,below:0,
          sites:new Map(),leaves:new Map(),callers:new Map(),callees:new Map()}
        rows.set(key,row)
      }
      row.own+=weight;row.total+=weight;row.count+=events
      row.sites.set(row.loc,row.total)
      if(at===path.length-1){row.atLine+=weight;return}
      row.below+=weight
      const leaf=path.at(-1),end=projectKey(leaf)
      let branch=row.leaves.get(end)
      if(!branch){
        branch={key:end,name:projectLabel(leaf),descriptor:leaf.descriptor,weight:0}
        row.leaves.set(end,branch)
      }
      branch.weight+=weight
    }
    function accept(path,weight,events){
      const origin=pivot(path)
      if(!path.length||origin<0)return
      root.total+=weight
      shape.events+=events
      if(visit){visit(path,weight,events);return}
      if(project){attribute(path,weight,events);return}
      const seen=new Set(),countLines=java&&!state.byLine&&metric!=='types'
      const seenLines=countLines?new Set():null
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
        let countSite=true
        if(countLines&&frame.line){
          // The same recursive stack may visit two distinct lines of a
          // method. Count a given line only once per sample, including when
          // it occurs on the branch and at the leaf.
          row.lines??=new Map()
          const line=frame.line
          if(!row.lines.has(line))row.lines.set(line,{line,total:0,own:0})
          const site=row.lines.get(line)
          countSite=!seenLines.has(site)
          if(countSite){site.total+=weight;seenLines.add(site)}
          if(at===path.length-1)site.own+=weight
        }
        if(frame.loc&&countSite){
          increment(row.sites,frame.loc,weight)
          if(!row.loc||row.sites.get(frame.loc)>row.sites.get(row.loc))row.loc=frame.loc
        }
        if(caller){
          increment(row.callers,caller.key,weight)
          increment(caller.callees,key,weight)
        }
        caller=row
        if(!parent)continue
        const branch=path[origin+(reverse?-at:at)]
        if(!branch){parent=null;continue}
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
        if(at===(reverse?origin:path.length-1-origin))child.terminal+=weight
        parent=child
      }
    }
    if(metric==='wait'){
      const {unit}=source
      const waits=through?source.waits.filter(w=>through[raw.waits[w.id][5]]):source.waits
      const category=Number(state.waitKind)
      const lower=start*unit,upper=Math.min(end+1,shape.series.length)*unit
      // The time plot always spans the recording. Distribute long waits over
      // their actual time intervals, including any quiet intermediate bins.
      for(const w of waits){
        if(category>=0&&category!==w.kind||thread!=='all'&&thread!==String(w.thread))continue
        distribute(w,unit,(tick,ns)=>shape.series[tick]+=ns)
      }
      const spans=cr('profiler.blocked',waits,lower,upper,category,thread==='all'?-2:Number(thread))
      shape.threads=new Map()
      for(const {id,weight} of spans){
        const event=source.waits[id]
        const [,,,,peer,stack,type,timedOut]=raw.waits[id]
        const path=paths[stack]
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
    }else if(metric==='io'){
      const transfers=through?source.transfers.filter(x=>through[raw.io[x.id][4]]):source.transfers
      const ranks=cr('profiler.transfers',transfers,Number(state.ioKind),thread==='all'?-2:Number(thread),state.ioMeasure,state.ioOrder)
      shape.transfers=[]
      shape.duration=shape.size=0
      const grouped=new Map()
      for(const {id,amount} of ranks){
        const x=source.transfers[id],tick=Math.floor(x.finish/source.unit)
        shape.series[tick]+=amount
        if(tick<start||tick>end)continue
        const stack=raw.io[id][4],eof=raw.io[id][6],path=paths[stack]
        shape.transfers.push({...x,path,eof})
        shape.duration+=x.duration
        shape.size+=x.size
        const entry=grouped.get(stack)||{weight:0,events:0}
        entry.weight+=amount
        entry.events++
        grouped.set(stack,entry)
      }
      for(const [id,{weight,events}] of grouped){
        const path=paths[id]
        accept(path?.length?path:[{key:'?',name:'Stack unavailable'}],weight,events)
      }
    }else if(java){
      const grouped=new Map()
      for(const [bin,type,tid,stack,object,events,bytes] of raw.points){
        if(type!==kind||thread!=='all'&&thread!==String(tid)||through&&!through[stack])continue
        if(metric==='alloc'&&state.object&&state.object!==(source.classes[object]||'Unresolved type'))continue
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
        const stack=paths[item.stack]
        let path=stack?.length?stack:[{key:'?',name:'Stack unavailable'}]
        if(metric==='types'){
          const name=source.classes[item.object]||'Unresolved type'
          path=[...path,{key:'type:'+name,name,type:true}]
        }
        accept(path,item.weight,item.events)
      }
    }else if(state.clock==='samples'&&source.sampleBins){
      shape.series=new Array(source.sampleBins).fill(0)
      for(const item of source.work){
        const path=metric==='sites'?item.sites:item.frames
        if(pivot(path)<0)continue
        let weight=0
        for(const tick of item.ticks){
          shape.series[tick]++
          if(tick>=start&&tick<=end)weight++
        }
        if(weight)accept(path,weight,weight)
      }
    }else{
      for(const item of source.work)accept(metric==='sites'?item.sites:item.frames,
        metric==='ops'?item.operations:item.count,item.count)
    }
    return shape
  }
  function compatible(a,b){
    if(a.raw.format===HPROF&&(a.raw.idBytes!==b.raw.idBytes||[a,b].some(item=>item.raw.typeCount!==item.raw.classes?.length)))return false
    if(a.raw.format===HEAP&&[a,b].some(item=>item.raw.classCount!==item.raw.classes?.length))return false
    return a!==b&&a.raw.entry===b.raw.entry&&a.raw.format===b.raw.format&&
      a.raw.route===b.raw.route&&a.raw.data===b.raw.data
  }
  // A JFR sample, a histogram entry and a dominator carry different units.
  // Only their class names are comparable. Index reports lazily and let
  // eviction from the six-item recording history also retire each index.
  const classesByReport=new WeakMap()
  function classIndex(raw){
    if(classesByReport.has(raw))return classesByReport.get(raw)
    const index=new Map()
    if(raw.format===JFR){
      const types=raw.types.map(objectName)
      for(const [,kind,,,type,n,weight] of raw.points){
        if(kind!==2||type<0)continue
        const key=types[type]
        if(!index.has(key))index.set(key,{samples:0,estimated:0})
        const record=index.get(key)
        record.samples+=n;record.estimated+=weight
      }
    }else if(raw.format===HEAP){
      for(const [name,total,shallow] of raw.classes)index.set(objectName(name),{total,shallow})
    }else if(raw.format===HPROF){
      for(const [type,objects,live,payload,retained,covered] of raw.classes)index.set(raw.labels[type],{objects,live,payload,retained,covered})
    }
    classesByReport.set(raw,index)
    return index
  }
  function relatedClasses(drawer,report,name){
    if(!name||name==='Unresolved type'||name.startsWith('class ')||/^unresolved(?:\[\])*$/.test(name))return
    const section=box('prLinks prRelated',small('Matching class in other recordings'),code(name))
    let linked=false
    for(const [format,label,action] of [
      [JFR,'Allocation recording','View allocation sites'],
      [HEAP,'Histogram recording','View heap counts'],
      [HPROF,'Dominator recording','View retained objects']
    ]){
      if(report.raw.format===format)continue
      const peers=history.filter(item=>item.raw.format===format&&classIndex(item.raw).has(name))
      if(!peers.length)continue
      linked=true
      peers.sort((a,b)=>Number(b.raw.entry===report.raw.entry)-Number(a.raw.entry===report.raw.entry))
      let peer=peers[0]
      const pretty=item=>'#'+item.id+' · '+item.raw.entry+' · '+item.time
      const summary=msg('')
      function select(id){
        peer=peers.find(item=>item.id===id)
        const row=classIndex(peer.raw).get(name)
        summary.textContent=format===JFR?events(row.samples)+' · '+bytes(row.estimated)+' estimated allocation':
          format===HEAP?count(row.total)+' objects · '+bytes(row.shallow)+' shallow':
          count(row.live)+' reachable · '+bytes(row.retained)+' retained payload'
      }
      const picker=peers.length>1?dropdown(label,peers.map(item=>[item.id,pretty(item)]),peer.id,select):small(pretty(peer))
      select(peer.id)
      section.append(box('prMatch',picker,summary,button(action,()=>view(peer,name),'soft','forward')))
    }
    if(linked)drawer.append(section,msg('Names can match across JVMs and class loaders. Confirm the workload. Individual objects cannot be matched.'))
  }
  function growthAction(report){
    const {format,entry,idBytes}=report.raw
    const peers=history.filter(item=>item.raw.format===format&&item.raw.entry===entry&&
      (format!==HPROF||item.raw.idBytes===idBytes)).reverse()
    const action=button('Investigate growth',()=>growthView(report,peers),'textBtn','compare')
    action.disabled=peers.length<3
    action.title=action.disabled?'Open three or more '+(format===HPROF?'heap dumps with matching ID widths':'histograms for this entry')+' to find growth over time.':
      'Compare '+peers.length+' snapshots by class. Check the order of captures before interpreting changes.'
    return action
  }
  // An investigation holds only class names and controls. Each new set of
  // reports invalidates the old selection and releases the previous index.
  function growthView(report,peers){
    const dump=report.raw.format===HPROF
    const labels=dump?{retained:'Retained payload',live:'Reachable',covered:'Covered objects',objects:'Instances',payload:'Own payload'}:
      {shallow:'Shallow size',total:'Objects'}
    const ids=peers.map(item=>item.id),signature=ids.join(',')
    if(investigation?.signature!==signature)investigation={
      signature,order:ids.slice(),disabled:new Set(),metric:Object.keys(labels)[0],pattern:'steady',minimum:0,query:'',selected:''
    }
    const state=investigation
    const index=new Map(peers.map(item=>[item.id,item]))
    const toolbar=box('prToolbar',button('Back to #'+report.id,()=>view(report),'secondary','back'),
      tag(dump?'Heap dominators':'Heap histograms'),grow(),
      button('Reverse order',()=>{state.order.reverse();order()},'soft','compare'),
      button('Reset order',()=>{state.order=ids.slice();state.disabled.clear();order()},'soft'))
    const notices=box('prNotices',msg('Initially ordered by opening time. Set the capture order and exclude unrelated workloads. Growth alone does not establish a leak.'))
    const sequence=box('prSequence')
    const metric=dropdown('Growth measure',Object.entries(labels),state.metric,value=>{
      state.metric=value;state.minimum=0;minimum.replaceChildren(...limits());compute()
    })
    const pattern=dropdown('Growth pattern',[['steady','Every step'],['repeat','Rises with plateaus'],['net','Net increase'],['recovery','Fell from peak']],state.pattern,value=>{
      state.pattern=value;compute()
    })
    const isBytes=()=>['payload','retained','shallow'].includes(state.metric)
    const limits=()=>[new Option('Any amount','0'),...(isBytes()?[1024,65536,1048576,16777216]:[10,100,1000,10000])
      .map(n=>new Option('≥ '+(isBytes()?bytes(n):count(n)),n))]
    const minimum=dropdown('Minimum change',[],0,value=>{state.minimum=Number(value);compute()})
    minimum.append(...limits());minimum.value=String(state.minimum)
    const search=field('Filter growth classes',state.query,'Filter classes','search')
    search.className='prQuery';search.maxLength=400
    let queryTask,epoch=0
    search.oninput=()=>{
      state.query=search.value
      clearTimeout(queryTask);queryTask=setTimeout(compute,90)
    }
    search.onkeydown=e=>{
      if(e.key==='Escape'&&search.value){e.preventDefault();e.stopPropagation();state.query=search.value='';compute()}
      if(e.key==='Enter')compute()
    }
    const filters=box('prViewBar',metric,pattern,minimum,grow(),search)
    const table=box('prResults prGrowth'),drawer=box('prInspect'),context=box('prContext')
    const main=box('prMain',box('prCenter',filters,table),drawer)
    modal('Profiler  ·  Investigate heap growth',box('prContent',toolbar,notices,sequence,main,context),null,'prDialog prReport')
    finishDialog=()=>{epoch++;clearTimeout(queryTask)}
    order()
    function order(){
      sequence.replaceChildren()
      for(const [i,id] of state.order.entries()){
        const item=index.get(id)
        const include=field('Include recording #'+id,'','','checkbox')
        include.checked=!state.disabled.has(id)
        const position=dropdown('Position of #'+id,ids.map((_,i)=>[i+1,String(i+1)]),i+1,value=>{
          state.order.splice(i,1)
          state.order.splice(Number(value)-1,0,id)
          order()
          sequence.querySelector('[aria-label="Position of #'+id+'"]')?.focus()
        })
        const step=box('prStep',position,el('label','prCheck',include,'#'+id),small(item.time))
        step.title='#'+id+' · '+item.raw.entry+' · opened '+item.time
        include.onchange=()=>{
          if(include.checked)state.disabled.delete(id)
          else state.disabled.add(id)
          step.classList.toggle('prOmit',!include.checked)
          compute()
        }
        step.classList.toggle('prOmit',!include.checked)
        sequence.append(step)
      }
      compute()
    }
    async function compute(){
      const job=++epoch
      clearTimeout(queryTask)
      const records=state.order.filter(id=>!state.disabled.has(id)).map(id=>index.get(id))
      drawer.replaceChildren();context.replaceChildren()
      if(records.length<3){
        table.replaceChildren(blank('Choose at least three snapshots','Include additional recordings to measure repeated changes.'))
        return
      }
      const {metric,pattern,minimum}=state
      const unit=isBytes()?bytes:count
      const amount=n=>(n>0?'+':n<0?'−':'')+unit(Math.abs(n))
      const color=n=>n>0?'prUp':n<0?'prDown':''
      const recovery=pattern==='recovery'
      const first=records[0],last=records.at(-1)
      const query=state.query.toLowerCase().trim()
      const snapshots=records.map(item=>classIndex(item.raw))
      const complete=records.map(({raw})=>raw.classes.length===(dump?raw.typeCount:raw.classCount))
      const names=new Set(),ambiguous=new Set()
      for(const [i,snapshot] of snapshots.entries()){
        for(const name of snapshot.keys())names.add(name)
        if(snapshot.size!==records[i].raw.classes.length){
          const seen=new Set()
          for(const [value] of records[i].raw.classes){
            const name=dump?records[i].raw.labels[value]:objectName(value)
            if(seen.has(name))ambiguous.add(name)
            seen.add(name)
          }
        }
      }
      const rows=[],ranked=[]
      let omitted=0,since=performance.now(),chunk=[]
      table.replaceChildren(blank('Comparing '+count(names.size)+' class names'))
      function score(){
        for(const value of cr('profiler.growth',chunk,pattern,minimum))ranked.push(value)
        chunk=[]
      }
      for(const name of names){
        if(!name.toLowerCase().includes(query))continue
        // A missing row in a capped report says nothing about its size.
        // Mixing such rows into a growth series creates false positives.
        if(ambiguous.has(name)||snapshots.some((map,i)=>!complete[i]&&!map.has(name))){omitted++;continue}
        const values=snapshots.map(map=>map.get(name)?.[metric]??0)
        chunk.push({id:rows.length,values})
        rows.push({name,values})
        if(chunk.length<256)continue
        score()
        if(performance.now()-since>12){
          await new Promise(resolve=>setTimeout(resolve,0))
          if(epoch!==job)return
          since=performance.now()
        }
      }
      if(chunk.length)score()
      ranked.sort((a,b)=>b.amount-a.amount||a.id-b.id)
      const columns=box('prColumns',span('','Class · '+count(ranked.length)),span('','Trend'),
        span('',recovery?'Peak':'First'),span('','Last'),span('',recovery?'From peak':'Change'))
      const list=box('prList prScroll')
      table.replaceChildren(columns,list)
      context.replaceChildren(msg(labels[metric]+' · '+count(records.length)+' snapshots · '+count(rows.length)+(rows.length===1?' class':' classes')+' checked'),
        msg(({steady:'Increased at every step.',repeat:'Increased at least twice with no decreases.',net:'Ended above the first snapshot.',recovery:'Ended below the peak.'})[pattern]))
      if(omitted||complete.includes(false))context.append(msg('Partial or ambiguous data · '+count(omitted)+' matching '+(omitted===1?'name':'names')+' omitted. Missing values in partial reports are unknown.','warning'))
      if(!ranked.length){
        list.append(blank('No matching pattern','Try another measure, reduce the minimum change or review the capture order.'))
        return
      }
      const lookup=sourceLookup(last)
      const current=ranked.find(r=>rows[r.id].name===state.selected)||ranked[0]
      function select(rank){
        const {name,values}=rows[rank.id]
        state.selected=name
        for(const node of list.querySelectorAll('.prItem'))node.setAttribute('aria-pressed',String(Number(node.dataset.index)===rank.id))
        const peak=values.indexOf(rank.peak)
        const bars=cr('profiler.snapshotBars',values,values[0])
        const trend=box('prGrowthTrend')
        for(const [i,item] of records.entries()){
          const delta=values[i]-values[Math.max(0,i-1)]
          const meter=span('prMeter');meter.style.width=bars[i].width+'%'
          const line=button('',()=>view(item,name),'prGrowthStep')
          line.disabled=!snapshots[i].has(name)
          line.setAttribute('aria-label','Inspect class in #'+item.id)
          line.title='#'+item.id+' · '+count(values[i])+(unit===bytes?' B':'')+(line.disabled?' · Absent':' · Inspect class')
          line.append(small('#'+item.id),span('prSnapshotBar',meter),span('',unit(values[i])),span(color(delta),i?amount(delta):'—'))
          trend.append(line)
        }
        const facts=box('prFacts',box('prFact',small('Net change'),el('strong',color(rank.net),amount(rank.net))),
          box('prFact',small('Peak · #'+records[peak].id),el('strong','',unit(rank.peak))))
        const flat=rank.steps-rank.rises-rank.falls
        drawer.replaceChildren(box('prIdentity',small(labels[metric]),code(name)),facts,trend,
          msg(rank.rises+(rank.rises===1?' rise':' rises')+' · '+rank.falls+(rank.falls===1?' fall':' falls')+
            ' · '+flat+(flat===1?' flat step':' flat steps')))
        if(compatible(last,first)&&(snapshots[0].has(name)||snapshots.at(-1).has(name)))
          drawer.append(button('Compare endpoints',()=>view(last,name,first),'primary','compare'))
        if(snapshots[peak].has(name))drawer.append(button('Inspect peak #'+records[peak].id,()=>view(records[peak],name),'soft','forward'))
        drawer.append(msg(dump?'Inspect individual objects and their paths to roots. Class totals for retained payload can overlap.':
          'Histograms count unreachable objects too. Check a heap dump for surviving objects and their paths to roots.'))
        const loc=lookup(name.replace(/^class /,'').replace(/(?:\[\])+$/,''),'type')
        if(loc)drawer.append(box('prSource',box('row',small('Declaration'),grow(),
          button('Go to source',()=>goTo(last,loc),'textBtn','target')),sourceExcerpt(loc.doc,loc.start,loc.end,2)))
        relatedClasses(drawer,last,name)
        drawer.scrollTop=0
      }
      function append(offset){
        const page=ranked.slice(offset,offset+100)
        const fragment=document.createDocumentFragment()
        for(const rank of page){
          const {name,values}=rows[rank.id]
          const node=button('',()=>select(rank),'prItem')
          node.dataset.index=String(rank.id)
          node.setAttribute('aria-pressed',String(state.selected===name))
          node.title=name+' · '+values.map(unit).join(' → ')
          const spark=span('prGrowthSpark')
          spark.setAttribute('aria-hidden','true')
          for(const [i,n] of values.entries()){
            const bar=span(color(n-values[Math.max(0,i-1)]))
            bar.style.height=share(n,rank.peak)+'%'
            spark.append(bar)
          }
          const delta=recovery?-rank.amount:rank.net
          node.append(span('prName',span('clip',name)),spark,span('',unit(recovery?rank.peak:values[0])),span('',unit(values.at(-1))),span(color(delta),amount(delta)))
          node.onkeydown=e=>{
            if(e.key!=='ArrowDown'&&e.key!=='ArrowUp')return
            e.preventDefault()
            const other=e.key==='ArrowDown'?node.nextElementSibling:node.previousElementSibling
            if(other?.matches('.prItem')){other.click();other.focus()}
          }
          fragment.append(node)
        }
        if(offset+page.length<ranked.length){
          const more=button('Show more classes',()=>{more.remove();append(offset+page.length);list.children[offset+page.length]?.focus()},'soft')
          fragment.append(more)
        }
        list.append(fragment)
      }
      select(current);append(0)
    }
  }
  function snapshotHistory(list,report,baseline,name,initial,onCompare){
    const peers=history.filter(item=>item===report||compatible(report,item)).reverse()
    if(peers.length<2)return
    const labels=report.raw.format===HEAP?{shallow:'Shallow size',total:'Objects'}:
      {retained:'Retained payload',payload:'Own payload',objects:'Instances',live:'Reachable',covered:'Covered objects'}
    const measure=dropdown('Snapshot measure',Object.entries(labels),initial,render)
    const rows=box('prSnapshotRows')
    list.append(box('prSnapshotChart',box('row',el('strong','','Class history'),grow(),measure),
      msg('Opened order · choose a row as the baseline. Confirm these snapshots cover the same workload.'),rows))
    render()
    function render(){
      const metric=measure.value
      const unit=['shallow','retained','payload'].includes(metric)?bytes:count
      const samples=peers.map(item=>classIndex(item.raw).get(name)?.[metric]||0)
      const bars=cr('profiler.snapshotBars',samples,samples[peers.indexOf(report)])
      rows.replaceChildren()
      for(const [i,peer] of peers.entries()){
        const current=peer===report,prior=peer.raw===baseline,exists=classIndex(peer.raw).has(name)
        const {width,change}=bars[i]
        const meter=span('prMeter')
        meter.style.width=width+'%'
        const status=current?'Current':prior?'Baseline':'Compare'
        const node=button('',()=>onCompare(prior?null:peer,metric),'prSnapshotLine')
        node.disabled=current
        node.setAttribute('aria-pressed',String(prior))
        node.setAttribute('aria-label',current?'Current snapshot #'+peer.id:prior?'Clear baseline #'+peer.id:'Use snapshot #'+peer.id+' as baseline')
        const amount=unit(samples[i])
        node.title=labels[metric]+' · '+count(samples[i])+(unit===bytes?' B':'')+' · '+
          (change>0?'+':change<0?'−':'')+unit(Math.abs(change))+' vs current'
        node.append(span('','#'+peer.id),small(peer.time),box('prSnapshotBar',meter),
          span('',exists?amount:'Absent'),small(status))
        rows.append(node)
      }
    }
  }
  const optionsFor=source=>source.java?
    [['java','Java stacks'],['native','Native stacks'],['alloc','Allocation sites'],['types','Object types'],
      ['activity','Thread activity'],...(source.raw.waits?[['wait','Threads & locks']]:[]),
      ...(source.raw.io?[['io','File & socket I/O']]:[]),['memory','Memory & GC']]:
    source.raw.route==='native'?[['cpu','CPU samples'],['sites','Expression sites']]:
    source.raw.data?[['ops','Expression sites']]:[['ops','Operations'],['calls','Calls']]
  function comparison(current,baseline){
    const entries=[]
    function add(row,prior,removed=false){
      entries.push({...row,id:entries.length,prior,removed})
    }
    for(const row of current.rows.values())add(row,baseline?.rows.get(row.key)?.own||0)
    if(baseline)for(const row of baseline.rows.values())if(!current.rows.has(row.key))
      add({...row,total:0,own:0,count:0,atLine:0,below:0,sites:new Map(),callers:new Map(),callees:new Map(),loc:null},row.own,true)
    const signatures=new Map(),overloads=new Set()
    for(const row of entries)if(row.descriptor){
      if(!signatures.has(row.name))signatures.set(row.name,row.descriptor)
      else if(signatures.get(row.name)!==row.descriptor)overloads.add(row.name)
    }
    for(const row of entries)row.overloaded=overloads.has(row.name)
    return entries
  }
  // Align siblings only, not methods globally. Recursive occurrences and
  // the same leaf reached through different callers are distinct branches.
  // Averaging normalized shares gives added and removed paths visible widths
  // and keeps the sum of the children no wider than their parent.
  function differentialTree(current,baseline,width){
    function pair(now,then,parent){
      const after=now?.total||0,before=then?.total||0
      const afterPct=share(after,current.total),beforePct=share(before,baseline.total)
      const total=width==='current'?afterPct:width==='baseline'?beforePct:(afterPct+beforePct)/2
      let children
      return {
        frame:(now||then).frame,parent,total,before,after,beforePct,afterPct,shift:afterPct-beforePct,
        get children(){
          if(children)return children
          children=new Map()
          if(now)for(const [key,child] of now.children)children.set(key,pair(child,then?.children.get(key),this))
          if(then)for(const [key,child] of then.children)if(!children.has(key))children.set(key,pair(null,child,this))
          return children
        }
      }
    }
    return pair(current,baseline,null)
  }
  async function goTo(report,loc){
    if(stale(report)||loc.doc.rev!==loc.rev||S.space.docs.get(loc.path)!==loc.doc){
      notify('The source changed. Record again to jump to the current code.','bad')
      return
    }
    closeDialog()
    await navigate({path:loc.path,start:loc.start,end:loc.end,line:loc.line})
  }
  function refreshHeat(){
    for(const pane of S.panes)pane.refresh()
  }
  function clearHeat(){
    if(!pinned)return
    pinned=null
    queueMicrotask(refreshHeat)
  }
  // Paint never walks a profile. The optional lookup goes directly to the
  // visible document, and gutter buttons are built only for recycled rows.
  function lineMarks(doc){
    if(!pinned)return null
    const page=pinned.pages.get(doc)
    if(S.generation!==pinned.generation||page&&doc.rev!==page.rev){
      clearHeat()
      return null
    }
    return page
  }
  function openLine(doc,line){
    const mark=lineMarks(doc)?.marks.get(line)
    if(!mark)return
    view(pinned.report,'',null,{...pinned.range,selected:mark.key})
  }
  function heatCell(doc,line){
    const mark=lineMarks(doc)?.marks.get(line)
    if(!mark)return span('prHeatSpace')
    const {total,format,label,report,attributed}=pinned
    const ratio=share(mark.total,total)
    const amount=ratio<1?'<1%':ratio>=99.5&&ratio<100?'>99%':Math.round(ratio)+'%'
    const node=button(amount,()=>openLine(doc,line),'prLineHeat')
    node.style.setProperty('--pr-share',bounded(ratio,0,100)+'%')
    node.style.setProperty('--pr-heat',ratio>=50?'var(--gold)':ratio>=10?'var(--accent)':'var(--blue)')
    node.setAttribute('aria-label','Open profiler at line '+line+' · '+pct(ratio)+(attributed?' attributed':' inclusive'))
    node.title='Recording #'+report.id+' · '+label+' · line '+line+
      (attributed?'\nAttributed ':'\nInclusive ')+format(mark.total)+' of '+format(total)+' ('+pct(ratio)+') · self '+format(mark.own)+
      (attributed?' · in callees '+format(mark.total-mark.own):'')+
      (mark.multiple?'\nMultiple sites on this line. Opens the busiest site.':'')+
      (report.imported||report.raw.origin==='attached'?'\nCheck the source matches this recording.':'')+
      (attributed?'\nOpen project code':'\nOpen hotspots')+' · right-click to remove heatmap'
    node.oncontextmenu=e=>{e.preventDefault();clearHeat()}
    return node
  }
  function pinHeat(report,source,state,format,loc){
    if(stale(report)||loc.doc.rev!==loc.rev||S.space.docs.get(loc.path)!==loc.doc){
      notify('Record the current source before showing a heatmap.','bad')
      return
    }
    const {raw,java}=source,attributed=state.view==='project'
    const {start,end,metric,thread,waitKind,ioKind,ioMeasure,object,scope,leaf,byLine}=state
    const range={start,end,metric,thread,waitKind,ioKind,ioMeasure,object,scope,leaf,clock:state.clock,
      byLine:byLine||java&&!scope,view:attributed?'project':'hot',sort:raw.data||attributed?'own':'total'}
    const label={
      java:'Java samples',native:'Native samples',alloc:'Estimated allocation',wait:'Thread wait',
      io:ioTitles[ioMeasure],cpu:'CPU samples by function',sites:'CPU samples by expression',
      calls:'Trace calls',ops:raw.data?'Trace hits':'Trace operations'
    }[metric]
    const pages=new Map(),id=nextPin++
    // Do not add up method totals. Nested expressions, inlined methods and
    // recursive calls can visit one source line repeatedly in a single stack.
    // Charge each line once and remember the heaviest innermost site on it.
    const {root}=aggregate(source,range,false,(path,weight)=>{
      if(!weight)return
      const seen=new Set()
      for(let i=path.length-1;i>=0;i--){
        const {loc}=path[i],key=attributed?projectKey(path[i]):path[i].key
        if(!loc||loc.doc.rev!==loc.rev||S.space.docs.get(loc.path)!==loc.doc)continue
        const {doc,line,rev}=loc
        if(!pages.has(doc))pages.set(doc,{id,rev,width:46,marks:new Map(),cell:no=>heatCell(doc,no)})
        const {marks}=pages.get(doc)
        if(!marks.has(line))marks.set(line,{total:0,own:0,sites:new Map()})
        const mark=marks.get(line)
        if(seen.has(mark))continue
        seen.add(mark)
        mark.total+=weight
        if(i===path.length-1)mark.own+=weight
        mark.sites.set(key,(mark.sites.get(key)||0)+weight)
        if(attributed)break
      }
    })
    if(!pages.size){
      notify('No measured work maps to the current source.','bad')
      return
    }
    for(const {marks} of pages.values())for(const mark of marks.values()){
      for(const [key,n] of mark.sites)if(!mark.key||n>mark.sites.get(mark.key))mark.key=key
      mark.multiple=mark.sites.size>1
      delete mark.sites
    }
    pinned={report,range,pages,label,format,total:root.total,generation:S.generation,attributed}
    refreshHeat()
    return goTo(report,loc)
  }
  // Persist only the bounded JSON export and user-visible baseline labels,
  // in separate stores so the picker never has to load every stack trace.
  // Each write checks the project cap inside its IndexedDB transaction.
  const savedLimit=16*1024*1024,savedCount=12
  async function baselineDatabase(space){
    if(!['native','local'].includes(space.kind)||!space.id)
      throw Error('This browser file or folder has no stable project ID. Use JSON export or save a local project.')
    if(!window.indexedDB||!crypto.subtle)
      throw Error('Local baseline storage is unavailable here. Use JSON export.')
    const digest=await crypto.subtle.digest('SHA-256',enc.encode('impulse-profiles-v1:'+space.id))
    const key=[...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,'0')).join('')
    const db=await new Promise((resolve,reject)=>{
      let blocked=false
      const opening=indexedDB.open('impulse-profiles',1)
      opening.onupgradeneeded=()=>{
        opening.result.createObjectStore('labels')
        opening.result.createObjectStore('reports')
      }
      opening.onblocked=()=>{blocked=true;reject(Error('Close other Impulse windows and try again.'))}
      opening.onerror=()=>reject(opening.error)
      opening.onsuccess=()=>blocked?opening.result.close():resolve(opening.result)
    })
    db.onversionchange=()=>db.close()
    const range=IDBKeyRange.bound([key,''],[key,'\uffff'])
    const transact=(write,run)=>new Promise((resolve,reject)=>{
      const tx=db.transaction(['labels','reports'],write?'readwrite':'readonly')
      let result,problem
      tx.oncomplete=()=>resolve(result)
      tx.onabort=()=>reject(problem||tx.error||Error('Could not update local baselines.'))
      const done=value=>{result=value}
      const abort=error=>{problem=error;tx.abort()}
      run(tx.objectStore('labels'),tx.objectStore('reports'),done,abort)
    })
    function list(){
      return transact(false,(labels,_,done)=>{
        const req=labels.getAll(range,savedCount)
        req.onsuccess=()=>done(req.result.sort((a,b)=>b.at-a.at))
      })
    }
    function add(meta,text){
      return transact(true,(labels,reports,done,abort)=>{
        const req=labels.getAll(range,savedCount)
        req.onsuccess=()=>{
          const entries=req.result
          if(entries.some(item=>item.branch===meta.branch&&item.name===meta.name))
            return abort(Error('That name already exists in this group. Pick another name or delete the old baseline.'))
          if(entries.length>=savedCount||entries.reduce((s,item)=>s+item.size,meta.size)>savedLimit)
            return abort(Error('This project is at its baseline limit. Delete an older baseline to make room.'))
          labels.add(meta,[key,meta.id])
          reports.add(text,[key,meta.id])
          done(meta)
        }
      })
    }
    function get(id){
      return transact(false,(_,reports,done)=>{
        const req=reports.get([key,id])
        req.onsuccess=()=>done(req.result)
      })
    }
    function remove(id){
      return transact(true,(labels,reports)=>{
        labels.delete([key,id]);reports.delete([key,id])
      })
    }
    return {list,add,get,remove,close:()=>db.close()}
  }
  function baselinesButton(report=null){
    return ib('Project baselines','bookmark',()=>baselineLibrary(report))
  }
  const baselineLabel=meta=>meta.name+(meta.branch?' · '+meta.branch:'')
  const importNote=report=>report.fromStorage?'Saved baseline. ':report.imported?'Opened from file. ':''
  function linkBaseline(report,meta){
    if(!report.labels)report.labels=new Map()
    report.labels.set(meta.id,meta)
    report.saved=meta
  }
  function baselineLibrary(report){
    const space=S.space,git=space.kind==='native'&&supportsHost('git')
    const back=()=>report?view(report):setup()
    const heading=box('prHero',icon('bookmark'),box('',el('strong','',space.name),
      msg('Keep a report on this device. Labels, symbol paths, line numbers and metrics are stored locally. Input values, source and project folder paths are excluded.')))
    const form=box('prBaselineForm'),results=box('prBaselineResults')
    const error=box('prError');error.hidden=true
    const status=msg('Checking local storage…')
    status.setAttribute('role','status')
    const footer=box('modalFoot',status,grow(),button(report?'Back to #'+report.id:'New recording',back,'secondary','back'))
    const body=box('modalBody prLibrary',heading,form,error,results)
    modal('Project baselines',body,footer,'prDialog prLibraryDialog')
    let db,busy=false,entries=[],filter='*',branch='',alive=true
    const active=()=>alive&&space===S.space&&body.isConnected
    finishDialog=()=>{alive=false;db?.close()}
    async function action(run){
      if(!active()||busy)return
      busy=true;inputError(error,'')
      form.inert=results.inert=true
      try{await run()}
      catch(err){
        if(active()){
          if(!db)status.textContent='Local storage unavailable'
          inputError(error,errorText(err))
        }
      }finally{busy=false;form.inert=results.inert=false}
    }
    const name=field('Baseline name','','Example · before cache change')
    name.maxLength=64
    const group=dropdown('Save under',[['','Whole project']],'',()=>{})
    const detect=button('Use current branch',()=>action(async()=>{
      const result=await nativeRequest(space,'gitStatus')
      if(!active())return
      const value=result?.branch
      if(!value||value.length>255||/[\u0000-\u0020\u007f]/.test(value)||value==='HEAD')
        throw Error('No active branch. Save under the whole project or check out a named branch first.')
      branch=value
      group.replaceChildren(new Option('Whole project',''),new Option(value,value))
      group.value=value
      filter=branch
      render()
    }),'soft','branch')
    const save=button('Save baseline',()=>action(async()=>{
      const title=name.value.trim()
      if(!title||title.length>64||/[\u0000-\u001f\u007f]/.test(title))throw Error('Choose a name of 1 to 64 characters.')
      const raw=parseReport(JSON.stringify(report.raw)),text=JSON.stringify(raw)
      const size=enc.encode(text).length
      if(size>4194304)throw Error('A local baseline must be 4 MiB or smaller.')
      const id=crypto.randomUUID?.()||crypto.getRandomValues(new Uint32Array(4)).join('-')
      const meta={id,name:title,branch:group.value,at:Date.now(),size,
        entry:raw.entry,format:raw.format,route:raw.route,data:raw.data,idBytes:raw.idBytes,
        partial:raw.format===HEAP?raw.classCount!==raw.classes.length:raw.format===HPROF&&raw.typeCount!==raw.classes.length}
      await db.add(meta,text)
      if(!active())return
      linkBaseline(report,meta)
      name.value=''
      filter=meta.branch||'*'
      await refresh()
      if(active())status.textContent='Saved '+title+' locally'
    }),'primary','bookmark')
    name.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();save.click()}}
    async function refresh(){
      entries=await db.list()
      if(active())render()
    }
    function compatibleMeta(meta){
      if(!report||report.labels?.has(meta.id)||meta.partial)return false
      const raw=report.raw
      return raw.entry===meta.entry&&raw.format===meta.format&&raw.route===meta.route&&raw.data===meta.data&&
        (raw.format!==HEAP||raw.classCount===raw.classes.length)&&
        (raw.format!==HPROF||raw.idBytes===meta.idBytes&&raw.typeCount===raw.classes.length)
    }
    function load(meta,compare){
      return action(async()=>{
        const text=await db.get(meta.id)
        if(!active())return
        if(typeof text!=='string')throw Error('This baseline no longer exists. Reopen Project baselines.')
        if(text.length>4194304||enc.encode(text).length!==meta.size)throw Error('This baseline is damaged. Remove it and save another recording.')
        const raw=parseReport(text)
        if(compare&&!compatible(report,{raw}))throw Error('The recording no longer matches. Open the baseline separately.')
        const open=history.find(item=>item.labels?.has(meta.id))
        const item=open||remember(raw,null,null,true,null,compare?report:null)
        if(!open)item.fromStorage=true
        linkBaseline(item,meta)
        if(compare)view(report,'',item)
        else view(item)
      })
    }
    function render(){
      const branches=[...new Set(entries.map(meta=>meta.branch).filter(Boolean))]
      if(branch&&!branches.includes(branch))branches.push(branch)
      if(filter!=='*'&&filter&&!branches.includes(filter))filter='*'
      const picker=dropdown('Baseline group',[['*','All groups'],['','Whole project'],...branches.sort().map(value=>[value,value])],
        filter,value=>{filter=value;render()})
      const records=entries.filter(meta=>filter==='*'||filter===meta.branch)
      status.textContent=entries.length+' of '+savedCount+' · '+bytes(entries.reduce((s,item)=>s+item.size,0))+' of '+bytes(savedLimit)
      const title=box('row',el('strong','','Saved on this device'),grow(),picker)
      results.replaceChildren(title)
      if(!records.length)results.append(msg(entries.length?'No baselines in this group. Choose another group.':
        'No saved baselines. Open or record a run, then choose the bookmark in its toolbar.'))
      for(const meta of records){
        const details=box('prBaselineLabel',el('strong','',meta.name),small(meta.branch||'Whole project'),
          code(meta.entry),msg(route(meta)+' · '+new Date(meta.at).toLocaleString()+' · '+bytes(meta.size)))
        const compare=button('Use as baseline',()=>load(meta,true),'soft','compare')
        compare.disabled=!compatibleMeta(meta)
        compare.title=compare.disabled?'Choose another recording of the same target and engine with complete class lists.':
          'Compare #'+report.id+' with '+baselineLabel(meta)
        const controls=box('row',button('Open',()=>load(meta,false),'soft','folder'),report&&compare)
        const row=box('prBaseline',details,controls)
        controls.append(ib('Delete '+meta.name,'trash',()=>{
          const remove=button('Delete baseline',()=>action(async()=>{
            await db.remove(meta.id)
            if(!active())return
            for(const item of history)if(item.labels?.delete(meta.id)&&item.saved?.id===meta.id)
              item.saved=[...item.labels.values()].at(-1)
            await refresh()
          }),'secondary')
          const prompt=box('prBaselineDelete',msg('Delete this local copy? Open recordings stay in memory.'),
            box('row',button('Cancel',render,'soft'),remove))
          row.replaceChildren(details,prompt)
          prompt.querySelector('button').focus()
        }))
        results.append(row)
      }
    }
    action(async()=>{
      db=await baselineDatabase(space)
      if(!active()){db.close();return}
      if(report)form.append(box('row',tag('#'+report.id),code(report.raw.entry),small(route(report.raw))),
        box('row',control('Name',name),git&&control('Group',group),save),
        git?box('row',detect,msg('A branch is a label at save time. Check that it matches the recorded code.')):
          msg('Pick a private label. Avoid account names, tokens and input values.'))
      else if(git)form.append(detect)
      form.append(msg('Compare the same engine and workload. Impulse cannot verify the inputs or the code revision.'))
      await refresh()
    })
  }
  function recordingToolbar(report,onCompare,priorReport){
    const {raw}=report
    const peers=history.filter(item=>compatible(report,item))
    const pretty=item=>'#'+item.id+' · '+(item.saved?baselineLabel(item.saved)+' · ':'')+
      item.raw.entry+' · '+route(item.raw)+' · '+item.time+(item.imported&&!item.saved?' · file':'')
    const selected=dropdown('Recording',history.map(item=>[item.id,pretty(item)]),report.id,
      key=>view(history.find(item=>item.id===key)))
    const compare=dropdown('Compare recording',[['','No comparison'],...peers.map(item=>[item.id,pretty(item)])],priorReport?.id||'',key=>{
      onCompare(peers.find(item=>item.id===key))
    })
    compare.disabled=!peers.length
    compare.title=peers.length?'Compare this recording against another full run of this target.':'Record the same target and engine again to compare.'
    const download=ib('Export recording as JSON','download',()=>{
      const text=JSON.stringify(parseReport(JSON.stringify(raw)))
      return saveFile('impulse-profile-'+report.id+'.json',text,'application/json')
    })
    const remove=ib('Remove recording','trash',()=>{
      if(pinned?.report===report)clearHeat()
      history.splice(history.indexOf(report),1)
      if(history.length)view(history[0])
      else setup()
    })
    const clear=ib('Remove editor heatmap','pulse',()=>{clearHeat();clear.remove()},'prClearHeat')
    if(pinned)clear.title='Remove editor heatmap · #'+pinned.report.id+' · '+pinned.label
    return box('prToolbar',selected,icon('compare'),compare,grow(),pinned&&clear,importButton(),baselinesButton(report),download,remove,button('New recording',setup,'primary','play'))
  }

  function swapSnapshots(current,baseline,name){
    const other=history.find(item=>item.raw===baseline)
    return button('Swap snapshots',()=>view(other,name,current),'textBtn','compare')
  }

  // The dump reader emits a ranked subset of a fully analyzed dominator tree.
  // Object numbers are local to one report. Only class totals are comparable.
  function retainedView(report,findType,priorReport){
    const {raw}=report,{nodes,labels}=raw
    let lookup=sourceLookup(report)
    const roles=['Unknown root','JNI global','JNI local','Java stack','Native stack','System class','Thread block',
      'Monitor','Thread','Superclass','Class loader','Signers','Protection domain','Constant','Static field',
      'Instance field','Array element','Runtime class','Defined class']
    const owners=new Map(),locations=new Map()
    const nameOf=id=>labels[nodes[id][0]]
    const display=id=>'#'+(id+1)+'  '+nameOf(id)
    const delta=n=>(n>0?'+':n<0?'−':'')+bytes(Math.abs(n))
    const color=n=>n>0?'prUp':n<0?'prDown':''
    const source=name=>{
      if(!locations.has(name))locations.set(name,lookup(name.replace(/^class /,'').replace(/(?:\[\])+$/,''),'type'))
      return locations.get(name)
    }
    for(const [id,node] of nodes.entries()){
      const parent=node[4]
      if(parent<0)continue
      if(!owners.has(parent))owners.set(parent,[])
      owners.get(parent).push(id)
    }
    for(const list of owners.values())list.sort((a,b)=>nodes[b][2]-nodes[a][2]||nodes[b][3]-nodes[a][3])
    const complete=raw.classes.length===raw.typeCount
    let baseline=priorReport?.raw,classes=false,order='retained',descending=true,rows=[],rankable=[],queryTask,selected=findType,navigation=[]
    const toolbar=recordingToolbar(report,chooseBaseline,priorReport)
    const comparison=toolbar.querySelector('select[aria-label="Compare recording"]')
    function chooseBaseline(peer){
      baseline=peer?.raw
      comparison.value=peer?.id||''
      group.value='all'
      switchMode(true)
    }
    if(comparison)comparison.title=complete?'Compare class retention in two complete dumps with the same ID width.':'Comparison needs every class from both dumps.'
    const notices=box('prNotices',tag('HPROF'),msg(importNote(report)+'Retained payload includes dominated objects. JVM headers, alignment and compressed references can change actual sizes.'))
    const metadata=el('details','prDumpBounds',el('summary','','Graph details'),
      msg(count(raw.edges)+' resolved links · '+count(raw.roots)+' root references · '+raw.idBytes+'-byte IDs · '+
        count(raw.skipped)+' Reference.referent fields excluded · '+count(raw.unresolved)+' unresolved references ignored.'),
      msg('Counts use the recorded graph plus runtime class and loader links. Unrecorded links can change ownership. Unreachable objects contribute only to class counts and own payload.'),
      msg('Showing the '+count(raw.ranked.length)+' largest reachable objects and '+count(raw.classes.length)+' of '+count(raw.typeCount)+
        ' class names. The inspector contains '+count(raw.nodes.length)+' linked rows. '+count(raw.trimmedPaths)+' parent links are outside the report.'))
    notices.append(metadata,growthAction(report))
    if(!complete)notices.append(msg('Only the largest classes fit. Class comparison is unavailable.','warning'))
    if(raw.trimmedPaths)notices.append(msg('Some object paths are truncated.','warning'))
    const stats=box('prStats')
    const objectsTab=button('Dominators',()=>switchMode(false),'prTab')
    const classesTab=button('Classes',()=>switchMode(true),'prTab')
    const local=field('Project only','','','checkbox')
    const exact=field('Exact class name','','','checkbox')
    exact.checked=!!findType
    exact.onchange=render
    const measures={retained:'Retained',payload:'Own',objects:'Instances',live:'Reachable',covered:'Covered'}
    const measure=dropdown('Change measure',Object.entries(measures).map(([key,value])=>[key,'Δ '+value]),'retained',()=>{
      order='change';descending=group.value!=='smaller';render()
    })
    const group=dropdown('Class change',[['all','All changes'],['larger','Increased'],['smaller','Decreased'],
      ['new','Added classes'],['removed','Removed classes']],'all',()=>{
      order='change';descending=!['smaller','removed'].includes(group.value);render()
    })
    const changes=box('row prDeltaControls')
    const search=field('Filter retained objects',findType,'Filter by class or #row','search')
    search.className='prQuery';search.maxLength=400
    local.onchange=render
    search.oninput=()=>{clearTimeout(queryTask);queryTask=setTimeout(render,90)}
    search.onkeydown=e=>{
      if(e.key==='Enter'){clearTimeout(queryTask);render();table.querySelector('.prItem')?.focus()}
      if(e.key==='Escape'&&search.value){e.preventDefault();search.value='';render()}
    }
    const filters=box('prViewBar prHeapFilters',box('prTabs',objectsTab,classesTab),grow(),changes,
      el('label','row prCheck',local,'Project only'),el('label','row prCheck',exact,'Exact name'),search)
    const table=box('prResults prClasses prRetainers'),drawer=box('prInspect prRetainer')
    const main=box('prMain',box('prCenter',filters,table),drawer)
    const context=box('prContext')
    const container=box('prContent',toolbar,notices,stats,main,context)
    showing=report.id
    modal('Profiler  ·  '+route(raw),container,null,'prDialog prReport')
    finishDialog=()=>clearTimeout(queryTask)
    switchMode(!!findType||!!baseline)

    function switchMode(grouped,preserve=false){
      classes=grouped
      if(!classes){
        baseline=null
        if(comparison)comparison.value=''
      }
      if(classes&&search.value.startsWith('#'))search.value=''
      if(baseline)changes.replaceChildren(measure,group)
      else{
        measure.value='retained';group.value='all'
        changes.replaceChildren()
      }
      objectsTab.setAttribute('aria-pressed',String(!grouped))
      classesTab.setAttribute('aria-pressed',String(grouped))
      search.placeholder=classes?'Filter classes':'Filter by class or #row'
      const tile=(label,key,format=count,change=signed)=>{
        const difference=baseline?raw[key]-baseline[key]:0
        const node=box('prStat',small(label),box('row',el('strong','',format(raw[key])),
          baseline&&span('prDelta '+color(difference),change(difference))))
        node.title=count(raw[key])+(format===bytes?' B':'')+(baseline?' · baseline '+format(baseline[key]):'')
        return node
      }
      stats.replaceChildren(tile('Reachable payload','livePayload',bytes,delta),tile('Total payload','payload',bytes,delta),
        tile('Reachable objects','reachable'),tile('All objects','objects'),tile('Class names','typeCount'))
      const add=(name,payload,retained,covered,objects,previous,peak,live)=>{
        const [,priorCount=0,priorLive=0,priorPayload=0,prior=0,priorCovered=0]=previous||[]
        rows.push({id:rows.length,name,payload,retained,covered,objects,live,priorCount,priorLive,priorPayload,prior,priorCovered,
          local:!!source(peak<0?name:nameOf(peak)),peak})
      }
      rows=[]
      if(classes){
        const prior=new Map(baseline?.classes.map(a=>[baseline.labels[a[0]],a]))
        for(const [type,n,live,payload,retained,covered,peak] of raw.classes){
          add(labels[type],payload,retained,covered,n,prior.get(labels[type]),peak,live)
          prior.delete(labels[type])
        }
        for(const [name,previous] of prior)add(name,0,0,0,0,previous,-1,0)
      }else{
        for(const id of raw.ranked){
          const [,payload,retained,covered]=nodes[id]
          add(display(id),payload,retained,covered,1,null,id,1)
        }
      }
      rankable=rows.map(({peak,...item})=>item)
      if(!preserve){order=baseline?'change':'retained';descending=true}
      offerSources(notices,report,lookup.matches,()=>{
        lookup=sourceLookup(report);locations.clear();switchMode(classes,true)
      })
      render()
    }
    function fact(label,value,hint=''){
      return box('prFact',small(label),el('strong','',value),hint&&small(hint))
    }
    function showSource(name){
      const loc=source(name)
      if(!loc)return
      drawer.append(box('prSource',box('row',small('Matching declaration'),grow(),
        button('Go to source',()=>goTo(report,loc),'textBtn','target')),sourceExcerpt(loc.doc,loc.start,loc.end,2)))
    }
    function inspect(item){
      navigation.push(item)
      if(navigation.length>64)navigation.shift()
      table.querySelector('.prInstanceEntry[aria-pressed="true"]')?.setAttribute('aria-pressed','false')
      if(typeof item==='number')table.querySelector('.prInstanceEntry[data-object="'+item+'"]')?.setAttribute('aria-pressed','true')
      drawer.replaceChildren()
      if(navigation.length>1)drawer.append(button('‹  Back to previous selection',()=>{
        navigation.pop()
        inspect(navigation.pop())
      },'prReturn textBtn'))
      if(typeof item==='number')inspectObject(item)
      else inspectClass(item)
      drawer.scrollTop=0
    }
    function objectLink(id,role=''){
      const link=button('',()=>inspect(id),'prObjectLink')
      link.title=display(id)+' · '+count(nodes[id][2])+' retained bytes'
      if(role)link.append(small(role))
      link.append(span('clip',display(id)),span('',bytes(nodes[id][2])))
      return link
    }
    function inspectClass(row){
      drawer.append(box('prIdentity',small('Class name across all loaders'),code(row.name)),
        box('prFacts',fact('Retained',bytes(row.retained),pct(share(row.retained,raw.livePayload))),
          fact('Covered objects',count(row.covered)),fact('Own payload',bytes(row.payload)),
          fact('Reachable',count(row.live),'of '+count(row.objects))))
      if(baseline){
        const verdict=!row.priorCount?'Added class':!row.objects?'Removed class':'Class comparison'
        const values=el('table','prSnapshotDiff')
        values.setAttribute('aria-label','Class comparison')
        const head=el('tr','',...['Metric','Before','After','Change'].map(label=>el('th','',label)))
        const body=el('tbody')
        values.append(el('thead','',head),body)
        function compare(label,before,after,unit=count,difference=signed){
          const value=after-before
          const row=el('tr','',el('th','',label),el('td','',unit(before)),el('td','',unit(after)),
            el('td',color(value),difference(value)))
          const suffix=unit===bytes?' B':''
          row.title=count(before)+suffix+' → '+count(after)+suffix+' · '+signed(value)+suffix
          body.append(row)
        }
        compare('Retained',row.prior,row.retained,bytes,delta)
        compare('Own',row.priorPayload,row.payload,bytes,delta)
        compare('Instances',row.priorCount,row.objects)
        compare('Reachable',row.priorLive,row.live)
        compare('Covered',row.priorCovered,row.covered)
        drawer.append(box('prLinks',box('row',small(verdict),grow(),swapSnapshots(report,baseline,row.name)),
          msg('Retained change '+delta(row.retained-row.prior),'prComparison'),values))
      }
      if(!exact.checked||search.value.trim()!==row.name)drawer.append(button('Focus class',()=>{
        search.value=row.name;exact.checked=true;group.value='all';render()
        table.querySelector('.prItem')?.focus()
      },'soft','target'))
      if(row.peak>=0)drawer.append(box('prLinks',small('Largest retaining instance'),objectLink(row.peak)))
      else drawer.append(msg(row.objects?'No instance is reachable through this graph.':'This class only appears in the baseline.'))
      showSource(row.name)
      relatedClasses(drawer,report,row.name)
      drawer.append(msg('Each class counts overlapping subtrees once. A shared object may survive any single instance. Retained totals across classes can overlap.'))
    }
    function inspectObject(id){
      const [,own,retained,covered,dom,,,childCount]=nodes[id]
      drawer.append(box('prIdentity',small('Object #'+(id+1)+' · local to this dump'),code(nameOf(id))),
        box('prFacts',fact('Retained',bytes(retained),pct(share(retained,raw.livePayload))),
          fact('Own payload',bytes(own)),fact('Covered objects',count(covered),'including this one')))
      const owner=box('prLinks',small('Immediate dominator'))
      if(dom>=0)owner.append(objectLink(dom))
      else owner.append(msg(dom===-2?'This parent falls outside the report.':
        nodes[id][5]===-1?'Direct GC root · '+roles[nodes[id][6]]:'No single object dominates every path from a GC root.'))
      drawer.append(owner)
      const shown=owners.get(id)||[]
      if(childCount){
        const details=box('prLinks',small('Directly dominated · '+count(childCount)))
        function more(start){
          const page=shown.slice(start,start+6)
          for(const row of page)details.append(objectLink(row))
          const end=start+page.length
          if(end<shown.length){
            const next=button('Show more children',()=>{next.remove();more(end)},'textBtn')
            details.append(next)
          }else if(end<childCount)details.append(msg(count(childCount-end)+' children fall outside this report.'))
        }
        more(0)
        drawer.append(details)
      }
      const route=box('prLinks prRootPath',small('Shortest path toward a GC root'))
      function step(next){
        for(let shown=0;shown<6;shown++){
          const parent=nodes[next][5],how=roles[nodes[next][6]]
          if(parent<0){
            route.append(msg(parent===-1?'GC root · '+how:'Path truncated at the report limit.'))
            return
          }
          route.append(objectLink(parent,'Held by · '+how))
          next=parent
        }
        const more=button('Follow path farther',()=>{more.remove();step(next)},'textBtn')
        route.append(more)
      }
      step(id)
      drawer.append(route)
      showSource(nameOf(id))
      relatedClasses(drawer,report,nameOf(id))
    }

    function linkedObjects(list,row){
      if(!row.live)return
      const ids=[]
      for(let i=0;i<nodes.length;i++)if(nameOf(i)===row.name)ids.push(i)
      ids.sort((a,b)=>nodes[b][2]-nodes[a][2]||nodes[b][3]-nodes[a][3]||a-b)
      const title=box('row',el('strong','','Instances in report'),grow(),small(count(ids.length)+' of '+count(row.live)+' reachable'))
      const body=box('prSnapshotRows')
      list.append(box('prSnapshotChart',title,
        msg('Largest retained payload first. Select an object to inspect its owner and path to a root.'),body))
      function more(start){
        const page=ids.slice(start,start+20)
        for(const id of page){
          const [,own,retained,covered]=nodes[id]
          const meter=span('prMeter')
          meter.style.width=share(retained,nodes[ids[0]][2])+'%'
          const visit=button('',()=>inspect(id),'prSnapshotLine prInstanceEntry')
          visit.dataset.object=String(id)
          visit.setAttribute('aria-pressed','false')
          visit.title=display(id)+' · '+count(retained)+' B retained · '+count(own)+' B own'
          visit.append(span('','#'+(id+1)),small(count(covered)+' covered'),box('prSnapshotBar',meter),
            span('',bytes(retained)),small(bytes(own)+' own'))
          body.append(visit)
        }
        const next=start+page.length
        if(next<ids.length){
          const buttonMore=button('More instances',()=>{buttonMore.remove();more(next)},'prMore textBtn')
          body.append(buttonMore)
        }
      }
      more(0)
    }

    function render(){
      clearTimeout(queryTask)
      const query=search.value.trim()
      const filtered=exact.checked&&query?rankable.filter(item=>(classes?item.name:nameOf(rows[item.id].peak))===query):rankable
      const ranked=cr('profiler.retainedRanking',filtered,raw.livePayload,query,local.checked,order,descending,measure.value,group.value)
      const change=['payload','retained'].includes(measure.value)?delta:signed
      const list=box('prScroll prList')
      const columns=box('prColumns',span('',(classes?'Class':'Object')+' · '+count(ranked.length)))
      function header(key,label,title){
        const sort=button(label+(order===key?descending?' ↓':' ↑':''),()=>{
          descending=order===key?!descending:true
          order=key;render()
          table.querySelector('[data-order="'+key+'"]')?.focus()
        },'prSort')
        sort.title=title
        sort.dataset.order=key
        columns.append(sort)
      }
      if(classes)header('objects','Instances','All recorded instances, including any unreachable ones')
      else header('covered','Covered','Number of reachable objects dominated, including this one')
      header('payload','Own','Serialized fields or array elements excluding referenced objects')
      header('retained','Retained','Payload of all dominated objects, including their own payload')
      if(baseline)header('change','Δ '+measures[measure.value].toLowerCase(),'Change by class compared with the baseline')
      table.style.setProperty('--pr-count',columns.children.length-1)
      table.replaceChildren(columns,list)
      context.replaceChildren(msg((classes?'Classes · '+count(raw.classes.length)+' of '+count(raw.typeCount):
        'Largest objects · '+count(raw.ranked.length)+' of '+count(raw.reachable))+' · '+count(nodes.length)+' linked rows'),
        msg(baseline?'Only class names are matched across dumps. Compare the same workload.':
          'A dominator lies on every root path. Retained totals overlap.'))
      if(!ranked.length){
        list.append(blank('No matching rows','Try a shorter name or remove a filter.',
          button('Clear filters',()=>{search.value='';local.checked=false;exact.checked=false;group.value='all';render()},'soft')))
        drawer.replaceChildren()
        return
      }
      const current=ranked.find(rank=>rows[rank.id].name===selected)||ranked[0]
      function select(row){
        selected=row.name
        for(const el of list.querySelectorAll('.prItem'))el.setAttribute('aria-pressed',String(Number(el.dataset.index)===row.id))
        navigation=[]
        inspect(classes?row:row.peak)
      }
      function append(offset){
        const page=ranked.slice(offset,offset+120)
        const fragment=document.createDocumentFragment()
        for(const rank of page){
          const row=rows[rank.id]
          const el=button('',()=>select(row),'prItem')
          el.dataset.index=String(row.id)
          el.setAttribute('aria-pressed',String(row.name===selected))
          el.title=row.name+' · '+count(row.retained)+' B retained · '+count(row.payload)+' B own'
          const meter=span('prMeter')
          meter.style.width=bounded(rank.share,0,100)+'%'
          el.append(span('prName',meter,row.local&&span('prSourceMark'),span('clip',row.name),small(pct(rank.share))),
            span('',count(classes?row.objects:row.covered)),span('',bytes(row.payload)),span('',bytes(row.retained)))
          if(baseline)el.append(span(color(rank.change),change(rank.change)))
          const loc=source(classes?row.name:nameOf(row.peak))
          el.ondblclick=()=>loc&&goTo(report,loc)
          el.onkeydown=e=>{
            if(e.key==='ArrowDown'||e.key==='ArrowUp'){
              e.preventDefault()
              const other=e.key==='ArrowDown'?el.nextElementSibling:el.previousElementSibling
              other?.focus()
              if(other?.classList.contains('prItem'))other.click()
            }
            if(e.key==='Enter'&&loc){e.preventDefault();goTo(report,loc)}
          }
          fragment.append(el)
        }
        const next=offset+page.length
        if(next<ranked.length){
          const more=button('Show more rows',()=>{more.remove();append(next)},'prMore textBtn')
          fragment.append(more)
        }
        list.append(fragment)
      }
      append(0)
      const selectedRow=rows[current.id]
      select(selectedRow)
      if(classes&&ranked.length===1){
        snapshotHistory(list,report,baseline,selectedRow.name,measure.value,(peer,metric)=>{
          search.value=selectedRow.name;exact.checked=true;measure.value=metric;chooseBaseline(peer)
        })
        linkedObjects(list,selectedRow)
      }
    }
  }

  // Keep class counts independent of JFR's sampled allocation weights.
  // "Class" here means a binary name across every class loader in one JVM.
  function heapView(report,findType,priorReport){
    const {raw}=report
    let lookup=sourceLookup(report)
    const complete=raw.classCount===raw.classes.length
    const sizeDelta=n=>(n>0?'+':n<0?'−':'')+bytes(Math.abs(n))
    const color=n=>n>0?'prUp':n<0?'prDown':''
    const locations=new Map()
    let rows=[],baseline=priorReport?.raw,order=baseline?'sizeDelta':'size',descending=true,selected=findType,queryTask,historyMeasure='shallow'
    const toolbar=recordingToolbar(report,chooseBaseline,priorReport)
    const comparison=toolbar.querySelector('select[aria-label="Compare recording"]')
    function chooseBaseline(peer){
      baseline=peer?.raw
      comparison.value=peer?.id||''
      group.disabled=!baseline
      group.value='all'
      order=baseline?'sizeDelta':'size';descending=true
      rebuild()
    }
    const notices=box('prNotices',tag('All objects'),msg(importNote(report)+
      'Includes unreachable objects awaiting collection. Shallow size excludes referenced objects.'))
    if(!complete)notices.append(msg('Only the '+count(raw.classes.length)+' largest classes are shown. Comparison is unavailable.','warning'))
    if(stale(report))notices.append(msg('Source changed. Take a new histogram to jump to code.','warning'))
    notices.append(growthAction(report))
    const summary=box('prStats')
    const group=dropdown('Class change',[['all','All changes'],['larger','Grew in size'],['smaller','Shrank in size'],
      ['new','Added classes'],['removed','Removed classes']],'all',render)
    group.disabled=!baseline
    const local=field('Project only','','','checkbox')
    local.onchange=render
    const exact=field('Exact class name','','','checkbox')
    exact.checked=!!findType
    exact.onchange=render
    const search=field('Filter classes',findType,'Filter classes','search')
    search.className='prQuery';search.maxLength=400
    search.oninput=()=>{clearTimeout(queryTask);queryTask=setTimeout(render,90)}
    search.onkeydown=e=>{
      if(e.key==='Enter'){clearTimeout(queryTask);render();table.querySelector('.prItem')?.focus()}
      if(e.key==='Escape'&&search.value){e.preventDefault();search.value='';render()}
    }
    const filters=box('prViewBar prHeapFilters',el('strong','','Classes'),grow(),group,
      el('label','row prCheck',local,'Project only'),el('label','row prCheck',exact,'Exact name'),search)
    const table=box('prResults prClasses'),drawer=box('prInspect')
    const main=box('prMain',box('prCenter',filters,table),drawer)
    const context=box('prContext')
    const composition=box('prPlot prHeapComposition')
    const container=box('prContent',toolbar,notices,summary,composition,main,context)
    showing=report.id
    modal('Profiler  ·  '+route(raw),container,null,'prDialog prReport')
    finishDialog=()=>{clearTimeout(queryTask)}
    rebuild()

    function rebuild(){
      const entries=new Map()
      function row(binary){
        if(!entries.has(binary)){
          const name=objectName(binary)
          if(!locations.has(name))locations.set(name,lookup(name.replace(/(?:\[\])+$/,''),'type'))
          entries.set(binary,{id:entries.size,name,count:0,size:0,priorCount:0,priorSize:0,local:!!locations.get(name)})
        }
        return entries.get(binary)
      }
      for(const [binary,c,size] of raw.classes)Object.assign(row(binary),{count:c,size})
      if(baseline)for(const [binary,c,size] of baseline.classes)Object.assign(row(binary),{priorCount:c,priorSize:size})
      rows=[...entries.values()]
      offerSources(notices,report,lookup.matches,()=>{
        lookup=sourceLookup(report);locations.clear();rebuild()
      })
      function tile(label,value,prior,format=count,delta=signed){
        const change=baseline?value-prior:0
        const cell=box('prStat',small(label),box('row',el('strong','',format(value)),baseline&&span('prDelta '+color(change),delta(change))))
        if(baseline)cell.title=format(prior)+' in the baseline'
        return cell
      }
      const project=key=>rows.reduce((sum,row)=>sum+(row.local?row[key]:0),0)
      const top=rows.slice().sort((a,b)=>b.size-a.size).slice(0,6).filter(row=>row.size>0)
      summary.replaceChildren(tile('Shallow size',raw.bytes,baseline?.bytes,bytes,sizeDelta),
        tile('Objects',raw.instances,baseline?.instances),tile('Class names',raw.classCount,baseline?.classCount),
        tile('Project objects',project('count'),project('priorCount')),
        tile('Project size',project('size'),project('priorSize'),bytes,sizeDelta))
      const strip=box('prHeapStrip'),legend=box('prHeapLegend')
      composition.replaceChildren(strip,legend)
      for(const [index,item] of top.entries()){
        const portion=share(item.size,raw.bytes)
        const name=item.name.split('.').at(-1)
        const tint=['var(--accent)','var(--violet)','var(--gold)','var(--blue)','var(--red)','var(--muted)'][index]
        const segment=span('')
        segment.style.width=portion+'%'
        segment.style.background=tint
        const title=item.name+' · '+bytes(item.size)+' · '+pct(portion)
        segment.title=title
        const part=button('',()=>{
          local.checked=false;group.value='all';search.value=item.name;exact.checked=true;selected=item.name;render()
          table.querySelector('[aria-pressed=true]')?.focus()
        },'prHeapChip')
        part.title=title
        part.style.setProperty('--pr-chip',tint)
        part.append(span('clip',name),small(pct(portion)))
        strip.append(segment);legend.append(part)
      }
      composition.hidden=!top.length
      render()
    }
    function render(){
      clearTimeout(queryTask)
      const filtered=exact.checked&&search.value.trim()?rows.filter(item=>item.name===search.value.trim()):rows
      const ranked=cr('profiler.heapRanking',filtered,raw.bytes,search.value,local.checked,group.value,order,descending)
      const list=box('prScroll prList')
      const columns=box('prColumns',span('','Class · '+count(ranked.length)))
      function header(key,label){
        const sort=button(label+(order===key?descending?' ↓':' ↑':''),()=>{
          descending=order===key?!descending:true
          order=key;render()
          table.querySelector('[data-order="'+key+'"]')?.focus()
        },'prSort')
        sort.dataset.order=key
        columns.append(sort)
      }
      header('count','Objects');header('size','Shallow')
      if(baseline){header('countDelta','Δ objects');header('sizeDelta','Δ size')}
      table.style.setProperty('--pr-count',columns.children.length-1)
      table.replaceChildren(columns,list)
      const total=key=>ranked.reduce((s,r)=>s+rows[r.id][key],0)
      context.replaceChildren(msg(count(total('count'))+' objects · '+bytes(total('size'))+' in these classes'),
        msg(baseline?'Compare snapshots of the same workload. Growth alone does not establish a leak.':
          'Project counts include only classes matched to a source declaration.'))
      if(!ranked.length){
        list.append(blank('No matching classes','Try a shorter name or remove a filter.',
          button('Clear filters',()=>{search.value='';local.checked=false;exact.checked=false;group.value='all';render()},'soft')))
        drawer.replaceChildren()
        return
      }
      let current=ranked.find(item=>rows[item.id].name===selected)||ranked[0]
      function select(rank){
        current=rank
        const item=rows[rank.id]
        selected=item.name
        for(const node of list.querySelectorAll('.prItem'))node.setAttribute('aria-pressed',String(Number(node.dataset.index)===rank.id))
        const identity=box('prIdentity',small('Class'),code(item.name))
        const detail=(label,value,hint='')=>box('prFact',small(label),el('strong','',value),hint&&small(hint))
        const facts=box('prFacts',detail('Shallow size',bytes(item.size),pct(rank.share)),detail('Objects',count(item.count)))
        if(item.count)facts.append(detail('Average per object',bytes(item.size/item.count)))
        drawer.replaceChildren(identity,facts)
        if(baseline){
          const verdict=!item.priorCount?'Added class':!item.count?'Removed class':'Change from baseline'
          drawer.append(box('prLinks',box('row',small(verdict),grow(),swapSnapshots(report,baseline,item.name)),
            msg(signed(rank.countDelta)+' objects · '+sizeDelta(rank.sizeDelta),'prComparison'),
            msg('Before · '+count(item.priorCount)+' objects · '+bytes(item.priorSize))))
        }
        const loc=locations.get(item.name)
        if(!exact.checked||search.value.trim()!==item.name)drawer.append(button('Focus class',()=>{
          search.value=item.name;exact.checked=true;group.value='all';render()
          table.querySelector('.prItem')?.focus()
        },'soft','target'))
        if(loc)drawer.append(box('prSource',box('row',small('Declaration'),grow(),
          button('Go to source',()=>goTo(report,loc),'textBtn','target')),sourceExcerpt(loc.doc,loc.start,loc.end,2)))
        relatedClasses(drawer,report,item.name)
        drawer.scrollTop=0
      }
      function append(offset){
        const page=ranked.slice(offset,offset+150)
        const fragment=document.createDocumentFragment()
        for(const rank of page){
          const item=rows[rank.id]
          const node=button('',()=>select(rank),'prItem')
          node.dataset.index=String(rank.id)
          node.setAttribute('aria-pressed',String(rank.id===current.id))
          node.title=item.name+' · '+count(item.count)+' objects · '+count(item.size)+' B'
          const meter=span('prMeter')
          meter.style.width=bounded(rank.share,0,100)+'%'
          node.append(span('prName',meter,item.local&&span('prSourceMark'),span('clip',item.name),small(pct(rank.share))),
            span('',count(item.count)),span('',bytes(item.size)))
          if(baseline)node.append(span(color(rank.countDelta),signed(rank.countDelta)),span(color(rank.sizeDelta),sizeDelta(rank.sizeDelta)))
          const loc=locations.get(item.name)
          node.ondblclick=()=>loc&&goTo(report,loc)
          node.onkeydown=e=>{
            if(e.key==='ArrowDown'||e.key==='ArrowUp'){
              e.preventDefault()
              const other=e.key==='ArrowDown'?node.nextElementSibling:node.previousElementSibling
              other?.focus()
              if(other?.classList.contains('prItem'))other.click()
            }
            if(e.key==='Enter'&&loc){e.preventDefault();goTo(report,loc)}
          }
          fragment.append(node)
        }
        const next=offset+page.length
        if(next<ranked.length){
          const more=button('Show more classes',()=>{more.remove();append(next)},'prMore textBtn')
          fragment.append(more)
        }
        list.append(fragment)
      }
      append(0)
      select(current)
      if(ranked.length===1)snapshotHistory(list,report,baseline,rows[current.id].name,historyMeasure,(peer,metric)=>{
        search.value=rows[current.id].name;exact.checked=true;historyMeasure=metric;chooseBaseline(peer)
      })
    }
  }
  function view(report,findType='',priorReport=null,focus=null){
    if(report.raw.format===HPROF)return retainedView(report,findType,priorReport)
    if(report.raw.format===HEAP)return heapView(report,findType,priorReport)
    let source=prepare(report)
    const {raw}=report,java=source.java,native=raw.route==='native'
    const choices=optionsFor(source)
    const state={
      metric:java?(raw.samples?'java':raw.nativeSamples?'native':raw.allocationEvents?'alloc':raw.waits?.length?'wait':
        raw.io?.length?'io':'memory'):native?'cpu':'ops',
      clock:'wall',
      sort:'own',descending:true,query:'',local:false,view:'hot',thread:'all',reverse:false,
      waitKind:'-1',waitThread:null,waitOrder:'total',object:'',scope:null,leaf:false,window:null,
      ioKind:'-1',ioMeasure:'duration',ioOrder:'duration',ioSelected:null,
      byLine:false,signal:raw.samples?0:raw.nativeSamples?1:raw.allocationEvents?2:raw.waits?.length?3:0,
      basis:'own',group:'all',minShift:0,orderBy:'magnitude',orderDesc:true,alertAt:10,flameWidth:'blend',
      activityThread:null,returnThread:null,
      memoryChart:source.memory?.resident>=0?'resident':'cpu',
      start:0,end:java?source.bins.length-1:raw.series.length-1,limit:150,selected:null
    }
    if(findType&&java){state.metric='alloc';state.object=findType}
    if(state.metric==='wait')state.view='threads'
    if(state.metric==='io')state.view='events'
    if(focus)Object.assign(state,focus)
    let baseline=priorReport?prepare(priorReport):null,reference=null,model,prior,entries,zoom,flameRoot,memory,timing,queryTask
    const toolbar=recordingToolbar(report,peer=>{
      clearReference()
      baseline=peer?prepare(peer):null
      if(!baseline&&state.sort==='change')state.sort='own'
      resetRange();rebuild()
    },priorReport)
    const compare=toolbar.querySelector('[aria-label="Compare recording"]')
    const comparisonHint=compare.title
    const referenceChoice=new Option('Pinned interval','interval')
    function clearReference(){
      if(!reference)return
      reference=null
      referenceCache=null
      if(compare.value==='interval')compare.value=''
      referenceChoice.remove()
      compare.disabled=compare.options.length<2
      compare.title=comparisonHint
      if(state.sort==='change')state.sort='own'
    }
    function pinReference(swap=false){
      const {start,end}=state
      const next=swap?{first:reference.start,last:reference.end}:cr('profiler.adjacent',start,end,steps())
      baseline=null
      reference={start,end}
      if(!referenceChoice.parentNode)compare.append(referenceChoice)
      compare.disabled=false
      compare.value='interval'
      compare.title='Comparing two intervals of this recording. Choose another recording to replace the pinned interval.'
      Object.assign(state,{start:next.first,end:next.last,window:null,backwards:false})
      if(!java&&!sampleChart()&&state.sort==='change')state.sort='own'
      rebuild()
    }
    const overlaps=()=>reference&&reference.start<=state.end&&reference.end>=state.start
    // Brushing the current interval should not process the same reference
    // stacks again. Only the filters that actually change attribution, and
    // a change of source mapping, invalidate the previous aggregation.
    let referenceCache=null
    function referenceModel(tree){
      const key=JSON.stringify([reference.start,reference.end,state.metric,state.thread,state.waitKind,
        state.ioKind,state.ioMeasure,state.object,state.scope?.key,state.leaf,state.byLine,state.view==='project',tree,tree&&state.reverse])
      if(referenceCache?.source!==source||referenceCache.key!==key)
        referenceCache={source,key,model:aggregate(source,{...state,...reference},tree)}
      return referenceCache.model
    }
    const notices=box('prNotices')
    const summary=box('prStats')
    const review=box('prReview')
    const metrics=box('prTabs')
    const filters=box('prFilters')
    const graph=box('prPlot')
    const sampleChart=()=>native&&state.clock==='samples'
    const steps=()=>java?source.bins.length:sampleChart()?source.sampleBins:raw.series.length
    const clock=native?dropdown('Batch chart',[['wall','Wall time'],['cpu','Process CPU time'],
      ...(source.sampleBins?[['samples','Sample timeline']]:[])],state.clock,value=>{
      const previous=sampleChart()
      state.clock=value
      // A sample is never assigned to a release batch. The two executables
      // run separately, and their wall clocks have no common origin.
      if(previous!==sampleChart()){
        clearReference()
        Object.assign(state,{start:0,end:steps()-1,window:null,backwards:false})
      }
      rebuild()
    }):null
    const selection=box('prMethodScope')
    const main=box('prMain')
    const message=box('prContext')
    const container=box('prContent',toolbar,notices,summary,budgetRow(report,source.timing),review,box('prMetricRow',metrics,filters),graph,selection,main,message)
    const thread=java?reportPicker('Sample thread',[['all','All threads'],...source.threads.map(id=>[id,prettyThread(id)])],
      state.thread,value=>{state.thread=value;rebuild()}):null
    const waitFilter=java?dropdown('Wait category',[['-1','All waits'],...waitNames.map((name,i)=>[i,name])],
      state.waitKind,value=>{state.waitKind=value;rebuild()}):null
    const ioFilter=raw.io?dropdown('I/O category',[['-1','All I/O'],...ioNames.map((name,i)=>[i,name])],
      state.ioKind,value=>{state.ioKind=value;state.ioSelected=null;rebuild()}):null
    const ioMeasure=raw.io?dropdown('Measure I/O by',Object.entries(ioTitles),
      state.ioMeasure,value=>{state.ioMeasure=value;rebuild()}):null
    const available=raw.waits?signals:signals.slice(0,3)
    const signalPicker=java?dropdown('Rank threads by',available.map(([name],i)=>[i,name]),
      state.signal,value=>{state.signal=Number(value);state.activityThread=null;rebuild()}):null
    let allocationFilter=null
    function allocationClass(){
      if(!allocationFilter)allocationFilter=reportPicker('Allocated class',[['','All classes'],...source.allocations.map(name=>[name,name])],
        state.object,value=>{state.object=value;rebuild()})
      allocationFilter.value=state.object
      allocationFilter.title=state.object||'Filter samples to one allocated class'
      return allocationFilter
    }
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
    function setMetric(value){
      Object.assign(state,{metric:value,query:'',local:false,sort:'own',descending:true,object:'',byLine:false,basis:'own',
        view:value==='wait'?'threads':value==='io'?'events':'hot',selected:null,reverse:false,scope:null,leaf:false})
      if(value==='activity'&&state.returnThread!=null){
        state.thread=thread.value=state.returnThread
        state.returnThread=null
      }
    }
    for(const [value,label] of choices){
      const tab=button(label,()=>{setMetric(value);rebuild()},'prTab')
      tab.dataset.metric=value
      metrics.append(tab)
    }
    function resetRange(){
      state.start=0;state.end=steps()-1
      state.window=null
      state.backwards=false
      state.scope=null
      state.leaf=false
      state.thread='all'
      state.returnThread=null
      state.activityThread=null
      state.object=''
      if(thread)thread.value='all'
      state.waitKind='-1'
      if(waitFilter)waitFilter.value='-1'
      state.ioKind='-1'
      state.ioSelected=null
      if(ioFilter)ioFilter.value='-1'
    }
    function pathsThrough(row,reverse=false){
      const scope=row?{key:row.key,name:row.name,descriptor:row.descriptor}:null
      Object.assign(state,{scope,leaf:false,reverse,selected:scope?.key,view:'tree',query:'',local:false})
      rebuild()
    }
    function projectThrough(row){
      const scope={key:row.key,name:row.name,descriptor:row.descriptor}
      Object.assign(state,{scope,leaf:false,selected:null,view:'project',query:'',local:false,sort:'own',descending:true})
      rebuild()
    }
    function stacksAt(row,leaf=null){
      const scope={key:row.key,name:row.name,descriptor:row.descriptor}
      Object.assign(state,{scope,byLine:true,leaf:false,reverse:false,selected:leaf?.key||row.key,
        view:leaf?'hot':'tree',query:'',local:false,sort:'own',descending:true})
      rebuild()
      if(leaf)table.querySelector('.prItem[aria-pressed="true"]')?.scrollIntoView({block:'nearest'})
    }
    function groupBy(value,row=null,line=null){
      const byLine=value==='line'
      const options={byLine,scope:null,leaf:false,selected:null}
      if(row)Object.assign(options,{view:'hot',query:'',local:false,
        selected:byLine?lineKey(row,line):row.methodKey})
      Object.assign(state,options)
      rebuild()
      if(row)table.querySelector('.prItem[aria-pressed="true"]')?.scrollIntoView({block:'nearest'})
    }
    function scopeControl(){
      const {scope}=state
      if(!scope){selection.replaceChildren();return}
      const title=scope.name+(scope.descriptor||'')
      const method=span('clip',title)
      method.title=title
      const check=field('Self only','','','checkbox')
      check.checked=state.leaf
      check.onchange=()=>{state.leaf=check.checked;rebuild()}
      const match=el('label','row prCheck',check,'Self only')
      match.title='Include stacks only when this '+(state.byLine?'line':'method')+' is the innermost frame'
      selection.replaceChildren(small('Paths through'),method,match,
        button(state.byLine?'All lines':'All methods',()=>pathsThrough(null),'textBtn','back'))
    }
    function reviewTiming(){
      if(java||!baseline&&(!reference||sampleChart())){review.replaceChildren();return}
      if(overlaps()){
        review.replaceChildren(msg('Select disjoint batches for a timing review.'))
        review.title=''
        return
      }
      const series=sampleChart()?raw.series:raw.series.slice(state.start,state.end+1)
      const earlier=reference?raw.series.slice(reference.start,reference.end+1):baseline.raw.series
      const result=cr('profiler.review',earlier,series,state.alertAt)
      const {outcome,beforeLow,beforeHigh,afterLow,afterHigh,shift}=result
      const title={slower:'Possible slowdown',faster:'Possible speedup',short:reference?'Need 8 batches per interval':'Need 8 batches per run',
        overlap:'Timing ranges overlap',stable:'Within review threshold'}[outcome]
      const detail=outcome==='short'?'':ms(beforeLow)+'–'+ms(beforeHigh)+' → '+ms(afterLow)+'–'+ms(afterHigh)
      const label=el('strong',outcome==='slower'?'prUp':outcome==='faster'?'prDown':'',title)
      const threshold=dropdown('Review timing changes of',[5,10,20,50].map(n=>[n,n+'%']),
        state.alertAt,n=>{state.alertAt=Number(n);reviewTiming()})
      review.replaceChildren(label,span('','Median '+signed(shift)+'%'),
        ...(detail?[small('Middle 50% · '+detail)]:[]),grow(),small('Review at'),threshold)
      review.title='Baseline → current selection. A lead requires at least 8 warmed batches on each side, a median change at or above the threshold, and non-overlapping middle halves. Repeat with matching inputs to confirm.'
    }
    function rebuild(){
      clearTimeout(queryTask)
      scopeControl()
      for(const tab of metrics.children)tab.setAttribute('aria-pressed',String(tab.dataset.metric===state.metric))
      const mem=state.metric==='memory',wait=state.metric==='wait',activity=state.metric==='activity'
      const partial=state.start>0||state.end<steps()-1
      const batches=partial&&!sampleChart()
      const narrowed=partial||state.thread!=='all'&&!mem
      const alloc=state.metric==='alloc',io=state.metric==='io'
      if(java){
        memory=partial?memoryOf(source.bins.slice(state.start,state.end+1)):source.memory
      }else timing=batches?timingOf(raw.series.slice(state.start,state.end+1)):source.timing
      reviewTiming()
      const value=java?ms(raw.wallMs)+(raw.origin?' · observed span':raw.limited?' · limit reached':report.exit?' · exit '+report.exit:' · app runtime'):
        count(raw.iterations*raw.series.length)+' timed calls'
      const tags=[tag(value)]
      if(native){
        const mapped=raw.samples-raw.runnerSamples-raw.systemSamples-raw.unknownSamples
        tags.push(tag(count(mapped)+' of '+count(raw.samples)+' CPU samples mapped'+(sampleChart()?' · full run':''),
          count(raw.runnerSamples)+' measurement loop · '+count(raw.systemSamples)+' system libraries · '+count(raw.unknownSamples)+' unresolved'))
        if(raw.partialStacks)tags.push(msg(count(raw.partialStacks)+(raw.partialStacks===1?' incomplete stack path':' incomplete stack paths'),'warning'))
      }
      if(raw.origin==='attached'&&!report.imported)tags.push(msg('Attached JVM. Check that source matches.'))
      if(report.imported)tags.push(msg(importNote(report)+'Check that source matches.','warning'))
      if(stale(report))tags.push(msg('Source changed. Record again to jump to code.','warning'))
      if(raw.dropped||raw.trimmed||raw.truncated)tags.push(msg(
        java?count(raw.dropped)+' events omitted · '+count(raw.trimmed)+' truncated stacks':'Trace truncated. Counts show the captured portion.','warning'))
      if(raw.droppedWaits)tags.push(msg(count(raw.droppedWaits)+' wait events omitted','warning'))
      if(raw.droppedIO)tags.push(msg(count(raw.droppedIO)+' I/O events omitted','warning'))
      if(raw.failed)tags.push(msg(count(raw.failed)+' project tests failed','warning'))
      if(baseline){
        tags.push(msg('Compared with '+(narrowed?'the full baseline':'a full run')+'. Check that inputs match.'))
        const b=baseline.raw
        if(b.dropped||b.droppedIO||b.droppedWaits||b.trimmed||b.truncated)tags.push(msg('Baseline includes omissions.','warning'))
      }
      if(reference){
        tags.push(msg(java?mem?'Comparing process metrics for two intervals.':'Both intervals use the same filters.':
          sampleChart()?'Comparing diagnostic stacks. Release timings are unchanged.':'Comparing warmed batches. The stack trace is unchanged.'))
        if(overlaps())tags.push(msg('Intervals overlap.','warning'))
        const duration=({start,end})=>sampleChart()?Math.min((end+1)*sampleUnit,raw.sampleSpanNs)-start*sampleUnit:end-start+1
        if(duration(reference)!==duration(state))tags.push(msg('Unequal interval lengths.','warning'))
      }
      notices.replaceChildren(...tags)
      offerSources(notices,report,source.matches,()=>{
        source=prepare(report)
        const peer=history.find(item=>item.raw===baseline?.raw)
        if(peer)baseline=prepare(peer)
        rebuild()
      })
      filters.replaceChildren(...(mem?[chart]:activity?[signalPicker,thread]:
        wait?[waitFilter,thread]:io?[ioFilter,ioMeasure,thread]:alloc?[allocationClass(),thread]:java?[thread]:native?[clock]:[]))
      if(narrowed||wait&&state.waitKind!=='-1'||io&&state.ioKind!=='-1'||alloc&&state.object||state.scope)
        filters.append(button('Reset filters',()=>{resetRange();rebuild()},'textBtn','refresh'))
      function tile(name,n,prev,fmt,title){
        const label=fmt(n)
        const delta=prev!=null&&prev>=0&&n>=0?prev===0?(n===0?'0%':'new'):signed(100*(n-prev)/prev)+'%':''
        const node=box('prStat',small(name),box('row',el('strong','',label),delta&&span('prDelta',delta)))
        node.title=title+(delta?' · baseline '+fmt(prev):'')
        return node
      }
      if(java){
        const before=reference?memoryOf(source.bins.slice(reference.start,reference.end+1)):baseline?.memory
        summary.replaceChildren(
          tile('JVM CPU',memory.cpu,before?.cpu,pct,'Mean JVM user + system load across all processors and all threads'),
          tile('Peak resident',memory.resident,before?.resident,bytes,'Highest recorded process resident set'),
          tile('Heap at GC',memory.heap,before?.heap,bytes,'Highest used heap observed before or after garbage collection'),
          tile('Last after GC',memory.after,before?.after,bytes,'Last used heap observed after garbage collection'),
          tile('GC pauses',memory.pause,before?.pause,n=>ms(n/1e6),'Sum of recorded garbage collection pause times'))
      }else{
        const compareBatches=reference&&!sampleChart()
        const before=compareBatches?timingOf(raw.series.slice(reference.start,reference.end+1)):baseline?.timing
        const beforeCPU=native&&compareBatches?cpuOf(raw.cpuSeries.slice(reference.start,reference.end+1)):baseline?.cpu
        summary.replaceChildren(
          tile('Median per call',timing.median,before?.median,ms,'Median of warmed batch means, including the call boundary'),
          tile('P95 per call',timing.p95,before?.p95,ms,'95th percentile of batch means, not individual call times'),
          tile('Mean throughput',1000/timing.mean,before?1000/before.mean:null,n=>count(n)+'/s','Calls per second over all measured batches'),
          native?tile('Mean CPU per call',batches?cpuOf(raw.cpuSeries.slice(state.start,state.end+1)):source.cpu,beforeCPU,ms,
            'Process CPU time in each measured batch divided by its call count'):
            tile('Compile & test',raw.compileMs,baseline?.raw.compileMs,ms,'Initial project compile and test request in the isolated worker'),
          native?tile('Peak resident',raw.peakRSS,baseline?.raw.peakRSS,bytes,'Maximum resident size of the entire release process, including the measurement loop'):
            tile('Compiler memory',raw.memoryAfter,baseline?.raw.memoryAfter,bytes,'Reserved compiler WebAssembly memory after timing. Application heap is not measured.'))
      }
      if(mem){
        const [name,reading,formatter]=charts[state.memoryChart]
        graph.replaceChildren(timeline(source.bins.map(reading),formatter,name,baseline?.bins.map(reading)))
        memoryView()
        message.replaceChildren(msg('JVM process metrics cover every thread. No heap reading is inferred between garbage collections. A dash means no observation.'))
        return
      }
      if(activity){
        model=threadActivity(source,state)
        prior=baseline&&(state.signal<3||baseline.raw.waits)?
          threadActivity(baseline,{...state,thread:'all',start:0,end:Infinity},true):null
        const [name,,,formatter]=signals[state.signal]
        graph.replaceChildren(timeline(model.series,formatter,name,prior?.series))
        message.replaceChildren(msg('Each color has its own scale across threads. Gaps mean no observed event.'+
          (raw.waits?' Entry time is part of total wait.':'')))
        if(prior)message.append(msg('The baseline covers all threads. Thread IDs may change between runs.'))
        else if(baseline)message.append(msg('The baseline has no wait recording.','warning'))
        activityView()
        return
      }
      model=aggregate(source,state,state.view==='flame'||state.view==='tree')
      const comparePaths=state.view==='flame'&&state.flameWidth!=='plain'
      prior=reference&&(java||sampleChart())?referenceModel(comparePaths):baseline&&(!wait||baseline.raw.waits)&&(!io||baseline.raw.io)?
        aggregate(baseline,{...state,thread:'all',start:0,end:Infinity},comparePaths):null
      if(!prior&&state.view==='changes')state.view='hot'
      entries=comparison(model,prior)
      zoom=flameRoot=comparePaths&&canCompare()&&!prior.reduced&&!model.reduced?
        differentialTree(model.root,prior.root,state.flameWidth):model.root
      const metricLabel={java:'Java samples',native:'Native samples',alloc:'Estimated allocation',types:'Estimated allocation',
        wait:'Total thread wait',io:ioTitles[state.ioMeasure]}
      graph.replaceChildren(sampleChart()?
        timeline(model.series,count,'CPU samples',baseline?.sampleBins?prior?.series:null):native&&state.clock==='cpu'?
        timeline(raw.cpuSeries,ms,'Mean CPU per call',baseline?.raw.cpuSeries):
        timeline(model.series,java?format():ms,java?metricLabel[state.metric]:'Batch mean per call',prior?.series))
      if(!entries.some(row=>row.key===state.selected))state.selected=null
      state.limit=150
      const description=project()?
        'Each stack counts once at its deepest matched project line. In callees counts work ending deeper in the stack.':
        java?
        io?'Whole I/O events are grouped by finish time. Durations can overlap. Impulse requests a 1 ms threshold. Other recordings may differ.':
        wait?'Completed waits ≥ 1 ms. Overlapping waits add across threads. A parked or sleeping thread can be idle by design.':
        state.metric==='alloc'||state.metric==='types'?
          'JFR sample weights estimate allocated bytes. They do not measure retained objects.':
          state.metric==='native'?'Samples at native method boundaries can include waiting. These are JVM stacks, not native CPU time.':
          'Self counts leaf samples. Inclusive counts each sampled stack containing the '+(state.byLine?'line':'method')+' once.':
        sampleChart()?'Select a diagnostic interval to filter CPU samples. Release timings above cover every batch.':
        native?'Batch selection changes timings only. CPU samples come from a separate optimized run. '+
          (raw.stackSamples==null?'Paths show inlined calls only.':'Paths include captured callers and inlined calls.'):
        raw.data?'Recorded expression evaluations from one separate trace. Batch timing covers the whole call.':
        'Interpreter operations and calls come from one separate trace. They are not per-function timings.'
      message.replaceChildren(msg(description))
      if(sampleChart()&&baseline&&!baseline.sampleBins)message.append(msg('The baseline has no sample timeline. Totals use the full run.'))
      if(state.scope)message.append(msg('Each matching stack counts once. Paths start at the innermost match.'))
      if(state.byLine&&baseline&&prior)message.append(msg('Line numbers must match across versions.'))
      if(state.metric==='sites'&&baseline&&prior)message.append(msg('Sites match by function and byte range. Editing source can move them.'))
      if(prior&&state.view==='hot')message.append(msg('Δ pp = change in self share, in percentage points.'))
      if(prior&&project())message.append(msg(canCompare()?
        'Δ pp compares the share attributed to matching source lines.'+(reference?'':' Check both source revisions.'):
        'Both selections need matching project samples to compare line shares.'))
      if(prior&&state.view==='changes')message.append(msg('Δ pp measures share in percentage points. An increase can come from less work elsewhere.'))
      if(wait&&baseline&&!prior)message.append(msg('The baseline has no wait recording.','warning'))
      if(io&&baseline&&!prior)message.append(msg('The baseline has no I/O recording.','warning'))
      body()
    }

    function timeline(values,format,title,baseline){
      // A reference interval lives on this timeline, with its own marker.
      // Drawing the full series again behind itself would suggest a second run.
      if(reference)baseline=null
      const first=state.start,last=state.end
      const [left,right]=state.window||[0,values.length-1],width=right-left+1
      const visible=values.slice(left,right+1)
      const from=baseline?left*baseline.length/values.length:0
      const until=baseline?(right+1)*baseline.length/values.length:0
      const ghost=baseline?.slice(Math.floor(from),Math.ceil(until))
      const range=values.slice(first,last+1)
      const peak=Math.max(0,...visible,...(ghost||[]))
      const samples=sampleChart()
      const label=i=>java?ms(i*raw.bucketMs):samples?nanos(Math.min(i*sampleUnit,raw.sampleSpanNs)):'Batch '+(i+1)
      const edge=i=>label(java||samples?i+1:i)
      const scale=box('prScale',span('',label(left)),grow())
      const zoomed=!!state.window
      const partial=first>0||last<values.length-1
      if(zoomed||partial||reference){
        function action(label,run,disabled=false){
          const control=button(label,run,'textBtn')
          control.disabled=disabled
          return control
        }
        function pan(direction){
          const next=bounded(left+direction*Math.ceil(width/2),0,values.length-width)
          state.window=[next,next+width-1]
          update(first+next-left,last+next-left)
        }
        if(first>left||last<right)scale.append(action('Zoom selection',()=>{
          state.window=[first,last]
          rebuild()
        }))
        if(partial){
          const pin=action(reference?'Replace interval':'Pin interval',()=>pinReference())
          pin.title='Use this selection as the baseline and compare an adjacent interval. This replaces any recording comparison.'
          scale.append(pin)
        }
        if(reference)scale.append(action('Swap intervals',()=>pinReference(true)),
          action('Clear interval',()=>{clearReference();rebuild()}))
        if(zoomed)scale.append(action('Earlier',()=>pan(-1),left===0),
          action('Later',()=>pan(1),right===values.length-1),
          action('Full timeline',()=>{state.window=null;rebuild()}))
        scale.append(grow())
      }
      scale.append(span('',edge(right)))
      const measure=part=>java||samples?state.metric==='memory'?Math.max(-1,...part):part.reduce((a,b)=>a+b,0):
        native&&state.clock==='cpu'?cpuOf(part):timingOf(part).mean
      const total=!java&&!samples&&state.clock==='wall'?timing.mean:measure(range)
      const subtitle=java?(state.metric==='memory'?'peak':events(model.events))+' · '+raw.bucketMs+' ms bins':
        samples?'Diagnostic · '+nanos(sampleUnit)+' bins':count(range.length)+' × '+count(raw.iterations)+' calls'
      const detail=box('prReadout',span('prChartLabel',title),el('strong','',format(total)),small(subtitle))
      const interval=reference&&span('prRefLabel','Baseline · '+label(reference.start)+' – '+edge(reference.end)+
        ' · '+format(measure(values.slice(reference.start,reference.end+1))))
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
      canvas.setAttribute('aria-valuemin',String(left+1))
      canvas.setAttribute('aria-valuemax',String(right+1))
      canvas.setAttribute('aria-valuenow',String((state.backwards?first:last)+1))
      canvas.setAttribute('aria-valuetext',label(first)+' to '+edge(last))
      canvas.tabIndex=0
      function select(lo,hi){
        selection.style.left=(100*(lo-left)/width)+'%'
        selection.style.width=(100*(hi-lo+1)/width)+'%'
        selection.hidden=lo===left&&hi===right
      }
      function update(lo,hi,backwards=false){
        if(lo===first&&hi===last&&backwards===!!state.backwards)return
        state.start=lo;state.end=hi
        state.backwards=backwards
        rebuild()
      }
      function at(e){
        const rect=canvas.getBoundingClientRect()
        return bounded(left+Math.floor((e.clientX-rect.left)/rect.width*width),left,right)
      }
      function bars(array,cls){
        const layer=box(cls)
        if(array.length>150)layer.style.gap=0
        for(const value of array){
          const bar=el('i')
          if(value>0&&peak>0)bar.style.height='max(2px,'+100*value/peak+'%)'
          if(value<0)bar.className='missing'
          layer.append(bar)
        }
        return layer
      }
      if(ghost?.length){
        const layer=bars(ghost,'prGhost')
        // Clip fractional edge bins rather than stretching them to fit.
        layer.style.left=100*(Math.floor(from)-from)/(until-from)+'%'
        layer.style.right=100*(until-Math.ceil(until))/(until-from)+'%'
        canvas.append(layer)
      }
      canvas.append(bars(visible,'prSamples'),selection)
      if(reference&&reference.start<=right&&reference.end>=left){
        const marker=box('prReference')
        marker.style.left=(100*(Math.max(left,reference.start)-left)/width)+'%'
        marker.style.right=(100*(right-Math.min(right,reference.end))/width)+'%'
        canvas.append(marker)
      }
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
        }else caption.textContent=label(index)+' · '+format(value)+(samples?(value===1?' sample':' samples'):'')
      }
      canvas.onpointerup=e=>{
        if(anchor==null)return
        const index=at(e),start=anchor
        anchor=null
        // A single click restores the full range after a one-bin selection.
        if(start===index&&first===last&&first===index)update(left,right)
        else update(Math.min(index,start),Math.max(index,start))
      }
      canvas.onpointercancel=()=>{anchor=null;select(first,last)}
      canvas.onpointerleave=summary
      canvas.onkeydown=e=>{
        if(!['ArrowRight','ArrowLeft','Home','End','Enter'].includes(e.key))return
        e.preventDefault()
        const cursor=state.backwards?first:last,origin=state.backwards?last:first
        const to=e.key==='Home'?left:e.key==='End'?right:bounded(cursor+(e.key==='ArrowRight'?1:-1),left,right)
        if(e.key==='Enter'){
          state.window=null
          update(0,values.length-1)
        }else if(e.shiftKey)update(Math.min(origin,to),Math.max(origin,to),to<origin)
        else update(to,to)
        graph.querySelector('.prBars')?.focus()
      }
      const legend=box('prLegend',interval,baseline&&span('','Baseline · normalized width'),grow(),caption)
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
    const format=()=>state.metric==='io'?({duration:nanos,size:bytes,count})[state.ioMeasure]:weights(state.metric)
    const types=()=>state.metric==='types'
    const project=()=>state.view==='project'
    const leafLabel=()=>project()?'Attributed':state.metric==='calls'?'Calls':state.metric==='ops'&&raw.data?'Hits':'Self'
    const extraLabel=()=>java?'Events':'Calls'
    const labelFor=()=>project()?'Project line':java?types()?'Object type':state.byLine?'Source line':'Method':raw.data||state.metric==='sites'?'Expression':'Function'
    const canCompare=()=>!!(prior?.root.total&&model.root.total&&(!project()||model.mapped&&prior.mapped))
    function body(){
      const waits=state.metric==='wait',io=state.metric==='io'
      if(io&&!model.root.total&&model.events&&state.view!=='changes')state.view='events'
      if(!entries.length&&!project()||!model.root.total&&!prior?.root.total&&!(io&&model.events)){
        const note=io?'Choose another thread, operation or time range. Fast I/O may be below the recording threshold.':
          waits?'Only completed waits of at least 1 ms are recorded. Select another thread or a longer interval.':
          java?state.metric==='native'?'No native method stack was sampled. Select Java stacks or try a workload that calls native methods.':
          state.metric==='java'?'Try a longer CPU-bound run. Very short programs may exit before the first sample.':
          'No sampled allocations in this window. Try a longer run or choose another thread.':
          sampleChart()&&raw.samples?'Choose another diagnostic interval or reset filters to see all sampled stacks.':
          native?'The diagnostic pass yielded no instruction samples. Release timing is available above.':
          'Timing is available above. This call did not yield traceable operations.'
        main.replaceChildren(blank(io?'No I/O in this selection':waits?'No waits in this selection':'No samples in this selection',note,
          button('Reset filters',()=>{resetRange();rebuild()},'soft','refresh')))
        return
      }
      const controls=box('prViewBar')
      function switcher(key,label,symbol){
        const node=button(label,()=>{
          if(project()||key==='project')Object.assign(state,{query:'',local:false,sort:'own',descending:true})
          state.view=key
          rebuild()
        },'prViewButton',symbol)
        node.setAttribute('aria-pressed',String(state.view===key))
        return node
      }
      if(waits)controls.append(switcher('threads','Threads','pulse'))
      if(io)controls.append(switcher('events','Events','pulse'))
      if(!io||model.root.total||prior?.root.total)controls.append(switcher('hot','Hotspots','list'))
      if(source.hasProject&&!types()&&(!io||model.root.total||prior?.root.total))
        controls.append(switcher('project','Project code','target'))
      if(prior)controls.append(switcher('changes','Changes','compare'))
      if(!raw.data&&(!io||model.root.total))controls.append(switcher('flame','Flame graph','wave'),switcher('tree','Call tree','nodes'))
      controls.append(grow())
      if(java&&!types()&&!project()&&state.view!=='threads'&&state.view!=='events'){
        const group=dropdown('Group hotspots by',[['method','Methods'],['line','Source lines']],
          state.byLine?'line':'method',groupBy)
        group.title='Group sampled stacks by method or exact line. Clears the active path filter.'
        controls.append(group)
      }
      if(state.view==='hot'||state.view==='changes'||project()){
        filterInput=field('Filter hotspots',state.query,java?'Filter methods or types':'Filter by name','search')
        filterInput.maxLength=400
        filterInput.className='prQuery'
        filterInput.oninput=()=>{
          state.query=filterInput.value;state.limit=150
          clearTimeout(queryTask)
          queryTask=setTimeout(()=>{if(state.view==='hot'||state.view==='changes'||project())renderRows()},entries.length>500?100:0)
        }
        filterInput.onkeydown=e=>{
          if(e.key==='Enter')table.querySelector('.prItem')?.focus()
          if(e.key==='Escape'&&filterInput.value){e.preventDefault();filterInput.value='';filterInput.oninput()}
        }
        if(java&&!types()&&!project()){
          const local=field('Project only','','','checkbox')
          local.checked=state.local
          local.onchange=()=>{state.local=local.checked;state.limit=150;renderRows()}
          controls.append(el('label','row prCheck',local,'Project only'))
        }
        controls.append(filterInput)
      }else if(state.view==='events'){
        controls.append(dropdown('Order I/O events by',[['duration','Longest first'],['size','Largest first'],
          ['time','By completion']],state.ioOrder,key=>{state.ioOrder=key;state.ioSelected=null;rebuild()}))
      }else if(state.view==='threads'){
        controls.append(dropdown('Order threads by',[['total','Total wait'],['longest','Longest wait'],
          ['count','Event count'],['entry','Monitor contention']],state.waitOrder,key=>{state.waitOrder=key;threads()}))
      }else{
        const direction=dropdown('Stack direction',state.scope?[['reverse','Callers'],['forward','Callees']]:
          [['forward','From callers'],['reverse','From leaves']],
          state.reverse?'reverse':'forward',key=>{state.reverse=key==='reverse';rebuild()})
        controls.append(direction)
        if(state.view==='flame'&&canCompare()){
          const width=dropdown('Flame graph width',[['blend','Mean share'],['current','Current share'],
            ['baseline','Baseline share'],['plain','Current · no diff']],state.flameWidth,key=>{state.flameWidth=key;rebuild()})
          width.title='Width of each branch. Mean share makes both added and removed paths visible.'
          controls.append(width)
        }
      }
      main.replaceChildren(content,drawer)
      content.replaceChildren(controls,table)
      if(state.view==='hot'||state.view==='changes'||project())renderRows()
      else if(state.view==='events')ioEvents()
      else if(state.view==='threads')threads()
      else if(state.view==='tree')tree()
      else flame()
    }
    function choose(row){
      state.selected=row.key
      for(const node of table.querySelectorAll('.prItem'))node.setAttribute('aria-pressed',String(node.dataset.index===String(row.id)))
      inspect(row)
    }
    function changeControls(){
      const select=(name,pairs,key)=>dropdown(name,pairs,state[key],value=>{
        state[key]=key==='minShift'?Number(value):value
        state.limit=150
        renderRows()
        table.querySelector('[aria-label="'+name+'"]')?.focus()
      })
      const filters=box('prChanges')
      if(!raw.data&&!types())filters.append(select('Cost to compare',[['own',leafLabel()],['total','Inclusive']],'basis'))
      filters.append(select('Show changes',[['all','All rows'],['rise','Increases'],['fall','Decreases'],
        ['added','Only current'],['removed','Only baseline']],'group'),
        select('Minimum share change',[['0','Any Δ'],['0.5','≥ 0.5 pp'],['1','≥ 1 pp'],['5','≥ 5 pp'],['10','≥ 10 pp']],'minShift'),
        grow(),small('Baseline '+format()(prior.root.total)+' → '+format()(model.root.total)))
      filters.title=reference?'Each side uses its own total. Both intervals share thread, category and call filters.':
        'Each side uses its own total. Compare the same workload and settings. The baseline spans all threads and the entire run.'
      return filters
    }
    function changeCells(node,row,rank,scale){
      const color=rank.shift>0?'prUp':rank.shift<0?'prDown':''
      const before=prior.rows.get(row.key)
      const flag=row.removed?'Only baseline':!before?'Only current':''
      const bar=span('prShiftMeter '+color)
      bar.style.width=50*Math.abs(rank.shift)/scale+'%'
      bar.style[rank.shift<0?'right':'left']='50%'
      const name=box('prName',row.loc&&span('prSourceMark'),span('clip',frameLabel(row)),flag&&small(flag))
      node.classList.add('prChangeRow')
      node.title=row.name+(row.descriptor||'')+' · '+pct(rank.earlier)+' → '+pct(rank.current)+' · '+signed(rank.shift)+' pp'
      const side=(n,fraction)=>box('prChangeValue',span('',format()(n)),small(pct(fraction)))
      node.append(box('prNameAndShift',name,box('prShiftBar',bar)),
        side(before?.[state.basis]||0,rank.earlier),side(row[state.basis],rank.current),
        span(color,signed(rank.shift)))
    }
    const frameLabel=row=>row.name+(row.overloaded?row.descriptor:'')
    function renderRows(){
      const changes=state.view==='changes'&&prior
      if(changes&&!canCompare()){
        table.replaceChildren(blank('No comparable signal',
          'Each run needs a positive total for this comparison. Try another metric, or clear the time, thread and stack filters.',
          button('Reset filters',()=>{resetRange();rebuild()},'soft')))
        drawer.replaceChildren()
        return
      }
      // Cradle ranks the same model for keyboard search and column sorting.
      const rows=entries.filter(row=>!types()||row.type).map(row=>{
        const base={id:row.id,name:frameLabel(row).slice(0,400),local:!!row.loc}
        if(project())return {...base,own:row.own,total:row.atLine,count:row.below,prior:row.prior}
        if(!changes)return {...base,own:row.own,total:row.total,count:row.count,prior:row.prior}
        const before=prior.rows.get(row.key)
        return {...base,before:before?.[state.basis]||0,after:row[state.basis],
          local:!!(row.loc||before?.loc),added:!before,removed:row.removed}
      })
      // Keep each request well below the compiler input limit even for long
      // generated class names. Preserve Cradle's order across chunks.
      const ranked=[]
      for(let i=0;i<rows.length;i+=1200){
        const slice=rows.slice(i,i+1200)
        if(changes)ranked.push(...cr('profiler.changes',slice,prior.root.total,model.root.total,
          state.query,state.local,state.group,state.minShift,state.orderBy,state.orderDesc))
        else ranked.push(...cr('profiler.ranking',slice,model.root.total,prior?.root.total||0,
          state.query,state.local,state.sort,state.descending))
      }
      if(rows.length>1200)ranked.sort((a,b)=>a.order-b.order)
      const scale=changes?ranked.reduce((n,row)=>Math.max(n,Math.abs(row.shift)),.001):0
      const cols=box('prColumns')
      const list=box('prList prScroll')
      function header(key,label,help){
        const text=changes?label+(state.orderBy===key?state.orderDesc?' ↓':' ↑':''):sortLabel(label,key)
        const buttonNode=button(text,()=>{
          if(changes){
            state.orderDesc=state.orderBy===key?!state.orderDesc:true
            state.orderBy=key
          }else{
            state.descending=state.sort===key?!state.descending:true
            state.sort=key
          }
          renderRows()
          table.querySelector('[data-order="'+key+'"]')?.focus()
        },'prSort')
        buttonNode.dataset.order=key
        buttonNode.title=help
        cols.append(buttonNode)
      }
      const title=labelFor()+' · '+count(ranked.length)
      if(changes){
        cols.classList.add('prChangeColumns')
        header('magnitude',title,'Sort by absolute share change. Bars extend left for decreases and right for increases.')
        header('earlier','Baseline','Sort by share in the baseline')
        header('current','Current','Sort by share in this run')
        header('shift','Δ pp','Sort by signed difference in percentage points')
      }else if(project()){
        cols.append(span('',title))
        header('own','Attributed','All stacks assigned to this project line')
        header('total','At line','Stacks ending on this project line')
        header('count','In callees','Stacks ending in deeper frames with no matched project line')
        if(prior)header('change','Δ pp','Change in attributed share (percentage points)')
      }else{
        cols.append(span('',title))
        header('own',leafLabel(),'Sort by cost attributed to the leaf')
        if(!raw.data&&!types())header('total','Inclusive','Sort by cost in this frame and descendants')
        if(['ops','alloc','types','wait','io'].includes(state.metric)&&!raw.data)
          header('count',extraLabel(),'Sort by number of recorded leaf '+extraLabel().toLowerCase())
        if(prior)header('change','Δ pp','Change in share of self cost (percentage points)')
      }
      table.style.setProperty('--pr-count',cols.children.length-1)
      table.replaceChildren(cols,list)
      if(changes)table.prepend(changeControls())
      if(project()){
        const coverage=box('prProjectCoverage',
          msg(format()(model.mapped)+' of '+format()(model.root.total)+' mapped'),
          msg(format()(model.root.total-model.mapped)+' without a project line'))
        if(prior)coverage.append(msg(format()(prior.mapped)+' of '+format()(prior.root.total)+' mapped in baseline'))
        table.prepend(coverage)
        if(!entries.length){
          list.append(blank('No project lines in these stacks','Try another thread or interval. A matching source file and a recorded line number are required.',
            button('All hotspots',()=>{resetRange();state.view='hot';rebuild()},'soft')))
          drawer.replaceChildren()
          return
        }
      }
      if(!ranked.length){
        list.append(blank('No matching '+labelFor().toLowerCase()+'s','Try a shorter name or clear filters.',
          button('Clear filters',()=>{Object.assign(state,{query:'',local:false,group:'all',minShift:0});body()},'soft')))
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
          if(changes)changeCells(node,row,rank,scale)
          else{
            node.title=row.name+(row.descriptor||'')+' · '+pct(rank.share)+(project()?' attributed':' self')
            const meter=span('prMeter')
            meter.style.width=bounded(rank.share,0,100)+'%'
            const name=span('prName',meter,row.loc&&span('prSourceMark'),span('clip',frameLabel(row)),small(pct(rank.share)))
            node.append(name,span('',format()(row.own)))
            if(project())node.append(span('',format()(row.atLine)),span('',format()(row.below)))
            else{
              if(!raw.data&&!types())node.append(span('',format()(row.total)))
              if(['ops','alloc','types','wait','io'].includes(state.metric)&&!raw.data)node.append(span('',count(row.count)))
            }
            if(prior)node.append(span(canCompare()?rank.change>0?'prUp':rank.change<0?'prDown':'':'',canCompare()?signed(rank.change):'—'))
          }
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
            const first=list.children.length
            state.limit=to+150;append(to,state.limit)
            list.children[first]?.focus()
          },'prMore textBtn')
          list.append(more)
        }
      }
      const offset=ranked.indexOf(current)
      if(offset>=state.limit){
        // Jump straight to a distant selected hotspot without constructing
        // thousands of rows while switching projections.
        const start=offset-offset%150
        state.limit=start+150
        const previous=button('Show earlier · '+count(start),()=>{
          state.limit=150
          state.selected=null
          renderRows()
        },'prMore textBtn')
        list.append(previous)
        append(start,state.limit)
      }else append(0,state.limit)
      choose(entries[current.id])
    }
    function activityView(){
      const {rows,ranking,peaks,totals}=model
      const {signal,start,end}=state
      const width=end-start+1
      const [title,short,,format]=signals[signal]
      if(!ranking.length){
        main.replaceChildren(blank('No thread activity','Choose more time or include other threads.',
          button('Reset filters',()=>{resetRange();rebuild()},'soft','refresh')))
        return
      }
      const legend=box('prWaitLegend prActivityLegend')
      available.forEach(([label,name,tint],i)=>{
        const chip=span('prDot')
        chip.style.background=tint
        const key=button('',()=>{
          signalPicker.value=String(i)
          state.signal=i;state.activityThread=null;rebuild()
        },'prSignal')
        key.setAttribute('aria-pressed',String(i===signal))
        key.setAttribute('aria-label','Rank by '+label)
        key.title='Rank by '+label.toLowerCase()
        key.append(chip,span('',name))
        legend.append(key)
      })
      const head=box('prThreadHead',span('','Thread · '+count(rows.size)),
        box('row',span('',ms(start*raw.bucketMs)),grow(),span('',ms((end+1)*raw.bucketMs))),span('',short))
      const list=box('prScroll prThreadList')
      const readout=box('prLaneReadout')
      readout.setAttribute('aria-live','off')
      const reset=()=>{readout.textContent='Hover a strip to inspect a bin. Select a thread to open its stacks.'}
      reset()
      main.replaceChildren(box('prCenter',legend,head,list,readout),drawer)

      function drill(row,k,method=null){
        const target=signals[k][4]
        state.returnThread=state.thread
        state.activityThread=row.id
        setMetric(target)
        state.thread=thread.value=String(row.id)
        if(target==='wait'){
          state.waitKind=waitFilter.value=k===4?'0':'-1'
          state.waitThread=row.id
        }else state.view='tree'
        if(method)pathsThrough(method,true)
        else rebuild()
      }
      function leafFrames(row){
        const methods=new Map()
        function include(stack,weight){
          const frame=source.paths[stack]?.at(-1)
          if(!frame)return
          const item=methods.get(frame.key)||{frame,weight:0}
          item.weight+=weight
          methods.set(frame.key,item)
        }
        if(signal<3){
          for(const [,kind,,stack,,events,bytes] of row.points)
            if(kind===signal)include(stack,kind===2?bytes:events)
        }else for(const w of row.waits){
          if(signal===4&&w.kind!==0)continue
          const ns=Math.min(w.start+w.duration,(end+1)*source.unit)-Math.max(w.start,start*source.unit)
          include(raw.waits[w.id][5],ns)
        }
        return [...methods.values()].sort((a,b)=>b.weight-a.weight).slice(0,5)
      }
      function choose(row){
        state.activityThread=row.id
        for(const node of list.querySelectorAll('.prActivityRow'))
          node.setAttribute('aria-pressed',String(Number(node.dataset.thread)===row.id))
        const identity=box('prIdentity',small('Selected thread'),code(prettyThread(row.id)))
        const actions=box('prActivityActions',small('Open stacks in this interval'))
        available.forEach(([name,,tint,fmt],k)=>{
          const marker=span('prDot')
          marker.style.background=tint
          const amount=row.totals[k],n=row.events[k]
          const target=button('',()=>drill(row,k),'prActivityTarget')
          target.title=name+' · '+events(n)+' · '+pct(share(amount,totals[k]))+' of selected threads'
          target.disabled=!amount
          target.append(marker,span('',name),grow(),span('',fmt(amount)),icon('forward'))
          actions.append(target)
        })
        drawer.replaceChildren(identity,actions)
        let peak=0,best=0
        for(const [key,weight] of model.buckets(row)){
          const tick=start+Math.floor(key/5)
          if(key%5===signal&&(weight>peak||weight===peak&&tick<best)){peak=weight;best=tick}
        }
        if(!peak){drawer.append(msg('This thread has no observations for the selected signal in this interval.'));return}
        const peakNote=msg(title+' peaked at '+format(peak)+' between '+ms(best*raw.bucketMs)+' and '+ms((best+1)*raw.bucketMs)+'.')
        drawer.append(peakNote)
        if(width>1)drawer.append(button('Focus peak bin',()=>{
          state.start=state.end=best
          state.backwards=false
          rebuild()
        },'soft','target'))
        const leaves=leafFrames(row)
        if(!leaves.length)return
        const paths=box('prLinks',small('Leaf frames · open callers'))
        for(const {frame,weight} of leaves){
          const item=button('',()=>drill(row,signal,frame),'prLink')
          item.title=frame.name+(frame.descriptor||'')
          item.append(span('clip',frame.name),grow(),span('',format(weight)))
          paths.append(item)
        }
        drawer.append(paths)
      }
      function strips(row){
        const bins=model.buckets(row)
        // One SVG path per signal keeps a 500-bin row inexpensive to scroll.
        const svg=document.createElementNS('http://www.w3.org/2000/svg','svg')
        svg.setAttribute('viewBox','0 0 '+width+' '+available.length*12)
        svg.setAttribute('preserveAspectRatio','none')
        svg.setAttribute('aria-hidden','true')
        svg.setAttribute('class','prStrips')
        svg.style.height=available.length*11+'px'
        const paths=available.map(()=>'')
        for(const [key,amount] of bins){
          if(!amount)continue
          const k=key%5,x=Math.floor(key/5),base=k*12+11
          const h=Math.max(1,Math.round(10*amount/peaks[k]))
          paths[k]+='M'+x+' '+base+'h1v-'+h+'h-1Z'
        }
        paths.forEach((d,i)=>{
          if(!d)return
          const path=document.createElementNS(svg.namespaceURI,'path')
          path.setAttribute('d',d)
          path.setAttribute('fill',signals[i][2])
          path.setAttribute('opacity',i===signal?'1':'.65')
          svg.append(path)
        })
        svg.onpointermove=e=>{
          const rect=svg.getBoundingClientRect()
          const index=bounded(Math.floor((e.clientX-rect.left)/rect.width*width),0,width-1)
          const values=available.map(([,label,,fmt],k)=>label+' '+fmt(bins.get(index*5+k)||0))
          readout.textContent=[prettyThread(row.id),ms((start+index)*raw.bucketMs),...values].join(' · ')
        }
        svg.onpointerleave=reset
        return svg
      }
      function append(offset){
        const page=ranking.slice(offset,offset+80)
        const fragment=document.createDocumentFragment()
        for(const {id,amount,share} of page){
          const row=rows.get(id)
          const name=prettyThread(id)
          const item=button('',()=>choose(row),'prThread prActivityRow')
          item.dataset.thread=String(id)
          item.setAttribute('aria-label',name+' · '+title+' '+format(amount)+' · '+pct(share))
          item.setAttribute('aria-pressed',String(id===state.activityThread))
          item.onkeydown=e=>{
            if(e.key!=='ArrowDown'&&e.key!=='ArrowUp')return
            e.preventDefault()
            const other=e.key==='ArrowDown'?item.nextElementSibling:item.previousElementSibling
            other?.focus()
            if(other?.classList.contains('prActivityRow'))other.click()
          }
          item.append(span('clip',name),strips(row),box('prLaneTotal',span('',format(amount)),small(pct(share))))
          fragment.append(item)
        }
        const next=offset+page.length
        if(next<ranking.length){
          const more=button('Show more threads',()=>{more.remove();append(next)},'prMore textBtn')
          fragment.append(more)
        }
        list.append(fragment)
      }
      append(0)
      choose(rows.get(state.activityThread)||rows.get(ranking[0].id))
    }

    function eventStack(path){
      const stack=box('prWaitStack',small('Call stack · leaf first'))
      for(const frame of (path||[]).slice().reverse()){
        const label=frame.name+(frame.line>0&&!frame.methodKey?':'+frame.line:'')
        const item=frame.loc?button(label,()=>jump(frame.loc),'prWaitFrame'):code(label)
        item.title=frame.descriptor||label
        stack.append(item)
      }
      if(!path?.length)stack.append(msg('Stack unavailable for this event.'))
      return stack
    }
    function ioEvents(){
      const rows=model.transfers
      if(!rows.length){
        table.replaceChildren(blank('No current I/O','Switch to Hotspots to inspect the baseline.'))
        drawer.replaceChildren()
        return
      }
      const legend=box('prWaitLegend',tag(events(rows.length)),tag(nanos(model.duration)+' total'),
        tag(bytes(model.size)+' transferred'),grow(),small('Paths and peers excluded'))
      const head=box('prThreadHead prIO',span('','Operation'),span('','Finish'),span('','Bytes'),span('','Duration'))
      const list=box('prScroll prThreadList')
      table.replaceChildren(legend,head,list)
      const biggest=Math.max(...rows.map(x=>x.duration),1)
      const first=rows.slice(0,100).find(x=>x.id===state.ioSelected)||rows[0]
      function focus(x){
        state.thread=thread.value=String(x.thread)
        state.ioKind=ioFilter.value=String(x.kind)
        state.start=Math.floor((x.finish-x.duration)/source.unit)
        state.end=Math.floor(x.finish/source.unit)
        state.window=null
        state.backwards=false
        rebuild()
      }
      function choose(x){
        state.ioSelected=x.id
        for(const row of list.querySelectorAll('.prIO'))
          row.setAttribute('aria-pressed',String(row.dataset.event===String(x.id)))
        const begin=x.finish-x.duration
        const title=box('prIdentity',small(prettyThread(x.thread)+' · '+nanos(begin)+' – '+nanos(x.finish)),
          code(ioNames[x.kind]),msg(count(x.size)+' bytes · '+nanos(x.duration)+(x.eof?' · End of stream':'')))
        title.title='Finish '+count(x.finish)+' ns · duration '+count(x.duration)+' ns'
        if(begin<state.start*source.unit)title.append(msg('Started before this selection.','warning'))
        const controls=box('prWaitControls',button('Focus interval',()=>focus(x),'soft','target'))
        const local=x.path?.findLast(frame=>frame.loc)
        if(local)controls.append(button('Go to source',()=>jump(local.loc),'textBtn','forward'))
        if(model.root.total&&x.path?.length){
          const leaf=local||x.path.at(-1)
          const action=button('View callers',()=>pathsThrough(leaf,true),'textBtn','nodes')
          action.title='Inspect callers of '+leaf.name
          controls.append(action)
        }
        drawer.replaceChildren(title,controls,eventStack(x.path))
        drawer.scrollTop=0
      }
      function append(offset){
        const page=rows.slice(offset,offset+100)
        const fragment=document.createDocumentFragment()
        for(const x of page){
          const item=button('',()=>choose(x),'prThread prIO')
          item.dataset.event=String(x.id)
          item.setAttribute('aria-pressed',String(x===first))
          const name=ioNames[x.kind]
          const owner=x.path?.findLast(frame=>frame.loc)||x.path?.at(-1)
          const site=owner?.name||'Stack unavailable'
          const color=ioTints[x.kind]
          const dot=span('prDot');dot.style.background=color
          const meter=span('prIOMeter')
          meter.style.background=color
          meter.style.width=100*x.duration/biggest+'%'
          item.title=name+' · '+prettyThread(x.thread)+' · '+site+' · '+count(x.duration)+' ns · '+count(x.size)+' bytes'
          item.append(box('prIOSite',span('row',dot,name),small(site)),
            span('clip',nanos(x.finish)),span('clip',x.eof?'EOF':bytes(x.size)),
            box('prIOCost',span('clip',nanos(x.duration)),meter))
          item.onkeydown=e=>{
            if(e.key!=='ArrowDown'&&e.key!=='ArrowUp')return
            e.preventDefault()
            const other=e.key==='ArrowDown'?item.nextElementSibling:item.previousElementSibling
            other?.focus()
            if(other?.classList.contains('prIO'))other.click()
          }
          fragment.append(item)
        }
        const next=offset+page.length
        if(next<rows.length){
          const more=button('More I/O events',()=>{more.remove();append(next)},'prMore textBtn')
          fragment.append(more)
        }
        list.append(fragment)
      }
      append(0)
      choose(first)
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
          state.window=null
          state.backwards=false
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
        drawer.replaceChildren(back,title,controls,eventStack(slot.path))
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
      const order=state.scope?(state.byLine?'Line':'Method')+(state.reverse?' → caller':' → callee'):state.reverse?'Leaf → caller':'Caller → callee'
      const columns=box('prTreeCols',span('',order),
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
            row.title=node.frame.name+(node.frame.descriptor||'')+' · '+format()(node.total)+' · '+pct(branch)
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
        render(state.scope?children(model.root)[0]:node)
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
      const diff=flameRoot!==model.root
      const fmt=format()
      const pathText=node=>fmt(node.before)+' ('+pct(node.beforePct)+') → '+fmt(node.after)+' ('+pct(node.afterPct)+')'
      const deltaText=node=>Math.abs(node.shift)<.05&&node.shift!==0?(node.shift<0?'−':'+')+'<0.1 pp':signed(node.shift)+' pp'
      function showBranch(node){
        const key=node.frame.key
        const row=model.rows.get(key)
        if(!diff){inspect(row);return}
        const priorRow=prior.rows.get(key)
        // A path present only in the pinned interval can still jump to its
        // source. A previous recording can come from a different revision.
        const missing=!row&&entries.find(item=>item.key===key)
        inspect(row||(reference&&priorRow?{...missing,loc:priorRow.loc,sites:priorRow.sites}:missing))
        const panel=box('prPathDelta',
          box('row',small('Selected path'),grow(),span(node.shift>0?'prUp':node.shift<0?'prDown':'',deltaText(node))),
          code(pathText(node)),small('Baseline → current · share of all stacks'))
        panel.title='The comparison follows this exact call path. The method totals below combine every path.'
        const label=small('All paths through this frame')
        drawer.querySelector('.prIdentity')?.after(panel,label)
      }
      for(let node=zoom;node?.frame;node=node.parent)trail.unshift(node)
      function focusNode(node){
        zoom=node
        if(node.frame)state.selected=node.frame.key
        flame()
      }
      head.append(button('All stacks',()=>focusNode(flameRoot),'textBtn','back'))
      for(const node of trail.slice(-3)){
        const crumb=button(shortName(node.frame.name),()=>focusNode(node),'prCrumb')
        crumb.title=node.frame.name
        head.append(icon('forward'),crumb)
      }
      head.append(grow(),small(diff?pct(zoom.beforePct)+' → '+pct(zoom.afterPct):fmt(zoom.total)+' · '+pct(share(zoom.total,model.root.total))))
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
        const branch=diff&&node.shift!==0
        const up=branch&&node.shift>0
        const btn=button((branch?up?'↑ ':'↓ ':'')+shortName(f.name),()=>focusNode(node),'prFrame')
        btn.style.left=x+'%'
        btn.style.width=(node.total*width)+'%'
        btn.style.top=(depth*30)+'px'
        if(diff){
          btn.style.setProperty('--pr-tint',branch?up?'var(--gold)':'var(--blue)':'var(--muted)')
          btn.style.setProperty('--pr-intensity',(branch?Math.min(53,18+Math.sqrt(Math.abs(node.shift))*6):13)+'%')
          btn.dataset.shift=branch?up?'up':'down':'equal'
          btn.title=f.name+(f.descriptor||'')+' · '+pathText(node)+' · '+deltaText(node)
        }else{
          btn.style.setProperty('--pr-tint',f.type?'var(--gold)':f.loc?'var(--accent)':'var(--blue)')
          btn.style.setProperty('--pr-intensity',(24+Math.round(35*node.total/zoom.total))+'%')
          btn.title=f.name+' · '+fmt(node.total)+' · '+pct(share(node.total,model.root.total))
        }
        btn.setAttribute('aria-label','Focus '+btn.title)
        btn.onfocus=()=>showBranch(node)
        canvas.append(btn)
        deepest=Math.max(depth,deepest)
        nodes++
        draw(node,x,depth+1)
      }
      if(zoom.frame)drawFrame(zoom,0,0)
      else draw(zoom,0,0)
      canvas.style.height=((deepest+1)*30)+'px'
      if(diff){
        const meaning={blend:'Mean of both shares',current:'Current shares only',baseline:'Baseline shares only'}[state.flameWidth]
        scroll.append(box('prFlameLegend',span('prUp','↑ Increased share'),span('prDown','↓ Decreased share'),
          small('Width · '+meaning)))
      }else if(prior&&state.flameWidth!=='plain')scroll.append(msg(canCompare()?
        'One tree reached the branch limit. Narrow the selection to compare paths.':
        'Both sides need samples for a path comparison.','warning'))
      scroll.append(msg((diff?'Each path is compared with its own baseline share. ':'Width shows inclusive cost. ')+
        'Select a frame to zoom.'+(hidden?' Zoom in to reveal narrow branches.':'')))
      if(model.reduced)scroll.append(msg('This graph reached 50,000 branches. Narrow the selection to see omitted branches. Hotspots includes every captured sample.','warning'))
      if(zoom.frame)showBranch(zoom)
      else{
        const selected=model.rows.get(state.selected)||[...model.rows.values()].sort((a,b)=>b.own-a.own)[0]
        if(selected)inspect(selected)
      }
    }

    const jump=loc=>goTo(report,loc)
    function inspect(row){
      if(!row)return
      const before=prior?.rows.get(row.key)
      const self=share(row.own,model.root.total),inclusive=share(row.total,model.root.total)
      const delta=self-share(before?.own||0,prior?.root.total||0)
      const title=project()?'Project line':row.type?'Object type':java?state.byLine?'Source line':'Stack frame':row.external?'Outside Cradle':labelFor()
      const metric=(name,amount,fraction)=>box('prFact',small(name),el('strong','',format()(amount)),small(pct(fraction)))
      const facts=box('prFacts',metric(leafLabel(),row.own,self))
      if(project())facts.append(metric('In callees',row.below,share(row.below,model.root.total)))
      else if(!row.type&&!raw.data)facts.append(metric('Inclusive',row.total,inclusive))
      const identity=box('prIdentity',small(title),code(row.name),row.descriptor&&small(row.descriptor))
      drawer.replaceChildren(identity,facts)
      if(project()&&!row.removed){
        const allPaths=button('All paths through line',()=>stacksAt(row),'soft','nodes')
        allPaths.title='Inspect all stacks through this line. Replaces the current path filter.'
        drawer.append(allPaths)
      }else if(!raw.data&&!row.type&&!types()&&!row.removed&&!row.external&&row.key!=='?'){
        drawer.append(box('prPathButtons',
          button('View callers',()=>pathsThrough(row,true),'soft','back'),
          button('View callees',()=>pathsThrough(row),'soft','forward')))
        if(source.hasProject&&!row.loc){
          const callers=button('Find project code',()=>projectThrough(row),'soft','target')
          callers.title='Show the deepest matched project line in each stack containing this frame. Replaces the path filter.'
          drawer.append(callers)
        }
      }
      function allocationSites(selected=null){
        Object.assign(state,{metric:'alloc',object:row.name,query:'',local:false,view:'hot',selected})
        rebuild()
      }
      if(row.type&&!row.removed)drawer.append(button('View allocation sites',()=>allocationSites(),'soft','forward'))
      if(prior){
        const branch=state.view==='changes'&&state.basis==='total'
        const shift=branch?inclusive-share(before?.total||0,prior.root.total):delta
        const baselineCost=branch?before?.total:before?.own
        const text=row.removed?'Only in the baseline':!before?reference?'Only in this interval':'Only in this run':canCompare()?
          signed(shift)+' pp · '+format()(baselineCost)+' baseline '+(project()?'attributed':branch?'inclusive':'self'):'No samples to compare'
        drawer.append(msg(text,'prComparison'))
        if(state.view==='changes'&&java&&canCompare()){
          const note=events(prior.events)+' → '+events(model.events)+' across the compared stacks.'
          drawer.append(msg(note+(Math.min(prior.events,model.events)<20?' Few events. Repeat with a longer recording.':'')))
        }
      }
      if(row.loc){
        const block=box('prSource')
        const locations=[...row.sites].sort((a,b)=>b[1]-a[1])
        const where=loc=>fileName(loc.path)+':'+loc.line
        function show(loc){
          const open=button('Go to source',()=>jump(loc),'textBtn','target')
          const picker=locations.length>1?
            dropdown('Sampled line',locations.map(([site,amount],i)=>[i,where(site)+' · '+format()(amount)]),
              locations.findIndex(item=>item[0]===loc),i=>show(locations[i][0])):
            span('clip',where(loc))
          picker.title=loc.path+':'+loc.line
          const excerpt=sourceExcerpt(loc.doc,loc.start,loc.end,2)
          block.replaceChildren(box('row',picker,grow(),open))
          if(loc.expression){
            const end=Math.min(loc.start+180,loc.end)
            const expression=highlighted(loc.doc.source.slice(loc.start,end)+(end<loc.end?'…':''))
            expression.classList.add('prExpression')
            expression.setAttribute('aria-label','Recorded expression')
            block.append(expression)
          }
          block.append(excerpt)
          if(!row.removed&&!types()&&row.total>0){
            const heat=button('Show editor heatmap',()=>pinHeat(report,source,state,format(),loc),'soft prPinHeat','pulse')
            heat.title='Show '+(project()?'attributed':'inclusive')+' shares of this selection in the gutter. Search and ranking do not change the measured stacks.'
            block.append(heat)
          }
          requestAnimationFrame(()=>{
            if(!excerpt.isConnected)return
            const mark=excerpt.querySelector('.here .navMark')
            if(mark)excerpt.scrollLeft=Math.max(0,
              mark.getBoundingClientRect().left-excerpt.getBoundingClientRect().left-excerpt.clientWidth*.3)
          })
        }
        show(row.loc)
        drawer.append(block)
      }else if(!row.removed&&!row.type&&!row.external){
        drawer.append(msg(stale(report)?'The recorded source has changed.':'No unambiguous project source location for this frame.'))
      }
      if(java&&!row.removed)relatedClasses(drawer,report,row.type?row.name:state.metric==='alloc'?state.object:'')
      if(project()&&!row.removed&&row.leaves.size){
        const leaves=[...row.leaves.values()].sort((a,b)=>b.weight-a.weight)
        const section=box('prLinks prProjectLeaves',small('Where callees ended'))
        function page(offset){
          for(const leaf of leaves.slice(offset,offset+12)){
            const link=button('',()=>stacksAt(row,leaf),'prLink')
            const name=leaf.name+(leaf.descriptor||'')
            link.title=name+'\nInspect this leaf among all paths through the selected line.'
            link.append(span('clip',leaf.name),grow(),span('',format()(leaf.weight)))
            section.append(link)
          }
          if(leaves.length>offset+12){
            const more=button('More callees · '+count(leaves.length-offset-12),()=>{more.remove();page(offset+12)},'textBtn')
            section.append(more)
          }
        }
        page(0)
        drawer.append(section)
      }
      if(row.lines?.size&&!row.removed){
        const section=box('prLinks prLineHeat',box('prHeatRow',small('Line'),small('Self'),small('Inclusive')))
        const sites=[...row.lines.values()].sort((a,b)=>b.own-a.own||b.total-a.total||a.line-b.line)
        function page(offset){
          for(const {line,total,own} of sites.slice(offset,offset+12)){
            const node=button('',()=>groupBy('line',row,line),'prHeatRow')
            const label=line>0?'Line '+line:'Unknown'
            const meter=span('prMeter')
            meter.style.width=share(total,row.total)+'%'
            node.title='Inspect '+label.toLowerCase()+' · '+pct(share(total,row.total))+' of this method’s inclusive cost'
            node.append(box('prName',meter,span('clip',label)),span('',format()(own)),span('',format()(total)))
            section.append(node)
          }
          if(sites.length>offset+12){
            const more=button('More lines · '+count(sites.length-offset-12),()=>{more.remove();page(offset+12)},'textBtn')
            section.append(more)
          }
        }
        page(0)
        drawer.append(section)
      }else if(row.methodKey&&!row.removed&&!project()){
        drawer.append(button('Show whole method',()=>groupBy('method',row),'textBtn','back'))
      }
      function links(label,items){
        if(!items.size)return
        const group=box('prLinks',small(label))
        const sorted=[...items].sort((a,b)=>b[1]-a[1])
        for(const [key,weight] of sorted.slice(0,24)){
          const target=entries.find(entry=>entry.key===key)
          if(!target)continue
          const link=button('',()=>{
            if(state.view==='hot'||state.view==='changes'){
              state.query='';state.local=false;state.selected=key;state.group='all';state.minShift=0
              if(target.type!==row.type&&types()&&!target.type){
                allocationSites(key)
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
      if(native)drawer.append(box('prRuntime',small('Native recording'),
        ...(raw.stackSamples==null?[]:[
          msg('Full run · '+count(raw.stackSamples)+' samples show physical callers. '+count(raw.inlineSamples)+' show inlined calls. A sample can include both.')
        ]),
        msg('Release build and link '+ms(raw.compileMs)+' · executable '+bytes(raw.moduleBytes)),
        msg('Wall time '+ms(timing.minimum)+' to '+ms(timing.maximum)+' per call across selected batch means.'),
        msg('Instruction samples include system libraries and measurement overhead. Optimized code can lack a precise expression.'),
        msg('Strict math · one lane · return bits matched across both builds.')))
      else if(!java)drawer.append(box('prRuntime',small('Recording details'),
        msg('Fastest batch mean '+ms(timing.minimum)+' · slowest '+ms(timing.maximum)),
        msg('Compiler memory '+bytes(raw.memoryBefore)+' → '+bytes(raw.memoryAfter)+' reserved. The application heap is not measured.'),
        raw.route==='wasm'&&msg('WebAssembly module '+bytes(raw.moduleBytes)+' · load and verify '+ms(raw.loadMs)),
        msg(raw.route==='wasm'?'Measured direct WebAssembly calls, including the JS boundary.':'Worker timing includes compiler dispatch and serialization.')))
      drawer.scrollTop=0
    }
    rebuild()
  }
  return {open,receive,unmount,lineMarks,openLine}
})()
