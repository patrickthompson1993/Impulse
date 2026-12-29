// An optional disk accelerator. A bitset can only rule out a file. A match
// always goes back to the editor buffer or the workspace reader. No text,
// results, queries or replacement strings enter IndexedDB.
const textCache=(()=>{
  const store=localIndex('impulse-text-search','masks',1)
  const utf8=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true})
  const align=n=>(n+3)&~3
  const yieldTurn=()=>new Promise(resolve=>setTimeout(resolve,0))
  // Pack each bucket in one buffer to avoid tens of thousands of tiny
  // structured-clone objects on a large checkout. Check metadata AND bits.
  async function pack(rows){
    const head=utf8.encode(JSON.stringify(rows.map(([doc,index])=>
      [doc.path,index.stamp,doc.size,index.unicode,index.bits.byteLength])))
    let pos=align(4+head.length)
    const bytes=new Uint8Array(pos+rows.reduce((sum,row)=>sum+row[1].bits.byteLength,0))
    new DataView(bytes.buffer).setUint32(0,head.length,true)
    bytes.set(head,4)
    for(const [,index] of rows){
      bytes.set(new Uint8Array(index.bits.buffer,index.bits.byteOffset,index.bits.byteLength),pos)
      pos+=index.bits.byteLength
    }
    const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))
    return {bytes,hash}
  }
  async function unpack(group){
    const {bytes,hash}=group||{}
    if(!(bytes instanceof Uint8Array)||bytes.byteLength<4||bytes.byteOffset||bytes.length>32*1024*1024||
       !(hash instanceof Uint8Array)||hash.length!==32)return []
    const check=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))
    if(check.some((n,i)=>hash[i]!==n))return []
    const len=new DataView(bytes.buffer).getUint32(0,true)
    if(len>bytes.length-4)return []
    const rows=JSON.parse(decoder.decode(bytes.subarray(4,4+len)))
    if(!Array.isArray(rows))return []
    let pos=align(4+len)
    for(const row of rows){
      if(!Array.isArray(row)||row.length!==5)return []
      const [path,stamp,size,unicode,n]=row
      if(typeof path!=='string'||typeof stamp!=='string'||!stamp||!Number.isSafeInteger(size)||
        typeof unicode!=='boolean'||!Number.isInteger(n)||n<64||n>4096||(n&(n-1))||pos+n>bytes.length)return []
      row[4]=new Uint32Array(bytes.buffer,pos,n/4)
      pos+=n
    }
    return pos===bytes.length?rows:[]
  }
  function persistable(doc,index){
    return index.stamp&&index.stamp===doc.diskStamp&&Number.isSafeInteger(doc.size)&&
      !doc.dirty&&!doc.external&&!doc.fresh&&doc.loaded===index.loaded&&doc.rev===index.rev
  }
  async function restore(state){
    const s=state.storage,space=state.space,revision=s.revision
    const groups=await store.open(space,s)
    if(!s.epoch||s.closed)return
    // A watcher may have invalidated an entry during I/O. Skip that restore
    // instead of racing an event when timestamps have been recycled.
    let since=performance.now()
    for(const group of groups){
      let rows
      try{rows=await unpack(group)}catch{rows=[]}
      if(revision!==s.revision||s.closed)return
      if(!rows.length)s.corrupt++
      for(const [path,stamp,size,unicode,bits] of rows){
        const doc=space.docs.get(path)
        if(!doc||doc.diskStamp!==stamp||doc.size!==size){s.changed.add(store.bucket(path));continue}
        if(doc.loaded||state.grams.has(doc))continue
        indexText(state,doc,doc.rev,{bits,unicode},stamp,true)
      }
      if(performance.now()-since>6){await yieldTurn();since=performance.now()}
    }
    schedule(state)
  }
  function init(state){
    const s=state.storage={revision:0,changed:new Set(),restored:0,corrupt:0,build:0,status:'',error:'',closed:false}
    if(!store.eligible(state.space))return
    s.ready=restore(state).catch(()=>{
      s.epoch=null;s.error='Saved index unavailable. Searches will use project files.'
    }).finally(()=>s.update?.())
  }
  async function write(state){
    const s=state.storage,epoch=s.epoch,changed=[...s.changed],pending=[],groups=[]
    s.changed.clear()
    if(changed.length){
      for(const i of changed)pending[i]=[]
      let since=performance.now()
      for(const [doc,index] of state.grams){
        if(state.space.docs.get(doc.path)!==doc||!persistable(doc,index))continue
        pending[store.bucket(doc.path)]?.push([doc,index])
      }
      for(const i of changed){
        if(!s.epoch||s.epoch!==epoch)return
        if(pending[i].length)groups[i]=await pack(pending[i])
        if(performance.now()-since>8){await yieldTurn();since=performance.now()}
      }
    }
    if(!await store.write(s,epoch,changed,groups)&&epoch===s.epoch){
      s.epoch=null
      s.status='Saved index cleared in another window.'
    }
  }
  function flush(state){
    const s=state.storage
    if(!s?.epoch||s.error)return
    clearTimeout(s.timer)
    if(s.writing)return s.writing.then(()=>s.changed.size?flush(state):undefined)
    s.writing=write(state).catch(()=>{
      s.error='Could not save the index. Check free space or turn off saved indexes.'
    }).finally(()=>{s.writing=null;s.update?.()})
    return s.writing
  }
  function schedule(state){
    const s=state.storage
    if(!s?.epoch||s.error||s.closed)return
    clearTimeout(s.timer)
    s.timer=setTimeout(()=>flush(state),550)
  }
  function change(state,path){
    const s=state.storage
    if(s?.epoch)s.changed.add(store.bucket(path))
  }
  function reset(state){
    const s=state.storage
    if(!s)return
    s.restored=0
    if(s.epoch)for(let i=0;i<store.buckets;i++)s.changed.add(i)
    schedule(state)
  }
  async function configure(state,enable){
    const s=state.storage
    await s.ready
    if(!s.db||s.closed)return
    await store.configure(s,enable)
    s.changed.clear();s.corrupt=0
    if(enable){reset(state);await flush(state)}
    else{
      // Discard imported masks from memory too. Do not reuse counts derived
      // from those masks after the user chooses to forget the index.
      invalidateFileSearch(state.space)
    }
    s.status=enable?'Saved index enabled for this folder.':'Saved index cleared.'
    s.update?.()
  }
  function pause(state,message='Paused. Build again to finish remaining files.'){
    const s=state.storage
    if(!s?.running)return
    s.running=false;s.build++;s.worker?.stop();s.worker=null
    s.status=message;s.update?.();schedule(state)
  }
  function invalidate(state){
    const s=state.storage
    if(!s)return
    s.revision++
    pause(state,'The project changed. Build again to finish remaining files.')
    schedule(state)
  }
  function close(state){
    pause(state)
    const s=state.storage
    if(!s)return
    s.closed=true;s.update=null
    flush(state)
  }
  async function build(state,filter=''){
    const s=state.storage
    if(s.running||s.closed)return
    const id=++s.build,space=state.space
    const valid=()=>s.build===id&&!s.closed&&space===S.space
    s.running=true;s.status='Preparing files…';s.update?.()
    const engine=s.worker=finder()
    try{
      await s.ready
      if(!valid())return
      const accepts=fileMatcher(filter),paths=[]
      let skipped=0,processed=0,added=0
      for(const [path,doc] of space.docs){
        if(!accepts(path))continue
        const entry=state.grams.get(doc)
        if(entry&&entry.rev===doc.rev&&entry.loaded===doc.loaded)continue
        if(!doc.loaded&&doc.size>2*1024*1024){skipped++;continue}
        paths.push(path)
      }
      let since=performance.now()
      for(const chunk of searchChunks(space,paths)){
        if(!valid())return
        const read=await searchRead(state,chunk,false,valid)
        if(!valid()||!read)return
        const files=Object.create(null),sizes=Object.create(null)
        for(const item of read){
          if(item.error||item.source.length>512*1024){skipped++;continue}
          files[item.path]=item.source
          sizes[item.path]=searchMask(space.docs.size,item.source.length)
        }
        const data=await engine.run(files,'',{},'',0,{mode:'index',reuse:true,sizes})
        if(!valid()||!data)return
        if(data.error)throw Error(data.error)
        for(const item of read){
          const {doc,rev,path,diskStamp}=item
          if(!Object.hasOwn(data.masks,path))continue
          if(doc!==space.docs.get(path)||doc.rev!==rev){skipped++;continue}
          if(indexText(state,doc,rev,data.masks[path],diskStamp))added++
          else skipped++
        }
        processed+=chunk.length
        if(performance.now()-since>=32){
          s.status='Read '+processed+' of '+paths.length+' files…';s.update?.()
          await yieldTurn();since=performance.now()
        }
      }
      await flush(state)
      if(valid())s.status='Added '+added+' files.'+(skipped?' Skipped '+skipped+' large, changed or unreadable files.':'')
    }catch(error){if(valid())s.status=errorText(error)}
    finally{
      engine.stop()
      if(valid()){s.worker=null;s.running=false;s.update?.();schedule(state)}
    }
  }
  return {init,build,pause,configure,flush,schedule,change,reset,invalidate,close}
})()
