// Local, opt-in JVM symbol cache. No buffers, commands, diagnostics, literal
// values or comments. A descriptor-relative read still authorizes edits.
// Keep small, independently replaceable buckets so one save is inexpensive.
const jvmCache=(()=>{
  const limit=16*1024*1024,ttl=30*86400000,buckets=128
  const states=new WeakMap()
  let opening
  function connect(){
    if(!opening)opening=new Promise((resolve,reject)=>{
      const r=indexedDB.open('impulse-symbols',1)
      r.onupgradeneeded=()=>{
        r.result.createObjectStore('projects')
        r.result.createObjectStore('symbols')
      }
      r.onsuccess=()=>{
        r.result.onversionchange=()=>{r.result.close();opening=null}
        resolve(r.result)
      }
      r.onerror=()=>{opening=null;reject(r.error)}
      r.onblocked=()=>{opening=null;reject(Error('Close other Impulse windows and try again.'))}
    })
    return opening
  }
  function transact(database,mode,run){
    return new Promise((resolve,reject)=>{
      const tx=database.transaction(['projects','symbols'],mode)
      tx.oncomplete=()=>resolve()
      tx.onabort=()=>reject(tx.error||Error('Symbol storage is unavailable.'))
      run(tx.objectStore('projects'),tx.objectStore('symbols'))
    })
  }
  const range=id=>IDBKeyRange.bound([id,0],[id,buckets-1])
  function bucket(path){
    let n=0
    for(let j=0;j<path.length;j++)n=Math.imul(n,31)+path.charCodeAt(j)
    return n&(buckets-1)
  }
  const empty=()=>Array.from({length:buckets},()=>new Map())
  function remember(state,path,data,write=true){
    const k=bucket(path),group=state.groups[k],prev=group.get(path)
    if(prev===data)return
    if(prev){state.size-=prev.length;state.count--;group.delete(path)}
    if(data&&state.size+data.length<=limit){
      group.set(path,data);state.size+=data.length;state.count++
    }else if(data)state.limited=true
    if(write)state.changed.add(k)
  }
  function clear(state){
    state.size=state.count=0;state.groups=empty();state.limited=false
    state.changed.clear();state.pending.clear()
  }
  function eligible(space){
    try{return !!(space?.kind==='native'&&space.root&&window.indexedDB&&crypto.subtle)}catch{return false}
  }
  async function initialize(space,state){
    const encoded=new TextEncoder().encode('impulse-v1:'+space.id)
    const key=[...new Uint8Array(await crypto.subtle.digest('SHA-256',encoded))].map(n=>n.toString(16).padStart(2,'0')).join('')
    const db=await connect()
    state.id=key;state.db=db
    const now=Date.now()
    let previous
    await transact(db,'readwrite',(meta,records)=>{
      const scan=meta.openCursor()
      scan.onsuccess=()=>{
        const entry=scan.result
        if(!entry)return
        const info=entry.value
        if(!info||!Number.isFinite(info.at)||now-info.at>ttl||info.version!==jvmIndex.cacheVersion){
          entry.delete();records.delete(range(entry.key))
        }else if(entry.key===key&&typeof info.epoch==='string'){
          state.epoch=info.epoch;state.at=info.at
          const request=records.getAll(range(key),buckets)
          request.onsuccess=()=>{previous=request.result}
        }
        entry.continue()
      }
    })
    if(!state.epoch)return
    for(const group of previous||[]){
      if(!Array.isArray(group))continue
      for(const row of group){
        if(!Array.isArray(row)||row.length!==2)continue
        const [path,data]=row
        if(typeof path!=='string'||typeof data!=='string'||data.length>limit||!isJvm(path))continue
        if(space.docs.has(path))remember(state,path,data,false)
        else state.changed.add(bucket(path))
      }
    }
  }
  function ready(space){
    if(!eligible(space))return
    let state=states.get(space)
    if(!state){
      state={groups:empty(),size:0,count:0,limited:false,epoch:null,pending:new Map(),changed:new Set(),error:null}
      states.set(space,state)
      state.ready=initialize(space,state).catch(()=>{state.error='Local storage unavailable. Indexing from files.';state.epoch=null;clear(state)})
    }
    return state.ready
  }
  function restore(space,doc){
    const state=states.get(space)
    if(!state?.epoch||doc?.loaded||!doc?.diskStamp)return
    const path=doc.path,data=state.groups[bucket(path)].get(path)
    if(!data)return
    try{
      const file=jvmIndex.deserialize(doc,JSON.parse(data))
      if(file)return file
    }catch{}
    remember(state,path,undefined)
  }
  async function write(state){
    if(!state.epoch)return
    const {id,epoch,db}=state
    const changed=[...state.changed]
    state.changed.clear()
    if(!changed.length&&Date.now()-(state.at||0)<86400000)return
    let current=false
    await transact(db,'readwrite',(meta,records)=>{
      const req=meta.get(id)
      req.onsuccess=()=>{
        // A second window can forget the folder while this one is open.
        if(epoch!==state.epoch||req.result?.epoch!==epoch)return
        current=true
        state.at=Date.now()
        meta.put({epoch,at:state.at,version:jvmIndex.cacheVersion},id)
        for(const i of changed){
          const group=state.groups[i]
          if(group.size)records.put([...group],[id,i])
          else records.delete([id,i])
        }
      }
    })
    if(!current&&epoch===state.epoch){state.epoch=null;clear(state)}
  }
  async function process(space,state){
    const epoch=state.epoch
    let start=performance.now()
    for(const [path,file] of state.pending){
      if(!epoch||epoch!==state.epoch)return
      state.pending.delete(path)
      const doc=space.docs.get(path)
      if(!doc)remember(state,path,undefined)
      else if(doc.loaded&&!doc.dirty&&!doc.external&&file?.rev===doc.rev&&!file.cached){
        const packet=jvmIndex.serialize(file,doc)
        remember(state,path,packet?JSON.stringify(packet):undefined)
      }
      if(performance.now()-start>=5){
        await new Promise(resolve=>setTimeout(resolve,0))
        start=performance.now()
      }
    }
    if(epoch===state.epoch)await write(state)
  }
  function flush(space){
    const state=states.get(space)
    if(!state?.epoch||state.error)return
    clearTimeout(state.timer)
    if(state.running)return state.running.then(()=>state.pending.size||state.changed.size?flush(space):undefined)
    state.running=process(space,state).catch(()=>{
      state.error='Could not update the local index. Free disk space or clear the cache.'
      for(let i=0;i<buckets;i++)state.changed.add(i)
    }).finally(()=>state.running=null)
    return state.running
  }
  function schedule(space,db,paths){
    const state=states.get(space)
    if(!state?.epoch||state.error)return
    if(!paths){
      for(const group of state.groups)for(const path of group.keys())if(!space.docs.has(path))remember(state,path,undefined)
    }
    for(const path of paths||db.files.keys()){
      const file=db.files.get(path)
      if(file&&!file.cached)state.pending.set(path,file)
    }
    clearTimeout(state.timer)
    state.timer=setTimeout(()=>flush(space),300)
  }
  async function configure(space,active,db){
    await ready(space)
    const state=states.get(space)
    if(!state?.db)throw Error('Enable local storage for Impulse to reuse JVM symbols.')
    if(active===!!state.epoch)return
    const epoch=active?crypto.randomUUID():null
    clearTimeout(state.timer)
    await transact(state.db,'readwrite',(meta,records)=>{
      records.delete(range(state.id))
      if(!epoch)meta.delete(state.id)
      else meta.put({epoch,at:Date.now(),version:jvmIndex.cacheVersion},state.id)
    })
    clear(state)
    state.epoch=epoch;state.error=null
    if(active){schedule(space,db);await flush(space)}
    if(state.error)throw Error(state.error)
  }
  function info(space){
    const state=states.get(space)
    return {active:!!state?.epoch,available:eligible(space),count:state?.count||0,limited:!!state?.limited,error:state?.error}
  }
  return {ready,restore,configure,info,schedule,flush}
})()
