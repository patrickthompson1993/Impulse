// Values come from an isolated compiler trace for ONE named invocation.
// No source instrumentation or repeated calls to a live, mutable program.
let pinnedRun=null
const printSample=value=>typeof value==='number'?String(value):Array.isArray(value)?
    value.length+' items':JSON.stringify(value)??'—'
const compactSample=s=>s.length<=55?s:s.slice(0,54)+'…'
function runLabel(choice){
  return cr('values.caption',!!choice.test,choice.test?choice.name.replace(/^.*?test:/,''):choice.name,
            choice.args.map(arg=>compactSample(printSample(arg))))
}
function chooseLiveRun(item){
  if(!S.context)return
  closeDialog()
  const run={name:item.name,args:structuredClone(item.args||[]),test:!!item.test}
  pinnedRun={...run,label:runLabel(run),key:S.context.key,space:S.space,lines:new Map(),
             sites:new Map(),occurrence:0,visits:1,summary:'Checking…',ticket:0}
  renderBar()
  S.active?.focus()
  return updateValues()
}
function stopValues(){
  pinnedRun=null
  if(S.layout.right==='trace')renderRight()
  renderBar()
  paintValues()
}
function paintValues(){
  for(const pane of S.panes){
    valueStrip(pane)
    pane.refresh()
  }
}
function invalidateValues(){
  const pin=pinnedRun
  if(!pin)return
  pin.ticket++
  pin.lines.clear()
  pin.revision=null
  pin.trace=null
  pin.summary='Checking…'
  pin.busy=true
  pin.error=''
  paintValues()
}
function valueStrip(pane){
  const n=pane.live
  const pin=pinnedRun
  n.hidden=!pin||!pane.doc||pin.space!==S.space||!S.context?.byPath||!Object.hasOwn(S.context.byPath,pane.doc.path)
  n.replaceChildren()
  if(n.hidden)return
  const title=button('',showValues,'runPicker','pulse')
  title.append(span('clip',pin.label),icon('down'))
  title.title='Choose live values · '+pin.label
  const state=span('valueState',pin.summary)
  state.setAttribute('role','status')
  n.append(title,state,grow())
  if(!pin.busy&&!pin.error&&pin.visits>1){
    const move=direction=>{
      pin.occurrence=cr('values.next',pin.visits,pin.occurrence,direction)
      projectSites(pin)
    }
    const index=span('visitCount',(pin.occurrence+1)+' / '+pin.visits)
    index.title='Visit per line. Lines with fewer visits keep their last recorded value.'
    n.append(ib('Previous visit','left',()=>move(-1)),index,ib('Next visit','right',()=>move(1)))
  }
  if(!pin.busy&&!pin.error&&!pin.lines.has(pane.doc.path))n.append(small('No hits in this file'))
  n.classList.toggle('invalid',!!pin.error||(!pin.busy&&pin.failed))
  n.classList.toggle('waiting',!!pin.busy)
  const inspect=ib('Inspect live values','eye',inspectValues)
  const refresh=ib('Replay for live values','refresh',()=>updateValues())
  inspect.disabled=refresh.disabled=!!pin.busy
  n.append(inspect,refresh,ib('Hide live values','x',stopValues))
  n.title=pin.error||pin.summary
}
function collectSites(pin,trace,test){
  const sites=new Map(),byName=new Map(S.symbols.map(d=>[d.name,d]))
  const docFor=d=>S.space.docs.get(d.path)
  const offsets=new Map()
  function line(d,span){
    if(!span)return d.line
    const doc=docFor(d)
    // Compute a line's UTF-8 start once per file, including Unicode comments.
    if(!offsets.has(d.path)){
      const src=doc.source
      let starts=doc.starts
      if(/[^\x00-\x7f]/.test(src)){
        let n=0
        starts=doc.starts.map((v,i)=>{
          const start=n
          n+=enc.encode(src.slice(v,doc.starts[i+1]??src.length)).length
          return start
        })
      }
      offsets.set(d.path,starts)
    }
    const starts=offsets.get(d.path)
    let lo=0,hi=starts.length
    while(lo<hi){const mid=(lo+hi)>>1;if(starts[mid]<=span.start)lo=mid+1;else hi=mid}
    return Math.max(1,lo)
  }
  function add(d,row,name,role,sample,slot=''){
    if(!d||!row)return
    const key=JSON.stringify([d.path,d.name,name,role,slot])
    let site=sites.get(key)
    if(!site){
      const previous=pin.sites.get(key)
      site={path:d.path,symbol:d.name,line:row,name,role,samples:[],previous:previous?.samples||[]}
      sites.set(key,site)
    }
    site.samples.push(sample)
  }
  const testEntry=test&&{...test,name:test.full}
  if(trace.events){
    const writes=new Map()
    for(const write of trace.debug?.bindings||[]){
      if(!writes.has(write.entry))writes.set(write.entry,[])
      writes.get(write.entry).push(write)
    }
    for(const ev of trace.events){
      const d=byName.get(ev.symbol)
      if(!d)continue
      ev.args.forEach((value,i)=>add(d,d.line,d.params[i]?.name||'arg'+(i+1),'input',printSample(value),i))
      for(const w of writes.get(ev.entry)||[]){
        const name=d.bindings?.find(b=>b[1]===w.slot)?.[0]
        const block=d.blocks?.[w.block]
        if(name&&block)add(d,line(d,block.span),name,'local',printSample(w.value),w.block)
      }
      add(d,line(d,d.resultSpan),'','return',printSample(ev.value))
    }
    if(!test&&trace.truncated&&!trace.events.some(ev=>ev.entry===0)){
      const d=byName.get(pin.name)
      if(d)add(d,line(d,d.resultSpan),'','return',printSample(trace.result))
    }
  }else{
    const target=byName.get(pin.name)
    if(target)pin.args.forEach((value,i)=>add(target,target.line,target.params[i]?.name||'arg'+(i+1),'input',printSample(value),i))
    // Each data call step records the callee's returned value once.
    // Don't use intermediate list elements as if they were a return.
    for(const step of trace.steps||[]){
      if(!step.op?.call)continue
      const d=byName.get(step.op.call)||byName.get(step.project+'.'+step.op.call)
      if(d)add(d,line(d,d.resultSpan),'','return',step.value)
    }
    if(target)add(target,line(target,target.resultSpan),'','return',printSample(trace.value))
  }
  if(testEntry)add(testEntry,test.line,'','test',test.passed?'Passed':'Failed')
  return sites
}
function projectSites(pin){
  const sites=[...pin.sites.values()]
  const annotations=cr('values.annotate',sites.map(({name,role,samples,previous})=>({name,role,samples,previous})),pin.occurrence)
  pin.lines=new Map()
  for(let i=0;i<sites.length;i++){
    const site=sites[i],a=annotations[i]
    if(!a.label)continue
    if(!pin.lines.has(site.path))pin.lines.set(site.path,new Map())
    const lines=pin.lines.get(site.path)
    if(!lines.has(site.line))lines.set(site.line,[])
    lines.get(site.line).push({...a,site})
  }
  paintValues()
}

