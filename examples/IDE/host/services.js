// Spring source exploration and the local SQLite console share a transient
// workspace. Never index an HTTP response, a query result or a live database.
const services = (() => {
  // This function also runs in an isolated worker. Keep it self-contained.
  // Tokens carry UTF-16 offsets, the same coordinates the editor navigates to.
  function parseFile(path,source) {
    const output={beans:[],routes:[],properties:[],references:[],tables:[],entities:[],partial:false}
    const module=path.match(/^(.*?)\/?src\/(?:main|test)\//)?.[1]||''
    const profile=path.match(/(?:^|\/)application(?:-([^.\/]+))?\.(?:ya?ml|properties)$/i)?.[1]||''
    const kotlin=/\.kt$/i.test(path)
    const loc=token=>({path,start:token.start,end:token.end,module})
    if(/\.(?:properties|ya?ml)$/i.test(path)) {
      const yaml=/\.ya?ml$/i.test(path)
      const parents=[], documents=[[]]
      const safe=/^(?:server\.port|server\.servlet\.context-path|spring\.webflux\.base-path|spring\.mvc\.servlet\.path|spring\.application\.name|spring\.profiles\.active|spring\.config\.activate\.on-profile|management\.server\.port)$/
      let offset=0
      for(const line of source.split('\n')) {
        const start=offset
        offset+=line.length+1
        if(line.length>8192){output.partial=true;continue}
        if(yaml && /^---\s*(?:#.*)?$/.test(line)) { parents.length=0;documents.push([]);continue }
        if(!line.trim() || /^\s*[#!]/.test(line))continue
        const match=yaml ? /^(\s*)["']?([\w.-]+)["']?\s*:\s*(.*?)\s*$/.exec(line)
          : /^(\s*)([\w.-]+)(?:\s*[=:]\s*|\s+)(.*?)\s*$/.exec(line)
        if(!match)continue
        const [,indent,name,raw]=match
        if(yaml) {
          while(parents.length&&parents.at(-1).depth>=indent.length)parents.pop()
          if(!raw||raw.startsWith('#')) {parents.push({name,depth:indent.length});continue}
        }
        const key=[...parents.map(item=>item.name),name].join('.')
        const value=raw.replace(/\s+#.*$/,'').replace(/^["']|["']$/g,'')
        // Only known non-secret routing literals are eligible for the UI.
        const literal=safe.test(key)&&/^[\w.,/ -]{1,160}$/.test(value)?value:''
        const position=start+line.indexOf(name)
        documents.at(-1).push({key,literal,path,profile,module,start:position,end:position+name.length})
        if(documents.at(-1).length>=2500){output.partial=true;break}
      }
      for(const document of documents) {
        const on=document.find(item=>item.key==='spring.config.activate.on-profile')?.literal||profile
        for(const property of document)output.properties.push({...property,profile:on})
      }
      return output
    }
    if(/\.sql$/i.test(path)) {
      // Identify migration declarations without evaluating SQL or retaining data.
      const re=/--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'?|"(?:""|[^"])*"?|\x60[^\x60]*\x60|\[[^\]]*\]|[\w$]+|[(),.;]/g
      const tokens=[]
      for(const match of source.matchAll(re)) {
        const raw=match[0]
        if(raw.startsWith('--')||raw.startsWith('/*')||raw.startsWith("'"))continue
        const quoted=/^["\x60\[]/.test(raw)
        const text=quoted?raw.slice(1,-1).replace(/""/g,'"'):raw
        tokens.push({text,key:quoted?'':text.toUpperCase(),start:match.index,end:match.index+raw.length})
        if(tokens.length>100000){output.partial=true;break}
      }
      const key=i=>tokens[i]?.key
      for(let i=0;i<tokens.length;i++) {
        if(key(i)!=='CREATE')continue
        let j=i+1
        if(['TEMP','TEMPORARY'].includes(key(j)))j++
        if(!['TABLE','VIEW'].includes(key(j)))continue
        const type=key(j++).toLowerCase()
        if(key(j)==='IF'&&key(j+1)==='NOT'&&key(j+2)==='EXISTS')j+=3
        if(key(j+1)==='.')j+=2
        const table=tokens[j++]
        if(!table?.text)continue
        const columns=[]
        if(key(j)==='(') {
          let depth=1, start=++j
          for(;j<tokens.length&&depth;j++) {
            if(key(j)==='(')depth++
            if(key(j)===')')depth--
            if(depth===0||depth===1&&key(j)===',') {
              const first=tokens[start]
              if(j>start&&!['CONSTRAINT','PRIMARY','UNIQUE','CHECK','FOREIGN'].includes(first.key)) {
                const attributes=tokens.slice(start+1,j).map(t=>t.key)
                const fk=attributes.indexOf('REFERENCES')
                columns.push({name:first.text,type:attributes[0]||'',primary:attributes.includes('PRIMARY'),
                  target:fk>=0?tokens[start+fk+2]?.text||'':'',...loc(first)})
              }
              start=j+1
            }
          }
        }
        output.tables.push({name:table.text,type,columns,...loc(table)})
        i=j-1
      }
      return output
    }

    if(!/@|(?:Crud|Jpa|ReactiveCrud|PagingAndSorting)Repository/.test(source))return output
    const tokens=[], pairs=new Map(), stack=[]
    const re=/\/\/[^\n\r]*|\/\*[\s\S]*?(?:\*\/|$)|"""[\s\S]*?(?:"""|$)|"(?:\\[\s\S]|[^"\\\r\n])*"?|'(?:\\[\s\S]|[^'\\\r\n])*'?|\x60[^\x60\n]+\x60|[a-zA-Z_$][\w$]*|\d+|[^\s]/g
    for(const match of source.matchAll(re)) {
      let raw=match[0]
      if(raw.startsWith('//')||raw.startsWith('/*'))continue
      let value
      if(raw.startsWith('"')) {
        if(raw.startsWith('"""'))value=raw.slice(3,-3)
        else { try{value=JSON.parse(raw)}catch{value=raw.slice(1,-1).replace(/\\\$/g,'$')} }
        raw='""'
      } else if(raw.startsWith("'"))raw="''"
      else if(raw.startsWith('\x60'))raw=raw.slice(1,-1)
      const index=tokens.length
      tokens.push({text:raw,value,start:match.index,end:match.index+match[0].length})
      if(['(','[','{'].includes(raw))stack.push(index)
      if([')',']','}'].includes(raw)&&stack.length) {
        const begin=stack.pop()
        pairs.set(begin,index)
      }
      if(index>100000){output.partial=true;break}
    }
    const t=i=>tokens[i]?.text||''
    const isWord=s=>/^[A-Za-z_$][\w$]*$/.test(s)
    const next=i=>pairs.has(i)?pairs.get(i)+1:i+1
    const lines=(i,j)=>source.slice(tokens[i]?.end,tokens[j]?.start).includes('\n')
    const split=(left,right,types=false)=>{
      const pieces=[]
      let start=left, angle=0
      for(let i=left;i<right;i=next(i)) {
        if(types&&t(i)==='<')angle++
        if(types&&t(i)==='>'&&angle>0)angle--
        if(!angle&&t(i)===',') { if(i>start)pieces.push([start,i]);start=i+1 }
      }
      if(right>start)pieces.push([start,right])
      return pieces
    }
    const annotation=i=>{
      const start=i++
      if(t(i+1)===':')i+=2
      while(t(i+1)==='.')i+=2
      const name=t(i++),args=new Map()
      if(t(i)==='('&&pairs.has(i)) {
        for(const [begin,end] of split(i+1,pairs.get(i))) {
          const named=t(begin+1)==='=',key=named?t(begin):'value'
          const items=tokens.slice(begin+(named?2:0),end)
          args.set(key,[...(args.get(key)||[]),...items])
        }
        i=next(i)
      }
      return {name,args,next:i,token:tokens[start]}
    }
    const arg=(ann,...keys)=>keys.map(key=>ann?.args.get(key)).find(Boolean)||[]
    const literals=(ann,...keys)=>arg(ann,...keys).flatMap(item=>item.value===undefined?[]:[item.value])
    const value=(ann,...keys)=>literals(ann,...keys)[0]||''
    const find=(anns,name)=>anns.find(item=>item.name===name)
    const mapped=anns=>anns.find(item=>/^(Get|Post|Put|Delete|Patch|Request)Mapping$/.test(item.name))
    const routes=ann=>{
      const args=arg(ann,'path','value')
      if(!args.length)return ['']
      const list=literals(ann,'path','value')
      if(args.some(item=>!['""','[',']','{','}',',','arrayOf','(',')'].includes(item.text)))return ['{dynamic}']
      return list.length?list:['']
    }
    const verbs=ann=>arg(ann,'method').map(item=>item.text).filter(text=>/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE)$/.test(text))
    const preposition=word=>['public','private','protected','static','final','abstract','open','suspend','lateinit','internal','override','in','out','val','var','fun','synchronized','transient','volatile'].includes(word)
    const typeAt=(start,end)=>{
      for(let i=start;i<end;i++) {
        const name=t(i)
        if(!isWord(name)||preposition(name)||t(i+1)==='.')continue
        if(['Optional','Provider','ObjectProvider','Lazy','List','Set','Collection'].includes(name)&&t(i+1)==='<')continue
        return name
      }
      return ''
    }
    function reference(ann,bean) {
      const item=arg(ann,'value')[0],raw=item?.value||''
      for(const match of raw.matchAll(/\$\{([\w.-]+)(?::[^}]*)?\}/g)) {
        const key=match[1],locate=source.indexOf(key,item.start)
        output.references.push({key,bean:bean?.name||'',path,module,start:locate>=0?locate:item.start,end:locate>=0?locate+key.length:item.end})
      }
    }
    function parameter(start,end,bean,extra=[]) {
      const anns=[...extra]
      while(start<end) {
        if(t(start)==='@'){const ann=annotation(start);anns.push(ann);start=ann.next;continue}
        if(preposition(t(start))){start++;continue}
        break
      }
      const config=find(anns,'Value')
      if(config)reference(config,bean)
      let split=end
      for(let i=start;i<end;i=next(i))if(t(i)==='='){split=i;break}
      let nameAt=split-1,type=''
      if(kotlin&&t(start+1)===':') { nameAt=start; type=typeAt(start+2,split) }
      else {
        while(nameAt>start&&!isWord(t(nameAt)))nameAt--
        type=typeAt(start,nameAt)
      }
      const name=t(nameAt)
      if(!isWord(name)||!type)return null
      const binding=anns.find(item=>['PathVariable','RequestParam','RequestBody','RequestHeader','CookieValue','RequestPart','ModelAttribute'].includes(item.name))
      const required=!arg(binding,'required').some(item=>item.text==='false')&&!arg(binding,'defaultValue').length&&
        split===end&&!tokens.slice(start,end).some(item=>item.text==='?'||item.text==='Optional')
      const multiple=tokens.slice(start,split).some(item=>['List','Set','Collection'].includes(item.text))
      return {name,type,multiple,wire:value(binding,'name','value')||name,kind:config?'Value':binding?.name||'',
        qualifier:value(find(anns,'Qualifier'),'value'),required,...loc(tokens[nameAt])}
    }
    function params(open,bean) {
      if(!pairs.has(open))return []
      return split(open+1,pairs.get(open),true).map(([a,b])=>parameter(a,b,bean)).filter(Boolean)
    }
    function addBean(token,role,ann,anns,types) {
      const inferred=token.text.match(/^[A-Z]{2}/)?token.text:token.text[0].toLowerCase()+token.text.slice(1)
      const name=(role==='ConfigurationProperties'?'':value(ann,'value','name'))||inferred
      const bean={name,role,types:[...new Set(types.filter(Boolean))],type:types[0]||token.text,
        primary:!!find(anns,'Primary'),profile:literals(find(anns,'Profile'),'value').join(', '),
        prefix:value(find(anns,'ConfigurationProperties'),'prefix','value'),inputs:[],...loc(token)}
      output.beans.push(bean)
      return bean
    }
    function addRoutes(anns,parent,method,parameters) {
      const mapping=mapped(anns)
      if(!mapping||!parent?.controller)return
      const bases=routes(parent.base),leaves=routes(mapping)
      const methods=verbs(mapping),classMethods=verbs(parent.base)
      const declared=methods.length?methods:classMethods
      const constraints=['headers','params','consumes','produces'].filter(key=>arg(mapping,key).length||arg(parent.base,key).length)
      let count=0
      for(const base of bases)for(const leaf of leaves) {
        if(++count>64||output.routes.length>=1000){output.partial=true;return}
        output.routes.push({mapping:{annotation:mapping.name,verbs:declared,base,leaf},
          owner:parent.type,handler:method.text,bean:parent.bean?.name||'',parameters,constraints,...loc(method)})
      }
    }
    // Skip method bodies as a single balanced range. Annotations and strings
    // inside a method must never manufacture another handler or provider.
    function scope(start,end,parent,depth=0) {
      if(depth>20){output.partial=true;return}
      let anns=[],declaration=start
      const constructors=[]
      for(let i=start;i<end;) {
        const word=t(i)
        if(word==='@') {
          const ann=annotation(i)
          if(ann.name==='Value')reference(ann,parent?.bean)
          anns.push(ann);i=ann.next;declaration=i;continue
        }
        if(['class','interface','object','record'].includes(word)&&isWord(t(i+1))&&t(i-1)!=='.') {
          const name=tokens[i+1],types=[name.text]
          let j=i+2, primary=-1, inherit=false, angle=0, constructor=false
          while(j<end&&t(j)!=='{'&&t(j)!==';') {
            if(t(j)==='@'&&(!kotlin||lines(j-1,j)))break
            if(kotlin&&['class','interface','fun','object','val','var'].includes(t(j))&&lines(j-1,j))break
            if(t(j)==='('&&!inherit&&pairs.has(j)&&primary<0)primary=j
            if(t(j)==='constructor')constructor=true
            if(t(j)==='<')angle++
            if(t(j)==='>'&&angle>0)angle--
            if(!angle&&['implements','extends',':'].includes(t(j)))inherit=true
            if(!angle&&inherit&&isWord(t(j))&&!['implements','extends','where','by'].includes(t(j))&&t(j+1)!=='.')types.push(t(j))
            j=next(j)
          }
          const role=anns.find(item=>['SpringBootApplication','RestController','Controller','Service','Repository','Configuration','Component','ControllerAdvice','RestControllerAdvice','ConfigurationProperties'].includes(item.name))
          const repo=word==='interface'&&types.some(name=>/^(?:Jpa|Crud|ReactiveCrud|PagingAndSorting|CoroutineCrud|Mongo|ReactiveMongo)Repository$/.test(name))
          const bean=role||repo?addBean(name,role?.name||'Spring Data',role,anns,types):null
          if(bean&&primary>=0&&(kotlin||word==='record'||constructor)&&!bean.prefix)bean.inputs=params(primary,bean).filter(item=>!item.kind)
          if(find(anns,'Entity')) {
            const table=value(find(anns,'Table'),'name')||name.text.replace(/([a-z])([A-Z])/g,'$1_$2').toLowerCase()
            output.entities.push({name:name.text,table,...loc(name)})
          }
          const controller=!!find(anns,'RestController')||!!find(anns,'Controller')
          const node={type:name.text,bean,controller,base:mapped(anns)}
          if(t(j)==='{') {
            scope(j+1,pairs.get(j)??end,node,depth+1)
            j=pairs.has(j)?next(j):end
          }
          i=j;declaration=i;anns=[];continue
        }
        if(parent&&word==='('&&pairs.has(i)&&isWord(t(i-1))) {
          const method=tokens[i-1],after=next(i)
          if(anns.length||method.text===parent.type) {
            const parameters=params(i,parent.bean)
            const factory=find(anns,'Bean')
            if(factory) {
              const type=kotlin?typeAt(after+1,Math.min(after+8,end)):typeAt(declaration,i-1)
              const bean=addBean(method,'Bean',factory,anns,[type||method.text])
              bean.inputs=parameters.filter(item=>!item.kind)
            }
            if(parent.bean&&method.text===parent.type)constructors.push({inputs:parameters.filter(item=>!item.kind),explicit:!!find(anns,'Autowired')})
            else if(parent.bean&&find(anns,'Autowired'))parent.bean.inputs.push(...parameters.filter(item=>!item.kind))
            addRoutes(anns,parent,method,parameters)
          }
          i=after;declaration=i;anns=[];continue
        }
        if(parent?.bean&&find(anns,'Autowired')&&(!preposition(word)||['val','var'].includes(word))) {
          let j=i
          while(j<end&&![';','(','=','{','@'].includes(t(j))&&!(kotlin&&j>i&&lines(j-1,j)))j++
          if(t(j)!=='(') {
            const input=parameter(i,j,null,anns)
            if(input&&!input.kind)parent.bean.inputs.push(input)
            i=j;declaration=i;anns=[];continue
          }
        }
        if(word==='{') { i=next(i);anns=[];declaration=i;continue }
        if(word===';'||word==='=') { anns=[];declaration=i+1 }
        i=next(i)
      }
      if(parent?.bean&&constructors.length) {
        const chosen=constructors.find(item=>item.explicit)||(constructors.length===1?constructors[0]:null)
        if(chosen)parent.bean.inputs.push(...chosen.inputs)
      }
    }
    scope(0,tokens.length,null)
    return output
  }

  const cache=new WeakMap()
  const supported=path=>/\.(?:java|kt|sql)$/i.test(path)||/(?:^|\/)application(?:-[^/.]+)?\.(?:ya?ml|properties)$/i.test(path)
  const priority=path=>/application[^/]*\.(?:ya?ml|properties)$|\.sql$/i.test(path)?0:
    /(?:Application|Controller|Config|Resource|Service|Repository|Endpoint|Main)\.(?:java|kt)$/i.test(path)?1:2
  const nextTurn=()=>new Promise(resolve=>setTimeout(resolve,0))
  const byName=(a,b)=>a.name.localeCompare(b.name)
  const compare=(a,b)=>a<b?-1:a>b?1:0
  const add=(map,key,value)=>{
    if(!map.has(key))map.set(key,[])
    map.get(key).push(value)
  }
  function workerForFiles() {
    // Use a single dedicated worker while the panel is open. Never send
    // editor data through a network request or interpolate it into code.
    let worker,waiter,cancelled=false
    try {
      const body='const parse='+parseFile.toString()+';\nonmessage=({data})=>postMessage(data.map(([path,text])=>{try{return parse(path,text)}catch{return null}}))'
      const url=URL.createObjectURL(new Blob([body],{type:'text/javascript'}))
      try { worker=new Worker(url,{name:'Impulse Spring index'}) }
      finally { URL.revokeObjectURL(url) }
      worker.onmessage=event=>{waiter?.(event.data);waiter=null}
      worker.onerror=event=>{event.preventDefault();stop(false)}
    } catch { /* Browsers without workers yield between batches. */ }
    function stop(cancel=true) {
      cancelled=cancel
      worker?.terminate()
      worker=null
      waiter?.(null)
      waiter=null
    }
    async function read(items) {
      if(!items.length)return []
      if(worker) {
        const data=await new Promise(resolve=>{waiter=resolve;worker.postMessage(items)})
        if(data)return data
      }
      if(cancelled)return []
      await nextTurn()
      if(cancelled)return []
      return items.map(([path,text])=>{try{return parseFile(path,text)}catch{return null}})
    }
    return {read,stop}
  }

  function createIndex() {
    return {routes:[],beans:[],references:[],properties:[],entities:[],tables:[],
      byType:new Map(),byBean:new Map(),byPath:new Map(),byKey:new Map(),byInput:new Map(),byReference:new Map(),
      files:0,omitted:0,partial:false,profiles:new Set(),active:'',ready:false}
  }

  function indexFile(index,result) {
    if(!result){index.omitted++;return}
    if(result.partial)index.partial=true
    for(const bean of result.beans) {
      const entry={...bean,id:index.beans.length}
      index.beans.push(entry)
      add(index.byBean,bean.name,entry)
      for(const type of bean.types)add(index.byType,type,entry)
      for(const input of bean.inputs)add(index.byInput,input.type,{input,entry})
    }
    for(const reference of result.references) {
      index.references.push(reference)
      add(index.byReference,reference.key,reference)
    }
    for(const property of result.properties) {
      index.properties.push(property)
      add(index.byKey,property.key,property)
      if(property.profile)index.profiles.add(property.profile)
      else if(property.key==='spring.profiles.active'&&property.literal)index.active=property.literal
    }
    index.tables.push(...result.tables)
    index.entities.push(...result.entities)
    if(result.routes.length) {
      const entries=cr('services.endpoints',result.routes.map(item=>item.mapping))
      result.routes.forEach((route,i)=>{
        for(const verb of entries[i].verbs) {
          const endpoint=entries[i].path
          const entry={...route,verb,endpoint}
          index.routes.push(entry)
          add(index.byPath,route.module+'\0'+endpoint,entry)
        }
      })
    }
  }

  async function scan(ctx) {
    const {space,index}=ctx
    const paths=[[],[],[]]
    for(const path of space.docs.keys())if(supported(path))paths[priority(path)].push(path)
    const files=paths.flat()
    ctx.scanner=workerForFiles()
    try {
      let budget=48*1024*1024,last=performance.now()
      const maximum=1024*1024
      for(let offset=0;offset<files.length&&ctx.alive();offset+=64) {
        const batch=files.slice(offset,offset+64).filter(path=>{
          const size=space.docs.get(path)?.size||0
          if(size>maximum||size>budget){index.omitted++;return false}
          return true
        })
        const documents=await loadDocs(batch,space)
        if(!ctx.alive())return
        const pending=[]
        for(const {status,value:doc} of documents) {
          if(status!=='fulfilled'){index.omitted++;continue}
          const size=Math.max(doc.size||0,doc.source.length)
          if(size>maximum||size>budget){index.omitted++;continue}
          budget-=size
          index.files++
          const saved=cache.get(doc)
          if(saved&&saved.version===doc.version&&saved.rev===doc.rev&&saved.path===doc.path)indexFile(index,saved.result)
          else pending.push({doc,version:doc.version,rev:doc.rev,path:doc.path,source:doc.source})
        }
        const data=await ctx.scanner.read(pending.map(({path,source})=>[path,source]))
        if(!ctx.alive())return
        pending.forEach(({doc,version,rev,path},i)=>{
          const result=data[i]
          if(doc.version!==version||doc.rev!==rev||doc.path!==path){index.omitted++;return}
          if(result)cache.set(doc,{version,rev,path,result})
          indexFile(index,result)
        })
        ctx.status.textContent='Reading sources · '+Math.min(offset+64,files.length)+' / '+files.length
        if(performance.now()-last>20){await nextTurn();last=performance.now()}
      }
    } finally {ctx.scanner.stop()}
    if(!ctx.alive())return
    index.partial=index.partial||!!space.truncated
    index.routes.sort((a,b)=>compare(a.endpoint,b.endpoint)||compare(a.verb,b.verb))
    index.beans.sort(byName)
    index.properties.sort((a,b)=>compare(a.key,b.key)||compare(a.profile,b.profile))
    index.tables.sort(byName)
    index.ready=true
    ctx.profile=index.profiles.has(index.active)?index.active:''
  }

  function provider(index,source) {
    return (index.byBean.get(source.bean)||[]).find(bean=>bean.path===source.path)
  }
  function applicable(bean,profile) {
    if(!bean.profile)return true
    return bean.profile.split(', ').some(value=>!/^!?[\w.-]+$/.test(value)||
      (value.startsWith('!')?value.slice(1)!==(profile||'default'):value===(profile||'default')))
  }
  function binding(index,input,profile) {
    const providers=(index.byType.get(input.type)||[]).filter(item=>applicable(item,profile))
    if(providers.length>256||input.multiple)return {items:providers.filter(item=>!input.qualifier||item.name===input.qualifier),evidence:'Several candidates'}
    const available=providers.map(({id,name,types,primary})=>({id,name,types,primary}))
    const {type,qualifier,name}=input
    const selected=cr('services.bindings',available,[{type,qualifier,name}])[0]
    const ids=new Set(selected.candidates)
    return {items:providers.filter(item=>ids.has(item.id)),evidence:selected.evidence}
  }
  function propertyFor(ctx,key,module) {
    const entries=(ctx.index.byKey.get(key)||[]).filter(item=>item.module===module||!item.module)
    return entries.findLast(item=>item.module===module&&item.profile===ctx.profile)||
      entries.findLast(item=>item.module===module&&!item.profile)||
      entries.findLast(item=>item.profile===ctx.profile)||entries.findLast(item=>!item.profile)
  }
  function settings(ctx,module) {
    const get=key=>propertyFor(ctx,key,module)?.literal||''
    const port=get('server.port')
    let base=get('server.servlet.context-path')||get('spring.webflux.base-path')
    const servlet=get('spring.mvc.servlet.path')
    if(servlet)base=cr('services.pathJoin',base,servlet)
    return {name:get('spring.application.name'),port:/^\d+$/.test(port)?port:'8080',base}
  }

  async function reveal(ctx,item) {
    if(!ctx.alive()||!item?.path)return
    closeDialog()
    await navigate(item)
  }
  function sourceButton(ctx,item,label='Open source',cls='soft',symbol='code') {
    const node=button(label,()=>reveal(ctx,item),cls,symbol)
    node.title=item.path
    return node
  }
  function group(label,...children) {
    return box('svc-group',box('svc-label',label),...children)
  }
  function note(text,kind='') {
    return box('svc-note '+kind,icon(kind==='warn'||kind==='bad'?'warning':'info'),span('',text))
  }
  function datum(label,value) {
    const node=box('svc-stat',small(label),span('clip',value))
    node.title=value
    return node
  }
  function badge(text,tone='') {
    return span('svc-badge '+tone,text)
  }
  function iconFor(role) {
    return role.includes('Controller')?'globe':role==='Repository'||role==='Spring Data'?'database':
      role.includes('Configuration')?'knobs':role==='SpringBootApplication'?'pulse':'box'
  }
  function visit(ctx,tab,item) {
    if(!ctx.alive())return
    if(ctx.entry&&ctx.tab!=='database'&&(item!==ctx.entry||tab!==ctx.tab)) {
      ctx.back.push([ctx.tab,ctx.entry])
      if(ctx.back.length>80)ctx.back.shift()
    }
    if(ctx.tab!==tab&&item)ctx.filters[tab]=''
    ctx.tab=tab
    ctx.entry=item
    render(ctx)
  }
  function goBack(ctx) {
    const previous=ctx.back.pop()
    if(!previous)return
    ;[ctx.tab,ctx.entry]=previous
    render(ctx)
  }
  function beanLink(ctx,bean,hint='') {
    const node=button('',()=>visit(ctx,'beans',bean),'svc-link',iconFor(bean.role))
    node.append(span('clip',bean.name),hint&&small(hint),icon('right'))
    node.title=bean.type+' · '+bean.path
    return node
  }
  function propertyLink(ctx,entry) {
    const node=button('',()=>visit(ctx,'properties',entry),'svc-link','knobs')
    node.append(span('clip',entry.key),small(entry.profile||'Default'),icon('right'))
    return node
  }
  function routeLink(ctx,route) {
    const node=button('',()=>visit(ctx,'routes',route),'svc-link')
    node.append(badge(route.verb,route.verb),span('clip',route.endpoint),icon('right'))
    return node
  }

  function bootButtons(ctx,item) {
    const source=ctx.index.beans.find(bean=>bean.role==='SpringBootApplication'&&bean.module===item.module)||item
    const task=cr('services.bootTask',item.module)
    const gradle=['build.gradle','build.gradle.kts'].some(file=>ctx.space.docs.has(file)||ctx.space.docs.has(item.module+'/'+file))
    if(!gradle)return null
    const launch=async action=>{
      await reveal(ctx,source)
      if(S.space!==ctx.space||!isJvm(activePath()))return
      await jvm.runGradle(action,task)
    }
    const run=button('Run',()=>launch('run'),'soft','play')
    const debug=button('Debug',()=>launch('debug'),'soft','bug')
    run.title='Run Gradle '+task
    debug.title='Debug Gradle '+task
    return box('svc-actions',run,debug)
  }

  // A dedicated worker is the entirety of a browser / Windows SQL session.
  // It has no host bridge, file handles or route to the workspace or network.
  function sqliteWorker(init) {
    self.sqlite3ApiConfig={disable:{vfs:{opfs:true,'opfs-vfs':true,'opfs-sahpool':true,'opfs-wl':true,kvvfs:true}}}
    const encoder=new TextEncoder(),decoder=new TextDecoder(),mask='••••'
    const secrets=/password|passwd|passphrase|credential|secret|apikey|sessionid|cookie|privatekey|accesskey|authorization|token|clientkey|signingkey|bearer|refreshkey|ssn|^(?:key|pwd|auth|jwt|session)$/
    const sensitive=key=>secrets.test(String(key).toLowerCase().replace(/[^a-z0-9]/g,''))
    const unsafe=/(?:\b(?:bearer|basic)\s+\S+|:\/\/[^/:\s]+:[^/\s]+@|(?:auth(?:orization)?|api[_-]?key|password|passwd|credential|token|secret|cookie)["'\s]*[:=]|-----BEGIN [^\n]*PRIVATE KEY|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/i
    const functions=new Set(('abs avg changes char coalesce count date datetime dense_rank first_value glob '+
      'group_concat hex if iif ifnull instr julianday lag last_value lead length like likelihood '+
      'likely lower ltrim max min nth_value ntile nullif percent_rank quote rank replace round '+
      'row_number rtrim sign sqlite_version strftime string_agg substr substring sum time total '+
      'trim typeof unicode unixepoch unlikely upper json json_array json_array_length json_extract '+
      'json_object json_quote json_type json_valid json_group_array json_group_object -> ->> '+
      'ceil ceiling floor mod pow power sqrt exp ln log log10 log2 pi cos sin tan radians degrees').split(' '))
    const readOnly='Read-only console. Use a single SELECT, WITH or EXPLAIN query with supported SQLite functions.'
    const timeout='Query exceeded two seconds. Narrow the result or add an index in your application.'
    const invalid='This snapshot is damaged or not a readable SQLite database.'
    const fail=reason=>{throw new Error(reason)}
    const sample=[
      'CREATE TABLE services(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, owner TEXT NOT NULL);',
      'CREATE TABLE requests(id INTEGER PRIMARY KEY, service_id INTEGER NOT NULL REFERENCES services(id),',
      ' method TEXT NOT NULL, route TEXT NOT NULL, status INTEGER NOT NULL, duration_ms REAL NOT NULL);',
      'CREATE INDEX request_service ON requests(service_id, status);',
      "INSERT INTO services VALUES (1,'Gateway','Platform'), (2,'Catalog','Discovery'), (3,'Queue','Playback');",
      "INSERT INTO requests VALUES (1,1,'GET','/music',200,18.5), (2,2,'GET','/releases',200,41.2),",
      " (3,3,'POST','/queue',201,10.1), (4,2,'GET','/releases',503,281.8),",
      " (5,1,'GET','/music',200,19), (6,3,'POST','/queue',201,9.3);",
      'CREATE VIEW failures AS SELECT s.name, r.route, r.status, r.duration_ms',
      ' FROM requests r JOIN services s ON s.id=r.service_id WHERE r.status>=400;'
    ].join('\n')
    let db,c,w,names,id,until
    async function attach(data) {
      const module=await WebAssembly.compile(data.wasm)
      const sqlite=await init({instantiateWasm(info,callback){callback(new WebAssembly.Instance(module,info))}})
      c=sqlite.capi;w=sqlite.wasm
      db=new sqlite.oo1.DB(':memory:','c')
      if(data.bytes) {
        const bytes=new Uint8Array(data.bytes),size=bytes.length
        if(size<100||decoder.decode(bytes.subarray(0,16))!=='SQLite format 3\0')fail('Choose a SQLite 3 snapshot. Encrypted databases are unsupported.')
        if(bytes[18]===2||bytes[19]===2)fail('This snapshot uses WAL. Export a standalone, non-WAL copy to open it in the browser.')
        const ptr=c.sqlite3_malloc(size)
        if(!ptr)fail('Not enough memory for this snapshot.')
        w.heap8u().set(bytes,ptr)
        if(c.sqlite3_deserialize(db,'main',ptr,BigInt(size),BigInt(size),
            c.SQLITE_DESERIALIZE_READONLY|c.SQLITE_DESERIALIZE_FREEONCLOSE)!==c.SQLITE_OK)fail(invalid)
      } else db.exec(sample)
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA cell_size_check=ON; PRAGMA query_only=ON')
      const limits={LENGTH:2097152,SQL_LENGTH:65536,COLUMN:256,EXPR_DEPTH:80,COMPOUND_SELECT:10,VDBE_OP:40000,
        FUNCTION_ARG:32,ATTACHED:0,LIKE_PATTERN_LENGTH:1024,VARIABLE_NUMBER:0,TRIGGER_DEPTH:0,WORKER_THREADS:0}
      for(const [name,value] of Object.entries(limits))c.sqlite3_limit(db,c['SQLITE_LIMIT_'+name],value)
      until=performance.now()+2000
      c.sqlite3_progress_handler(db,1000,()=>performance.now()>until?1:0,0)
      const tables=db.selectObjects("SELECT name,type FROM sqlite_schema WHERE type IN ('table','view') "+
        "AND substr(name,1,7)<>'sqlite_' AND upper(substr(sql,1,20))<>'CREATE VIRTUAL TABLE' "+
        "ORDER BY type,name COLLATE NOCASE LIMIT 1025").filter(item=>item.name&&item.name.length<=1024)
      if(tables.length>1024)fail('The schema exceeds this explorer’s limit of 1,024 entries.')
      names=new Set(tables.map(table=>table.name));id=data.id
      return {name:data.name||'Relay lab · in memory',tables,id,version:sqlite.version.libVersion}
    }
    function inspect(table) {
      if(!names.has(table))fail('Select a table or view in this snapshot.')
      const read=kind=>{
        const rows=db.selectArrays('PRAGMA main.'+kind+"('"+table.replaceAll("'","''")+"')")
        if(rows.length>512)fail('The table exceeds this explorer’s limit of 512 entries.')
        return rows.map(row=>row.map(text=>typeof text==='string'&&text.length>1024?'':text))
      }
      const columns=read('table_xinfo').map(([,name,type,required,,primary,hidden])=>
        ({name,type,required:!!required,primary,generated:hidden>=2,sensitive:sensitive(name)}))
      const foreignKeys=read('foreign_key_list').map(([,,table,column,target])=>({table,column,target}))
      const indexes=read('index_list').map(([,name,unique,origin])=>({name,unique:!!unique,origin}))
      return {columns,foreignKeys,indexes}
    }
    function query(sql) {
      if(sql.includes('\0')||encoder.encode(sql).length>65536)fail('Enter a query under 64 KiB without null bytes.')
      const start=performance.now()
      let masked=false,clipped=false,truncated=false,size=0
      function authorize(_,op,a,b,schema) {
        if(op===c.SQLITE_SELECT||op===c.SQLITE_RECURSIVE)return c.SQLITE_OK
        if(op===c.SQLITE_READ&&(!schema||schema==='main')) {
          if(sensitive(b)){masked=true;return c.SQLITE_IGNORE}
          return c.SQLITE_OK
        }
        if(op===c.SQLITE_FUNCTION&&functions.has(String(b).toLowerCase()))return c.SQLITE_OK
        return c.SQLITE_DENY
      }
      function failure(rc) {
        if(rc===c.SQLITE_INTERRUPT)fail(timeout)
        if(rc===c.SQLITE_AUTH||rc===c.SQLITE_READONLY)fail(readOnly)
        if(rc===c.SQLITE_TOOBIG||rc===c.SQLITE_NOMEM)fail('Select fewer or smaller fields.')
        if(rc===c.SQLITE_CORRUPT||rc===c.SQLITE_NOTADB)fail(invalid)
        fail(c.sqlite3_errmsg(db))
      }
      function cell(stmt,i,hidden) {
        if(hidden){masked=true;return mask}
        switch(c.sqlite3_column_type(stmt,i)) {
          case c.SQLITE_NULL:return null
          case c.SQLITE_INTEGER:{
            const n=c.sqlite3_column_int64(stmt,i)
            return Number.isSafeInteger(Number(n))?Number(n):String(n)
          }
          case c.SQLITE_FLOAT:{
            const n=c.sqlite3_column_double(stmt,i)
            return Number.isFinite(n)?n:String(n)
          }
          case c.SQLITE_BLOB:return 'BLOB · '+c.sqlite3_column_bytes(stmt,i)+' bytes'
          default:{
            const ptr=w.exports.sqlite3_column_text(stmt,i)
            const len=c.sqlite3_column_bytes(stmt,i),take=Math.min(4096,len)
            if(!ptr&&take)fail('Not enough memory to display this value.')
            const text=decoder.decode(w.heap8u().subarray(ptr,ptr+take))
            if(unsafe.test(text)){masked=true;return mask}
            size+=take
            if(len>take){clipped=true;return text+'…'}
            return text
          }
        }
      }
      if(c.sqlite3_set_authorizer(db,authorize,0)!==c.SQLITE_OK)fail('Could not enable the read-only SQL policy.')
      try {
        return w.scopedAllocCall(()=>{
          const out=w.scopedAlloc(8),flags=c.SQLITE_PREPARE_NO_VTAB
          const status=c.sqlite3_prepare_v3(db,w.scopedAllocCString(sql),-1,flags,out,out+4)
          if(status!==c.SQLITE_OK)failure(status)
          const stmt=w.peekPtr(out),tail=w.peekPtr(out+4)
          if(!stmt)fail('Enter one SELECT query.')
          try {
            if(tail&&w.heap8u()[tail]) {
              const status=c.sqlite3_prepare_v3(db,tail,-1,flags,out,0)
              const extra=w.peekPtr(out)
              if(extra)c.sqlite3_finalize(extra)
              if(status!==c.SQLITE_OK||extra)fail('Run only one SQL statement at a time. Select a query to run it separately.')
            }
            const n=c.sqlite3_column_count(stmt)
            if(!c.sqlite3_stmt_readonly(stmt)||n===0)fail(readOnly)
            const headers=Array.from({length:n},(_,i)=>c.sqlite3_column_name(stmt,i))
            if(encoder.encode(headers.join('')).length>=16384)fail('Use shorter column names.')
            const hidden=headers.map(sensitive),columns=headers.map(name=>unsafe.test(name)?mask:name)
            const rows=[]
            for(;;) {
              const status=c.sqlite3_step(stmt)
              if(status===c.SQLITE_DONE)break
              if(status!==c.SQLITE_ROW)failure(status)
              if(rows.length>=300||size>768*1024){truncated=true;break}
              rows.push(headers.map((_,i)=>cell(stmt,i,hidden[i])))
              size+=n*12
            }
            return {columns,rows,truncated,clipped,masked,ms:performance.now()-start}
          } finally {c.sqlite3_finalize(stmt)}
        })
      } finally {c.sqlite3_set_authorizer(db,null,0)}
    }
    self.onmessage=async ({data})=>{
      try {
        until=performance.now()+2000
        if(data.action==='open')self.postMessage({value:await attach(data)})
        else {
          if(data.id!==id||!db)fail('Reopen the selected database.')
          self.postMessage({value:data.action==='inspect'?inspect(data.table):query(data.sql)})
        }
      } catch(err) {
        const reason=String(err.message||err).slice(0,240)
        self.postMessage({error:unsafe.test(reason)?'Check the query near a masked value.':reason})
      }
    }
  }


  const nativeServices=supportsHost('services')
  const uid=()=>crypto.randomUUID?.()||Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
  const nativeCall=(ctx,action,args={})=>host.request('services',{action,session:ctx.session,
    root:ctx.space.kind==='native'?ctx.space.root:'',...args})
  async function sqliteSession(ctx,file) {
    if(file&&(!/\.(?:sqlite3?|db)$/i.test(file.name)||file.size>64*1024*1024))throw Error('Choose a .db, .sqlite or .sqlite3 snapshot up to 64 MiB.')
    if(!EMBED.sqlite?.module||!EMBED.sqlite.wasm)throw Error('This build does not include the offline SQLite module.')
    const inflate=field=>new Response(new Blob([from64(EMBED.sqlite[field])]).stream().pipeThrough(new DecompressionStream('gzip')))
    const [module,wasm,bytes]=await Promise.all([inflate('module').text(),inflate('wasm').arrayBuffer(),file?.arrayBuffer()])
    if(!ctx.alive())throw Error('Services closed.')
    // Chromium rejects module workers for local file:// documents. Adapt the
    // pinned entry point for a classic worker, passing its WASM bytes directly.
    const pin='export { sqlite3_bundler_friendly_default as t };'
    if(!module.trimEnd().endsWith(pin))throw Error('Unrecognized SQLite bundle. Rebuild Impulse.')
    const source=module.slice(0,module.lastIndexOf(pin)).replaceAll('import.meta.url','self.location.href')
      +'\n;('+sqliteWorker.toString()+')(sqlite3_bundler_friendly_default)'
    const url=URL.createObjectURL(new Blob([source],{type:'text/javascript'}))
    let worker,pending,timer,alive=true
    try {worker=new Worker(url,{name:'Impulse SQLite'})}
    finally {URL.revokeObjectURL(url)}
    const finish=(value,error)=>{
      clearTimeout(timer)
      const reply=pending;pending=null
      if(error)reply?.reject(Error(error))
      else reply?.resolve(value)
    }
    const dispose=(reason='Canceled. Choose the database again to open a fresh snapshot.')=>{
      alive=false;worker.terminate()
      finish(null,reason)
    }
    worker.onerror=e=>{e.preventDefault();dispose('The SQLite worker stopped. Reopen this database.')}
    worker.onmessage=e=>finish(e.data.value,e.data.error)
    const call=(action,args={})=>new Promise((resolve,reject)=>{
      if(!alive)return reject(Error('Reopen this snapshot.'))
      if(pending)return reject(Error('Wait for the current query to finish.'))
      pending={resolve,reject}
      timer=setTimeout(()=>dispose('SQLite did not respond. Reopen this snapshot.'),action==='open'?15000:6000)
      worker.postMessage({action,...args},action==='open'?[wasm,...(bytes?[bytes]:[])]:[])
    })
    ctx.opening={dispose}
    try {
      const info=await call('open',{wasm,bytes,name:file?.name,id:uid()})
      return {call,dispose,info,get alive(){return alive}}
    } catch(e){dispose();throw e}
    finally {ctx.opening=null}
  }
  async function connect(ctx,file,sample) {
    if(nativeServices) {
      ctx.nativeOpened=true
      return nativeCall(ctx,sample?'sample':'attach')
    }
    const session=await sqliteSession(ctx,file)
    if(!ctx.alive()){session.dispose();return}
    ctx.sqlSession?.dispose()
    ctx.sqlSession=session
    return session.info
  }
  async function sqlCall(ctx,action,args) {
    if(!ctx.alive())throw Error('Services closed.')
    const payload={id:ctx.db.info.id,...args}
    return nativeServices?nativeCall(ctx,action,payload):ctx.sqlSession.call(action,payload)
  }
  function cancel(ctx) {
    if(nativeServices)nativeCall(ctx,'cancel').catch(fault)
    else (ctx.opening||ctx.sqlSession)?.dispose()
  }


  const starter=()=>({
    "settings.gradle":`rootProject.name = 'relay-lab'
`,
    "build.gradle":`plugins {
    id 'java'
    id 'org.springframework.boot' version '4.2.1'
}

repositories { mavenCentral() }
dependencies {
    implementation platform('org.springframework.boot:spring-boot-dependencies:4.2.1')
    implementation 'org.springframework.boot:spring-boot-starter-webmvc'
}
`,
    "src/main/java/lab/Main.java":`package lab;

import java.util.Map;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class Main {
    public static void main(String[] args) {
        SpringApplication app = new SpringApplication(Main.class);
        app.setDefaultProperties(Map.of("server.address", "127.0.0.1"));
        app.run(args);
    }
}
`,
    "src/main/java/lab/RelayController.java":`package lab;

import java.util.List;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/relays")
public class RelayController {
    private final RelayService service;

    public RelayController(RelayService service) {
        this.service = service;
    }

    @GetMapping
    public List<Relay> all(@RequestParam(name = "slow", defaultValue = "false") boolean slow) {
        return service.list(slow);
    }

    @GetMapping("/{id}")
    public Relay one(@PathVariable("id") long id) {
        return service.find(id);
    }

    @PostMapping("/simulate")
    public Relay simulate(@RequestBody Relay relay) {
        return service.simulate(relay);
    }
}
`,
    "src/main/java/lab/RelayService.java":`package lab;

import java.util.List;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

record Relay(long id, String name, double latency) {}

@Service
public class RelayService {
    private final double threshold;

    public RelayService(@Value("\${relay.threshold:40}") double threshold) {
        this.threshold = threshold;
    }

    public List<Relay> list(boolean slow) {
        return List.of(
            new Relay(1, "Gateway", 18.5),
            new Relay(2, "Catalog", 41.2),
            new Relay(3, "Queue", 10.1)
        ).stream().filter(row -> !slow || row.latency() > threshold).toList();
    }

    public Relay find(long id) {
        return list(false).stream().filter(row -> row.id() == id).findFirst()
            .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    public Relay simulate(Relay relay) {
        return new Relay(relay.id(), relay.name(), relay.latency() * 0.8);
    }
}
`,
    "src/main/resources/application.properties":`spring.application.name=relay-lab
server.address=127.0.0.1
server.port=8080
relay.threshold=40
`,
    "src/main/resources/application-dev.properties":`server.port=8181
relay.threshold=15
`,
    "src/main/resources/schema.sql":`-- Design example for the Database tool. The in-memory service uses Java records.
CREATE TABLE services (
    id INTEGER PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    owner TEXT NOT NULL
);

CREATE TABLE requests (
    id INTEGER PRIMARY KEY,
    service_id INTEGER NOT NULL REFERENCES services (id),
    method TEXT NOT NULL,
    route TEXT NOT NULL,
    status INTEGER NOT NULL,
    duration_ms REAL NOT NULL
);
`
  })

  async function openLab(ctx) {
    if(!ctx.alive())return
    closeDialog()
    if(!await workspaceGuard())return
    const space=sampleSpace('Relay Lab',starter())
    space.id+=':'+uid()
    await mountWorkspace(space)
    await open('services')
  }
  const labButton=ctx=>button('Open Relay Lab',()=>openLab(ctx),'soft','box')
  const tone=(status)=>status>=400?'bad':status>=300?'warn':'ok'
  const actions=(...items)=>box('svc-actions',...items)
  const heading=(title,...children)=>box('svc-heading',el('h3','',title),...children)
  const labelField=(label,node)=>el('label','svc-field',span('',label),node)
  function multiline(label,text,hint='') {
    const editor=el('textarea','svc-editor')
    editor.setAttribute('aria-label',label)
    editor.placeholder=hint
    editor.value=text
    editor.autocomplete='off'
    editor.spellcheck=false
    return editor
  }
  const moduleLabel=item=>item.module||'Project root'

  function updateStatus(ctx) {
    if(!ctx.alive())return
    const {index,status,stop}=ctx
    stop.hidden=!ctx.busy
    if(ctx.busy)status.textContent=ctx.busy
    else if(!index.ready)status.textContent='Reading sources…'
    else {
      const files=index.files.toLocaleString()
      status.textContent=files+' source file'+(index.files===1?'':'s')+
        (index.partial||index.omitted?' · Partial index'+(index.omitted?' · '+index.omitted+' skipped':''):'')+
        (ctx.tab==='database'?' · Read-only snapshots':' · Source analysis')
    }
    status.title=status.textContent
  }
  async function operation(ctx,label,task,onError) {
    if(!ctx.alive())return
    if(ctx.busy){onError?.('Wait for the current operation or cancel it.');return}
    ctx.busy=label
    ctx.refreshRequest?.()
    updateStatus(ctx)
    try {await task()}
    catch(err) {if(ctx.alive())onError(errorText(err))}
    finally {
      ctx.busy=''
      ctx.refreshRequest?.()
      if(ctx.alive()&&ctx.sqlSession&&!ctx.sqlSession.alive) {
        ctx.sqlSession=null
        ctx.db=emptyDatabase()
        ctx.db.error='The SQLite worker closed. Choose a database to reopen a fresh snapshot.'
        if(ctx.tab==='database')render(ctx)
      }
      updateStatus(ctx)
    }
  }
  async function copy(ctx,value,feedback) {
    if(!ctx.alive())return
    try {await navigator.clipboard.writeText(value);feedback.textContent='Copied'}
    catch {
      const area=multiline('Copy selection',value)
      area.readOnly=true
      feedback.replaceChildren(area)
      area.select()
    }
  }

  function templateParts(path) {
    const parts=[],names=new Set()
    let start=0
    for(let i=0;i<path.length;i++) {
      if(path[i]!=='{'||path[i-1]==='$')continue
      let depth=1,j=i+1
      while(j<path.length&&depth) {
        if(path[j]==='\\'){j+=2;continue}
        if(path[j]==='{')depth++
        if(path[j]==='}')depth--
        j++
      }
      if(depth)break
      const name=path.slice(i+1,j-1).split(':')[0].replace(/^\*/,'')
      if(!/^[\w.-]+$/.test(name))continue
      parts.push(path.slice(start,i),{name,raw:path.slice(i,j)})
      names.add(name)
      start=j;i=j-1
    }
    parts.push(path.slice(start))
    return {parts,names}
  }
  const privateField=name=>cr('services.sensitive',name)||/^(?:key|session|ssn)$/i.test(name)
  const pathFor=(ctx,route)=>cr('services.pathJoin',settings(ctx,route.module).base,route.endpoint)

  function httpEditor(ctx,route) {
    const config=settings(ctx,route.module), key=ctx.profile+'\0'+ctx.index.routes.indexOf(route)
    const model=ctx.requests.get(key)||{verb:route.verb==='ANY'?'GET':route.verb,port:config.port,
      path:pathFor(ctx,route),values:new Map(),body:'',answer:null}
    if(!ctx.requests.has(key)&&ctx.requests.size>=24)ctx.requests.delete(ctx.requests.keys().next().value)
    ctx.requests.set(key,model)
    const supported=['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS']
    const method=route.verb==='ANY'?dropdown('Request method',supported,model.verb,v=>{model.verb=v;refresh()}):badge(model.verb,model.verb)
    const port=field('Local port',model.port,'8080')
    port.inputMode='numeric';port.maxLength=5
    const path=field('Local path',model.path,'/path')
    path.maxLength=2048
    const line=box('svc-url',method,span('svc-host','127.0.0.1'),port,path)
    const args=box('svc-args'),bodyType=route.parameters.find(p=>p.kind==='RequestBody')
    const body=multiline('JSON request body',model.body,'{\n  "id": 2,\n  "name": "Catalog",\n  "latency": 41.2\n}')
    body.maxLength=32768
    const bodyArea=labelField('JSON body'+(bodyType?' · '+bodyType.type+(bodyType.required?' · Required':''):''),body)
    const preview=el('pre','svc-preview')
    const warning=box('svc-feedback'),feedback=small(),response=box('svc-response')
    const canSend=nativeServices&&ctx.space.kind==='native'
    let request=null,http='',inputs=[]
    const send=button('Send once',submit,'primary','play')
    const duplicate=button('Copy HTTP',()=>copy(ctx,http,feedback),'soft','copy')
    function parameters() {
      inputs=[]
      const labels=new Set()
      const {names}=templateParts(path.value)
      for(const name of names) {
        const item=route.parameters.find(item=>item.wire===name&&item.kind==='PathVariable')
        inputs.push({name,kind:'Path',type:item?.type,required:true})
      }
      for(const param of route.parameters)if(param.kind==='RequestParam')
        inputs.push({name:param.wire,kind:'Query',type:param.type,required:param.required})
      const fields=[]
      for(const input of inputs) {
        const {kind,name,type,required}=input
        const id=kind+'\0'+name
        if(labels.has(id))continue
        labels.add(id)
        input.blocked=privateField(name)
        const control=field(kind+' · '+name,model.values.get(id)||'',input.blocked?'Sensitive field':(required?'Required':'Optional'))
        control.disabled=input.blocked
        control.maxLength=1024
        control.oninput=()=>{model.values.set(id,control.value);refresh()}
        input.control=control
        fields.push(labelField(kind+' · '+name+(type?' · '+type:''),control))
      }
      inputs=inputs.filter(input=>input.control)
      args.replaceChildren(...fields)
      args.hidden=!fields.length
    }
    function refresh() {
      model.path=path.value;model.port=port.value;model.body=body.value
      bodyArea.hidden=!['POST','PUT','PATCH'].includes(model.verb)
      const missing=[], query=new URLSearchParams(), values=new Map()
      for(const input of inputs) {
        const value=input.control.value.trim()
        if(!value&&input.required)missing.push(input.name)
        if(input.kind==='Path')values.set(input.name,value)
        else if(value)query.set(input.name,value)
      }
      const {parts}=templateParts(path.value)
      let target=parts.map(item=>typeof item==='string'?item:values.get(item.name)?encodeURIComponent(values.get(item.name)):item.raw).join('')
      if(query.size)target+=(target.includes('?')?'&':'?')+query.toString()
      const payload=bodyArea.hidden?'':body.value.trim()
      if(bodyType?.required&&!payload)missing.push('JSON body')
      const number=/^\d+$/.test(port.value)?Number(port.value):0
      let reason=cr('services.requestBlock',model.verb,target,number,missing)
      try {
        const decoded=decodeURIComponent(target)
        if(decoded.startsWith('//')||/[\\\x00-\x1F]/.test(decoded))reason='Use a local URL-encoded path.'
        const url=new URL('http://127.0.0.1/'+target)
        if([...url.searchParams.keys()].some(privateField))reason='Leave sensitive parameters out of the query.'
      } catch{reason='Check the path and percent encoding.'}
      if(!reason&&payload) {
        try {
          const json=JSON.parse(payload)
          if(!json||typeof json!=='object')reason='Use a JSON object or array.'
          if(new TextEncoder().encode(payload).length>32768)reason='Limit JSON to 32 KiB.'
        }catch{reason='Enter valid JSON.'}
      }
      if(!reason&&route.parameters.some(p=>['RequestHeader','CookieValue','RequestPart'].includes(p.kind)&&p.required))
        reason='This handler requires a header, cookie or multipart input. Use a separate HTTP client.'
      if(!reason&&target.length>2048)reason='Shorten the path to 2,048 characters.'
      request=reason?null:{method:model.verb,port:number,path:target,body:payload}
      http=model.verb+' http://127.0.0.1:'+port.value+target+'\nAccept: application/json'+
        (payload?'\nContent-Type: application/json\n\n'+payload:'')
      preview.textContent=http
      feedback.textContent=''
      send.disabled=!canSend||!request||!!ctx.busy
      duplicate.disabled=!request
      warning.replaceChildren(...(reason?[note(reason,'warn')]:[]))
      showAnswer()
    }
    function showAnswer() {
      const result=model.answer
      response.replaceChildren()
      if(!result)return
      if(model.sent!==http)response.append(note('Previous request · '+model.sent.split('\n')[0]))
      if(result.pending){response.append(note('Waiting for the local server…'));return}
      if(result.error){response.append(note(result.error,'bad'));return}
      if(result.cancelled){response.append(note('Request canceled.'));return}
      response.append(actions(badge('HTTP '+result.status,tone(result.status)),small(Number(result.ms).toFixed(1)+' ms'),
        small(humanSize(result.bytes))),el('pre','svc-preview',result.body||'Empty body'))
    }
    async function submit() {
      if(!canSend||!request||ctx.busy||!ctx.alive())return
      const data=request
      ctx.nativeOpened=true
      send.disabled=true
      model.sent=http
      model.answer={pending:true}
      await operation(ctx,'Local request · '+data.method,async()=>{
        const reply=await nativeCall(ctx,'request',data)
        if(ctx.alive())model.answer=reply
      },error=>{model.answer={error}})
    }
    path.oninput=()=>{parameters();refresh()}
    port.oninput=body.oninput=refresh
    ctx.refreshRequest=refresh
    parameters();refresh()
    const panel=box('svc-http',line,args,bodyArea,preview,warning,actions(duplicate,feedback,grow(),send),
      small(canSend?'Requires project trust and confirmation. No redirects, cookies or saved credentials.':
        'Copy this request to your HTTP client. Sending requires a trusted folder in Impulse for Mac.'),response)
    return group('Local request',panel)
  }
  function routeView(ctx,route) {
    const bean=provider(ctx.index,route)
    const siblings=ctx.index.byPath.get(route.module+'\0'+route.endpoint)||[]
    const overlaps=siblings.filter(other=>other!==route&&(route.verb===other.verb||route.verb==='ANY'||other.verb==='ANY'))
    const app=settings(ctx,route.module)
    const config=['server.port','server.servlet.context-path','spring.mvc.servlet.path','spring.webflux.base-path']
      .map(key=>propertyFor(ctx,key,route.module)).filter(Boolean)
    return box('svc-detail',
      actions(badge(route.verb,route.verb),span('svc-route-path',pathFor(ctx,route)),grow(),bootButtons(ctx,route)),
      heading(route.owner+'.'+route.handler+'()',sourceButton(ctx,route)),
      box('svc-stats',datum('Application',app.name||moduleLabel(route)),datum('Profile',ctx.profile||'Default'),
        datum('Source',fileName(route.path))),
      overlaps.length?group('Overlapping paths',note('Other handlers share this path and method. Check their mapping conditions.','warn'),
        overlaps.slice(0,8).map(item=>sourceButton(ctx,item,item.owner+'.'+item.handler))):null,
      route.constraints.length?note('Check '+route.constraints.join(', ')+' conditions at the handler before sending.','warn'):null,
      httpEditor(ctx,route),
      bean?group('Controller',beanLink(ctx,bean,bean.role)):null,
      route.parameters.length?group('Handler parameters',route.parameters.slice(0,64).map(param=>
        sourceButton(ctx,param,param.name+' · '+param.type+' · '+(param.kind||'Argument')+(param.required?'':' · Optional'),'svc-link','type'))):null,
      config.length?group('Configuration',config.map(item=>propertyLink(ctx,item))):null)
  }


  function wiring(ctx,entry,input) {
    const choice=binding(ctx.index,input,ctx.profile)
    const missing=!choice.items.length,ambiguous=choice.items.length>1&&!input.multiple
    const label=input.multiple?choice.items.length+' providers':choice.evidence
    const row=box('svc-binding',actions(sourceButton(ctx,input,input.name,'soft','link'),code(input.type),
      input.qualifier?small('@Qualifier("'+input.qualifier+'")'):null,grow(),badge(label,ambiguous||missing&&input.required?'warn':'ok')))
    if(missing)row.append(small('No matching source declaration in this profile. Check library beans, auto-configuration and the active profile.'))
    if(ambiguous)row.append(small('Multiple matching declarations. Check the qualifier, primary bean and module dependencies.'))
    for(const provider of choice.items.slice(0,24))row.append(beanLink(ctx,provider,provider.type))
    if(choice.items.length>24)row.append(small('Showing the first 24 candidates.'))
    return row
  }
  function beanView(ctx,entry) {
    const {index}=ctx
    const links=index.routes.filter(route=>route.bean===entry.name&&route.path===entry.path)
    const references=index.references.filter(ref=>ref.bean===entry.name&&ref.path===entry.path)
    const consumers=new Map()
    for(const type of entry.types)for(const input of (index.byInput.get(type)||[]).slice(0,96)) {
      if(input.entry===entry)continue
      const match=binding(index,input.input,ctx.profile)
      if(match.items.includes(entry))consumers.set(input.entry,input.input)
    }
    const conflicts=(index.byBean.get(entry.name)||[]).filter(other=>other!==entry&&other.module===entry.module&&
      applicable(other,ctx.profile)&&applicable(entry,ctx.profile))
    const config=entry.prefix?index.properties.filter(item=>item.key.startsWith(entry.prefix+'.')):[]
    const overrides=entry.profile&&!applicable(entry,ctx.profile)
    const bootstrap=entry.role==='SpringBootApplication'
    return box('svc-detail',
      actions(badge('@'+entry.role,'info'),entry.primary&&badge('Primary','ok'),entry.profile&&badge('@Profile · '+entry.profile),
        grow(),bootButtons(ctx,entry)),
      heading(entry.name,sourceButton(ctx,entry)),code(entry.type),
      box('svc-stats',datum('Module',moduleLabel(entry)),datum('Source',fileName(entry.path)),
        datum('Injection points',String(entry.inputs.length))),
      overrides?note('This declaration is outside the selected profile. Change the profile to inspect its wiring.','warn'):null,
      conflicts.length?group('Shared bean name',note('Other declarations use this name. Check conditions and scan boundaries.','warn'),
        conflicts.slice(0,16).map(other=>beanLink(ctx,other,other.type))):null,
      entry.types.length>1?group('Also provides',actions(entry.types.slice(1,20).map(type=>badge(type)))):null,
      links.length?group('Endpoints',links.slice(0,64).map(route=>routeLink(ctx,route))):null,
      entry.inputs.length?group('Injected dependencies',entry.inputs.slice(0,64).map(input=>wiring(ctx,entry,input))):null,
      consumers.size?group('Injected into',Array.from(consumers.entries()).slice(0,64)
        .map(([item,input])=>beanLink(ctx,item,input.name+' · '+input.type))):null,
      references.length?group('Configuration values',references.slice(0,64).map(ref=>{
        const property=propertyFor(ctx,ref.key,entry.module)
        return property?propertyLink(ctx,property):sourceButton(ctx,ref,ref.key+' · Runtime value','svc-link','knobs')
      })):null,
      entry.prefix?group('@ConfigurationProperties · '+entry.prefix,
        config.length?config.slice(0,64).map(item=>propertyLink(ctx,item)):small('No matching property declarations in this workspace.')):null,
      bootstrap?group('Application',index.beans.filter(item=>item!==entry&&item.module===entry.module)
        .slice(0,48).map(item=>beanLink(ctx,item,item.role))):null,
      note('Connections come from source declarations. Runtime conditions, external libraries and component scans can change the active beans.'))
  }
  function propertyView(ctx,entry) {
    const related=ctx.index.byKey.get(entry.key)||[]
    const effective=propertyFor(ctx,entry.key,entry.module)
    const selected=effective===entry
    const hidden=privateField(entry.key)
    const uses=ctx.index.byReference.get(entry.key)||[]
    const classes=ctx.index.beans.filter(bean=>bean.prefix&&entry.key.startsWith(bean.prefix+'.'))
    const value=item=>hidden?'••••':item.literal||'Open source to view'
    const routing=/^(?:server\.port|server\.servlet\.context-path|spring\.mvc\.servlet\.path|spring\.webflux\.base-path)$/.test(entry.key)
    const affected=routing?ctx.index.routes.filter(route=>propertyFor(ctx,entry.key,route.module)===entry):[]
    return box('svc-detail',
      actions(badge(entry.profile||'Default','info'),selected&&badge('Preview value','ok'),hidden&&badge('Masked','warn'),grow(),sourceButton(ctx,entry)),
      heading(entry.key),
      box('svc-stats',datum('Source',fileName(entry.path)),datum('Module',moduleLabel(entry)),datum('Declaration',value(entry))),
      group('Profile preview · '+(ctx.profile||'Default'),
        effective?actions(propertyLink(ctx,effective),code(value(effective))):note('This key has no declaration for the selected profile.'),
        small('Preview uses local declarations. Runtime flags, external files and environment variables can override these values.')),
      group('Declarations',related.slice(0,80).map(item=>actions(
        button((item.profile||'Default')+' · '+item.path,()=>visit(ctx,'properties',item),'svc-link '+(entry===item?'selected':''),'file'),
        code(value(item)),sourceButton(ctx,item,'Go to')))),
      uses.length?group('@Value references',uses.slice(0,64).map(ref=>{
        const bean=provider(ctx.index,ref)
        return actions(sourceButton(ctx,ref,fileName(ref.path)),bean&&beanLink(ctx,bean,bean.role))
      })):null,
      classes.length?group('Bound configuration',classes.slice(0,32).map(bean=>beanLink(ctx,bean,bean.prefix))):null,
      affected.length?group('Used in local request previews',affected.slice(0,32).map(route=>routeLink(ctx,route))):null,
      hidden?note('Sensitive configuration stays in the source file. The explorer indexes keys only.'):null)
  }

  const tabs={routes:['Endpoints','globe'],beans:['Beans','nodes'],properties:['Configuration','knobs'],database:['Database','database']}
  function searchable(tab,item) {
    return (tab==='routes'?[item.verb,item.endpoint,item.owner,item.handler]:tab==='beans'?[item.name,item.role,...item.types,item.profile]:
      [item.key,item.profile]).concat(item.path).join(' ').toLowerCase()
  }
  function entryRow(ctx,item) {
    const tab=ctx.tab
    const line=tab==='routes'?actions(badge(item.verb,item.verb),span('clip svc-path',item.endpoint)):
      tab==='beans'?actions(icon(iconFor(item.role)),span('clip',item.name),item.primary&&badge('Primary','ok')):
      actions(icon('knobs'),span('clip',item.key))
    const detail=tab==='routes'?item.owner+'.'+item.handler+'()':tab==='beans'?item.role+' · '+item.type:
      (item.profile||'Default')+' · '+fileName(item.path)
    const node=button('',()=>visit(ctx,tab,item),'svc-item'+(item===ctx.entry?' selected':''))
    node.append(line,small(detail))
    node.title=(tab==='routes'?item.verb+' '+item.endpoint:item.name||item.key)+'\n'+item.path
    node.setAttribute('aria-current',String(item===ctx.entry))
    node.ondblclick=()=>reveal(ctx,item)
    return node
  }
  function listNavigation(input,list) {
    const entries=()=>Array.from(list.querySelectorAll('button:not(:disabled)'))
    input.onkeydown=e=>{
      if(e.key==='ArrowDown'||e.key==='Enter') {
        e.preventDefault()
        const first=entries()[0]
        if(e.key==='Enter')first?.click()
        else first?.focus()
      }
    }
    list.onkeydown=e=>{
      if(!['ArrowUp','ArrowDown','Home','End'].includes(e.key))return
      e.preventDefault()
      const items=entries(),index=items.indexOf(e.target)
      const next=e.key==='Home'?0:e.key==='End'?items.length-1:index+(e.key==='ArrowDown'?1:-1)
      if(next<0)input.focus()
      else items[Math.min(next,items.length-1)]?.focus()
    }
  }
  function sourceView(ctx) {
    const {index,tab}=ctx
    const items=index[tab],title=tabs[tab][0]
    if(!index.ready)return box('svc-center',icon('pulse'),el('strong','','Indexing Spring sources'),small('Browse a database while the source index loads.'))
    if(!items.length)return box('svc-center',icon(tabs[tab][1]),el('strong','','No '+title.toLowerCase()+' found'),
      small(tab==='routes'?'Open a Spring project with annotated Java or Kotlin controllers, or try the Relay Lab example.':
        tab==='beans'?'Look for annotated components, repositories and bean factories.':'Open application.properties or application.yml in this project.'),
      actions(button('Explore SQLite',()=>visit(ctx,'database',null),'soft','database')))
    if(!ctx.entry||!items.includes(ctx.entry))ctx.entry=items.find(item=>item.path===activePath())||items[0]
    const filter=field('Filter '+title.toLowerCase(),ctx.filters[tab]||'',tab==='routes'?'Method, path, handler…':tab==='beans'?'Name, type, role…':'Key, profile, file…','search')
    const list=box('svc-list'),count=small()
    const fill=()=>{
      const text=filter.value.trim().toLowerCase().split(/\s+/)
      const matches=!text[0]?items:items.filter(item=>{
        let fields=ctx.search.get(item)
        if(!fields){fields=searchable(tab,item);ctx.search.set(item,fields)}
        return text.every(token=>fields.includes(token))
      })
      const focus=matches.indexOf(ctx.entry)
      const start=focus<140?0:Math.max(0,focus-60)
      count.textContent=matches.length.toLocaleString()+' of '+items.length.toLocaleString()
      function show(offset,active) {
        list.replaceChildren()
        if(offset>0)list.append(button('Previous results',()=>show(Math.max(0,offset-150),false),'svc-link','up'))
        list.append(...matches.slice(offset,offset+150).map(item=>entryRow(ctx,item)))
        if(matches.length>offset+150)list.append(button('More results',()=>show(offset+150,false),'svc-link','down'))
        if(!matches.length)list.append(box('svc-empty',small('No matches. Try a shorter search.')))
        if(active)list.querySelector('.selected')?.scrollIntoView({block:'nearest'})
        else list.scrollTop=0
      }
      show(start,!filter.matches(':focus'))
    }
    filter.oninput=()=>{ctx.filters[tab]=filter.value;fill()}
    listNavigation(filter,list)
    const back=ib('Back to previous item','back',()=>goBack(ctx))
    back.disabled=!ctx.back.length
    const sidebar=box('svc-side',box('svc-list-head',actions(back,filter),count),list)
    const detail=tab==='routes'?routeView(ctx,ctx.entry):tab==='beans'?beanView(ctx,ctx.entry):propertyView(ctx,ctx.entry)
    const split=box('svc-split',sidebar,detail)
    fill()
    requestAnimationFrame(()=>{if(ctx.alive()&&list.isConnected)list.querySelector('.selected')?.scrollIntoView({block:'nearest'})})
    return split
  }


  // Database workspace. Per-open session data is discarded by finishDialog.
  const illustratedQuery=[
    'SELECT s.name, r.method, r.route, r.status, r.duration_ms',
    'FROM requests AS r',
    'JOIN services AS s ON s.id = r.service_id',
    'WHERE r.status >= 400',
    'ORDER BY r.duration_ms DESC;'
  ].join('\n')
  const identifier=name=>cr('services.identifier',name)
  const freshPage=()=>({offset:0,filter:{column:'',value:''},sort:{column:'',descending:false},data:null,sql:'',error:''})
  function emptyDatabase() {
    return {info:null,error:'',selected:'',view:'rows',schemas:new Map(),history:[],source:null,
      query:'',recent:'',results:null,plan:null,planSql:'',page:freshPage(),draft:false,queryError:''}
  }
  function renderIfDatabase(ctx) {
    if(ctx.alive()&&ctx.tab==='database')render(ctx)
  }
  async function schemaFor(ctx,db,table) {
    if(db.schemas.has(table))return db.schemas.get(table)
    const schema=await sqlCall(ctx,'inspect',{table})
    db.schemas.set(table,schema)
    return schema
  }
  async function fetchPage(ctx,db) {
    const {page,selected}=db
    page.error=''
    const schema=await schemaFor(ctx,db,selected)
    if(!page.filter.column)page.filter.column=schema.columns.find(item=>!item.sensitive)?.name||''
    page.sql=cr('services.page',selected,page.filter,page.sort,page.offset)
    page.data=await sqlCall(ctx,'sql',{sql:page.sql})
  }
  async function openDatabase(ctx,file,sample=false) {
    if(ctx.busy)return
    await operation(ctx,sample?'Loading the sample database…':'Opening a private SQLite snapshot…',async()=>{
      const info=await connect(ctx,file,sample)
      if(!ctx.alive()||info?.cancelled)return
      const db=ctx.db=emptyDatabase()
      db.info=info
      db.selected=info.tables[0]?.name||''
      db.query=sample?illustratedQuery:db.selected?'SELECT *\nFROM '+identifier(db.selected)+'\nLIMIT 100;':'SELECT sqlite_version();'
      if(db.selected)await fetchPage(ctx,db)
      else db.view='console'
    },error=>{ctx.db.error=error})
    renderIfDatabase(ctx)
  }
  function chooseSnapshot(ctx) {
    if(ctx.busy)return
    if(nativeServices)return openDatabase(ctx,null)
    const input=el('input')
    input.type='file'
    input.accept='.db,.sqlite,.sqlite3'
    input.onchange=()=>{if(ctx.alive()&&input.files?.[0])openDatabase(ctx,input.files[0]).catch(fault)}
    input.click()
  }
  function detach(ctx) {
    if(ctx.busy)return
    ctx.sqlSession?.dispose()
    ctx.sqlSession=null
    if(ctx.nativeOpened)nativeCall(ctx,'close').catch(fault)
    ctx.db=emptyDatabase()
    renderIfDatabase(ctx)
  }
  async function openTable(ctx,selected,view='rows') {
    const db=ctx.db
    if(ctx.busy||!db.info)return
    if(!db.info.tables.some(item=>item.name===selected)) {
      db.error='Table not found in this snapshot.'
      renderIfDatabase(ctx)
      return
    }
    db.error=''
    db.view=view;db.source=null
    if(selected!==db.selected){db.page=freshPage();db.selected=selected}
    if(view==='rows'||view==='schema') {
      await operation(ctx,'Reading '+selected+'…',async()=>{
        await schemaFor(ctx,db,selected)
        if(view==='rows')await fetchPage(ctx,db)
      },error=>{db.page.error=error;db.page.data=null})
    }
    renderIfDatabase(ctx)
  }
  function tableView(ctx,view) {
    const db=ctx.db
    if(!db.info||ctx.busy)return
    db.source=null
    if(view!=='console'&&!db.schemas.has(db.selected))return openTable(ctx,db.selected,view)
    if(view==='rows'&&!db.page.data)return openTable(ctx,db.selected)
    db.view=view
    renderIfDatabase(ctx)
  }
  async function runQuery(ctx,sql,explain=false) {
    if(ctx.busy||!ctx.db.info)return
    const db=ctx.db
    db.queryError=''
    const input=sql.trim()
    if(!input){db.queryError='Enter or select a query first.';renderIfDatabase(ctx);return}
    await operation(ctx,explain?'Preparing query plan…':'Running read-only query…',async()=>{
      const submitted=cr('services.query',input,explain)
      const result=await sqlCall(ctx,'sql',{sql:submitted})
      if(!ctx.alive())return
      if(explain){db.plan=result;db.planSql=input}
      else {db.results=result;db.recent=input}
      db.history=[input,...db.history.filter(item=>item!==input)].slice(0,30)
    },error=>{db.queryError=error})
    renderIfDatabase(ctx)
  }
  const columnLabel=(name,type)=>name+(type?' · '+type:'')
  const sourceMatches=(a,b)=>String(a).toLowerCase()===String(b).toLowerCase()
  const sourceTables=(ctx,name)=>ctx.index.tables.filter(item=>sourceMatches(item.name,name))
  const entitiesFor=(ctx,name)=>ctx.index.entities.filter(item=>sourceMatches(item.table,name))
  function entityLinks(ctx,table) {
    return entitiesFor(ctx,table).slice(0,32).map(item=>sourceButton(ctx,item,'@Entity · '+item.name,'svc-link','box'))
  }
  function sourceTableDetail(ctx,table) {
    const snapshot=ctx.db.info?.tables.find(item=>sourceMatches(item.name,table.name))
    const schema=ctx.db.schemas.get(snapshot?.name)
    const entity=table.entity
    const elsewhere=sourceTables(ctx,table.name).filter(item=>item!==table)
    const columns=table.columns.map(column=>{
      const target=column.target&&ctx.index.tables.find(item=>sourceMatches(item.name,column.target))
      const missing=schema&&!schema.columns.some(item=>sourceMatches(item.name,column.name))
      return actions(sourceButton(ctx,column,columnLabel(column.name,column.type),'svc-link','type'),column.primary&&badge('PK','ok'),
        missing&&badge('Missing in snapshot','warn'),
        target?button(target.name,()=>showMigration(ctx,target),'soft','forward'):column.target&&badge(column.target))
    })
    const title=entity?'@Entity · '+entity.name:'Source '+table.type
    return box('svc-detail',actions(badge(title,'info'),small(fileName(table.path)),grow(),sourceButton(ctx,table)),
      heading(table.name,snapshot&&button('Inspect snapshot',()=>openTable(ctx,snapshot.name,'schema'),'soft','database')),
      !snapshot&&ctx.db.info&&note('No matching table in this snapshot. Check schema names and naming strategies.','warn'),
      columns.length?group('Declared columns',columns.slice(0,256)):null,
      elsewhere.length?group('Related declarations',elsewhere.slice(0,16).map(item=>sourceButton(ctx,item,item.path,'svc-link','file'))):null,
      !entity?group('Entity mappings',...entityLinks(ctx,table.name),!entitiesFor(ctx,table.name).length&&small('No matching entity in the project.')):null,
      note('Source declarations are navigation hints. No migration code, application configuration or SQL file runs when you explore this view.'))
  }
  function showMigration(ctx,entry) {
    ctx.db.source=entry
    renderIfDatabase(ctx)
  }
  function schemaView(ctx) {
    const {db}=ctx
    const name=db.selected,schema=db.schemas.get(name)
    if(!schema)return note(db.page.error||'Choose a table to inspect its schema.','warn')
    const declarations=sourceTables(ctx,name)
    const columns=schema.columns.map(column=>{
      const declared=declarations.flatMap(item=>item.columns).find(item=>sourceMatches(item.name,column.name))
      const key=schema.foreignKeys.find(item=>item.column===column.name)
      const label=columnLabel(column.name,column.type)
      return box('svc-schema-row',
        declared?sourceButton(ctx,declared,label,'svc-link','code'):code(label),
        actions(column.primary?badge('PK '+column.primary,'ok'):null,column.required&&badge('Required'),
          column.sensitive&&badge('Masked','warn'),column.generated&&badge('Generated','info'),
          key&&button(key.table+(key.target?'.'+key.target:''),()=>openTable(ctx,key.table,'schema'),'soft','forward')))
    })
    const migrations=declarations.slice(0,20).map(item=>button(item.path,()=>showMigration(ctx,item),'svc-link','file'))
    const links=[...migrations,...entityLinks(ctx,name)]
    const missing=declarations.flatMap(entry=>entry.columns).filter(item=>!schema.columns.some(col=>sourceMatches(item.name,col.name)))
    return box('svc-schema',
      group('Columns · '+columns.length,columns),
      schema.indexes.length?group('Indexes',schema.indexes.map(item=>actions(code(item.name),item.unique&&badge('Unique','ok'),small(
        item.origin==='pk'?'Primary key':item.origin==='u'?'Unique constraint':'Created index')))):null,
      links.length?group('Project sources',links):null,
      missing.length?group('Declared columns absent from snapshot',missing.slice(0,24).map(item=>sourceButton(ctx,item,item.name,'svc-link','warning'))):null,
      !columns.length&&note('SQLite does not report columns for this object.'))
  }

  const cellText=value=>value===null?'NULL':String(value)
  function copyRows(data,format) {
    if(format==='json')return JSON.stringify({columns:data.columns,rows:data.rows},null,2)
    const text=value=>{
      const plain=cellText(value).replace(/[\t\r\n]/g,' ')
      return typeof value==='string'&&/^\s*[=+@-]/.test(plain)?"'"+plain:plain
    }
    return [data.columns,...data.rows].map(row=>row.map(text).join('\t')).join('\n')
  }
  function dataGrid(ctx,data,sort=null) {
    const head=el('tr'),body=el('tbody'),grid=el('table','svc-grid',el('thead','',head),body)
    const selected=box('svc-cell'),value=el('pre','svc-cell-value')
    selected.hidden=true
    let oldCell
    const showCell=(label,target,result)=>{
      oldCell?.classList.remove('picked')
      target.classList.add('picked')
      oldCell=target
      selected.hidden=false
      value.textContent=cellText(result)
      selected.replaceChildren(actions(badge(label,'info'),small(result===null?'NULL':typeof result),grow(),
        ib('Close cell preview','x',()=>{selected.hidden=true;oldCell?.classList.remove('picked')})),value)
    }
    for(const name of data.columns) {
      const active=sort?.column===name
      const control=sort?button(name,()=>sort.change(name),'svc-grid-order',active?(sort.descending?'down':'up'):''):name
      const heading=el('th','',control)
      heading.scope='col';heading.title=name
      if(active)heading.setAttribute('aria-sort',sort.descending?'descending':'ascending')
      head.append(heading)
    }
    // Bound the active DOM for very wide results without truncating a copy.
    let offset=0
    const count=Math.max(12,Math.min(100,Math.floor(3000/Math.max(1,data.columns.length))))
    const viewport=box('svc-viewport',grid)
    viewport.tabIndex=0
    viewport.setAttribute('aria-label','Result table')
    const summary=small(),previous=ib('Previous result rows','left',()=>paint(offset-count))
    const next=ib('Next result rows','right',()=>paint(offset+count))
    const paint=start=>{
      offset=start
      body.replaceChildren()
      for(const row of data.rows.slice(start,start+count)) {
        const tr=el('tr')
        row.forEach((item,i)=>{
          const cell=el('td',item===null?'null':typeof item,cellText(item))
          cell.title=cellText(item).slice(0,256)
          cell.onclick=()=>showCell(data.columns[i],cell,item)
          tr.append(cell)
        })
        body.append(tr)
      }
      previous.disabled=offset===0;next.disabled=offset+count>=data.rows.length
      const range=data.rows.length>count?(offset+1)+'–'+Math.min(data.rows.length,offset+count)+' of ':''
      summary.textContent=range+data.rows.length+(data.rows.length===1?' row':' rows')+' · '+Number(data.ms).toFixed(2)+' ms'
      selected.hidden=true
      viewport.scrollTop=0
    }
    paint(0)
    const feedback=small()
    const foot=actions(summary,data.rows.length>count?[previous,next]:null,grow(),feedback,
      button('TSV',()=>copy(ctx,copyRows(data,'tsv'),feedback),'soft','copy'),
      button('JSON',()=>copy(ctx,copyRows(data,'json'),feedback),'soft','copy'))
    const flags=[data.masked?'Sensitive values masked':null,data.clipped?'Long cells shortened':null,
      data.truncated?'Result limit reached. Narrow the query or use LIMIT and OFFSET.':null].filter(Boolean)
    return box('svc-result',flags.length?small(flags.join(' · ')):null,viewport,
      !data.rows.length?small('This query returned no rows.'):null,selected,foot)
  }
  function rowsView(ctx) {
    const {db}=ctx,{page}=db
    const schema=db.schemas.get(db.selected)
    if(!schema)return note(page.error||'Choose a table to browse.','warn')
    const allowed=schema.columns.filter(item=>!item.sensitive).map(item=>item.name)
    const column=dropdown('Filter column',allowed,page.filter.column,()=>{})
    const filter=field('Filter value',page.filter.value,'Contains text…','search')
    filter.maxLength=512
    const apply=()=>{
      if(ctx.busy)return
      page.filter={column:column.value,value:filter.value}
      page.offset=0
      return openTable(ctx,db.selected)
    }
    const clear=ib('Clear table filter','x',()=>{filter.value='';return apply()})
    const select=button('Filter',apply,'soft','search')
    filter.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();apply().catch(fault)}}
    const showSql=button('Edit SQL',()=>{
      db.query=page.sql;db.view='console'
      renderIfDatabase(ctx)
    },'soft','code')
    const toolbar=actions(allowed.length?[column,filter,select,clear]:null,grow(),showSql)
    const sort={...page.sort,change:name=>{
      if(ctx.busy)return
      const same=page.sort.column===name
      page.sort={column:same&&page.sort.descending?'':name,descending:same&&!page.sort.descending}
      page.offset=0
      return openTable(ctx,db.selected)
    }}
    const go=amount=>{
      if(ctx.busy)return
      page.offset=Math.max(0,page.offset+amount)
      return openTable(ctx,db.selected)
    }
    const previous=button('Previous',()=>go(-100),'soft','left'),next=button('Next',()=>go(100),'soft','right')
    previous.disabled=page.offset===0
    next.disabled=!page.data||page.data.rows.length<=100
    return box('svc-rows',toolbar,
      page.error&&note(page.error,'bad'),
      page.data&&dataGrid(ctx,{...page.data,rows:page.data.rows.slice(0,100)},sort),
      actions(small('Page '+(page.offset/100+1)),previous,next,grow(),small('Select a column to sort or a cell to inspect.')))
  }


  const sqlKeywords=('SELECT FROM WHERE AND OR NOT JOIN LEFT RIGHT INNER OUTER CROSS ON USING AS GROUP BY HAVING ORDER LIMIT OFFSET '+
    'UNION ALL DISTINCT WITH RECURSIVE OVER PARTITION ASC DESC COUNT SUM AVG MAX MIN ROUND LOWER UPPER CASE WHEN THEN ELSE END '+
    'NULL IS IN BETWEEN LIKE GLOB EXISTS EXPLAIN QUERY PLAN COALESCE DATE DATETIME JSON_EXTRACT CAST').split(' ')
  const sqlWords=new Set(sqlKeywords)
  const sqlName=name=>/^[A-Za-z_][\w$]*$/.test(name)&&!sqlWords.has(name.toUpperCase())?name:identifier(name)
  function paintSQL(editor,mirror) {
    const sql=editor.value
    const pattern=/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'?|"(?:""|[^"])*"?|\b\d+(?:\.\d+)?\b|[A-Za-z_][\w$]*/g
    const nodes=[]
    let start=0
    for(const match of sql.matchAll(pattern)) {
      const value=match[0]
      const cls=/^--|^\/\*/.test(value)?'comment':value.startsWith("'")?'literal':
        value.startsWith('"')?'identifier':/^\d/.test(value)?'numeric':sqlWords.has(value.toUpperCase())?'keyword':''
      if(!cls)continue
      nodes.push(sql.slice(start,match.index),span(cls,value))
      start=match.index+value.length
      if(nodes.length>=2500)break
    }
    nodes.push(sql.slice(start)+'\n')
    mirror.replaceChildren(...nodes)
    mirror.scrollLeft=editor.scrollLeft;mirror.scrollTop=editor.scrollTop
  }
  function aliases(sql,tables) {
    const list=new Map()
    const source=sql.replace(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'?/g,' ')
    const pattern=/\b(?:FROM|JOIN)\s+(?:main\.)?("(?:""|[^"])+"|[\w$]+)(?:\s+(?:AS\s+)?([\w$]+))?/gi
    for(const match of source.matchAll(pattern)) {
      const table=match[1].replace(/^"|"$/g,'').replaceAll('""','"')
      const name=tables.find(item=>sourceMatches(item.name,table))?.name
      if(!name)continue
      list.set(name.toLowerCase(),name)
      if(match[2]&&!sqlWords.has(match[2].toUpperCase()))list.set(match[2].toLowerCase(),name)
      else if(match[2])pattern.lastIndex-=match[2].length
    }
    return list
  }
  function sqlSuggestions(ctx,editor,popup) {
    const {db}=ctx
    let choices=[],position=0,ticket=0,delay
    const hide=()=>{clearTimeout(delay);popup.hidden=true;popup.replaceChildren();choices=[];ticket++}
    const select=i=>{
      position=(i+choices.length)%choices.length
      Array.from(popup.children).forEach((node,n)=>{
        node.classList.toggle('picked',n===position)
        node.setAttribute('aria-selected',String(n===position))
        if(n===position)node.scrollIntoView({block:'nearest'})
      })
    }
    const accept=choice=>{
      if(!choice)return
      const {text,start,end}=choice
      hide()
      editor.focus()
      editor.setRangeText(text,start,end,'end')
      editor.dispatchEvent(new Event('input'))
      hide()
    }
    const show=async manual=>{
      hide()
      if(!editor.isConnected||ctx.busy)return
      const tag=ticket,sql=editor.value,end=editor.selectionStart
      const before=sql.slice(0,end),prefix=before.match(/[\w$]*$/)[0]
      const qualifier=before.slice(0,before.length-prefix.length).match(/([\w$]+)\.$/)?.[1]
      if(!manual&&!qualifier&&prefix.length<2)return
      const start=end-prefix.length
      const sources=aliases(sql,db.info.tables)
      const target=qualifier?(sources.get(qualifier.toLowerCase())||
        db.info.tables.find(t=>sourceMatches(t.name,qualifier))?.name):''
      const scope=qualifier?[target]:Array.from(new Set([...sources.values(),db.selected]))
      if(manual)for(const name of scope.filter(Boolean).slice(0,8)) {
        if(db.schemas.has(name))continue
        try {await schemaFor(ctx,db,name)}catch{break}
        if(!ctx.alive()||tag!==ticket||!editor.isConnected)return
      }
      if(tag!==ticket||!editor.isConnected)return
      const options=new Map()
      function add(name,text,detail,glyph) {
        if(options.has(text)||!name.toLowerCase().startsWith(prefix.toLowerCase())||!manual&&name===prefix)return
        options.set(text,{name,text,detail,glyph,start,end})
      }
      const afterFrom=/\b(?:FROM|JOIN)\s*$/i.test(before.slice(0,start))
      const addTables=()=>{
        for(const item of db.info.tables) {
          add(item.name,sqlName(item.name),item.type,'database')
          if(options.size>80)break
        }
      }
      if(!qualifier&&afterFrom)addTables()
      for(const name of scope.filter(Boolean)) {
        const schema=db.schemas.get(name)
        if(schema)for(const item of schema.columns)add(item.name,sqlName(item.name),columnLabel(name,item.type),'type')
      }
      if(!qualifier) {
        if(!afterFrom)addTables()
        for(const token of sqlKeywords)add(token,token,'SQLite','code')
      }
      choices=Array.from(options.values()).slice(0,24)
      if(!choices.length)return
      popup.hidden=false
      popup.replaceChildren(...choices.map(choice=>{
        const node=button('',()=>accept(choice),'svc-suggest',choice.glyph)
        node.tabIndex=-1
        node.setAttribute('role','option')
        node.append(code(choice.name),grow(),small(choice.detail))
        node.onmousedown=e=>e.preventDefault()
        return node
      }))
      select(0)
      editor.focus()
    }
    popup.hidden=true
    popup.setAttribute('role','listbox')
    popup.setAttribute('aria-label','SQL completions')
    editor.addEventListener('blur',hide)
    editor.addEventListener('click',hide)
    editor.addEventListener('input',()=>{
      hide()
      if(editor.selectionStart===editor.selectionEnd)delay=setTimeout(()=>show(false).catch(fault),140)
    })
    editor.addEventListener('keydown',e=>{
      if(e.ctrlKey&&(e.code==='Space'||e.key===' ')) {
        e.preventDefault();e.stopPropagation();show(true).catch(fault);return
      }
      if(!choices.length)return
      if(['Tab','Enter','ArrowDown','ArrowUp','Escape'].includes(e.key)&&!e.ctrlKey&&!e.metaKey) {
        e.preventDefault();e.stopPropagation()
        if(e.key==='Escape')hide()
        else if(e.key==='ArrowDown'||e.key==='ArrowUp')select(position+(e.key==='ArrowDown'?1:-1))
        else accept(choices[position])
      } else if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)||e.key==='Enter')hide()
    })
    return ()=>show(true)
  }
  function consoleView(ctx) {
    const {db}=ctx
    const editor=multiline('SQLite query',db.query,'SELECT …')
    editor.wrap='off'
    editor.maxLength=65536
    const mirror=el('pre','svc-sql-mirror'),popup=box('svc-completions')
    mirror.setAttribute('aria-hidden','true')
    const complete=sqlSuggestions(ctx,editor,popup)
    const feedback=small()
    const setQuery=value=>{
      editor.value=value
      db.query=value
      paintSQL(editor,mirror)
      editor.focus()
      editor.setSelectionRange(value.length,value.length)
    }
    const execute=explain=>runQuery(ctx,editor.value.slice(editor.selectionStart,editor.selectionEnd)||editor.value,explain)
    const run=button('Run query',()=>execute(false),'primary','play')
    const explain=button('Explain',()=>execute(true),'soft','nodes')
    explain.title='Show the SQLite query plan · '+keys('Mod Shift Enter')
    run.title='Run selected SQL or the whole query · '+keys('Mod Enter')
    const history=dropdown('Query history',[['','History · '+db.history.length],
      ...db.history.map((sql,i)=>[String(i),sql.replace(/\s+/g,' ').slice(0,100)])],'',key=>{
      if(key!=='')setQuery(db.history[Number(key)])
      history.value=''
    })
    history.disabled=!db.history.length
    const clearHistory=ib('Clear query history','x',()=>{db.history=[];renderIfDatabase(ctx)})
    clearHistory.disabled=!db.history.length
    const schema=ib('Show schema completion · Ctrl Space','list',complete)
    const insert=button('Use table',()=>setQuery('SELECT *\nFROM '+identifier(db.selected)+'\nLIMIT 100;'),'soft','database')
    const currentSql=/\.sql$/i.test(activePath())?current()?.source:''
    const loadFile=currentSql&&currentSql.length<=65536?button('Use editor SQL',()=>setQuery(currentSql),'soft','file'):null
    editor.oninput=()=>{db.query=editor.value;paintSQL(editor,mirror)}
    editor.onscroll=()=>{mirror.scrollTop=editor.scrollTop;mirror.scrollLeft=editor.scrollLeft}
    editor.addEventListener('keydown',e=>{
      if(!e.defaultPrevented&&(e.ctrlKey||e.metaKey)&&e.key==='Enter') {
        e.preventDefault();e.stopPropagation();execute(e.shiftKey).catch(fault)
      }
    })
    paintSQL(editor,mirror)
    const output=box('svc-output')
    if(db.results)output.append(box('svc-query-result',actions(badge(db.queryError?'Previous results':'Results',db.queryError?'warn':'ok'),span('clip',db.recent)),dataGrid(ctx,db.results)))
    if(db.plan) {
      const details=box('svc-plan')
      for(const row of db.plan.rows) {
        const text=cellText(row[3]),scan=/^SCAN\b/.test(text)&&!text.includes('USING')
        details.append(box('svc-plan-step',actions(badge('Step '+row[0],scan?'warn':'info'),row[1]?small('From '+row[1]):null),
          code(text)))
      }
      output.append(box('svc-plan-box',actions(badge('Query plan','info'),span('clip',db.planSql),grow(),
        ib('Close query plan','x',()=>{db.plan=null;renderIfDatabase(ctx)})),
        details,small('SQLite plan · '+Number(db.plan.ms).toFixed(2)+' ms to prepare and read')))
      if(db.results&&db.planSql===db.recent)output.classList.add('svc-compared')
    }
    if(!db.results&&!db.plan)output.append(box('svc-empty',small('Select a query or place the cursor in the editor and run. Explain shows its execution plan.')))
    const help=small(keys('Mod Enter')+' run · Ctrl Space complete')
    return box('svc-console',
      actions(history,clearHistory,schema,db.selected&&insert,loadFile,grow(),explain,run),
      box('svc-sql-editor',mirror,editor,popup),
      actions(help,grow(),feedback,ib('Copy SQL','copy',()=>copy(ctx,editor.value,feedback))),
      db.queryError&&note(db.queryError,'bad'),output)
  }


  function databaseView(ctx) {
    const {db,index}=ctx
    const choose=button('Open SQLite',()=>chooseSnapshot(ctx),'soft','folder')
    const sample=button('Try sample',()=>openDatabase(ctx,null,true),'soft','play')
    const input=field('Filter tables',ctx.filters.database||'','Tables, views, entities…','search')
    const filter=box('svc-list-head',actions(choose,sample),input)
    const list=box('svc-list')
    const fill=()=>{
      const needle=input.value.toLowerCase().trim()
      const matches=(item)=>item.name.toLowerCase().includes(needle)||item.path?.toLowerCase().includes(needle)||
        item.entity?.name.toLowerCase().includes(needle)
      const active=(db.info?.tables||[]).filter(matches)
      const declarations=index.tables.filter(matches)
      const entities=index.entities.map(entity=>({entity,path:entity.path,name:entity.table,columns:[]})).filter(matches)
      list.replaceChildren()
      function section(title,items) {
        if(!items.length)return
        const live=title==='Snapshot'
        list.append(box('svc-caption',title,grow(),small(String(items.length))))
        let start=0
        const next=button('More results',fillMore,'svc-link','down')
        function fillMore() {
          const part=document.createDocumentFragment()
          for(const item of items.slice(start,start+120)) {
            const selected=live?!db.source&&db.selected===item.name:db.source===item||item.entity&&db.source?.entity===item.entity
            const node=button('',()=>live?openTable(ctx,item.name):showMigration(ctx,item),'svc-item svc-db-item'+(selected?' selected':''))
            const glyph=live?item.type==='view'?'eye':'database':item.entity?'box':'file'
            node.append(icon(glyph),span('clip',item.entity?.name||item.name),small(live?item.type:item.entity?item.name:fileName(item.path)))
            node.title=item.path||item.name
            node.setAttribute('aria-current',String(!!selected))
            part.append(node)
          }
          start+=120
          next.before(part)
          if(start>=items.length)next.remove()
        }
        list.append(next)
        fillMore()
      }
      section('Snapshot',active)
      section('Migrations',declarations)
      section('Entities',entities)
      if(!list.childElementCount)list.append(box('svc-empty',small(needle?'No matching tables.':
        index.ready?'Open a database or add SQL migrations and annotated entities to the project.':'Looking for project declarations…')))
    }
    input.oninput=()=>{ctx.filters.database=input.value;fill()}
    listNavigation(input,list)
    fill()
    const sidebar=box('svc-side',filter,list)
    const deck=box('svc-database')
    if(db.info) {
      const buttons=actions(...[['rows','Data'],['schema','Structure'],['console','SQL console']].map(([id,label])=>{
        const node=button(label,()=>tableView(ctx,id),'svc-switch'+(!db.source&&db.view===id?' selected':''))
        node.disabled=!db.selected&&id!=='console'
        return node
      }))
      deck.append(box('svc-db-head',actions(icon('database'),span('clip',db.info.name),badge('SQLite '+db.info.version,'info'),
        grow(),badge('Read only','ok'),ib('Disconnect snapshot','x',()=>detach(ctx))),
        actions(buttons,grow(),db.selected&&span('clip svc-object',db.selected))))
    }
    if(db.error)deck.append(note(db.error,'bad'))
    if(db.source)deck.append(sourceTableDetail(ctx,db.source))
    else if(!db.info) {
      const size=nativeServices?'128':'64'
      const how=nativeServices?'Close active writers before choosing a file.':'Use a standalone non-WAL export from a closed database.'
      deck.append(box('svc-center',icon('database'),el('strong','','Explore a SQLite snapshot'),
        small('Open a .db, .sqlite or .sqlite3 file up to '+size+' MiB. '+how),
        actions(button('Choose database',()=>chooseSnapshot(ctx),'primary','folder'),
          button('Explore Relay Lab',()=>openDatabase(ctx,null,true),'soft','play')),
        small('A private memory copy keeps source files untouched. Results and history last until you disconnect or close this window.')))
    } else deck.append(db.view==='console'?consoleView(ctx):db.view==='schema'?schemaView(ctx):rowsView(ctx))
    return box('svc-split',sidebar,deck)
  }
  function render(ctx) {
    if(!ctx.alive())return
    const {frame,index}=ctx
    const focused=document.activeElement
    const inside=frame.contains(focused)
    const label=inside&&focused.matches('input,textarea,select')&&focused.getAttribute('aria-label')
    const cursor=label&&focused.selectionStart!=null&&[focused.selectionStart,focused.selectionEnd,focused.scrollTop,focused.scrollLeft]
    const inList=inside&&focused.classList.contains('svc-item')
    ctx.refreshRequest=null
    const bar=box('svc-toolbar')
    for(const [id,[label,symbol]] of Object.entries(tabs)) {
      const node=button(label,()=>{
        if(ctx.tab!==id)visit(ctx,id,null)
      },'svc-tab'+(ctx.tab===id?' selected':''),symbol)
      node.setAttribute('aria-pressed',String(ctx.tab===id))
      const count=id==='database'?ctx.db.info?.tables.length:index.ready?index[id].length:null
      if(count!=null)node.append(small(count.toLocaleString()))
      bar.append(node)
    }
    bar.append(grow())
    if(ctx.tab!=='database'&&index.profiles.size) {
      const profile=dropdown('Preview profile',[['','Default profile'],...Array.from(index.profiles).sort().map(name=>[name,'Profile · '+name])],
        ctx.profile,name=>{ctx.profile=name;render(ctx)})
      profile.title='Preview local configuration. The running process is unchanged.'
      bar.append(profile)
    }
    const content=ctx.tab==='database'?databaseView(ctx):sourceView(ctx)
    frame.replaceChildren(bar,...(ctx.error?[note(ctx.error,'bad')]:[]),content)
    updateStatus(ctx)
    if(label) {
      const field=[...frame.querySelectorAll('input,textarea,select')].find(node=>node.getAttribute('aria-label')===label)
      if(field) {
        field.focus({preventScroll:true})
        if(cursor&&field.selectionStart!=null) {
          field.setSelectionRange(cursor[0],cursor[1])
          field.scrollTop=cursor[2]
          field.scrollLeft=cursor[3]
        }
      }
    } else if(inList)frame.querySelector('.svc-list .selected')?.focus({preventScroll:true})
  }
  async function open(id) {
    const space=S.space
    const frame=box('svc-frame'),status=small(),stop=button('Cancel',()=>cancel(ctx),'soft','stop')
    const ctx={space,frame,status,stop,session:uid(),index:createIndex(),tab:id==='database'?'database':'routes',
      entry:null,back:[],filters:{},search:new WeakMap(),requests:new Map(),profile:'',busy:'',db:emptyDatabase(),
      alive:()=>S.space===space&&dialog.open&&frame.isConnected}
    stop.hidden=true
    const footer=box('modalFoot',status,grow(),stop,labButton(ctx),button('Close',closeDialog,'secondary'))
    modal('Spring Boot & Database',frame,footer,'svc-dialog')
    finishDialog=()=>{
      ctx.scanner?.stop()
      ctx.opening?.dispose()
      ctx.sqlSession?.dispose()
      if(ctx.nativeOpened)nativeCall(ctx,'close').catch(()=>{})
      ctx.requests.clear()
      ctx.db=emptyDatabase()
      frame.replaceChildren()
    }
    render(ctx)
    try {await scan(ctx)}
    catch(error) {
      ctx.error='Could not complete the source index. '+errorText(error)
      ctx.index.ready=true;ctx.index.partial=true
    }
    if(ctx.alive())render(ctx)
  }

  return {open}
})()
