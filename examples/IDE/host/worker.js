let engine, instance, preview

// Profiles always use a disposable compiler worker. No source, local values
// or arguments are copied into the report. Timing and tracing are separate
// runs, so collecting a trace cannot bias the measured batches.
function profileCradle(runtime,{files,name,args,mode}) {
  const unwrap=reply=>{
    if(reply.error||reply.ok===false)throw Error(reply.error?.message||'The target did not run.')
    return reply
  }
  const now=()=>performance.now()
  const memoryBefore=runtime.memoryBytes(),start=now()
  const checked=unwrap(runtime.ask({method:'compile',files}))
  const compileMs=now()-start
  const def=[...checked.definitions,...checked.dataDefinitions].find(d=>d.name===name)
  if(!def)throw Error('Choose a function in this project to profile.')
  if(def.effects?.length)throw Error('Choose a pure function. Repeated runs would read or change shared state.')
  const data=!!def.data
  const request=data?{method:'invoke',name,args}:{method:'run',symbol:name,args}
  const call=()=>{
    const reply=unwrap(runtime.ask(request))
    return data?reply.value:reply.result
  }
  const bytes=data?null:runtime.binary()
  const reference=call()
  if(reference===undefined)throw Error('This function cannot be measured in a worker.')
  let execute=call,route='worker',loadMs=0
  if(mode!=='worker'&&bytes?.length){
    // Only use an actual exported scalar and check its result first.
    const started=now()
    const exports=new WebAssembly.Instance(new WebAssembly.Module(bytes),{math:Math}).exports
    const entry=exports[name]
    if(typeof entry==='function'&&entry.length===args.length&&
       args.every(x=>typeof x==='number'||typeof x==='boolean')){
      const value=entry(...args)
      if(Object.is(value,reference)||typeof reference==='boolean'&&+reference===value){
        execute=()=>entry(...args)
        route='wasm'
      }
    }
    loadMs=now()-started
  }
  if(mode==='wasm'&&route!=='wasm')throw Error('Choose an exported numeric function for direct WebAssembly timing, or select Automatic.')

  // Calibrate the batch length to minimize timer quantization. The worker
  // deadline also bounds very large inputs. Include dispatch in both modes.
  const started=now()
  let iterations=1,last
  function run(count) {
    const t=now()
    for(let i=0;i<count;i++)last=execute()
    return now()-t
  }
  let warmMs=run(1)
  while(warmMs<2&&iterations<524288&&now()-started<300){
    iterations=Math.min(iterations*(warmMs<.25?8:2),524288)
    warmMs=run(iterations)
  }
  if(warmMs>0)iterations=Math.max(1,Math.min(524288,Math.round(iterations*6/warmMs)))
  const series=[],measureStart=now()
  do {
    const elapsed=run(iterations)
    if(elapsed>0)series.push(elapsed/iterations)
    else if(!series.length)iterations=Math.min(524288,iterations*2)
  } while(series.length<160&&now()-measureStart<650)
  if(!series.length||last===undefined)throw Error('The timer did not resolve a full batch. Try a larger workload.')
  const memoryAfter=runtime.memoryBytes()
  const trace=runtime.ask({method:data?'dataTrace':'trace',symbol:name,name,args})
  const work=[]
  if(data){
    // An expression depth includes operands. Present exact expression sites
    // rather than inferring callers from those depths.
    const sites=new Map()
    for(const step of trace.steps||[]){
      const key=step.symbol+'|'+step.span?.start+'|'+step.span?.end
      let site=sites.get(key)
      if(!site){
        site={symbol:step.symbol,span:step.span,count:0,operations:0}
        sites.set(key,site);work.push(site)
      }
      site.count++;site.operations++
    }
  }else{
    const stack=[]
    for(const item of (trace.events||[]).sort((a,b)=>a.entry-b.entry)){
      stack.length=item.depth
      stack.push(item.symbol)
      work.push({symbol:item.symbol,path:stack.filter(Boolean),operations:item.ownOperations,count:1})
    }
  }
  return {format:'impulse.cradle.1',entry:name,route,data,series,iterations,compileMs,loadMs,
    memoryBefore,memoryAfter,moduleBytes:bytes?.length||0,work,failed:checked.report?.failed||0,
    truncated:!!(trace.truncated||trace.omitted),traceAvailable:work.length>0}
}

self.onmessage = function (event) {
  const {id, request, module} = event.data
  const started = performance.now()
  try {
    if (module) {
      engine = module
      instance = makeRuntime(engine)
      preview = null
      return self.postMessage({id, data: {ok:true}})
    }
    let result, transfer = []
    if(request.method==='profile'){
      result=profileCradle(instance,request)
    } else if(request.method==='screen'){
      // Only used in a private UI worker. Nothing here can touch the
      // workspace REPL, debugger, files, or a live service.
      if(request.files){
        const report=instance.ask({method:'compile',files:request.files})
        if(!report.ok||!report.report?.ok)throw Error(report.error?.message||'The new screen did not pass its tests.')
      }
      const invoke=(name,args=[])=>{
        const reply=instance.ask({method:'invoke',name,args})
        if(!reply.ok)throw Error(reply.error?.message||'Could not call '+name)
        return reply.value
      }
      const {view,initial,actions}=request.screen
      const first=initial?invoke(initial):null
      let state=request.origin===undefined?first:request.origin,previous
      const steps=request.steps||[]
      if(steps.length>64)throw Error('A replay can include up to 64 actions.')
      for(const {key,value} of steps){
        const name=actions.find(a=>a.key===key)?.name
        if(!name)throw Error('Missing handler for '+key+'. Reset or choose a compatible view.')
        previous=state
        state=invoke(name,[state,value])
      }
      const model=invoke(view,initial?[state]:[])
      result={ok:true,first,model,state,previous}
    } else if (request.method === 'preview') {
      // A rejected preview cannot evict the active incremental session or
      // mutate a running REPL. Start from an exact copy for typo repair.
      preview = makeRuntime(engine)
      if (request.baseline) preview.ask({method:'compile', files:request.baseline})
      result = preview.ask({method:'compile', files:request.files, repair:!!request.repair})
      preview = null
    } else if (request.method === 'binary') {
      const bytes = instance.binary()
      transfer = [bytes.buffer]
      result = {ok:bytes.byteLength>0, bytes}
    } else {
      result = instance.ask(request)
    }
    self.postMessage({id,data:result,ms:performance.now()-started}, transfer)
  } catch (err) {
    self.postMessage({id,error:err.message || String(err)})
  }
}
