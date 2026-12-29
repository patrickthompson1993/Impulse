// Scope selection and severity profiles never authorize background file access.
// Only an explicit run sends a batch of editor text to a local, pure inspector.
function inspectionDialog(api){
  const {checks,live,manage,applicable,langOf,limit,batch,toProblems}=api
  const space=S.space
  if(!space)return
  if(!checks.length){
    return modal('Inspect code',blank('Install an inspection first',
      'Try Clean Lines for whitespace or JVM Hints for Java and Kotlin. You choose which files to check each time.',
      button('Manage plugins',()=>manage(),'primary','plugin')),null,'inDialog')
  }
  const scopes=[['project','Project'],['file','Current file'],['open','Open files'],['folder','Current directory'],['dirty','Unsaved files']]
  const ranks=[['warning','Warning'],['error','Error'],['info','Information'],['off','Off']]
  const storageKey='inspectionProfiles.v1'
  const load=()=>storage.get(storageKey,[])
  const data=load()
  let profiles=Array.isArray(data)?data.filter(p=>p&&typeof p.name==='string'&&Array.isArray(p.ranks)).slice(0,24):[]
  const profile=dropdown('Inspection profile',[['','Custom']], '',choose)
  const save=button('Save profile',saveProfile,'soft','save')
  const remove=ib('Delete profile','trash',deleteProfile)
  const type=dropdown('Inspection scope',scopes,'project',update)
  const mask=field('File mask','','*.kt, *.java, !*Test.*')
  const name=field('Profile name','','Profile name')
  mask.maxLength=240;name.maxLength=48
  const fields=checks.map(item=>({item,severity:dropdown(item.manifest.name+' severity',ranks,'warning',update)}))
  const list=box('inChecks',...fields.map(({item,severity})=>
    box('inCheck',icon('plugin'),box('',el('strong','',item.manifest.name),small(item.manifest.description)),
      grow(),code(item.manifest.language),severity)))
  const size=span('muted','')
  const run=button('Run inspections',start,'primary','play')
  const status=small('')
  const setup=box('inSetup',box('inControls',profile,name,save,remove),
    box('inControls',type,mask),list,
    box('inHint',icon('eye'),span('','Enabled checks read matching files up to 64 KiB each, including unsaved edits. ',
      'Results stay local. Fixes need a separate review.')),status)
  const footer=box('modalFoot',size,grow(),button('Cancel',closeDialog,'secondary'),run)
  let stopped=false,runID=0
  const active=()=>!stopped&&dialog.open&&space===S.space&&live()
  function configure(){
    modal('Inspect code',setup,footer,'inDialog')
    stopped=false
    finishDialog=()=>{stopped=true;runID++}
    update()
  }
  function options(value=''){
    profile.replaceChildren(new Option('Custom',''),...profiles.map((p,i)=>new Option(p.name,String(i))))
    profile.value=value
    remove.disabled=value===''
  }
  function choose(index){
    const choice=profiles[index]
    remove.disabled=!choice
    type.value=scopes.some(a=>a[0]===choice?.scope)?choice.scope:'project'
    mask.value=choice?.mask||''
    name.value=choice?.name||''
    for(const {item,severity} of fields){
      const value=choice?.ranks.find(pair=>pair?.[0]===item.id)?.[1]
      severity.value=ranks.some(a=>a[0]===value)?value:choice?'off':'warning'
    }
    status.textContent='';update()
  }
  function persist(next){
    if(!storage.set(storageKey,next))throw Error('Could not save inspection profiles.')
    profiles=next
  }
  function saveProfile(){
    const title=name.value.trim()
    if(!title){name.focus();status.textContent='Enter a name to save a reusable scope and severity profile.';return}
    const next=profiles.slice(),i=next.findIndex(p=>p.name===title)
    const idx=i>=0?i:next.length
    if(idx>=24)throw Error('Delete a profile first. This edition can store 24.')
    next[idx]={name:title,scope:type.value,mask:mask.value,ranks:fields.map(f=>[f.item.id,f.severity.value])}
    persist(next);options(String(idx));status.textContent='Saved '+title
  }
  function deleteProfile(){
    if(profile.value==='')return
    persist(profiles.filter((_,i)=>String(i)!==profile.value))
    options();choose('')
  }
  function paths(){
    const accept=fileMatcher(mask.value),opened=new Set(S.panes.flatMap(p=>p.tabs))
    const which=type.value,here=activePath(),folder=dirname(here)
    const out=[]
    for(const [path,doc] of space.docs){
      if(which==='file'&&path!==here||which==='dirty'&&!doc.dirty||which==='open'&&!opened.has(path)||
          which==='folder'&&!path.startsWith(folder)||!accept(path))continue
      out.push(path)
    }
    return out
  }
  function update(){
    const n=paths().length
    size.textContent=n+' file'+(n===1?'':'s')+' in scope'
    run.disabled=!n||!fields.some(f=>f.severity.value!=='off')
  }
  mask.oninput=update
  options();configure()
  async function start(){
    if(!active())throw Error('Reopen inspections to use the current project and plugins.')
    const selected=fields.filter(f=>f.severity.value!=='off').map(f=>({item:f.item,level:f.severity.value}))
    const targets=paths(),generation=S.generation
    const state={space,recent:new Map(),characters:0}
    const samples=new Map(),findings=[],skipped=[]
    const progress=el('progress'),label=span('','Preparing…')
    progress.max=targets.length;progress.value=0
    const host=box('inRunning',label,progress)
    modal('Inspect code',host,box('modalFoot',grow(),button('Stop',configure,'secondary')),'inDialog')
    stopped=false
    const ticket=++runID
    finishDialog=()=>{stopped=true;runID++}
    const fresh=()=>active()&&runID===ticket&&S.generation===generation
    let checked=0,matched=0,total=0,bytes=0,truncated=false,problems=0
    function skip(path,reason){
      problems++
      if(skipped.length<200)skipped.push({path,reason:String(reason).slice(0,400)})
    }
    async function inspect(group,check){
      const {item,level}=check
      for(let i=0;i<group.length&&fresh()&&!truncated;i+=32){
        const files=group.slice(i,i+32)
        const results=await batch(item,files.map(f=>[f.doc.source,f.language]))
        if(!fresh())return
        for(const [j,{doc,entry,language}] of files.entries()){
          if(!fresh()||truncated)return
          let result=results[j]
          if(result.retry)result=(await batch(item,[[doc.source,language]]))[0]
          if(!fresh())return
          try{
            if(result.error)throw Error(result.error)
            const issues=toProblems(item,doc,result.issues)
            total++
            if(!issues.length)continue
            if(!samples.has(doc.path)){
              if(bytes+doc.source.length>8*1024*1024){truncated=true;return}
              bytes+=doc.source.length
              samples.set(doc.path,{source:doc.source,version:entry.version})
            }
            for(const issue of issues){
              if(findings.length>=5000){truncated=true;return}
              findings.push({...issue,level})
            }
          }catch(e){skip(doc.path,item.manifest.name+' · '+errorText(e))}
        }
      }
    }
    try{
      for(const paths of searchChunks(space,targets)){
        if(!fresh()||truncated)break
        const source=new Map()
        for(const path of paths){
          const language=langOf({path})
          const rules=selected.filter(c=>applicable(c.item,language))
          if(rules.length)source.set(path,{language,rules})
        }
        matched+=source.size
        const items=source.size?await searchRead(state,[...source.keys()],false,fresh):[]
        if(!fresh()||!items)break
        const groups=new Map()
        for(const entry of items){
          const {path}=entry
          if(entry.error||entry.doc.external||enc.encode(entry.source).length>limit){
            skip(path,entry.error||(entry.doc.external?'Modified outside Impulse':'Over 64 KiB'));continue
          }
          const {rules,language}=source.get(path)
          const doc=new EditBuffer(path,entry.source,entry.version)
          for(const rule of rules){
            if(!groups.has(rule))groups.set(rule,[])
            groups.get(rule).push({doc,language,entry})
          }
        }
        for(const [rule,files] of groups){
          if(!fresh()||truncated)break
          label.textContent=rule.item.manifest.name+' · '+checked+' of '+targets.length+' files · '+findings.length+' findings'
          await inspect(files,rule)
        }
        checked+=paths.length
        progress.value=checked
      }
      state.recent.clear()
      if(!fresh())throw Error('Project or plugins changed during inspection. Run it again.')
      if(space.truncated)skip('Project','Only files listed by the IDE were inspected. Open a smaller folder for complete results.')
      const report={findings,matched,total,problems,skipped,truncated,samples,generation}
      inspectionResults(report,configure,()=>space===S.space&&live()&&generation===S.generation)
    }catch(error){
      if(dialog.open&&ticket===runID&&host.isConnected){
        status.textContent=errorText(error);configure()
      }
    }
  }
}

