// Metadata events are small. Source is only returned to a context request.
export function changed(before,after) {
  const changes=[]
  const a=new Map((before?.projects||[]).map(p=>[p.id,p]))
  const b=new Map(after.projects.map(p=>[p.id,p]))
  for(const id of new Set([...a.keys(),...b.keys()])){
    const prev=a.get(id),next=b.get(id)
    const keys=new Set([...Object.keys(prev?.files||{}),...Object.keys(next?.files||{})])
    const files=[...keys].filter(path=>prev?.files[path]!==next?.files[path]).map(path=>({
      path,before:prev?.files[path]||null,after:next?.files[path]||null
    }))
    const old=prev?.git||null,git=next?.git||null
    if(files.length||!prev||!next||JSON.stringify(old)!==JSON.stringify(git))changes.push({project:id,before:old,after:git,files})
  }
  return changes
}
export function edges(snapshot) {
  const result=snapshot.connections.map(({from,to})=>({from,to,kind:'declared'}))
  for(const check of snapshot.checks)for(const link of check.links||[]){
    const from=check.modules.find(m=>m.name===link.from)?.id,to=check.modules.find(m=>m.name===link.to)?.id
    if(from&&to&&from!==to)result.push({from,to,kind:link.kind,caller:link.from,callee:link.to})
  }
  return result
}
export function impact(snapshot,{project,path,symbol}={}) {
  const paths=new Map([[project,[project]]])
  const links=edges(snapshot)
  for(const [id,trail] of paths)for(const link of links){
    if(link.to===id&&!paths.has(link.from))paths.set(link.from,[...trail,link.from])
  }
  const symbols=[],tests=[],gaps=[]
  for(const check of snapshot.checks) {
    if(!check.projects.some(id=>paths.has(id)))continue
    if(check.error||!check.report){gaps.push({projects:check.projects,reason:check.error?.message||check.reason});continue}
    const mods=check.modules.filter(m=>project===m.id&&(!path||path==='cradle.json'||m.path===path))
    const found=new Map()
    for(const def of check.symbols)if(mods.some(m=>m.name===def.project)&&(!symbol||symbol===def.name||symbol===def.id))
      found.set(def.name,[def.name])
    const defs=new Map(check.symbols.map(x=>[x.name,x]))
    for(const [name,trail] of found){
      const def=defs.get(name)
      if(!def)continue
      const module=check.modules.find(m=>m.name===def.project)
      symbols.push({name,project:module?.id,path:module?.path,span:def.span,via:trail})
      for(const caller of def.callers||[])if(!found.has(caller))found.set(caller,[...trail,caller])
    }
    let matches=0
    for(const test of check.report.tests||[]){
      const trail=found.get(test.name)
      const owner=check.modules.find(m=>test.name.startsWith(m.name+'.'))?.id
      const local=!symbol&&mods.some(m=>test.name.startsWith(m.name+'.'))
      const dependent=owner!==project&&paths.has(owner)&&!mods.length
      if(trail||local||dependent){
        matches++
        tests.push({project:owner,name:test.name,passed:test.passed,via:trail||[],evidence:trail?'compiler':local?'same module':'declared dependency'})
      }
    }
    if(!matches)gaps.push({projects:check.projects,reason:'No matching test path was found.'})
  }
  return {project,path,symbol,dependents:[...paths.values()].slice(1),symbols,tests,gaps}
}
export function summary(snapshot) {
  return {projects:snapshot.projects.map(p=>({id:p.id,git:p.git,paths:Object.keys(p.files),missing:p.missing})),
    links:edges(snapshot),checks:snapshot.checks.map(c=>({projects:c.projects,state:c.state,passed:c.report?.passed||0,
      failed:c.report?.failed||0,error:c.error,reason:c.reason,tests:c.report?.tests?.map(t=>({name:t.name,passed:t.passed}))||[]}))}
}

export function comparison(before,after){
  const changes=changed(before,after)
  const affected=changes.flatMap(c=>c.files.length>32
    ?[impact(after,{project:c.project})]
    :c.files.map(f=>impact(after,{project:c.project,path:f.path})))
  const tests=entry=>new Map(entry.checks.flatMap(c=>(c.report?.tests||[]).map(t=>[c.projects.join('+')+'/'+t.name,t.passed])))
  const a=tests(before),b=tests(after)
  const testChanges=[...new Set([...a.keys(),...b.keys()])].filter(name=>a.get(name)!==b.get(name))
    .map(name=>({name,before:a.get(name)??null,after:b.get(name)??null}))
  return {changes,affected,testChanges,checks:summary(after).checks}
}