async function updateValues(){
  const pin=pinnedRun
  if(!pin)return
  const ctx=S.context,info=S.checked,gen=S.generation
  if(pin.space!==S.space||pin.key!==ctx?.key){stopValues();return}
  const request=++pin.ticket
  const current=()=>pinnedRun===pin&&pin.ticket===request&&gen===S.generation&&ctx===S.context
  const test=pin.test?S.tests.find(t=>t.full===pin.name):null
  const symbol=pin.test?null:symbolNamed(pin.name)
  pin.failed=false;pin.busy=true;pin.error='';pin.trace=null
  pin.summary=cr('values.result',false,false,false)
  pin.lines.clear()
  paintValues()
  try{
    if(!info?.ok)throw Error('Fix the compiler error to resume')
    if(!test&&!symbol)throw Error('Choose a new run or test')
    if(symbol&&symbol.params.length!==pin.args.length)throw Error('Configure the new inputs')
    const started=performance.now()
    const args={symbol:pin.name,args:pin.args}
    let trace=await ask(symbol?.data?{...args,method:'dataTrace'}:{...args,method:'trace',debug:true})
    if(!current())return
    // Test reports contain a common name for both language runtimes.
    if(test&&trace.error?.message?.startsWith('Unknown definition')){
      trace=await ask({...args,method:'dataTrace'})
      if(!current())return
    }
    if(trace.error||trace.ok===false)throw Error(trace.error?.message||'This invocation could not be traced.')
    if(trace.revision&&trace.revision!==info.revision)throw Error('Source changed. Replay this run.')
    pin.sites=collectSites(pin,trace,test)
    pin.visits=Math.max(1,...Array.from(pin.sites.values(),s=>s.samples.length))
    pin.occurrence=Math.min(pin.occurrence,pin.visits-1)
    pin.revision=ctx.revision
    pin.failed=test&&!test.passed
    pin.summary=cr('values.result',true,!!test,!!test?.passed)
    if(!test)pin.summary='→ '+compactSample(printSample(trace.steps?trace.value:trace.result))
    if(trace.truncated||trace.omitted)pin.summary+=' · Partial trace'
    pin.busy=false
    pin.elapsed=performance.now()-started
    pin.trace=trace
    pin.value=trace.steps?trace.value:trace.result
    projectSites(pin)
    if(S.layout.right==='trace')renderRight(true)
    measure('live',performance.now()-started)
    performance.clearMarks('impulse.values')
    performance.mark('impulse.values')
  }catch(e){
    if(!current())return
    pin.busy=false
    pin.lines.clear()
    pin.summary=pin.error=errorText(e)
    pin.trace=null
    if(S.layout.right==='trace')renderRight()
    paintValues()
  }
}
function paintSamples(line,annotations){
  const strip=span('liveSamples')
  for(const a of annotations){
    const kind=a.site.role
    const text=compactSample(a.label)
    const node=span('liveSample '+kind+(a.changed?' changed':''),text)
    if(a.changed&&a.prior.length<=14&&text.length<=25)node.append(span('priorValue','  was '+a.prior))
    strip.append(node)
  }
  line.append(strip)
}
function inspectValues(){
  const pin=pinnedRun
  if(!pin||pin.busy)return
  const body=box('modalBody stack',code(pin.label),span(pin.error||pin.failed?'danger':'success',pin.summary))
  const list=box('visitList')
  for(const [path,lines] of pin.lines){
    list.append(label(path))
    for(const [line,items] of [...lines].sort((a,b)=>a[0]-b[0])){
      const source=S.space.docs.get(path)
      const b=button('',()=>{closeDialog();return navigate({path,line,start:source.range(line)})},'visitRow')
      b.append(small('L'+line),box('visitStack',...items.map(a=>box('visitItem',code(a.label),
          a.changed&&small('was '+a.prior),a.site.samples.length>1&&small('visit '+(a.index+1)+' of '+a.site.samples.length)))))
      list.append(b)
    }
  }
  body.append(list)
  const prev=ib('Previous visit','left',()=>move(-1)),next=ib('Next visit','right',()=>move(1))
  function move(dir){
    pin.occurrence=cr('values.next',pin.visits,pin.occurrence,dir)
    projectSites(pin)
    inspectValues()
  }
  modal('Inspect live values',body,box('modalFoot',
    !pin.error&&pin.visits>1?[prev,small((pin.occurrence+1)+' / '+pin.visits),next]:null,grow(),
    button('Choose run or test',showValues,'soft','pulse')),'liveDialog')
}
async function showValues(){
  if(!await checked())return
  const ctx=S.context
  const search=field('Filter runs and tests','','Search runs and tests')
  const list=box('visitList')
  const choices=[]
  const seen=new Set()
  const addRun=(entry,args,caption)=>{
    const key=JSON.stringify([entry.name,args])
    if(seen.has(key))return
    seen.add(key)
    const item={name:entry.name,args}
    choices.push({...item,label:runLabel(item),caption})
  }
  const current=symbolNamed(S.selected)
  if(current)addRun(current,S.runArgs[current.name]||current.params.map(defaultValue),'Run target')
  for(const log of [...S.logs].reverse().slice(0,20)){
    if(!log.name||!log.args||log.context!==ctx.key)continue
    const d=symbolNamed(log.name)
    if(d&&d.params.length===log.args.length)addRun(d,log.args,'Recent run')
  }
  for(const test of S.tests)choices.push({name:test.full,label:test.name,args:[],caption:fileName(test.path)+' · '+test.line,test:true,passed:test.passed})
  const pick=entry=>{
    if(S.context!==ctx){closeDialog();return showValues()}
    return chooseLiveRun(entry)
  }
  const render=()=>{
    list.replaceChildren()
    list.scrollTop=0
    const query=search.value.trim().toLowerCase()
    const matches=choices.filter(c=>(c.name+' '+c.label+' '+c.caption).toLowerCase().includes(query))
    if(!matches.length){list.append(small('No matching run or test.'));return}
    rowsIn(list,matches,c=>{
      const b=button('',()=>pick(c),'visitChoice',c.test?c.passed?'check':'error':'play')
      b.append(span('clip',c.label),grow(),small(c.caption))
      b.title=c.name
      return b
    },'Runs and tests')
  }
  search.oninput=render
  search.onkeydown=e=>{
    if(e.key==='Enter'||e.key==='ArrowDown'){
      e.preventDefault()
      const item=list.querySelector('button')
      if(e.key==='Enter')item?.click()
      else item?.focus()
    }
  }
  const config=button('Configure run',()=>{closeDialog();return dispatch('configure')},'soft','knobs')
  modal('Live values',box('modalBody stack',span('','Choose a run or test to replay beside your code after each edit.'),search,list),
    box('modalFoot',pinnedRun&&button('Hide live values',()=>{closeDialog();stopValues()},'secondary'),grow(),config),'liveDialog')
  render()
  search.focus()
}
