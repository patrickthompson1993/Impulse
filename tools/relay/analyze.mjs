// Pure grouping and dependency analysis shared by the browser and Mac worker.
// Each compilation gets an isolated runtime, including the tests.
export function analyze(projects,compile) {
  const expect=(ok,message)=>{if(!ok)throw Error(message)}
  const groups=[],owner=new Map(),unavailable=[]
  for(const project of projects) {
    const {id,files}=project
    const cradle=Object.keys(files).filter(x=>x.endsWith('.cradle'))
    if(!cradle.length&&!('cradle.json' in files)){ unavailable.push({projects:[id],state:'unavailable',reason:'No Cradle sources selected.'});continue }
    try {
      const entries='cradle.json' in files?Object.entries(JSON.parse(files['cradle.json']).projects):
        cradle.map(path=>[cradle.length===1?id:path.split('/').pop().slice(0,-7),path])
      expect(entries.length>0&&entries.every(([name,path])=>/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)&&cradle.includes(path))&&
        new Set(entries.map(([name])=>name)).size===entries.length,'Check the project map and confirm the new source selection.')
      const modules=entries.map(([name,path])=>({id,name,path,source:files[path]}))
      for(const m of modules)owner.set(m.name,[...owner.get(m.name)||[],id])
      groups.push({ids:[id],modules})
    }catch{ unavailable.push({projects:[id],state:'error',error:{code:'RELAY_MANIFEST',message:'Review missing or renamed modules. Reconnect to change the selected paths.'}}) }
  }
  // Components with a unique imported module can compile together. Identically
  // named modules in independent applications retain separate namespaces.
  for(const group of [...groups]){
    for(const m of group.modules)for(const [,name] of m.source.matchAll(/^\s*use\s+(?:library|service)\s+([a-zA-Z_]\w*)/gm)){
      const matches=owner.get(name)
      if(matches?.length!==1)continue
      const a=groups.find(x=>x.ids.includes(m.id)),b=groups.find(x=>x.ids.includes(matches[0]))
      if(a===b)continue
      a.ids.push(...b.ids)
      a.modules.push(...b.modules)
      groups.splice(groups.indexOf(b),1)
    }
  }
  const checks=groups.map(({ids,modules})=>{
    const meta={projects:ids.sort(),modules:modules.map(({source,...rest})=>rest)}
    if(new Set(modules.map(x=>x.name)).size<modules.length)return {...meta,state:'error',error:{code:'RELAY_NAME',message:'Connected modules must have unique names.'}}
    const reply=compile({method:'compile',files:Object.fromEntries(modules.map(m=>[m.name,m.source]))})
    if(!reply.ok){
      const {project,line,column,code,message,hint,span}=reply.error||{}
      return {...meta,state:'error',error:{project,line,column,code,message,hint,span}}
    }
    const defs=reply.definitions||[]
    return {...meta,state:reply.report?.ok?'passed':'failed',report:reply.report,links:reply.links,
      symbols:defs.map(({name,id,type,kind,inputs,uses,callers,span,effects,project})=>({name,id,type,kind,inputs,uses,callers,span,effects,project}))}
  })
  return [...checks,...unavailable]
}
