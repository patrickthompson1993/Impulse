let engine, instance, preview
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
    if(request.method==='screen'){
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
