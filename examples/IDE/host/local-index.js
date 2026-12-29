// Local storage shared by independent, opt-in desktop indexes. A bucket write
// only survives while its folder's original consent epoch is current.
function localIndex(name,table,version){
  const ttl=30*86400000,buckets=128
  let opening
  function connect(){
    if(!opening)opening=new Promise((resolve,reject)=>{
      const r=indexedDB.open(name,1)
      r.onupgradeneeded=()=>{
        r.result.createObjectStore('projects')
        r.result.createObjectStore(table)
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
      const tx=database.transaction(['projects',table],mode)
      tx.oncomplete=()=>resolve()
      tx.onabort=()=>reject(tx.error||Error('Index storage is unavailable.'))
      run(tx.objectStore('projects'),tx.objectStore(table))
    })
  }
  const range=id=>IDBKeyRange.bound([id,0],[id,buckets-1])
  function bucket(path){
    let n=0
    for(let j=0;j<path.length;j++)n=Math.imul(n,31)+path.charCodeAt(j)
    return n&(buckets-1)
  }

  function eligible(space){
    try{return !!(space?.kind==='native'&&space.root&&window.indexedDB&&crypto.subtle)}catch{return false}
  }
  async function open(space,state){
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
        if(!info||!Number.isFinite(info.at)||now-info.at>ttl||info.version!==version){
          entry.delete();records.delete(range(entry.key))
        }else if(entry.key===key&&typeof info.epoch==='string'){
          state.epoch=info.epoch;state.at=info.at
          const request=records.getAll(range(key),buckets)
          request.onsuccess=()=>{previous=request.result}
        }
        entry.continue()
      }
    })

    return previous||[]
  }
  async function write(state,epoch,changed,groups){
    const {id,db}=state
    if(!changed.length&&Date.now()-(state.at||0)<86400000)return true
    let current=false
    await transact(db,'readwrite',(meta,records)=>{
      const req=meta.get(id)
      req.onsuccess=()=>{
        if(epoch!==state.epoch||req.result?.epoch!==epoch)return
        current=true
        state.at=Date.now()
        meta.put({epoch,at:state.at,version},id)
        for(const i of changed){
          if(groups[i])records.put(groups[i],[id,i])
          else records.delete([id,i])
        }
      }
    })
    return current
  }
  async function configure(state,active){
    const epoch=active?crypto.randomUUID():null
    clearTimeout(state.timer)
    await transact(state.db,'readwrite',(meta,records)=>{
      records.delete(range(state.id))
      if(!epoch)meta.delete(state.id)
      else meta.put({epoch,at:Date.now(),version},state.id)
    })
    state.epoch=epoch;state.error=null
  }
  return {eligible,bucket,buckets,open,write,configure}
}
