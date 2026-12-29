// Browser Relay only ever sees explicitly connected virtual workspaces.
// A picker on a disk file does not imply permission to copy it to IndexedDB.
const browserRelay=(()=>{
  let database,queue=Promise.resolve()
  const empty=()=>({version:0,selected:[],connections:[],log:[],live:null})
  async function db(){
    if(!database)database=new Promise((ok,no)=>{
      const task=indexedDB.open('impulse-relay',1)
      task.onupgradeneeded=()=>{
        for(const name of ['state','history','objects'])task.result.createObjectStore(name)
      }
      task.onsuccess=()=>ok(task.result)
      task.onerror=()=>no(task.error)
    })
    return database
  }
  async function get(table,key){
    const d=await db()
    return new Promise((ok,no)=>{
      const req=d.transaction(table).objectStore(table).get(key)
      req.onsuccess=()=>ok(req.result)
      req.onerror=()=>no(req.error)
    })
  }
  async function commit(state,entry,objects,reset=false){
    const d=await db()
    return new Promise((ok,no)=>{
      const tx=d.transaction(['state','history','objects'],'readwrite')
      const root=tx.objectStore('state'),history=tx.objectStore('history'),files=tx.objectStore('objects')
      tx.oncomplete=()=>ok()
      tx.onabort=()=>no(tx.error||Error('Another window changed Relay. Refresh before trying again.'))
      const prior=root.get('workspace')
      prior.onsuccess=()=>{
        if((prior.result?.version||0)!==state.version)return tx.abort()
        if(reset){history.clear();files.clear()}
        for(const [key,text] of objects)files.put(text,key)
        if(entry)history.add(entry,entry.id)
        state.version++
        root.put(state,'workspace')
      }
    })
  }
  function check(projects){
    return new Promise((ok,no)=>{
      const url=URL.createObjectURL(new Blob([EMBED.relayWorker],{type:'application/javascript'}))
      const worker=new Worker(url)
      URL.revokeObjectURL(url)
      const done=()=>{clearTimeout(limit);worker.terminate()}
      const limit=setTimeout(()=>{done();no(Error('The connected checks took longer than ten seconds.'))},10000)
      worker.onerror=()=>{done();no(Error('Unable to check these saved modules.'))}
      worker.onmessage=e=>{done();ok(e.data)}
      worker.postMessage({module:wasmEngine,projects})
    })
  }
  const header=({id,seq,parent,label,kind,created})=>({id,seq,parent,label,kind,created})
  const compact=e=>({...header(e),...relayEvidence.summary(e),bytes:e.bytes})
  async function read(state,ref){
    const key=!ref||ref==='live'?state.live:state.log.find(x=>x.id===ref||x.label===ref)?.id
    const e=key&&await get('history',key)
    if(!e)throw Error('Choose an existing version.')
    return e
  }
  const digest=async data=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',data))].map(x=>x.toString(16).padStart(2,'0')).join('')
  function localFiles(space) {
    if(space?.kind!=='local')throw Error('Open or create a browser project first. Disk files stay on disk.')
    return Object.fromEntries([...space.docs].filter(([,d])=>d.loaded&&!d.fresh).map(([path,d])=>[path,d.saved]))
  }
  async function perform({action,id,name,paths,space,from,to,revision,path,key,sourceKey}){
    let state=await get('state','workspace')||empty()
    const current=state.live?await read(state):null
    const view=e=>({live:e?compact(e):null,server:{},problem:'',entries:state.log,selected:state.selected})
    if(action==='view')return view(current)
    if(action==='source'){
      const hash=(await read(state,revision)).projects.find(p=>p.id===id)?.files[path]
      if(!hash)throw Error('File missing in this version.')
      return {source:await get('objects',hash)}
    }
    if(action==='compare'){
      const a=await read(state,from),b=await read(state,to)
      return {from:header(a),to:header(b),...relayEvidence.comparison(a,b)}
    }
    if(action==='impact')return relayEvidence.impact(current,{project:id})
    let kind='connection',reset=false
    if(action==='saved'){
      if(!state.selected.some(x=>x.key===key))return
      kind='save'
    }else if(action==='connect'){
      if(!/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(id))throw Error('Choose a project ID starting with a letter.')
      if(state.selected.some(x=>x.id===id||x.key===sourceKey))throw Error('Use a new project and a unique name.')
      if(!sourceKey||!paths.length||paths.some(p=>!safeName(p)))throw Error('Select valid source files.')
      state.selected.push({id,paths,key:sourceKey})
    }else if(action==='disconnect'){
      reset=true
      state.selected=state.selected.filter(x=>x.id!==id)
      state.connections=state.connections.filter(x=>![x.from,x.to].includes(id))
      state.live=null
      state.log=[]
    }else if(action==='link'||action==='unlink'){
      if(from===to||[from,to].some(k=>!state.selected.some(p=>p.id===k)))throw Error('Select two different projects.')
      state.connections=state.connections.filter(c=>c.from!==from||c.to!==to)
      if(action==='link')state.connections.push({from,to})
    }else if(action==='checkpoint'){
      if(!/^[A-Za-z][\w.-]{0,63}$/.test(name)||state.log.some(e=>e.label===name)||!state.selected.length)
        throw Error('Use a unique name starting with a letter.')
      kind='checkpoint'
    }else if(action==='check')kind='checked'
    else throw Error('Open this workspace on Mac to use native Git and MCP.')
    const objects=new Map(),raw=[],projects=[]
    let bytes=0
    for(const selected of state.selected){
      const prior=current?.projects.find(p=>p.id===selected.id)
      const saved=await savedProjects('get',selected.key)
      const fresh=action==='connect'&&selected.id===id&&space?.id===selected.key?localFiles(space):null
      const files={},missing=[],sources={}
      for(const path of selected.paths){
        const text=(saved?.files||fresh)?.[path]??(!saved&&prior?.files[path]?await get('objects',prior.files[path]):null)
        if(text==null){missing.push(path);continue}
        const data=enc.encode(text)
        if((bytes+=data.length)>16*1024*1024)throw Error('Select up to 16 MiB of saved files.')
        const hash=await digest(data)
        files[path]=hash;sources[path]=text
        if(reset||hash!==prior?.files[path])objects.set(hash,text)
      }
      if(action==='connect'&&id===selected.id&&missing.length)throw Error('Missing saved file '+missing[0])
      raw.push({id:selected.id,files:sources})
      projects.push({id:selected.id,files,missing,git:null})
    }
    if(action==='saved'&&JSON.stringify(projects)===JSON.stringify(current?.projects))return
    const checks=raw.length?await check(raw):[]
    const entry={seq:state.version+1,parent:state.live,kind,created:new Date().toISOString(),
      label:kind==='checkpoint'?name:null,projects,connections:state.connections,bytes,checks}
    entry.id=await digest(enc.encode(JSON.stringify(entry)))
    if(projects.length){
      state.live=entry.id
      state.log.unshift(header(entry))
    }
    await commit(state,projects.length?entry:null,objects,reset)
    storage.set('relayActive',!!projects.length)
    window.dispatchEvent(new CustomEvent('impulse-relay',{detail:{event:kind,seq:entry.seq,root:''}}))
    return view(projects.length?entry:null)
  }
  const request=args=>{
    const next=queue.then(()=>perform(args))
    queue=next.catch(()=>{})
    return next
  }
  function saved(key){
    if(storage.get('relayActive',false))
      request({action:'saved',key}).catch(e=>notify('Saved, but Relay paused. '+errorText(e),'bad'))
  }
  return {request,saved,localFiles}
})()
