// A language-specific index for editor operations that must also work offline.
// Source locations use UTF-16, matching the editor. The JVM compiler owns
// type checking. Keep strings, comments and shadowed locals out of renames.
const isJvm=path=>/\.(java|kt|kts|gradle)$/i.test(path||'')
const hasLanguage=path=>isSource(path)||isJvm(path)
const jvmIndex=(()=>{
  const definitions=new Map(),dialects=new Map(),cache=new WeakMap()
  const pairs={'(':')','[':']','{':'}'},closers=new Set(Object.values(pairs))
  const identifier=/[$_\p{L}][$_\p{L}\p{N}]*/uy
  const numeric=/(?:0[xX][a-f\d_]+|0[bB][01_]+|\d[\d_]*(?:\.(?!\.)[\d_]*)?(?:[eE][+-]?[\d_]+)?)[fFdDlLuU]?/iy
  const modifiers=new Set('private public internal protected static final open abstract synchronized native inline override operator suspend default actual expect vararg external strictfp'.split(' '))
  const types=new Set(['class','record','interface','object','enum','typealias','trait'])
  const language=path=>{
    const ext=path.split('/').at(-1).split('.').slice(1).slice(-2).join('.')
    if(!dialects.has(ext))dialects.set(ext,cr('jvm.dialect','file.'+ext))
    return dialects.get(ext)
  }
  const syntax=path=>{
    const key=language(path)
    if(!definitions.has(key)){
      const vocabulary=cr('jvm.syntax',key)
      definitions.set(key,{key,java:key==='Java',gradle:key.startsWith('Gradle'),
        kt:key==='Kotlin'||key==='Gradle Kotlin',snippets:cr('jvm.snippets',key),
        ...Object.fromEntries(Object.entries(vocabulary).map(([k,v])=>[k,new Set(v)]))})
    }
    return definitions.get(key)
  }
  function scan(text,style,state={depth:0,triple:''}){
    let i=0
    const result=[]
    while(i<text.length){
      const start=i,c=text[i],next=text[i+1]
      let color=''
      if(state.depth||c==='/'&&next==='*'){
        color='comment'
        if(!state.depth){state.depth=1;i+=2}
        while(i<text.length&&state.depth){
          if(text[i]==='*'&&text[i+1]==='/'){state.depth--;i+=2}
          else if(style.kt&&text[i]==='/'&&text[i+1]==='*'){state.depth++;i+=2}
          else i++
        }
      }else if(state.triple||text.startsWith('"""',i)||!style.java&&text.startsWith("'''",i)){
        color='str'
        if(!state.triple){state.triple=text.slice(i,i+3);i+=3}
        const end=text.indexOf(state.triple,i)
        if(end<0)i=text.length
        else {state.triple='';i=end+3}
      }else if(c==='/'&&next==='/'){color='comment';i=text.length}
      else if(c==='"'||c==="'"||c.charCodeAt(0)===96){
        color=c.charCodeAt(0)===96?'id':'str';i++
        while(i<text.length){
          if(text[i]==='\\')i=Math.min(text.length,i+2)
          else if(text[i++]===c)break
        }
      }else if(/\s/.test(c)){do{i++}while(i<text.length&&/\s/.test(text[i]))}
      else if(/[0-9]/.test(c)){numeric.lastIndex=i;color='num';i+=(numeric.exec(text)?.[0]||c).length}
      else{
        identifier.lastIndex=i
        const word=identifier.exec(text)?.[0]
        if(word){
          i+=word.length
          const method=/^\s*\(/.test(text.slice(i,i+24))
          color=text[start-1]==='@'?'tag':/^(?:true|false|null)$/.test(word)?'num':
            style.types.has(word)?'type':style.keywords.has(word)?'kw':
            /^[A-Z]/.test(word)?'type':method?'fn':style.calls.has(word)?'method':
            text[start-1]==='.'?'field':'id'
        }else{
          i++
          color='(){}[],;'.includes(c)?'punc':c==='@'?'tag':'op'
        }
      }
      result.push({start,end:i,color})
    }
    return result
  }
  function rowTokens(doc,row,text){
    const found=cache.get(doc)
    return found&&found.rev===doc.rev&&found.path===doc.path&&found.rows[row]||scan(text,syntax(doc.path))
  }
  function index(doc){
    const previous=cache.get(doc),path=doc.path
    if(previous&&previous.rev===doc.rev&&previous.path===path)return previous
    const style=syntax(path),state={depth:0,triple:''},tokens=[],stack=[],rows=[],problems=[]
    const refs=new Map(),decls=[],scopes=[],imports=[]
    let packageName='',i=0
    const problem=(t,message,hint,code='SYNTAX')=>{
      if(problems.length<40)problems.push({path,line:t.line,start:t.start,end:t.end,code,message,hint})
    }
    for(let r=0;r<doc.starts.length;r++){
      const text=doc.line(r),base=doc.starts[r]
      const items=scan(text,style,state)
      rows.push(items)
      for(const item of items){
        if(!item.color||item.color==='comment')continue
        const value=text.slice(item.start,item.end),t={v:value,start:base+item.start,end:base+item.end,line:r+1,color:item.color,
          id:['id','type','fn','field','method','tag'].includes(item.color)&&value!=='@',i,parent:stack.at(-1)?.i}
        tokens.push(t)
        if(t.id){if(!refs.has(value))refs.set(value,[]);refs.get(value).push(t)}
        if(Object.hasOwn(pairs,value))stack.push(t)
        else if(closers.has(value)){
          const open=stack.pop()
          if(!open||pairs[open.v]!==value)problem(t,'Unexpected '+value+'.',open?'The '+open.v+' on line '+open.line+' needs '+pairs[open.v]+'.':'Remove it or add the opening delimiter.')
          else{t.mate=open.i;open.mate=t.i}
        }
        i++
      }
    }
    for(const t of stack)problem(t,'Unclosed '+t.v+'.','Add '+pairs[t.v]+' to close the group opened here.')
    if(state.depth||state.triple)problem({line:rows.length,start:Math.max(0,doc.source.length-1),end:doc.source.length},
      state.depth?'Unclosed block comment.':'Unclosed multiline string.',state.depth?'Finish the comment with */.':'Close with '+state.triple+'.')
    const val=i=>tokens[i]?.v,raw=(a,b)=>tokens[a]&&tokens[b]?doc.source.slice(tokens[a].start,tokens[b].end).trim():''
    const header=(t,top)=>{
      let a=t.i
      while(a>0&&modifiers.has(val(a-1)))a--
      const start=tokens[a].start
      let r=tokens[a].line-2,lines=[]
      while(r>=0&&lines.length<18){
        const line=doc.line(r--).trim()
        if(line.startsWith('@'))continue
        if(!/^(\*|\/[/*])/.test(line))break
        lines.unshift(line.replace(/^(\s*\/\*+|\/\/|\*)\s?/,'').replace(/\s*\*\/$/,''))
        if(line.startsWith('/*'))break
      }
      return {documentation:lines.join(' ').trim(),signature:doc.source.slice(start,top).trim().replace(/\s+/g,' ').slice(0,320)}
    }
    const parseParams=(open,close)=>{
      const result=[]
      let a=open+1,angle=0
      for(let k=a;k<=close;k++){
        if(val(k)==='<')angle++
        if(val(k)==='>')angle=Math.max(0,angle-1)
        if(k!==close&&(val(k)!==','||angle||tokens[k].parent!==open))continue
        let nameAt=k-1
        if(style.kt){
          for(let n=a;n<k;n++)if(val(n)===':'){nameAt=n-1;break}
        }else while(nameAt>a&&!tokens[nameAt].id)nameAt--
        if(nameAt>=a&&tokens[nameAt].id){
          let last=k-1
          for(let n=nameAt+1;n<k;n++)if(val(n)==='='){last=n-1;break}
          result.push({name:val(nameAt),type:(style.kt?raw(nameAt+2,last):raw(a,nameAt-1))||'?',at:nameAt})
        }
        a=k+1
      }
      return result
    }
    const owner=t=>{for(let j=scopes.length-1;j>=0;j--)if(t.start>scopes[j].start&&t.start<scopes[j].end)return scopes[j];return null}
    const add=(token,kind,extra={})=>{
      const item={path,project:packageName,start:token.start,end:token.end,line:token.line,name:token.v,
        word:token.v,kind,signature:token.v,params:[],type:kind,runnable:false,at:token.i,...extra}
      token.declaration=item
      decls.push(item)
      return item
    }
    const bodyAfter=(from,max=120)=>{
      for(let k=from;k<tokens.length&&k<from+max;k++){
        if(val(k)==='{'||val(k)==='='||val(k)===';')return k
        if(val(k)==='}'||val(k)==='fun'||val(k)==='class')break
        if(val(k)==='('&&tokens[k].mate)k=tokens[k].mate
      }
      return -1
    }
    let fileClass=path.split('/').at(-1).replace(/\.kts?$/i,'').replace(/^./,c=>c.toUpperCase())+'Kt'
    const ann=/@file:\s*JvmName\("([A-Za-z_$][\w$]*)"\)/.exec(doc.source.slice(0,4096))
    if(ann)fileClass=ann[1]
    for(const t of tokens){
      const i=t.i,v=t.v,prev=val(i-1),next=val(i+1)
      if(v==='package'||v==='import'){
        let end=i+1
        while(tokens[end+1]?.line===t.line&&val(end+1)!==';')end++
        if(v==='package')packageName=raw(i+1,end)
        else imports.push({name:raw(i+1,end),path,start:t.start,end:tokens[end].end,line:t.line})
        continue
      }
      if(types.has(v)&&prev!=='.'&&tokens[i+1]?.id&&!(v==='enum'&&next==='class')){
        const n=tokens[i+1],body=bodyAfter(i+2)
        const hasBody=val(body)==='{'&&(!style.kt||!tokens.slice(i+2,body).some(x=>['fun','val','var'].includes(x.v)&&x.parent===t.parent))
        const top=hasBody?tokens[body].start:doc.end(n.line-1)
        const end=hasBody?tokens[tokens[body].mate]?.end||doc.source.length:top
        const parent=owner(t),name=(parent?parent.name+'$':packageName?packageName+'.':'')+n.v
        const item=add(n,v,{...header(t,top),end,name})
        if(hasBody)scopes.push(item)
        continue
      }
      if(style.gradle&&['plugins','repositories','application','dependencies','tasks','java'].includes(v)&&next==='{'){
        add(t,'block',{end:tokens[tokens[i+1].mate]?.end||t.end})
        continue
      }
      if(!t.id||t.declaration)continue
      const parent=owner(t)
      if(next==='('&&tokens[i+1].mate&&(prev!=='.'||style.kt)&&prev!=='@'){
        const close=tokens[i+1].mate
        // Kotlin extension declarations have a receiver between fun and
        // the name. Stop scanning at a call boundary or expression body.
        let fun=i-1
        if(style.kt&&['.','>'].includes(prev)){
          while(fun>Math.max(0,i-32)&&val(fun)!=='fun'&&
            (tokens[fun].id||['.','?','<','>',',',':'].includes(val(fun))))fun--
        }
        const kt=style.kt&&val(fun)==='fun'
        const ctor=parent&&v===parent.word
        const java=style.java&&parent&&parent.kind!=='method'&&(ctor||prev==='void'||tokens[i-1]?.id||prev===']'||prev==='>')&&
          ['{','throws',';'].includes(val(close+1))&&!['return','new','throw'].includes(prev)
        if(kt||java){
          const after=bodyAfter(close+1),body=val(after)==='{'&&(!kt||tokens[after].line<=tokens[close].line+3)
          const top=after>close?tokens[after].start:tokens[close].end
          const end=body?tokens[tokens[after].mate]?.end||doc.source.length:doc.end(tokens[close].line-1)
          const params=parseParams(i+1,close),receiver=parent?.name||[packageName,fileClass].filter(Boolean).join('.')
          const returns=kt?(val(close+1)===':'?raw(close+2,(after>close?after:close+3)-1):body?'Unit':'inferred'):ctor?parent.word:prev
          const item=add(t,'method',{...header(tokens[kt?fun:i-1],top),end,type:returns,params,receiver,name:receiver+'.'+v})
          if(body)scopes.push(item)
          if(v==='main'&&(kt&&(!parent||parent.kind==='object')||java&&/\bstatic\b/.test(item.signature)&&returns==='void')){
            item.runnable=true;item.entry=receiver
            item.test=/(^|\/)(?:test|tests)\/|Tests?(?:\.java|\.kt)$/i.test(path)
          }
          item.junit=/(?:^|\s)@(?:[\w.]+\.)?(?:Test|ParameterizedTest|RepeatedTest)\b/.test(doc.source.slice(Math.max(0,t.start-250),t.start).split(/[{};]/).at(-1))
          for(const p of params)add(tokens[p.at],'parameter',{local:item,scopeEnd:end,type:p.type,signature:p.name+': '+p.type})
          continue
        }
      }
      const ktVar=style.kt&&['val','var'].includes(prev)
      const javaVar=style.java&&parent&&(tokens[i-1]?.id||prev==='var'||prev===']'||prev==='>')&&['=',';',',',':'].includes(next)&&!['return','new','throw'].includes(prev)
      if(ktVar||javaVar){
        const type=ktVar?(next===':'?val(i+2):next==='='&&val(i+3)==='('?val(i+2):'inferred'):prev
        add(t,'variable',{type,local:parent,scopeEnd:tokens[tokens[t.parent]?.mate]?.end||parent?.end||doc.source.length,signature:doc.line(t.line-1).trim().slice(0,180)})
      }
    }
    const symbols=decls.filter(d=>d.kind!=='variable'&&d.kind!=='parameter')
    const result={path,rev:doc.rev,rows,style,packageName,imports,decls,symbols,tokens,refs,problems}
    cache.set(doc,result)
    return result
  }

  // Indexes are owned by a mounted workspace. A file record is immutable and
  // may also be in a cancelled, unpublished index. Never store slots on it.
  function combine(files){
    const db={files:new Map(),sources:Object.create(null),symbols:[],slots:new Map(),names:new Map(),
      problems:[],entries:[],tests:[],references:new Map(),receivers:new Map(),prefixes:new Map(),
      units:0,tokens:0,builds:0,kotlinFiles:0,
      get gradle(){return this.builds>0},get kotlin(){return this.kotlinFiles>0}}
    for(const f of files.values())update(db,f.path,f)
    return db
  }
  function group(map,key,item,adding){
    let set=map.get(key)
    if(adding){
      if(!set)map.set(key,set=new Set())
      set.add(item)
    }else if(set.delete(item)&&!set.size)map.delete(key)
  }
  function drop(list,item){
    const at=list.indexOf(item)
    if(at>=0)list.splice(at,1)
  }
  function contribute(db,file,adding){
    const delta=adding?1:-1
    db.tokens+=delta*file.tokens.length
    if(/(^|\/)(settings|build)\.gradle(\.kts)?$/.test(file.path))db.builds+=delta
    if(file.path.endsWith('.kt'))db.kotlinFiles+=delta
    for(const word of file.refs.keys())group(db.references,word,file,adding)
    for(const d of file.decls){
      let list=db.names.get(d.word)
      if(adding){
        if(!list)db.names.set(d.word,list=[])
        list.push(d)
      }else{
        drop(list,d)
        if(!list.length)db.names.delete(d.word)
      }
      if(d.runnable&&!d.test)adding?db.entries.push(d):drop(db.entries,d)
      if(d.test||d.junit)adding?db.tests.push(d):drop(db.tests,d)
    }
    for(const problem of file.problems)adding?db.problems.push(problem):drop(db.problems,problem)
    for(const d of file.symbols){
      group(db.prefixes,d.word[0].toLowerCase(),d,adding)
      if(d.receiver)group(db.receivers,d.receiver.split('.').at(-1),d,adding)
      if(adding){
        db.slots.set(d,db.symbols.length);db.symbols.push(d)
      }else{
        const slot=db.slots.get(d),last=db.symbols.pop()
        if(last!==d){db.symbols[slot]=last;db.slots.set(last,slot)}
        db.slots.delete(d)
      }
    }
  }
  function update(db,path,file,source=''){
    const prior=db.files.get(path)
    if(prior===file)return false
    delete db.javac;delete db.k2
    if(prior){
      contribute(db,prior,false)
      db.units-=db.sources[path].length
    }
    if(file){
      db.files.set(path,file)
      db.sources[path]=source;db.units+=source.length
      contribute(db,file,true)
    }else{
      db.files.delete(path);delete db.sources[path]
    }
    return true
  }
  // Join javac/K2 offsets onto existing tokens. A partially matched group never
  // supplies rename edits. A changed generation invalidates the whole table.
  // Validate every tuple before touching the previous compiler index.
  // 0 and 1 are read-only / renameable methods, 2 and 3 are renameable /
  // read-only variables. A third coordinate denotes a shared import.
  function validPacket(packet){
    const {files,methods,language,signatures=[]}=packet||{}
    if(!['Kotlin','Java'].includes(language)||!Array.isArray(files)||!files.length||!Array.isArray(methods))return false
    const suffix=language==='Kotlin'?'.kt':'.java'
    if(new Set(files).size!==files.length||files.some(path=>typeof path!=='string'||!path.endsWith(suffix)))return false
    for(const row of methods){
      if(!Array.isArray(row)||row.length<2||![0,1,2,3].includes(row[0]))return false
      for(let i=1;i<row.length;i++){
        const point=row[i]
        if(!Array.isArray(point)||!Number.isSafeInteger(point[0])||!files[point[0]]||!Number.isSafeInteger(point[1])||
          point[1]<0||!(point.length===2||point.length===3&&i>1&&row[0]<2&&point[2]===1))return false
      }
    }
    if(!Array.isArray(signatures)||signatures.length>methods.length)return false
    const offset=x=>Number.isSafeInteger(x)&&x>=0,flag=x=>x===0||x===1,declared=new Set()
    for(const row of signatures){
      if(!Array.isArray(row)||row.length<2)return false
      const [site,params]=row
      if(!Array.isArray(site)||site.length!==2||!site.every(offset)||!files[site[0]]||declared.has(site.join()))return false
      declared.add(site.join())
      if(!Array.isArray(params)||params.length<2||params.length>130||!offset(params[0])||!offset(params[1]))return false
      for(const p of params.slice(2))if(!Array.isArray(p)||p.length!==4||!p.every(offset)||!flag(p[3]))return false
      for(let i=2;i<row.length;i++){
        const call=row[i]
        if(!Array.isArray(call)||call.length!==params.length+2||!call.slice(0,4).every(offset)||!files[call[0]])return false
        const seen=new Set()
        for(const a of call.slice(4)){
          if(!Array.isArray(a)||a.length!==5||!a.every(offset)||a[2]>=params.length-2||seen.has(a[2])||
            !flag(a[3])||!flag(a[4])||language==='Java'&&(a[4]!==0||a[2]!==seen.size))return false
          seen.add(a[2])
        }
      }
    }
    return true
  }
  function bindMethods(db,packet,current){
    const byFile=new Map(),byMethod=new Map(),templates=new Map()
    if(!validPacket(packet))return
    const kt=packet.language==='Kotlin',key=kt?'k2':'javac',compiler=kt?'K2':'javac'
    const files=packet.files.map(path=>db.files.get(path)),suffix=kt?'.kt':'.java'
    if(new Set(files).size!==files.length||files.some(f=>!f||!f.path.endsWith(suffix))||
      files.length!==[...db.files.keys()].filter(p=>p.endsWith(suffix)).length)return
    const mixed=db.kotlin&&[...db.files.values()].some(f=>f.style.java)
    let methods=0
    for(const [flag,...points] of packet.methods){
      let target
      const sites=[],inside=[],variable=flag>=2
      for(const [index,start,shared] of points){
        const f=files[index]
        let token=at(f,start)
        if(!token&&target&&kt){
          // K2 can resolve references in string templates. The offline
          // scanner treats a quoted string as one token. Require a literal
          // source match and leave all non-expression text untouched.
          const raw=covering(f,start),v=target.word,end=start+v.length
          if(raw?.color==='str'&&start>raw.start&&end<=raw.end&&db.sources[f.path].slice(start,end)===v){
            token={v,start,end,line:raw.line,id:true}
            inside.push({path:f.path,token})
          }
        }
        if(!token||token.start!==start)break
        if(!sites.length)target=token.declaration
        if((variable?!['variable','parameter'].includes(target?.kind):target?.kind!=='method')||token.v!==target.word)break
        sites.push({path:f.path,start,end:token.end,line:token.line,sharedImport:shared===1})
      }
      if(!sites.length||sites.length!==points.length)continue
      sites.sort((a,b)=>a.path.localeCompare(b.path)||a.start-b.start)
      const binding={target,sites,compiler,rename:(flag===1||flag===2)&&!mixed,mixed}
      if(!variable)methods++
      byMethod.set(target,binding)
      for(const {path,token} of inside){
        if(!templates.has(path))templates.set(path,[])
        templates.get(path).push(token)
      }
      for(const s of sites){
        if(s.sharedImport)continue // Shared across overloads, never pick one.
        if(!byFile.has(s.path))byFile.set(s.path,new Map())
        if(byFile.get(s.path).has(s.start))return // Inconsistent compiler output.
        byFile.get(s.path).set(s.start,binding)
      }
    }
    for(const row of packet.signatures||[]){
      const [index,start]=row[0],path=files[index].path
      const item=byFile.get(path)?.get(start)
      if(item?.target.kind==='method'&&item.target.path===path&&item.target.start===start)
        item.signature={files:packet.files,row}
    }
    db[key]={byFile,byMethod,current,compiler,templates,methods,variables:byMethod.size-methods}
  }
  function binding(db,file,token){
    const table=file.style.java?db.javac:db.k2
    return token&&table?.current()?table.byFile.get(file.path)?.get(token.start):undefined
  }
  // Build edits and independently predicted post-edit coordinates in one
  // forward pass. A shared named import stays in place for other overloads.
  function renamePlan(db,target,sites,replacement){
    const edits=Object.create(null),expected=new Set(),grouped=new Map()
    let declaration
    for(const site of sites){
      if(!grouped.has(site.path))grouped.set(site.path,[])
      grouped.get(site.path).push(site)
    }
    for(const [path,changes] of grouped){
      const source=db.sources[path],parts=[]
      let cursor=0,delta=0
      for(const s of changes.sort((a,b)=>a.start-b.start)){
        if(s.start<cursor||source.slice(s.start,s.end)!==target.word)
          throw Error('The index changed. Check the project and repeat the rename.')
        const key=path+'\0'+(s.start+delta)
        if(s.start===target.start&&path===target.path)declaration=key
        expected.add(key)
        if(s.sharedImport){
          const start=source.lastIndexOf('\n',s.start-1)+1,prefix=source.slice(start,s.start)
          if(start<cursor||!/^\s*import\s+(?:static\s+)?(?:[\w$]+\.)+$/.test(prefix))
            throw Error('This import needs a manual edit. Place each import on its own line and sync again.')
          const line=prefix+replacement+(path.endsWith('.java')?';':'')+'\n'
          parts.push(source.slice(cursor,start),line)
          cursor=start;delta+=line.length
        }else{
          parts.push(source.slice(cursor,s.start),replacement)
          cursor=s.end;delta+=replacement.length-target.word.length
        }
      }
      parts.push(source.slice(cursor));edits[path]=parts.join('')
    }
    if(!declaration||expected.size!==sites.length)throw Error('Could not verify the declaration. Sync and try again.')
    const suffix=target.path.endsWith('.kt')?'.kt':'.java'
    const files=new Set([...db.files.keys()].filter(path=>path.endsWith(suffix)))
    return {edits,declaration,expected,files,flag:target.kind==='method'?1:2}
  }
  // The compiler supplies every list boundary, argument position, binding and
  // purity bit. The editor independently checks the intervening source so it
  // cannot silently discard a comment, spread, alias or unsupported use.
  function signatureInfo(db,binding){
    if(!binding?.rename||!binding.signature)
      throw Error('Choose a directly called method without defaults, varargs, type parameters or callable references.')
    const {target,sites,signature:{files,row}}=binding
    const kotlin=target.path.endsWith('.kt'),types=cr('jvm.parameterTypes',kotlin)
    const bad=()=>{throw Error('The compiler could not verify all parameter and call boundaries. Sync the project and try again.')}
    const key=(path,start)=>path+'\0'+start
    const remaining=new Set()
    for(const s of sites){
      if(s.path===target.path&&s.start===target.start)continue
      if(db.files.get(s.path).imports.some(i=>i.start<=s.start&&i.end>=s.end))continue
      remaining.add(key(s.path,s.start))
    }
    const list=(path,start,open,close,parts,definition)=>{
      const source=db.sources[path]
      if(!source||source[open]!=='('||source[close]!==')'||open<start+target.word.length||open>=close||
        source.slice(start,start+target.word.length)!==target.word||source.slice(start+target.word.length,open).trim())bad()
      let cursor=open+1
      const comments=()=>{throw Error('Move comments between parameters or arguments onto a separate line outside the list, then retry.')}
      const items=parts.map(([from,to,id,flag,named],index)=>{
        if(from<cursor||to<=from||to>close)bad()
        const gap=source.slice(cursor,from)
        if(index?!/^\s*,\s*$/.test(gap):!!gap.trim())comments()
        cursor=to
        const text=source.slice(from,to)
        if(!definition)return {index:id,text,harmless:flag===1,named:named===1}
        const token=at(db.files.get(path),id)
        if(!token||token.start!==id||id<from||token.end>to||!/^[$_\p{L}][$_\p{L}\p{N}]*$/u.test(token.v))bad()
        return {index,text,name:token.v,used:flag===1}
      })
      const tail=source.slice(cursor,close)
      if(tail.trim()&&(!kotlin||!items.length||tail.trim()!==','))comments()
      const prefix=items.length?source.slice(open+1,parts[0][0]):''
      const separator=prefix.includes('\n')?',\n'+prefix.split('\n').at(-1):', '
      const render=values=>values.length?prefix+values.join(separator)+(items.length?tail:''):''
      return {path,start,open,close,items,render}
    }
    const header=list(target.path,target.start,row[1][0],row[1][1],row[1].slice(2),true)
    const parameters=header.items
    const calls=row.slice(2).map(([file,start,open,close,...args])=>{
      const path=files[file]
      if(!remaining.delete(key(path,start)))bad()
      return list(path,start,open,close,args,false)
    })
    if(remaining.size)bad()
    return {target,binding,header,calls,parameters,kotlin,types}
  }
  function signaturePlan(db,info,items){
    const {target,binding,header,calls,parameters,kotlin,types}=info
    const current=kotlin?db.k2:db.javac
    if(!current?.current()||current.byMethod.get(target)!==binding)
      throw Error('The source changed. Sync before changing the signature.')
    if(items.length>128)throw Error('Use at most 128 parameters.')
    const retained=[],known=new Set(parameters.map(p=>p.name)),additions=[]
    const patterns={
      int:/^-?(?:0|[1-9]\d*)$/,long:/^-?(?:0|[1-9]\d*)L?$/,
      float:/^-?(?:0|[1-9]\d*)(?:\.\d+)?[fF]$/,double:/^-?(?:0|[1-9]\d*)\.\d+$/,
      boolean:/^(?:true|false)$/,string:/^"(?:[^"\\$\u0000-\u001f]|\\["\\ntrbf])*"$/
    }
    const declarations=items.map(item=>{
      if(item.index!==-1){
        if(!Number.isSafeInteger(item.index)||!parameters[item.index]||retained.includes(item.index))
          throw Error('Each existing parameter can appear only once.')
        retained.push(item.index)
        return parameters[item.index].text
      }
      const {name,type,literal}=item
      if(!/^[A-Za-z_]\w*$/.test(name)||name==='_'||syntax(target.path).keywords.has(name)||known.has(name)||db.names.has(name))
        throw Error('Use an unused identifier for each new parameter.')
      known.add(name)
      if(!types.includes(type)||typeof literal!=='string'||literal.length>512||!patterns[type.toLowerCase()].test(literal))
        throw Error('Enter a '+type+' literal for every call. Expressions and interpolated strings are unsupported.')
      additions.push(item)
      return cr('jvm.parameterText',kotlin,name,type)
    })
    const moved=retained.some((id,i)=>i>0&&id<retained[i-1])
    const removed=parameters.filter(p=>!retained.includes(p.index))
    const dropsEffect=calls.some(c=>c.items.some(a=>!retained.includes(a.index)&&!a.harmless))
    const movesEffect=moved&&calls.some(c=>c.items.some(a=>!a.harmless))
    const mode=cr('jvm.signatureMode',kotlin,moved,removed.some(p=>p.used),dropsEffect,movesEffect)
    if(mode==='used')throw Error('Remove the use of '+removed.find(p=>p.used).name+' in the method body before dropping that parameter.')
    if(mode==='drop')throw Error('A removed argument may have side effects. Keep the parameter or evaluate the expression separately.')
    if(mode==='reorder')throw Error('Reordering these Java arguments may change evaluation order. Store expressions in primitive locals first.')
    if(!['positional','named'].includes(mode))throw Error('The signature could not be checked.')
    if(!moved&&!removed.length&&!additions.length)throw Error('Change at least one parameter.')
    const groups=new Map(),edits=Object.create(null),expected=new Set(),shared=new Set(),expectedCalls=new Map()
    let declaration
    const change=(part,values,order)=>{
      const key=part.path+'\0'+part.start
      groups.set(key,{...part,text:part.render(values),order})
    }
    change(header,declarations)
    for(const call of calls){
      if(mode==='named'){
        const args=call.items.filter(a=>retained.includes(a.index)),values=[],order=[]
        for(const a of args){
          values.push(a.named?a.text:parameters[a.index].name+' = '+a.text)
          order.push(items.findIndex(p=>p.index===a.index))
        }
        for(const p of additions){values.push(p.name+' = '+p.literal);order.push(items.indexOf(p))}
        change(call,values,order)
      }else change(call,items.map(p=>p.index===-1?p.literal:call.items[p.index].text),items.map((_,i)=>i))
    }
    const grouped=new Map()
    for(const site of binding.sites){
      if(!grouped.has(site.path))grouped.set(site.path,[])
      grouped.get(site.path).push(site)
    }
    for(const [path,sites] of grouped){
      let cursor=0,delta=0
      const source=db.sources[path],parts=[]
      for(const s of sites.sort((a,b)=>a.start-b.start)){
        if(s.start<cursor)throw Error('Nested calls to the same method need a separate edit. Extract the inner call first.')
        const key=path+'\0'+(s.start+delta)
        if(path===target.path&&s.start===target.start)declaration=key
        expected.add(key)
        if(s.sharedImport)shared.add(key)
        const change=groups.get(path+'\0'+s.start)
        if(!change)continue
        if(change.order)expectedCalls.set(key,change.order)
        parts.push(source.slice(cursor,change.open+1),change.text)
        cursor=change.close
        delta+=change.text.length-(change.close-change.open-1)
      }
      parts.push(source.slice(cursor))
      const candidate=parts.join('')
      if(candidate!==source)edits[path]=candidate
    }
    if(!declaration||expected.size!==binding.sites.length||expectedCalls.size!==calls.length||!edits[target.path])
      throw Error('The compiler could not verify every call. Sync and try again.')
    return {edits,declaration,expected,files:new Set(binding.signature.files),flag:1,shared,expectedCalls,arity:items.length}
  }
  // Compilation alone cannot catch a successful call that bound to another
  // overload. Require the new declaration and every use to match one group.
  function matchesCandidate(plan,packets){
    if(!Array.isArray(packets)||packets.length!==1||!plan.declaration||!plan.expected.size)return false
    let matched=0
    for(const packet of packets){
      if(!validPacket(packet)||packet.files.length!==plan.files.size||packet.files.some(p=>!plan.files.has(p)))return false
      const key=site=>packet.files[site[0]]+'\0'+site[1]
      if(plan.expectedCalls){
        const row=packet.signatures?.find(r=>key(r[0])===plan.declaration)
        if(!row||row[1].length!==plan.arity+2||row.length!==plan.expectedCalls.size+2)return false
        const seen=new Set()
        for(const call of row.slice(2)){
          const site=key(call),order=plan.expectedCalls.get(site)
          if(!order||seen.has(site)||order.some((index,i)=>call[i+4][2]!==index))return false
          seen.add(site)
        }
      }
      for(const row of packet.methods){
        if(key(row[1])!==plan.declaration){
          for(let i=1;i<row.length;i++)if(plan.expected.has(key(row[i]))&&!(row[i][2]===1&&plan.shared?.has(key(row[i]))))return false
          continue
        }
        if(row[0]!==plan.flag||row.length!==plan.expected.size+1)return false
        const seen=new Set()
        for(const site of row.slice(1)){
          if(!plan.expected.has(key(site))||(site[2]===1)!==!!plan.shared?.has(key(site)))return false
          seen.add(key(site))
        }
        if(seen.size!==plan.expected.size)return false
        matched++
      }
    }
    return matched===1
  }
  function resolve(db,file,t,includePossible=false){
    if(!t)return []
    const resolved=binding(db,file,t)
    if(resolved)return [resolved.target]
    if(t.declaration)return [t.declaration]
    const local=file.decls.findLast(d=>d.word===t.v&&d.scopeEnd&&d.start<=t.start&&d.scopeEnd>=t.end)
    if(local&&file.tokens[t.i-1]?.v!=='.')return [local]
    const all=db.names.get(t.v)||[]
    let list=all.filter(d=>!d.scopeEnd)
    const receiver=file.tokens[t.i-1]?.v==='.'&&file.tokens[t.i-2]
    if(receiver){
      const qualifier=file.decls.findLast(d=>d.word===receiver.v&&d.scopeEnd>=t.end&&d.start<t.start)?.type||receiver.v
      const specific=list.filter(d=>d.receiver?.split('.').at(-1)===qualifier)
      if(specific.length)list=specific
      else if(!includePossible&&qualifier!=='this'&&qualifier!=='super')return []
    }else{
      const candidates=list.filter(d=>d.path===file.path)
      if(candidates.length)list=candidates
      else{
        const imported=list.filter(d=>file.imports.some(item=>item.name===d.name||item.name===d.receiver))
        if(imported.length)list=imported
      }
    }
    const open=file.tokens[t.i+1]
    if(list.length>1&&open?.v==='('&&open.mate!==undefined){
      let count=open.mate===open.i+1?0:1
      for(let k=open.i+1;k<open.mate;k++)if(file.tokens[k].parent===open.i&&file.tokens[k].v===',')count++
      const fits=list.filter(d=>d.params.length===count)
      if(fits.length)list=fits
    }
    return list
  }
  function usages(db,definition){
    const table=definition.path.endsWith('.kt')?db.k2:db.javac
    const resolved=table?.current()&&table.byMethod.get(definition)
    if(resolved)return resolved.sites.slice()
    const sites=[]
    const candidates=definition.scopeEnd?[db.files.get(definition.path)]:db.references.get(definition.word)||[]
    for(const file of candidates){
      if(!file)continue
      for(const t of file.refs.get(definition.word)||[]){
        const found=resolve(db,file,t)
        if(found.length===1&&found[0]===definition)sites.push({path:file.path,start:t.start,end:t.end,line:t.line})
      }
    }
    return sites
  }
  function locate(db,file,offset){
    const token=at(file,offset)||(file.style.kt&&db.k2?.current()?
      db.k2.templates.get(file.path)?.find(t=>t.start<=offset&&t.end>=offset):undefined)
    return {token,locations:resolve(db,file,token,true),resolved:binding(db,file,token)}
  }
  function covering(file,offset){
    const list=file.tokens
    let a=0,b=list.length
    while(a<b){const k=(a+b)>>>1;if(list[k].end<offset)a=k+1;else b=k}
    return list[a]
  }
  function at(file,offset){
    const token=covering(file,offset)
    if(!token)return
    if(token.start<=offset&&token.id)return token
    const next=file.tokens[token.i+1]
    return next?.start===offset&&next.id?next:undefined
  }
  function complete(db,doc,offset){
    const file=index(doc),style=file.style,{start,end,word}=getWord(doc.source,offset),prefix=doc.source.slice(start,offset)
    const lower=prefix.toLowerCase(),items=new Map(),text=doc.source.slice(Math.max(0,start-600),start)
    const add=(item,priority)=>{
      const label=item.label,key=label.toLowerCase()
      if(!key.startsWith(lower)||items.has(label))return
      items.set(label,{...item,priority:priority+(label.startsWith(prefix)?0:4)})
    }
    const before=text.match(/([\w$]+)\s*\.\s*$/)?.[1]
    const receiver=before&&(file.decls.findLast(d=>d.word===before&&d.scopeEnd>offset)?.type||before)
    const suggest=d=>{
      if(items.has(d.word)||!d.word.toLowerCase().startsWith(lower)||before&&d.kind!=='method')return
      if(d.scopeEnd&&(d.path!==file.path||d.start>offset||d.scopeEnd<offset))return
      let insert=d.word,fields=[]
      if(d.kind==='method'&&!/^\s*\(/.test(doc.source.slice(end,end+32))){
        insert+='('
        for(const p of d.params){
          if(fields.length)insert+=', '
          const n=enc.encode(insert).length
          insert+=p.name
          fields.push({start:n,end:enc.encode(insert).length})
        }
        insert+=')'
      }
      add({label:d.word,detail:d.signature,documentation:d.documentation||d.path,kind:d.kind,insert,fields},
        receiver&&d.receiver?.split('.').at(-1)===receiver?0:d.scopeEnd?1:d.path===file.path?2:3)
    }
    for(const d of file.decls)suggest(d)
    // Avoid materializing and formatting every declaration for every key.
    // Local, receiver and exact matches survive even in very large projects.
    if(receiver)for(const d of db.receivers.get(receiver)||[])if(d.path!==doc.path)suggest(d)
    for(const d of db.names.get(prefix)||[])if(d.path!==doc.path)suggest(d)
    for(const d of (lower?db.prefixes.get(lower[0])||[]:db.symbols)){
      if(items.size>=150)break
      if(d.path!==doc.path)suggest(d)
    }
    const indent=text.split('\n').at(-1).match(/^\s*/)[0]
    if(!before){
      for(const s of style.snippets)add({label:s.name,kind:'snippet',insert:s.body.replace(/\n/g,'\n'+indent),detail:s.detail,documentation:s.body},s.name===prefix?0:4)
      for(const keyword of style.keywords)add({label:keyword,insert:keyword,kind:'keyword',detail:style.key+' keyword'},6)
      for(const type of style.types)add({label:type,insert:type,kind:'type',detail:style.key+' type'},5)
    }
    for(const call of style.calls){
      const parens=!/^\s*\(/.test(doc.source.slice(end,end+32))
      add({label:call,kind:'method',insert:call+(parens?'()':''),detail:style.key+' · '+call,selection:parens?{start:call.length+1,end:call.length+1}:null},5)
    }
    const line=doc.row(offset),entry=locate(db,file,offset).locations[0]
    const hover=entry?{label:entry.signature,documentation:[entry.documentation,entry.path+' · '+entry.line].filter(Boolean).join(' — ')}:null
    let signature=null,level=0,arg=0
    for(let k=file.tokens.length-1;k>=0;k--){
      const t=file.tokens[k]
      if(t.start>=offset)continue
      if(t.line<line-12)break
      if(closers.has(t.v))level++
      if(t.v===','&&level===0)arg++
      if(Object.hasOwn(pairs,t.v)&&!level--){
        if(t.v==='('){
          const method=resolve(db,file,file.tokens[k-1],true)[0]
          if(method)signature={name:method.word,parameters:method.params,active:arg,type:method.type,documentation:method.documentation}
        }
        break
      }
    }
    return {prefix,items:[...items.values()].sort((a,b)=>a.priority-b.priority||a.label.localeCompare(b.label)).slice(0,90),signature,hover}
  }
  return {language,syntax,rowTokens,index,combine,update,resolve,usages,locate,complete,bindMethods,renamePlan,
    signatureInfo,signaturePlan,matchesCandidate}
})()