function inspectionResults(report,configure,fresh){
  const {findings,matched,total,skipped,problems,truncated,samples}=report
  const rank={error:0,warning:1,info:2}
  findings.sort((a,b)=>rank[a.level]-rank[b.level]||a.path.localeCompare(b.path)||a.line-b.line)
  const select=new Set(),rows=box('inResults')
  const count=(n,word)=>n+' '+word+(n===1?'':'s')
  const summary=span('inSummary',count(findings.length,'finding')+' · '+count(matched,'matching file')+' · '+count(total,'check')+' completed')
  const errors=box('inGaps')
  if(truncated)errors.append(span('danger','Scan incomplete. Narrow the scope to stay under 5,000 findings and 8 Mi characters of matching text.'))
  if(problems)errors.append(el('details','',el('summary','',problems+' skipped files or failed checks · show first '+skipped.length),
    ...skipped.map(s=>box('',s.path+' · '+s.reason))))
  const previous=ib('Previous findings','back',()=>{at=Math.max(0,at-50);draw()})
  const next=ib('Next findings','forward',()=>{at+=50;draw()})
  const location=small(''),status=span('muted','')
  const search=field('Filter inspection results','','Message, file or inspector','search')
  const level=dropdown('Filter severity',[['all','All severities'],['error','Error'],['warning','Warning'],['info','Information'],['fix','Fix available']],'all',filter)
  const toggle=button('Select fixes',toggleFixes,'soft','check')
  const review=button('Review fixes',preview,'primary','diff')
  const tools=box('inControls',search,level,toggle,grow(),previous,location,next)
  const content=box('inReport',summary,errors,tools,rows)
  const footer=box('modalFoot',button('Change scope',configure,'secondary','settings'),
    button('Export report',exportReport,'secondary','download'),grow(),status,review)
  let visible=findings,at=0,loading=false
  function exportReport(){
    const data={matched,completed:total,skipped,problems,truncated,findings:findings.map(({path,line,level,code,plugin,message,fixable})=>
      ({path,line,level,code,plugin,message,fixable}))}
    return saveFile('impulse-inspections.json',JSON.stringify(data,null,2)+'\n','application/json')
  }
  function filter(){
    const term=search.value.trim().toLowerCase()
    visible=findings.filter(r=>(level.value==='all'||(level.value==='fix'?r.fixable:r.level===level.value))&&
      (!term||(r.message+' '+r.code+' '+r.path).toLowerCase().includes(term)))
    at=0;draw()
  }
  function controls(){
    const count=visible.reduce((n,f)=>n+Number(f.fixable&&!select.has(f)),0)
    toggle.textContent=count?'Select fixes':'Clear fixes'
    toggle.disabled=!visible.some(f=>f.fixable)
    review.disabled=!select.size||loading||truncated
    status.textContent=select.size+' selected'
  }
  function toggleFixes(){
    const set=visible.some(f=>f.fixable&&!select.has(f))
    for(const f of visible)if(f.fixable){
      if(set)select.add(f);else select.delete(f)
    }
    const top=rows.scrollTop
    draw();rows.scrollTop=top
  }
  function draw(){
    rows.replaceChildren()
    for(const issue of visible.slice(at,at+50)){
      const {line,level,path,fixable,message,code:inspector,before,after}=issue
      const input=el('input')
      input.type='checkbox';input.checked=select.has(issue);input.disabled=!fixable
      input.setAttribute('aria-label','Fix '+path+' line '+line+' · '+inspector)
      input.onchange=()=>{if(input.checked)select.add(issue);else select.delete(issue);controls()}
      const open=button('',async()=>{
        if(!await verify([path]))return
        closeDialog();return navigate(issue)
      },'inFinding '+level,level==='info'?'info':level)
      open.append(box('',span('',message),small(inspector+' · '+path+' · '+line)),grow(),small(level))
      const row=box('inIssue',input,open)
      if(fixable){
        const details=el('details','inChange',el('summary','','Preview'),
          el('pre','',JSON.stringify(before)+'\n→ '+JSON.stringify(after)))
        row.append(details)
      }
      rows.append(row)
    }
    if(!visible.length)rows.append(blank(findings.length?'No matching findings':!matched?'No files match the enabled checks':
      problems||truncated?'No findings in completed checks':'No findings'))
    rows.scrollTop=0
    location.textContent=visible.length?(at+1)+'–'+Math.min(at+50,visible.length)+' / '+visible.length:'0'
    previous.disabled=!at;next.disabled=at+50>=visible.length
    controls()
  }
  async function verify(paths){
    if(!fresh()){
      errors.replaceChildren(span('danger','The project or inspection changed. Run inspections again.'))
      return false
    }
    const space=S.space,loaded=await loadDocs(paths,space)
    if(!content.isConnected||!dialog.open)return
    if(!fresh()||paths.some((path,i)=>{
      const doc=space.docs.get(path),snap=samples.get(path)
      return loaded[i].status!=='fulfilled'||!doc||doc.external||doc.source!==snap.source||doc.version!==snap.version
    })){
      errors.replaceChildren(span('danger','A file changed. Run inspections again.'))
      return false
    }
    return true
  }
  async function preview(){
    if(!select.size||loading||truncated)return
    const byFile=new Map()
    for(const f of select){
      if(!byFile.has(f.path))byFile.set(f.path,new Map())
      const lines=byFile.get(f.path)
      if(lines.has(f.line)&&lines.get(f.line).after!==f.after){
        errors.replaceChildren(span('danger','Two fixes disagree on '+f.path+' line '+f.line+'. Select one of them.'));return
      }
      lines.set(f.line,f)
    }
    if(byFile.size>250){status.textContent='Select at most 250 files per review.';return}
    loading=true;controls()
    try{
      if(!await verify([...byFile.keys()]))return
      const updates=Object.create(null)
      for(const [path,lines] of byFile){
        const text=samples.get(path).source.split('\n')
        for(const [line,edit] of lines)text[line-1]=edit.after
        const after=text.join('\n')
        if(enc.encode(after).length>4*1024*1024)throw Error('These fixes would exceed the file limit in '+path+'.')
        updates[path]=after
      }
      await previewFiles('Inspection fixes',updates,{commit:pairs=>{
        if(!fresh()||pairs.some(p=>p.doc.external||p.doc.version!==samples.get(p.path).version))
          throw Error('Project or inspection changed. Run inspection again.')
        applyBatch(pairs,'Inspection fixes')
      }})
    }finally{loading=false;controls()}
  }
  search.oninput=filter
  modal('Inspection results',content,footer,'inDialog')
  draw()
}
