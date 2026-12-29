// Workspace discovery complements the compiler's connected project. The index
// stores ranges, not source or editor buffers. Only use it for navigation.
const workspaceSymbols=(()=>{
  const maxFile=1024*1024,maxInput=256*1024*1024,maxResults=150000
  const prefix=/^\s*(?:@[\w.-]+\s+)?(?:(?:realtime|tool|export|private|public|static|mut|override)\s+)*/
  const declaration=/^(const|let|fn|record|class|interface|enum|type|simulation|batch|model|controller|service|component)\s+([a-zA-Z_]\w*)/
  const method=/^([a-zA-Z_]\w*)\s*=\s*\(/
  const test=/^test\s+"((?:\\.|[^"\\])+)"/
  const relay=/(?:->|→)\s*([A-Za-z_]\w*)\s*;?\s*$/
  function cradle(path,source){
    const out=[]
    let depth=0,member=false,row=0
    for(let offset=0;offset<source.length;){
      const next=source.indexOf('\n',offset)
      let line=source.slice(offset,next===-1?source.length:next)
      row++
      const before=depth
      // Scan once. A brace, arrow or comment marker inside a quoted string
      // is data. Offsets count UTF-16 code units like EditBuffer.
      let quoted=false
      for(let i=0;i<line.length;i++){
        const c=line.charCodeAt(i)
        if(quoted&&c===92){i++;continue}
        if(c===34){quoted=!quoted;continue}
        if(quoted)continue
        if(c===47&&line[i+1]==='/'){line=line.slice(0,i);break}
        if(c===123)depth++
        if(c===125&&depth)depth--
      }
      if(before===0||before===1&&member){
        const p=prefix.exec(line)[0].length
        const body=line.slice(p)
        let name,at,kind
        const def=before===0&&declaration.exec(body)
        if(def){
          kind=def[1];name=def[2];at=p+def[0].length-name.length
          member=kind==='class'||kind==='interface'
        }else if(before===0){
          const check=test.exec(body)
          if(check){name=check[1];kind='test';at=p+check[0].length-name.length-1}
          else if(/^\s*@/.test(line)&&!quoted){
            const hit=relay.exec(line)
            if(hit){name=hit[1];kind='relay';at=hit.index+hit[0].lastIndexOf(name)}
          }
        }else{
          const m=method.exec(body)
          if(m){name=m[1];kind='method';at=p}
        }
        if(name&&name.length<=512){
          const start=offset+at
          out.push({name:(' '+name).slice(1),kind,path,line:row,start,end:start+name.length})
        }
      }
      if(next===-1)break
      offset=next+1
    }
    return out
  }
  function collect(doc,source,lang){
    const {path}=doc
    if(isSource(path))return cradle(path,source)
    const copy=doc.loaded?doc:new EditBuffer(path,source)
    const list=lang?pluginLanguages.definitions(copy):jvmIndex.index(copy).symbols
    return list.map(({name,kind,start,end,line})=>({name,kind,start,end,line,path}))
  }
  async function scan(covered,valid,progress){
    const state=projectSearchState(),{space}=state,revision=state.symbolRevision
    const cache=state.symbols??=new WeakMap()
    const fresh=()=>valid()&&fileSearchState===state&&state.space===S.space&&revision===state.symbolRevision
    const needs=[],items=[]
    const stats={total:0,ready:0,reused:0,skipped:0}
    let units=0,slice=performance.now(),last=slice
    const report=()=>progress({...stats,items})
    function include(list){
      const limit=Math.min(list.length,maxResults-items.length)
      for(let i=0;i<limit;i++)items.push(list[i])
      if(limit<list.length)stats.skipped++
      stats.ready++
    }
    function pause(){
      if(performance.now()-last>160){report();last=performance.now()}
      slice=performance.now()
      return new Promise(resolve=>setTimeout(resolve,0))
    }
    for(const [path,doc] of space.docs){
      if(covered.has(path))continue
      const lang=pluginLanguages.get(path)
      if(!isSource(path)&&!lang&&!/\.(kt|kts|java)$/i.test(path))continue
      stats.total++
      const size=doc.loaded?doc.source.length:doc.size||0
      if(size>maxFile||size+units>maxInput||items.length>=maxResults){stats.skipped++;continue}
      units+=size
      const cached=cache.get(doc)
      if(cached&&cached.path===path&&cached.rev===doc.rev&&cached.stamp===doc.diskStamp&&cached.lang===lang&&cached.loaded===doc.loaded){
        include(cached.items);stats.reused++
      }else needs.push(path)
      if((stats.total&255)===0&&performance.now()-slice>7){
        await pause()
        if(!fresh())return null
      }
    }
    if(needs.length)report()
    for(const paths of searchChunks(space,needs)){
      if(!fresh())return null
      if(items.length>=maxResults){stats.skipped+=paths.length;continue}
      const result=await searchRead(state,paths,false,fresh)
      if(!result||!fresh())return null
      for(const {doc,source,error,path,rev} of result){
        if(doc.rev!==rev||space.docs.get(path)!==doc)return null
        if(error||source===undefined||source.length>maxFile||items.length>=maxResults){stats.skipped++;continue}
        const lang=pluginLanguages.get(path)
        if(source.length>(doc.loaded?source.length:doc.size||0))units+=source.length-(doc.size||0)
        if(units>maxInput){stats.skipped++;continue}
        try{
          const found=collect(doc,source,lang)
          cache.set(doc,{path,rev,stamp:doc.diskStamp,loaded:doc.loaded,lang,items:found})
          include(found)
        }catch{stats.skipped++}
        if(performance.now()-slice>7){
          await pause()
          if(!fresh())return null
        }
      }
    }
    return fresh()?{...stats,items}:null
  }
  async function open(symbol,space){
    const {path,start,end,name}=symbol
    if(space!==S.space)return
    const doc=await loadDoc(path,space)
    if(space!==S.space)return
    if(space.docs.get(path)!==doc||doc.source.slice(start,end)!==name){
      invalidateFileSearch(space,[path],true)
      throw Error('The declaration in '+path+' changed. Search again for its current location.')
    }
    return navigate(symbol)
  }
  return {scan,open,cradle}
})()
