
// A patience diff. Unique common lines anchor unchanged regions in order.
// No quadratic table is allocated for long functions or generated text.
function diffRows(before,after){
  const a=before.split('\n'),b=after.split('\n'),rows=[]
  function emit(sign,i,j){rows.push({sign,old:i+1,next:j+1,text:i<0?b[j]:a[i]})}
  function unique(lines,l,h){
    const map=new Map()
    for(let i=l;i<h;i++)map.set(lines[i],map.has(lines[i])?-1:i)
    return map
  }
  function walk(l,h,m,n,level=0){
    while(l<h&&m<n&&a[l]===b[m])emit(' ',l++,m++)
    const end=h
    while(l<h&&m<n&&a[h-1]===b[n-1]){h--;n--}
    if(l<h&&m<n&&level<8){
      const x=unique(a,l,h),y=unique(b,m,n),tails=[]
      for(const [line,i] of x){
        const j=y.get(line)
        if(i<0||j===undefined||j<0)continue
        let low=0,hi=tails.length
        while(low<hi){
          const mid=(low+hi)>>>1
          if(tails[mid].j<j)low=mid+1
          else hi=mid
        }
        tails[low]={i,j,prev:tails[low-1]}
      }
      const chain=[]
      for(let t=tails.at(-1);t;t=t.prev)chain.push(t)
      for(const {i,j} of chain.reverse()){
        walk(l,i,m,j,level+1);emit(' ',i,j);l=i+1;m=j+1
      }
    }
    while(l<h)emit('-',l++,-1)
    while(m<n)emit('+',-1,m++)
    while(h<end)emit(' ',h++,n++)
  }
  walk(0,a.length,0,b.length)
  return rows
}
function diffView(pairs){
  const view=box('diffScroll'),bar=box('diffBar'),wrap=box('diffView',bar,view)
  const cache=new Map()
  function render(pair){
    if(!cache.has(pair))cache.set(pair,diffRows(pair.before,pair.after))
    const rows=cache.get(pair)
    view.replaceChildren()
    const added=rows.filter(r=>r.sign==='+').length,removed=rows.filter(r=>r.sign==='-').length
    bar.replaceChildren(dropdown('Changed file',pairs.map(x=>x.path),pair.path,value=>render(pairs.find(x=>x.path===value))),
      grow(),small(pairs.length+' file'+(pairs.length===1?'':'s')),span('success','+'+added),span('danger','−'+removed))
    let page=0
    const more=()=>{
      const fragment=document.createDocumentFragment()
      let count=0
      while(page<rows.length&&count<600){
        let stop=page
        while(stop<rows.length&&rows[stop].sign===' ')stop++
        if(stop-page>8){
          if(page!==0)for(let j=0;j<3;j++)line(rows[page++])
          const omit=stop-page-(stop<rows.length?3:0)
          fragment.append(box('diffOmit','⋯  '+omit+' unchanged lines'))
          page+=omit
        }
        if(page<rows.length)line(rows[page++])
      }
      function line(r){
        count++
        const s=r.sign
        fragment.append(box('diffLine '+(s==='+'?'plus':s==='-'?'minus':''),span('',String(r.old||'')),span('',String(r.next||'')),span('',s),code(r.text)))
      }
      view.append(fragment)
      if(page<rows.length)view.append(button('Show next lines',e=>{e.currentTarget.remove();more()},'soft'))
    }
    more();view.scrollTop=0;view.scrollLeft=0
  }
  render(pairs[0]);return wrap
}
function applyBatch(pairs,title) {
  const group=pairs.length>1?{docs:pairs.map(p=>p.doc)}:null
  if(pairs.some(p=>S.space.docs.get(p.path)!==p.doc||p.doc.source!==p.before))throw Error('Source changed. Create a fresh preview.')
  for(const {doc,before,after} of pairs) {
    const {start,end,text}=changeSpan(before,after)
    const here=S.panes.find(p=>p.doc===doc)
    const was=here?.range()||spanAt(start)
    const next=spanAt(start,Math.min(start+text.length,start+(text.split('\n',1)[0].length)))
    doc.snapshot('Before '+title)
    doc.apply(start,end,text,was,next,title,group)
    for(const pane of S.panes)if(pane.doc===doc){
      pane.fields=[];pane.matches=[];pane.multi=[];pane.folds.clear()
      pane.sync(next,true)
    }
    onChanged(doc,null)
  }
  renderTabs();renderSide()
  if(current())S.active.caret()
}
async function verifyBatch(pairs,space,automatic){
  const updates=Object.fromEntries(pairs.map(p=>[p.path,p.after]))
  const checkedFiles=new Set()
  let passed=0,failed=0,removed=0
  const changedManifest=pairs.some(p=>fileName(p.path)==='cradle.json')
  if(changedManifest)throw Error('Edit the project manifest separately so connected sources can be checked.')
  for(const {path} of pairs){
    if(!isSource(path)||checkedFiles.has(path))continue
    const ctx=await readContext(path,space)
    const files=Object.create(null)
    for(const [alias,name] of Object.entries(ctx.byName)){
      files[alias]=updates[name]??ctx.files[alias]
      checkedFiles.add(name)
    }
    const baseline=S.context&&S.lastGood&&S.context.byPath[path]!==undefined&&S.lastGood.key===S.context.key?S.lastGood.files:ctx.files
    const old=await ask({method:'preview',files:baseline})
    const result=await ask({method:'preview',files})
    if(!result.ok)return {ok:false,passed,failed,removed,error:(ctx.byName[result.error?.project]||path)+' · '+(result.error?.message||'Compilation failed')}
    const tests=result.report?.tests||[],names=new Set(tests.map(t=>t.name))
    passed+=result.report?.passed||0;failed+=tests.filter(t=>!t.passed).length
    removed+=(old.report?.tests||[]).filter(t=>!names.has(t.name)).length
    if(automatic){
      if(!old.ok||!tests.length)throw Error('Automatic repairs need a checked baseline and tests.')
      const tools=meta=>JSON.stringify([...(meta.definitions||[]),...(meta.dataDefinitions||[])].filter(t=>t.kind==='tool').map(t=>[t.name,t.inputs,t.type,t.effects]))
      if(tools(old)!==tools(result))throw Error('This would change tool permissions.')
    }
    if(!result.report?.ok)return {ok:true,passed,failed:failed||1,removed,error:tests.find(t=>!t.passed)?.name}
  }
  return {ok:true,passed,failed,removed,count:checkedFiles.size}
}
async function previewFiles(title,updates,{automatic=false,restore=false,commit=null,cta='Apply changes'}={}) {
  const space=S.space,generation=S.generation,pairs=[]
  for(const [path,after] of Object.entries(updates)){
    const doc=await loadDoc(path,space)
    if(doc.source!==after)pairs.push({path,doc,before:doc.source,after})
  }
  if(!pairs.length){if(!automatic)notify('No changes needed');return}
  const fresh=()=>space===S.space&&generation===S.generation&&pairs.every(p=>p.doc.source===p.before&&space.docs.get(p.path)===p.doc)
  if(!fresh())return
  const message=span('muted','Checking in an isolated compiler…')
  const affirm=button(cta,apply,'primary','check')
  affirm.disabled=true
  if(!automatic)modal(title,diffView(pairs),box('modalFoot',message,grow(),button('Cancel',closeDialog,'secondary'),affirm),'compareDialog')
  let result
  try{result=await verifyBatch(pairs,space,automatic)}catch(e){result={ok:false,error:errorText(e),removed:0}}
  if(!automatic&&!affirm.isConnected||automatic&&(!fresh()||dialog.open))return
  const verdict=cr('projects.review',fresh(),!!result.ok,result.failed===0,result.removed)
  const allowed=verdict.apply||restore&&fresh()&&!automatic
  if(automatic){
    if(allowed&&result.count>0&&result.passed>0)await apply()
    return
  }
  message.className=verdict.apply?'success':'danger'
  message.textContent=verdict.apply?(result.count?result.passed+' tests passed · '+result.count+' source file(s) checked':pairs.some(p=>isJvm(p.path))?'JVM text preview · compile after applying':'Text change · no Cradle code'):verdict.message+(result.error?' '+result.error:'')
  if(restore&&!verdict.apply&&fresh())message.textContent+=' Restoring replaces your editor buffer only.'
  affirm.disabled=!allowed
  async function apply(){
    if(!allowed||!fresh())throw Error('Source changed. Recompute this preview.')
    if(!automatic)closeDialog()
    if(commit)await commit(pairs)
    else applyBatch(pairs,title)
    if(current()){
      S.active.ink.focus({preventScroll:true})
      if(!automatic)scrollIntoView(S.active)
    }
    notify(title+' · '+pairs.length+' file'+(pairs.length===1?'':'s')+' updated. Undo to revert.','ok')
  }
}
function localHistory(){
  const doc=current(),view=box('sideScroll stack')
  if(!doc)return blank('Local history','Open a file to see its snapshots.')
  view.append(label(fileName(doc.path)),button('Save snapshot',()=>{
    doc.snapshot('Snapshot');renderSide()
  },'soft','plus'))
  if(doc.external)view.append(button('Compare with disk',()=>compareDisk(doc),'soft','diff'))
  for(const event of doc.history){
    const same=event.text===doc.source
    const entry=button('',()=>previewFiles('Restore '+fileName(doc.path),{[doc.path]:event.text},{restore:true,cta:'Restore in editor'}),'historyItem')
    entry.append(span('',event.title),small(new Date(event.time).toLocaleString()),small(same?'Current text':humanSize(enc.encode(event.text).length)+' · Compare'))
    entry.disabled=same;view.append(entry)
  }
  view.append(small(disk()?'History lasts while this project is open.':'Recent snapshots are kept with saved projects on this device.'))
  return view
}
