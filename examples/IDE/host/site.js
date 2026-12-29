// The editor owns the frame. No project HTML, CSS, script, or file URL is
// passed to src/srcdoc. Only freshly constructed, allowlisted nodes cross
// from an inert <template> into a scriptless iframe with a second CSP.
function createSitePreview(host){
  const space=S.space
  const choice=el('select','siteChoice')
  choice.setAttribute('aria-label','Preview page')
  const width=el('select','siteWidth')
  width.setAttribute('aria-label','Preview width')
  for(const [w,name] of [[0,'Fit'],[390,'390 px'],[768,'768 px'],[1280,'1280 px']]){
    width.add(new Option(name,w))
  }
  const inspect=ib('Inspect element in source','target',()=>pick(!picking))
  const expand=ib('Expand website preview','expand',()=>fullscreen(!root.classList.contains('siteLarge')))
  const files=box('siteSources')
  const snapshots=new Set()
  const live=button('Live',()=>selectData(false),'siteMode')
  const snapshot=button('Snapshot',()=>selectData(true),'siteMode')
  live.title='Use the checked result of main()'
  snapshot.title='Use this page’s .preview.json file'
  const modes=box('siteModes',live,snapshot)
  modes.setAttribute('role','group')
  modes.setAttribute('aria-label','Website data source')
  const edit=button('',()=>visit(binding?.entry),'siteEdit','code')
  const modelName=span('')
  edit.append(modelName)
  const modelRow=box('siteModel',modes,edit)
  const warning=box('siteProblem')
  warning.setAttribute('role','status')
  modelRow.hidden=warning.hidden=true
  const size=span('siteMeasure')
  const note=button('',()=>toggleNotes(details.hidden),'siteNote')
  const details=box('siteNotes')
  function toggleNotes(open){
    details.hidden=!open
    note.setAttribute('aria-expanded',String(open))
  }
  toggleNotes(false)
  const empty=box('siteEmpty')
  const picker=box('sitePicker')
  picker.tabIndex=-1
  picker.setAttribute('aria-label','Select an element to open its source')
  const stage=box('siteStage',empty,picker)
  const root=box('siteSurface',box('siteTools',choice,width,inspect,expand),files,modelRow,warning,stage,
    details,box('siteFooter',note,grow(),size))
  host.replaceChildren(root)
  let version=0,disposed=false,selected='',active='',last=null,frame=null,picking=false
  let pointed=null,shown=null,locations=new WeakMap(),links=new WeakMap()
  let binding=null,job=null
  const good=new Map()
  function visit(place){
    if(!place||disposed||space!==S.space||!space.docs.has(place.path))return
    if(root.classList.contains('siteLarge'))fullscreen(false)
    return navigate(place)
  }
  function selectData(useSnapshot){
    if(!binding||binding.page!==selected)return
    if(useSnapshot)snapshots.add(selected)
    else snapshots.delete(selected)
    return sync()
  }
  function present(model){
    binding=model
    root.dataset.model=model?.state||'static'
    modelRow.hidden=!model
    warning.hidden=!model?.issue
    warning.replaceChildren()
    if(!model)return
    live.setAttribute('aria-pressed',String(!model.snapshot))
    snapshot.setAttribute('aria-pressed',String(model.snapshot))
    snapshot.disabled=!space.docs.has(model.sample)
    edit.disabled=!model.path
    modelName.textContent=fileName(model.path||model.spec)
    edit.title=model.path?'Edit '+model.path:'Check the model path in '+model.page
    edit.setAttribute('aria-label',edit.title)
    edit.setAttribute('aria-current',String(model.path===active))
    if(!model.issue)return
    const title=model.state==='held'?'Last good result':model.state==='fallback'?'Using snapshot':'Model unavailable'
    const issue=model.issue
    const message=issue.message.slice(0,300)
    warning.append(span('',el('strong','',title+' · '),message))
    if(issue.path&&space.docs.has(issue.path)){
      const jump=button('Show',()=>visit(issue),'siteJump')
      jump.title='Open '+issue.path
      warning.append(jump)
    }
  }
  const place=()=>{
    if(!frame||!stage.clientWidth||!stage.clientHeight)return
    const target=Number(width.value)||stage.clientWidth
    const scale=Math.min(1,stage.clientWidth/target)
    const height=Math.floor(stage.clientHeight/scale)
    frame.style.width=target+'px'
    frame.style.height=height+'px'
    frame.style.left=Math.max(0,(stage.clientWidth-target*scale)/2)+'px'
    frame.style.transform='scale('+scale+')'
    size.textContent=target+' × '+height+(scale<.995?' · '+Math.round(scale*100)+'%':'')
  }
  const resize=new ResizeObserver(place)
  resize.observe(stage)
  width.onchange=place
  choice.onchange=()=>show(choice.value)
  function show(path){
    if(disposed||space!==S.space||!space.docs.has(path))return
    selected=path
    choice.value=path
    return sync()
  }
  function fullscreen(on){
    root.classList.toggle('siteLarge',on)
    expand.setAttribute('aria-label',expand.title=on?'Restore website preview':'Expand website preview')
    expand.replaceChildren(icon(on?'collapse':'expand'))
  }
  function escape(event){
    if(event.key!=='Escape')return
    if(picking)pick(false)
    else if(!details.hidden)toggleNotes(false)
    else if(root.classList.contains('siteLarge'))fullscreen(false)
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  document.addEventListener('keydown',escape,true)
  const instruction='Pick an element to open its HTML · Esc to cancel'
  const hint=span('siteHint',instruction)
  files.after(hint)
  const point=target=>{
    if(target===pointed)return
    pointed?.removeAttribute('data-impulse-hover')
    pointed=null
    hint.textContent=instruction
    if(target&&locations.has(target)){
      pointed=target
      target.setAttribute('data-impulse-hover','')
      const loc=locations.get(target)
      hint.textContent='Open <'+loc.tag+'> · line '+loc.line+' · Esc to cancel'
    }
  }
  function pick(value){
    picking=value
    point(null)
    inspect.setAttribute('aria-pressed',String(picking))
    frame?.contentDocument?.documentElement.toggleAttribute('data-impulse-pick',picking)
    note.hidden=picking
    files.hidden=picking
    picker.hidden=!picking
    root.classList.toggle('sitePicking',picking)
    if(picking){
      toggleNotes(false)
      picker.focus({preventScroll:true})
    }
  }
  pick(false)
  const prevent=e=>e.preventDefault()

  // WebKit suppresses event listeners in scriptless documents, even ones
  // installed by the parent. Pick through a trusted overlay in the editor.
  function hit(event){
    if(!frame||!picking)return null
    const rect=frame.getBoundingClientRect()
    const x=(event.clientX-rect.left)*frame.clientWidth/rect.width
    const y=(event.clientY-rect.top)*frame.clientHeight/rect.height
    if(!(x>=0&&x<frame.clientWidth&&y>=0&&y<frame.clientHeight))return null
    let node=frame.contentDocument?.elementFromPoint(x,y)
    while(node&&!locations.has(node))node=node.parentElement
    return node
  }
  picker.onpointermove=event=>point(hit(event))
  picker.onpointerleave=()=>point(null)
  picker.addEventListener('wheel',event=>{
    if(!frame||!picking||event.ctrlKey)return
    event.preventDefault()
    const unit=event.deltaMode===1?16:event.deltaMode===2?frame.clientHeight:1
    frame.contentWindow.scrollBy(event.deltaX*unit,event.deltaY*unit)
    point(hit(event))
  },{passive:false})
  picker.onclick=event=>{
    event.preventDefault()
    const site=locations.get(hit(event))
    if(!site||disposed||space!==S.space)return
    pick(false)
    if(!fresh(last))return void sync()
    if(root.classList.contains('siteLarge'))fullscreen(false)
    navigate(site).catch(fault)
  }

  function openFrame(){
    frame=el('iframe','siteFrame')
    frame.title='Website preview'
    // Same origin lets the editor write the inert DOM and inspect clicks.
    // Never grant script, popup, form, navigation or download privileges.
    frame.setAttribute('sandbox','allow-same-origin')
    frame.setAttribute('referrerpolicy','no-referrer')
    frame.setAttribute('allow',"camera 'none'; microphone 'none'; geolocation 'none'; fullscreen 'none'")
    stage.append(frame)
    const doc=frame.contentDocument
    if(!doc?.head||!doc.body)throw Error('This browser could not open a sandboxed preview.')
    const policy=doc.createElement('meta')
    policy.httpEquiv='Content-Security-Policy'
    policy.content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; media-src 'none'; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; worker-src 'none'"
    doc.head.append(policy)
    for(const type of ['submit','dragstart','dragover','drop','auxclick','contextmenu'])doc.addEventListener(type,prevent,true)
    doc.addEventListener('keydown',event=>{
      escape(event)
      if(event.key==='Enter'&&event.target.closest?.('form'))event.preventDefault()
      if(event.key==='Enter'&&links.has(event.target)){
        event.preventDefault()
        follow(event.target)
      }
    },true)
    doc.addEventListener('click',event=>{
      if(disposed||space!==S.space||picking)return
      const anchor=event.target.closest?.('a')
      if(anchor){event.preventDefault();follow(anchor)}
    },true)
    return doc
  }
  function follow(anchor){
    const target=links.get(anchor)
    if(!target||disposed||space!==S.space)return
    if(target.startsWith('#')){
      const doc=frame.contentDocument,node=doc.getElementById(target.slice(1))
      if(node)frame.contentWindow.scrollTo(0,node.getBoundingClientRect().top+frame.contentWindow.scrollY)
    }else show(target)
  }
  function message(title,explanation){
    point(null)
    pick(false)
    frame?.remove()
    frame=null
    shown=null
    inspect.disabled=true
    size.textContent=''
    empty.hidden=false
    empty.replaceChildren(icon('globe'),el('strong','',title),span('',explanation))
  }
  function notices(issues){
    const count=binding?.tests||0
    const status=binding?.state==='live'?'main() · '+count+' '+(count===1?'test':'tests'):
      binding?.state==='held'?'Last good result':binding?.state==='error'?'Model unavailable':
      binding?'JSON snapshot':'Static preview'
    note.textContent=issues.size?issues.size+' preview '+(issues.size===1?'note':'notes'):status
    note.classList.toggle('siteWarn',!!issues.size)
    note.title='Show what is included in this preview'
    details.replaceChildren(...[...issues].slice(0,8).map(text=>el('p','',text)),el('p','',binding?
      'Live runs an exported main() after its checks and tests pass. Snapshot reads the page’s .preview.json file. Each source keeps its own edits.':
      'Set template fields in an adjacent .preview.json file, or start the HTML with <!-- cradle-preview: ../Model.cradle --> for live data.'),
      el('p','',
      'Only project HTML, CSS and simple SVGs are shown. Scripts, remote resources, forms and server requests are off.'))
  }
  function sources(paths,body){
    files.replaceChildren()
    const short=path=>path.endsWith('.preview.json')?'Data':path.split('.').at(-1).toUpperCase()
    const labels=[...paths].map(short)
    for(const path of paths){
      const kind=short(path)
      const label=labels.indexOf(kind)===labels.lastIndexOf(kind)?kind:path.split('/').at(-1)
      const item=button(label,()=>{
        if(path===binding?.sample&&!binding.snapshot)selectData(true)
        return visit({path,start:0})
      },'siteSource')
      item.title=path
      item.setAttribute('aria-label','Edit '+path)
      item.setAttribute('aria-current',String(path===activePath()))
      files.append(item)
    }
    // The menu works even where a scriptless child cannot dispatch clicks
    // to the parent, and makes local navigation available by keyboard.
    if(!body)return
    const targets=new Map()
    for(const anchor of body.querySelectorAll('a[data-impulse-link]')){
      const path=links.get(anchor)
      if(path&&!targets.has(path))targets.set(path,anchor)
    }
    if(!targets.size)return
    const menu=el('select','siteLinks')
    menu.setAttribute('aria-label','Open local link')
    menu.add(new Option('Links',''))
    for(const [path,anchor] of targets){
      const title=(anchor.textContent||'').trim().replace(/\s+/g,' ').slice(0,80)
      menu.add(new Option(title?title+' · '+path:path,path))
    }
    menu.onchange=()=>{
      const anchor=targets.get(menu.value)
      menu.value=''
      if(anchor)follow(anchor)
    }
    files.append(menu)
  }
  // Restrict every read to known workspace entries. Leading /assets/ in a
  // Cradle view names its app's assets folder, never the machine's root.
  function resolveAsset(owner,spec,extension,page){
    const raw=(spec||'').trim()
    if(!raw||raw.length>512||/^(?:\/\/|#)|[\\:\x00-\x1f]/.test(raw))return ''
    const pieces=raw.split(/[?#]/,1)[0].split('/')
    const root=page.match(/^(.*\/)?views\//)?.[1]||''
    const stack=(raw.startsWith('/')?root:dirname(owner)).split('/').filter(Boolean)
    for(const piece of pieces){
      if(!piece||piece==='.')continue
      if(piece==='..'){if(!stack.length)return '';stack.pop();continue}
      let part
      try{part=decodeURIComponent(piece)}catch{return ''}
      if(part.startsWith('.')||/[\\/:?#\x00-\x1f]/.test(part))return ''
      stack.push(part)
    }
    const path=stack.join('/')
    return path.toLowerCase().endsWith(extension)&&space.docs.has(path)?path:''
  }

  // Add a source marker before expansion, so all copies of an element in
  // a loop point back to the same opening tag in the original EditBuffer.
  function markTags(source,path,spans,issues){
    let output='',pos=0,line=1,lineStart=0
    const tags=/<(\/?)([a-z][\w:-]*)(?=[\s/>])|<!--/ig
    for(let m;(m=tags.exec(source));){
      const start=m.index
      output+=source.slice(pos,start)
      if(m[0]==='<!--'){
        const end=source.indexOf('-->',tags.lastIndex)
        if(end<0)return output
        pos=tags.lastIndex=end+3
        continue
      }
      let end=tags.lastIndex,quote=''
      while(end<source.length){
        const c=source[end++]
        if(quote){if(c===quote)quote=''}
        else if(c==='>' )break
        else if(c==='"'||c==="'")quote=c
      }
      const tag=m[2].toLowerCase()
      const alias=['html','head','body'].includes(tag)?'impulse-'+tag:tag
      if(!m[1]&&tag==='script'){
        issues.add('Scripts are omitted from the website preview.')
        const close=/<\/script\s*>/ig
        close.lastIndex=end
        if(!close.exec(source))return output
        pos=tags.lastIndex=close.lastIndex
        continue
      }
      if(m[1])output+='</'+alias+'>'
      else {
        if(spans.length>6000)throw Error('Preview a smaller page with fewer than 6,000 tags.')
        output+='<'+alias+' data-impulse="'+spans.length+'"'+source.slice(tags.lastIndex,end)
        for(;lineStart<start;lineStart++)if(source[lineStart]==='\n')line++
        spans.push({path,start,end,tag,line})
      }
      if(!m[1]&&['style','title','textarea'].includes(tag)){
        const close=new RegExp('<\\/'+tag+'\\s*>','ig')
        close.lastIndex=end
        end=close.exec(source)?close.lastIndex:source.length
        output+=source.slice(spans.at(-1).end,end)
      }
      pos=tags.lastIndex=end
    }
    return output+source.slice(pos)
  }

  // A bounded, data-only subset of the web framework's HTML templates.
  // It has no functions, includes, dynamic property access or evaluation.
  function interpolate(source,data,issues,liveData){
    const root=[],stack=[{kind:'root',items:root}]
    const open=/\{([\{%#])/g
    let pos=0,work=0
    for(let m;(m=open.exec(source));){
      const parent=stack.at(-1)
      const stop=m[1]==='{'?'}}':m[1]+'}'
      const end=source.indexOf(stop,open.lastIndex)
      if(end<0)throw Error('Finish the template expression with '+stop+'.')
      const text=source.slice(open.lastIndex,end).trim()
      if(++work>5000||stack.length>24)throw Error('Simplify the nested template to preview this page.')
      parent.items.push(source.slice(pos,m.index))
      pos=open.lastIndex=end+2
      if(m[1]==='#')continue
      if(m[1]==='{'){parent.items.push({kind:'field',text});continue}
      const loop=/^for\s+(\w+)\s+in\s+([\w.]+)$/.exec(text)
      if(loop||/^if\s+/.test(text)){
        const block=loop?{kind:'for',item:loop[1],text:loop[2]}:{kind:'if',text:text.slice(2).trim()}
        block.body=[];block.other=[]
        parent.items.push(block)
        stack.push({kind:block.kind,items:block.body,block})
      }else if(text==='else'&&parent.block&&parent.items!==parent.block.other){
        parent.items=parent.block.other
      }else if(parent.block&&text==='end'+parent.kind)stack.pop()
      else throw Error('Use if, else or for blocks in the website preview. Check {% '+text.slice(0,48)+' %}.')
    }
    stack.at(-1).items.push(source.slice(pos))
    if(stack.length!==1)throw Error('Close the template block with {% end'+stack.at(-1).kind+' %}.')
    const primitive=value=>['string','number','boolean'].includes(typeof value)?String(value):''
    const scope=[data]
    const valueOf=expr=>{
      const [path,...filters]=expr.split('|').map(s=>s.trim())
      if(!/^[\w]+(?:\.[\w]+)*$/.test(path))throw Error('Use a data field such as {{ title }} in the website preview.')
      const [key,...parts]=path.split('.')
      let value
      for(let i=scope.length-1;i>=0;i--){
        if(Object.hasOwn(scope[i],key)){value=scope[i][key];break}
      }
      for(const part of parts)value=value!=null&&Object.hasOwn(value,part)?value[part]:undefined
      if(value===undefined)issues.add('Missing field “'+path.slice(0,48)+'”. '+(liveData?
        'Return it from main() or adjust the HTML template.':'Add it to the page’s .preview.json file.'))
      for(const filter of filters){
        const s=primitive(value)
        if(filter==='length')value=Array.isArray(value)?value.length:s.length
        else if(filter==='capitalize')value=s.slice(0,1).toUpperCase()+s.slice(1).toLowerCase()
        else if(filter==='upper')value=s.toUpperCase()
        else if(filter==='lower')value=s.toLowerCase()
        else if(filter==='trim')value=s.trim()
        else throw Error('The website preview supports length, trim, capitalize, upper and lower filters.')
      }
      return value
    }
    let output=''
    function emit(items){
      for(const item of items){
        if(++work>35000||output.length>900000)throw Error('Use a shorter list of sample values for this page.')
        if(typeof item==='string')output+=item
        else if(item.kind==='field'){
          const text=primitive(valueOf(item.text))
          output+=text.replace(/[&<>"'\x60=\s]/g,ch=>'&#'+ch.charCodeAt(0)+';')
        }else if(item.kind==='if'){
          const inverse=/^not\s+/.test(item.text)
          const value=valueOf(item.text.replace(/^not\s+/,''))
          emit((Array.isArray(value)?!!value.length:!!value)!==inverse?item.body:item.other)
        }else{
          const list=valueOf(item.text)
          if(!Array.isArray(list)||!list.length){emit(item.other);continue}
          if(list.length>300)throw Error('Use at most 300 items in a sample loop.')
          for(let i=0;i<list.length;i++){
            if(++work>35000)throw Error('Reduce the number of loop iterations in the sample.')
            scope.push({[item.item]:list[i],loop:{index:i+1,index0:i,first:!i,last:i===list.length-1}})
            emit(item.body)
            scope.pop()
          }
        }
      }
    }
    emit(root)
    return output
  }

  const set=words=>new Set(words.split(/\s+/))
  const tags=set('a abbr address article aside b bdi bdo blockquote br button canvas caption cite code col colgroup data dd del details dfn dialog div dl dt em fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr i img input ins kbd label legend li main mark meter nav ol optgroup option output p picture pre progress q rp rt ruby s samp section select small span strong sub summary sup table tbody td textarea tfoot th thead time tr u ul var wbr')
  const attributes=set('id class title lang dir hidden role alt width height colspan rowspan span scope datetime open checked selected disabled readonly placeholder size rows cols maxlength minlength step min max low high optimum start reversed multiple required value for label wrap')
  const types=set('text search checkbox radio button number range date time email hidden')
  const vectorTags=set('svg g path rect circle ellipse polyline polygon line title desc text tspan defs linearGradient radialGradient stop clipPath symbol')
  const vectorAttrs=set('id class x y x1 y1 x2 y2 cx cy r rx ry dx dy width height viewBox preserveAspectRatio d points transform opacity fill fill-rule fill-opacity stroke stroke-width stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit vector-effect offset stop-color stop-opacity gradientUnits gradientTransform spreadMethod font-size font-weight text-anchor dominant-baseline role')
  const ns='http://www.w3.org/2000/svg'
  const inert=document.implementation.createHTMLDocument('')
  function parse(text){
    const template=inert.createElement('template')
    template.innerHTML=text
    return template.content
  }
  const unsafeCSS=/[\\\x00]|(?:url|image|image-set|cross-fade|paint|element|expression|attr|src|local)\s*\(|@import|(?:https?|file|javascript|data|blob):/i
  function fresh(record){
    return !!record&&record.page===selected&&record.count===space.docs.size&&
      record.snapshot===snapshots.has(selected)&&
      record.read.every(([path,doc,rev])=>space.docs.get(path)===doc&&doc.rev===rev)
  }

  // A page opts in explicitly. Use the same WebAssembly compiler as the
  // editor in a disposable worker so previewing one page cannot replace a
  // running debugger, change a REPL, or invoke a server or a script.
  function cancelModel(){
    job?.engine.dispose()
    job=null
  }
  async function checkedModel(task,ctx,path){
    const {engine}=task
    const timer=setTimeout(()=>engine.dispose('Checking the website model took over 4 seconds.'),4000)
    const guard=()=>{
      if(job!==task||disposed||space!==S.space)throw Error('Website model replaced.')
    }
    try{
      await engine.ready
      guard()
      const info=await engine.call({method:'compile',files:ctx.files})
      guard()
      if(!info.ok)return {issue:diagnostic(info.error,ctx)}
      if(!info.report?.ok){
        const failure=testsOf(info.report,ctx).find(test=>!test.passed)
        return {issue:{...failure,message:failure?'Test failed · '+failure.name:'The website tests failed.'}}
      }
      const prefix=ctx.byPath[path]
      const name=prefix?prefix+'.main':'main'
      const entry=info.dataDefinitions?.find(item=>item.name===name)
      if(!entry||entry.kind!=='pub'||entry.effects?.length||entry.inputs?.length||
          !info.records?.some(record=>record.name===entry.type)){
        return {issue:{path,start:0,message:'Export a pure main() with no arguments that returns a record.'}}
      }
      const location={path,...charRange(ctx.sources[path],entry.nameSpan)}
      const response=await engine.call({method:'invoke',name,args:[]})
      guard()
      if(!response.ok){
        const error=response.error||response.diagnostic
        if(error?.span)return {issue:diagnostic(error,ctx)}
        return {issue:{...location,message:error?.message||'Could not evaluate main().'}}
      }
      const fields=response.value
      if(!fields||Array.isArray(fields)||typeof fields!=='object'||enc.encode(JSON.stringify(fields)).length>96*1024){
        return {issue:{...location,message:'Return a record smaller than 96 KB from main().'}}
      }
      return {fields,entry:location,tests:info.report.passed}
    }catch(error){
      return {issue:{path,start:0,message:errorText(error)}}
    }finally{
      clearTimeout(timer)
      engine.dispose()
    }
  }
  async function modelFields(record,guard){
    const model=record.model
    const {path,page}=model
    const key=JSON.stringify([page,path])
    if(!path){
      model.issue={path:page,start:0,message:'Point cradle-preview to a .cradle file in this workspace.'}
      return
    }
    let issuePath=path
    try{
      // Track the manifest too, even when a broken module path prevents
      // the compiler from assembling the connected project.
      const watched=new Set([path])
      for(let dir=dirname(path);;dir=dirname(dir.slice(0,-1))){
        if(space.docs.has(dir+'cradle.json'))watched.add(dir+'cradle.json')
        if(!dir)break
      }
      let ctx
      try{ctx=await readContext(path,space)}
      catch(error){
        const manifests=[...watched].filter(p=>fileName(p)==='cradle.json')
        issuePath=manifests.find(p=>errorText(error).includes(p))||manifests[0]||path
        throw error
      }
      finally{
        guard()
        if(ctx)for(const p of Object.keys(ctx.sources))watched.add(p)
        for(const p of watched){
          const doc=space.docs.get(p)
          if(doc)record.read.push([p,doc,doc.rev])
        }
      }
      let size=0
      if(!ctx||Object.values(ctx.files).some(text=>(size+=enc.encode(text).length)>1024*1024)){
        throw Error('Choose a website model with less than 1 MB of Cradle source.')
      }
      const revision=JSON.stringify([path,ctx.revision])
      if(job?.revision!==revision||job.inputs.some(([p,doc])=>space.docs.get(p)!==doc)){
        cancelModel()
        const inputs=[...watched].map(p=>[p,space.docs.get(p)])
        job={revision,inputs,engine:new Compiler(wasmEngine)}
        job.result=checkedModel(job,ctx,path)
      }
      const result=await job.result
      guard()
      if(result.issue)model.issue=result.issue
      else {
        model.entry=result.entry
        model.tests=result.tests
        model.state='live'
        return result.fields
      }
    }catch(error){
      guard()
      model.issue={path:issuePath,start:0,message:errorText(error)}
    }
    const saved=good.get(key)
    if(saved){
      model.state='held'
      model.entry=saved.entry
      return saved.fields
    }
  }

  async function render(record,ticket,issues,paths){
    const page=record.page
    const cache=new Map(),images=new Map(),styles=[],spans=[]
    const refs=new WeakMap(),targets=new WeakMap()
    let bytes=0,nodes=0,cssRules=0,budget=0,styleBytes=0
    function guard(){
      if(disposed||ticket!==version||space!==S.space)throw Error('Preview replaced.')
    }
    async function read(path,limit){
      guard()
      if(cache.has(path))return cache.get(path)
      if(cache.size>=40)throw Error('Preview up to 40 local assets at once.')
      const doc=await loadDoc(path,space)
      guard()
      if(doc.source.length>limit)throw Error(path+' is too large for this preview. Use fewer than '+Math.floor(limit/1024)+' KB of text.')
      if((bytes+=doc.source.length)>1450000)throw Error('Use a smaller set of page assets to preview them here.')
      record.read.push([path,doc,doc.rev])
      cache.set(path,doc.source)
      return doc.source
    }
    function count(depth){
      if(++nodes>8500||depth>80)throw Error('This preview has too many elements. Reduce the page or sample size.')
    }
    function source(node,target){
      const marker=node.getAttribute('data-impulse')
      if(marker!=null&&spans[Number(marker)])refs.set(target,spans[Number(marker)])
    }
    // SVG is rebuilt just like HTML. No animation, embedded HTML, external
    // references or event handlers. A symbol use is expanded at most once.
    function vector(node,depth=0,symbols=null,asset=false){
      count(depth)
      const tag=node.localName
      if(tag==='use'&&symbols){
        const key=node.getAttribute('href')||node.getAttribute('xlink:href')||''
        const symbol=symbols.get(key)
        if(!symbol)return null
        const copy=vector(symbol,depth+1,null,asset)
        const group=inert.createElementNS(ns,'g')
        source(node,group)
        group.append(...copy.childNodes)
        return group
      }
      if(!vectorTags.has(tag)||node.namespaceURI!==ns)return null
      const out=inert.createElementNS(ns,tag)
      if(!asset)source(node,out)
      for(const attr of node.attributes){
        if(!vectorAttrs.has(attr.name)&&!/^aria-[a-z-]+$/.test(attr.name))continue
        if(unsafeCSS.test(attr.value)||/\/\*|<|>/.test(attr.value)){
          if(!asset||!['fill','stroke'].includes(attr.name)||!/^url\(#[\w-]+\)$/.test(attr.value))continue
        }
        out.setAttribute(attr.name,attr.value)
      }
      for(const child of node.childNodes){
        if(child.nodeType===3)out.append(child.data)
        else if(child.nodeType===1){
          const part=vector(child,depth+1,symbols,asset)
          if(part)out.append(part)
        }
      }
      return out
    }
    function symbolTable(fragment){
      return new Map([...fragment.querySelectorAll('symbol[id]')].filter(n=>n.namespaceURI===ns).map(n=>['#'+n.id,n]))
    }
    async function svg(owner,spec){
      const path=resolveAsset(owner,spec,'.svg',page)
      if(!path){issues.add('Images must be local SVGs in this workspace.');return ''}
      paths.add(path)
      if(!images.has(path)){
        const fragment=parse(await read(path,128*1024))
        const root=fragment.querySelector('svg')
        const safe=root&&vector(root,0,symbolTable(fragment),true)
        if(!safe){issues.add('Invalid SVG in '+path);return ''}
        const xml=new XMLSerializer().serializeToString(safe)
        const bytes=new TextEncoder().encode(xml)
        let binary=''
        for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192))
        images.set(path,'data:image/svg+xml;base64,'+btoa(binary))
      }
      const uri=images.get(path)
      if((budget+=uri.length)>5000000)throw Error('Reduce the number or size of repeated SVGs in this preview.')
      return uri
    }

    // Parse styles in an unattached sheet, walk declarations, then rebuild
    // supported rules. The only generated URL is a filtered, local SVG.
    const blockedStyle=()=>issues.add('External CSS, fonts and unsupported CSS features were skipped.')
    async function declarations(style,owner){
      const urls=/url\(\s*(?:"([^"]*)"|'([^']*)'|([^"'()\s]*))\s*\)/ig
      for(const prop of Array.from(style)){
        const value=style.getPropertyValue(prop)
        const bare=value.replace(urls,'')
        if(unsafeCSS.test(bare)||/\/\*|@|[{}]/.test(bare)||/^(?:behavior|-moz-binding|-webkit-user-modify|-webkit-app-region)$/i.test(prop)){
          style.removeProperty(prop)
          blockedStyle()
          continue
        }
        if(bare===value)continue
        let result='',offset=0,valid=true
        for(const match of value.matchAll(urls)){
          const uri=await svg(owner,match[1]??match[2]??match[3])
          if(!uri){valid=false;break}
          result+=value.slice(offset,match.index)+'url("'+uri+'")'
          offset=match.index+match[0].length
        }
        if(valid)style.setProperty(prop,result+value.slice(offset),style.getPropertyPriority(prop))
        else style.removeProperty(prop)
      }
      return style.cssText
    }
    async function stylesheet(css,owner){
      if((styleBytes+=css.length)>750000)throw Error('Reduce the number or size of stylesheets in this preview.')
      const stripped=css.replace(/\/\*[\s\S]*?\*\//g,'').replace(/@import\b[^;{}]*(?:;|$)/ig,()=>{blockedStyle();return ''})
      if(/@import|\\|\x00/i.test(stripped)){blockedStyle();return ''}
      const sheet=new CSSStyleSheet()
      sheet.replaceSync(stripped)
      async function rules(list,depth){
        let output=''
        for(const rule of list){
          if(++cssRules>3500||depth>12)throw Error('Simplify the stylesheet to preview this page.')
          let head
          switch(rule.type){
            case 1:head=rule.selectorText;break
            case 4:head='@media '+rule.conditionText;break
            case 7:if(/^[\w-]+$/.test(rule.name))head='@keyframes '+rule.name;break
            case 8:head=rule.keyText;break
            case 12:head='@supports '+rule.conditionText;break
          }
          if(!head||unsafeCSS.test(head)||/[{};]/.test(head)){blockedStyle();continue}
          const body=rule.style?await declarations(rule.style,owner):await rules(rule.cssRules,depth+1)
          output+=head+'{'+body+'}\n'
        }
        return output
      }
      return rules(sheet.cssRules,0)
    }
    const html=await read(page,384*1024)
    let fields={title:space.name,profile:'local',services:[],identity:false,signed_in:false,csrf:'',faults:false}
    const sample=page.replace(/\.html$/i,'.preview.json')
    const hasSample=space.docs.has(sample)
    if(hasSample)paths.add(sample)
    const spec=html.match(/^\s*(?:<!doctype\s+html>\s*)?<!--\s*cradle-preview\s*:\s*([^\r\n<>]{1,512}?)\s*-->/i)?.[1]
    if(!hasSample||!spec){
      snapshots.delete(page)
      record.snapshot=false
    }
    if(spec){
      const path=resolveAsset(page,spec,'.cradle',page)
      record.model={page,spec,path,sample,snapshot:record.snapshot,state:record.snapshot?'snapshot':'error',entry:{path,start:0}}
    }
    const annotated=markTags(html,page,spans,issues)
    const model=record.model
    let values
    if(model&&!model.snapshot)values=await modelFields(record,guard)
    else if(job&&!job.engine.stopped)cancelModel()
    guard()
    if(values){
      fields=values
      if(model.state==='live')record.fields=values
    }else if(hasSample){
      const text=await read(sample,96*1024)
      let parsed
      try{parsed=JSON.parse(text)}catch{
        throw Error('Fix the JSON syntax in '+sample+' to restore the sample data.')
      }
      if(parsed===null||typeof parsed!=='object'||Array.isArray(parsed))throw Error('Use a JSON object of template fields in '+sample+'.')
      fields={...fields,...parsed}
      if(model?.issue)model.state='fallback'
    }else if(model?.issue)throw Error('Fix the model or add '+sample+' to preview this page.')
    else if(/\{[{%]/.test(annotated))issues.add('Using sample defaults. Add '+sample+' to set template values.')
    const input=parse(interpolate(annotated,fields,issues,!!values))
    const symbols=symbolTable(input)
    const htmlNode=inert.createElement('html'),body=inert.createElement('body')
    const attr=(node,key)=>node.getAttribute(key)||''
    async function decorate(node,out){
      source(node,out)
      for(const {name,value} of node.attributes){
        if(attributes.has(name)||/^aria-[a-z-]+$/.test(name)||/^data-(?!impulse)[a-z0-9-]+$/.test(name))out.setAttribute(name,value)
        if(/^on/.test(name))issues.add('Event handlers are omitted from this preview.')
      }
      if(node.hasAttribute('style')){
        const style=inert.createElement('span').style
        const text=attr(node,'style')
        if(/[\\\x00]|\/\*/.test(text))blockedStyle()
        else {style.cssText=text;out.style.cssText=await declarations(style,page)}
      }
    }
    async function children(node,parent,depth=0){
      for(const child of node.childNodes){
        count(depth)
        if(child.nodeType===3){parent.append(child.data);continue}
        if(child.nodeType!==1)continue
        const tag=child.localName
        if(tag==='impulse-html'||tag==='impulse-body'||tag==='impulse-head'){
          if(tag!=='impulse-head')await decorate(child,tag==='impulse-html'?htmlNode:body)
          await children(child,parent,depth+1)
          continue
        }
        if(tag==='title'||tag==='meta')continue
        if(tag==='style'){
          styles.push(await stylesheet(child.textContent,page))
          continue
        }
        if(tag==='link'){
          if(attr(child,'rel').toLowerCase()!=='stylesheet')continue
          const path=resolveAsset(page,attr(child,'href'),'.css',page)
          if(!path){issues.add('A stylesheet was missing or outside the workspace.');continue}
          paths.add(path)
          styles.push(await stylesheet(await read(path,256*1024),path))
          continue
        }
        if(tag==='svg'){
          const picture=vector(child,depth,symbols)
          if(picture)parent.append(picture)
          continue
        }
        if(!tags.has(tag)||child.namespaceURI!=='http://www.w3.org/1999/xhtml'){
          issues.add('Some embedded or unsupported elements were omitted.')
          continue
        }
        const out=inert.createElement(tag)
        await decorate(child,out)
        if(tag==='img'){
          const uri=await svg(page,attr(child,'src'))
          if(uri)out.src=uri
        }
        if(tag==='a'){
          const href=attr(child,'href')
          const target=href.startsWith('#')?href:resolveAsset(page,href,'.html',page)
          if(target){
            targets.set(out,target)
            out.setAttribute('role','link')
            out.tabIndex=0
            out.setAttribute('data-impulse-link','')
          }else if(href)issues.add('Links open only HTML files and sections in this preview.')
        }
        if(tag==='button')out.type='button'
        if(tag==='input'){
          const type=attr(child,'type').toLowerCase()
          out.type=types.has(type)?type:'text'
          if(type&&!types.has(type))out.disabled=true
        }
        if(tag==='form'||tag==='input'||tag==='textarea')out.setAttribute('autocomplete','off')
        parent.append(out)
        await children(child,out,depth+1)
      }
    }
    await children(input,body)
    guard()
    if(!fresh(record))return sync()
    // Build everything off screen, then swap once. Leave scroll position
    // and expanded details alone while editing a linked stylesheet.
    const doc=frame?.contentDocument||openFrame()
    const same=shown===page
    const y=same?frame.contentWindow.scrollY:0
    if(same&&record.read[0][1]===last?.read[0][1]&&record.read[0][2]===last?.read[0][2]){
      const previous=doc.querySelectorAll('details')
      body.querySelectorAll('details').forEach((d,i)=>{if(previous[i])d.open=previous[i].open})
    }
    const style=doc.createElement('style')
    style.textContent='a[data-impulse-link]{cursor:pointer}body{overflow-wrap:break-word}\n'+styles.join('\n')+
      '\n[data-impulse-pick] *{cursor:crosshair!important}[data-impulse-hover]{outline:2px solid #0088ff!important;outline-offset:-2px!important;box-shadow:inset 0 0 0 9000px #0088ff1c!important}'
    point(null)
    const target=doc.documentElement
    for(const name of target.getAttributeNames())target.removeAttribute(name)
    for(const attr of htmlNode.attributes)target.setAttribute(attr.name,attr.value)
    target.toggleAttribute('data-impulse-pick',picking)
    doc.head.querySelector('style')?.remove()
    doc.head.append(style)
    doc.body.replaceWith(doc.adoptNode(body))
    empty.hidden=true
    inspect.disabled=false
    locations=refs
    links=targets
    shown=page;last=record
    if(record.fields){
      const key=JSON.stringify([page,model.path])
      good.delete(key)
      good.set(key,{fields:record.fields,entry:model.entry})
      if(good.size>8)good.delete(good.keys().next().value)
    }
    present(model)
    sources(paths,doc.body)
    notices(issues)
    place()
    frame.contentWindow.scrollTo({top:y,behavior:'instant'})
  }

  async function sync(){
    if(disposed||space!==S.space)return
    const ticket=++version
    root.removeAttribute('aria-busy')
    const path=activePath()
    const pages=[...space.docs.keys()].filter(p=>/\.html$/i.test(p)).sort()
    if(path!==active&&pages.includes(path))selected=path
    // Open the corresponding fixture when selected from the file tree too.
    // Switching back to Live while this editor stays focused is intentional.
    if(path!==active&&/\.preview\.json$/i.test(path)){
      const page=pages.find(p=>p.replace(/\.html$/i,'.preview.json')===path)
      if(page){selected=page;snapshots.add(page)}
    }
    active=path
    if(!pages.includes(selected))selected=pages.find(p=>/(^|\/)index\.html$/i.test(p))||pages[0]||''
    if(choice.options.length!==pages.length||pages.some((p,i)=>choice.options[i].value!==p)){
      choice.replaceChildren(...pages.map(p=>new Option(p,p)))
    }
    choice.value=selected
    choice.disabled=!selected
    if(!selected){
      last=null
      cancelModel()
      present(null)
      sources([]);notices(new Set())
      message('Open a website','Add an HTML file to this workspace or open the Website example.')
      return
    }
    if(fresh(last)&&frame?.contentDocument?.body){
      for(const button of files.children)button.setAttribute('aria-current',String(button.title===active))
      edit.setAttribute('aria-current',String(binding?.path===active))
      place()
      return
    }
    const issues=new Set(),paths=new Set([selected])
    const record={page:selected,count:space.docs.size,read:[],snapshot:snapshots.has(selected)}
    root.setAttribute('aria-busy','true')
    try{
      await render(record,ticket,issues,paths)
    }catch(error){
      if(disposed||ticket!==version||space!==S.space)return
      last=null
      present(record.model)
      sources(paths);notices(issues)
      message('Preview paused',error.message||'Check this page and its linked files.')
    }finally{if(ticket===version)root.removeAttribute('aria-busy')}
  }
  function destroy(){
    disposed=true;version++
    cancelModel()
    good.clear();snapshots.clear()
    resize.disconnect()
    document.removeEventListener('keydown',escape,true)
    frame?.remove()
    root.remove()
    last=shown=pointed=frame=null
  }
  return {sync,destroy}
}
