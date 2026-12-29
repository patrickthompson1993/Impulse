// A language-specific index for editor operations that must also work offline.
// Source locations use UTF-16, matching the editor. The JVM compiler owns
// type checking. Keep strings, comments and shadowed locals out of renames.
const isJvm=path=>/\.(java|kt|kts|gradle)$/i.test(path||'')||/(^|\/)pom\.xml$/.test(path||'')
const hasLanguage=path=>isSource(path)||isJvm(path)
const jvmIndex=(()=>{
  const definitions=new Map(),dialects=new Map(),cache=new WeakMap(),documents=new WeakMap()
  const pairs={'(':')','[':']','{':'}'},closers=new Set(Object.values(pairs))
  const identifier=/[$_\p{L}][$_\p{L}\p{N}]*/uy
  const numeric=/(?:0[xX][a-f\d_]+|0[bB][01_]+|\d[\d_]*(?:\.(?!\.)[\d_]*)?(?:[eE][+-]?[\d_]+)?)[fFdDlLuU]?/iy
  const modifiers=new Set('private public internal protected static final open abstract synchronized native inline override operator suspend default actual expect vararg external strictfp'.split(' '))
  const types=new Set(['class','record','interface','object','enum','typealias','trait'])
  const language=path=>{
    if(/(^|\/)pom\.xml$/.test(path))return 'Maven'
    const ext=path.split('/').at(-1).split('.').slice(1).slice(-2).join('.')
    if(!dialects.has(ext))dialects.set(ext,cr('jvm.dialect','file.'+ext))
    return dialects.get(ext)
  }
  const syntax=path=>{
    const key=language(path)
    if(!definitions.has(key)){
      const vocabulary=cr('jvm.syntax',key)
      definitions.set(key,{key,java:key==='Java',gradle:key.startsWith('Gradle'),maven:key==='Maven',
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
    // XML editing belongs to the data editor. Keep the POM in the versioned
    // file set without treating XML text, comments or plugin config as code.
    for(let r=0;!style.maven&&r<doc.starts.length;r++){
      const text=doc.line(r),base=doc.starts[r]
      const items=scan(text,style,state)
      rows.push(items)
      for(const item of items){
        if(!item.color||item.color==='comment')continue
        const value=text.slice(item.start,item.end),t={v:value,start:base+item.start,end:base+item.end,line:r+1,color:item.color,
          id:['id','type','fn','field','method','tag'].includes(item.color)&&value!=='@'||
            item.color==='kw'&&style.contextual.has(value),i,parent:stack.at(-1)?.i}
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
    const result={path,rev:doc.rev,units:doc.source.length,rows,style,packageName,imports,decls,symbols,tokens,refs,problems}
    documents.set(result,doc);cache.set(doc,result)
    return result
  }

  // Persist just the searchable symbol graph. In particular, token streams,
  // raw signatures, documentation, comments, string contents and compiler
  // results never go to disk. Any mismatch falls through to the source index.
  const cacheVersion=2
  const simpleName=/^[$_\p{L}][$_\p{L}\p{N}]*$/u
  const qualifiedName=/^[$_\p{L}][$_\p{L}\p{N}]*(?:\.[$_\p{L}][$_\p{L}\p{N}]*)*$/u
  const importName=/^(?:static +)?[$_\p{L}][$_\p{L}\p{N}]*(?:\.[$_\p{L}][$_\p{L}\p{N}]*)*(?:\.\*| +as +[$_\p{L}][$_\p{L}\p{N}]*)?$/u
  const typeName=/^[$_\p{L}\p{N} .?<>,\[\]&:()*\-]{1,256}$/u
  const safeType=s=>typeof s==='string'&&s.length<=256&&typeName.test(s)&&!/(?:^|[^$_\p{L}\p{N}])\p{N}/u.test(s)?s:'?'
  const natural=n=>Number.isSafeInteger(n)&&n>=0
  const stamp=s=>typeof s==='string'&&s.length>0&&s.length<512
  // Fast change detector for an already loaded editor buffer. Only the
  // desktop host can establish the file identity of an unloaded document.
  function sourceTag(text){
    let a=2166136261,b=5381
    for(let i=0;i<text.length;i++){
      const c=text.charCodeAt(i)
      a=Math.imul(a^c,16777619);b=Math.imul(b,33)^c
    }
    return (a>>>0).toString(36)+'.'+(b>>>0).toString(36)
  }
  function serialize(file,doc=documents.get(file)){
    if(!file||file.cached||file.problems.length||!doc||doc.loaded===false||doc.dirty||
      doc.path!==file.path||doc.rev!==file.rev||typeof doc.source!=='string'||
      !natural(doc.size)||!stamp(doc.diskStamp)||file.units!==doc.source.length)return
    const {path,units,packageName,tokens}=file
    if(packageName&&!qualifiedName.test(packageName)||file.imports.some(i=>!importName.test(i.name)))return
    const ids=[],commas=new Map()
    for(const t of tokens)if(t.v===',')commas.set(t.parent,(commas.get(t.parent)||0)+1)
    for(const t of tokens){
      if(!t.id)continue
      if(!simpleName.test(t.v))return
      const open=tokens[t.i+1],receiver=tokens[t.i-1]?.v==='.'?tokens[t.i-2]:null
      const arity=open?.v==='('&&open.mate!==undefined?(open.mate===open.i+1?0:(commas.get(open.i)||0)+1):-1
      const qualifier=receiver?(receiver.id||['this','super'].includes(receiver.v)?receiver.v:'?'):''
      ids.push(t.i,t.start,t.line,t.v,qualifier,arity)
    }
    const decls=[]
    for(const d of file.decls){
      if(!qualifiedName.test(d.name)||d.receiver&&!qualifiedName.test(d.receiver))return
      const flags=(d.runnable?1:0)|(d.test?2:0)|(d.junit?4:0)
      decls.push([d.at,d.kind,d.end,d.name,safeType(d.type),d.receiver||'',d.scopeEnd||0,d.local?.at??-1,
        flags,d.params.map(p=>[p.at,safeType(p.type)])])
    }
    const imports=file.imports.map(i=>[i.name,i.start,i.end,i.line])
    return {version:cacheVersion,path,size:doc.size,diskStamp:doc.diskStamp,units,tag:sourceTag(doc.source),
      count:tokens.length,packageName,ids,decls,imports}
  }
  function deserialize(doc,packet){
    if(!doc||!packet||packet.version!==cacheVersion||packet.path!==doc.path||!isJvm(doc.path))return
    const {path,size,diskStamp,units,tag,count,packageName,ids,decls:definitions,imports:uses}=packet
    if(!natural(units)||units>32*1024*1024||!natural(count)||count>Math.min(units,2500000)||
      !natural(size)||size<units||!stamp(diskStamp)||typeof tag!=='string'||!/^[a-z0-9]{1,7}\.[a-z0-9]{1,7}$/.test(tag)||
      typeof packageName!=='string'||packageName&&!qualifiedName.test(packageName)||
      !Array.isArray(ids)||ids.length%6||ids.length>6*count||
      !Array.isArray(definitions)||definitions.length>ids.length/6||!Array.isArray(uses)||uses.length>count)return
    const source=doc.loaded===false?undefined:doc.source??(typeof doc.text==='string'?doc.text.replace(/\r\n?/g,'\n'):undefined)
    if(doc.loaded===false){
      if(doc.rev!==0||doc.diskStamp!==diskStamp||doc.size!==size)return
    }else if(typeof source!=='string'||source.length!==units||sourceTag(source)!==tag)return
    // Preserve original token numbers for navigation and budget accounting.
    // Only identifier tokens occupy slots. A dense list supports offset lookup.
    const tokens=new Array(count),identifiers=[],refs=new Map(),decls=[],imports=[],style=syntax(path)
    let previous=-1,end=0,line=1
    for(let n=0;n<ids.length;n+=6){
      const i=ids[n],start=ids[n+1],row=ids[n+2],v=ids[n+3],qualifier=ids[n+4],arity=ids[n+5]
      if(!natural(i)||i<=previous||i>=count||!natural(start)||start<end||!natural(row)||row<line||row>start+1||
        typeof v!=='string'||start+v.length>units||!simpleName.test(v)||typeof qualifier!=='string'||
        qualifier&&qualifier!=='?'&&!simpleName.test(qualifier)||!Number.isSafeInteger(arity)||arity< -1||arity>count||
        source!==undefined&&!source.startsWith(v,start))return
      previous=i;end=start+v.length;line=row
      const t={i,start,end,line,v,id:true,qualifier,arity}
      tokens[i]=t;identifiers.push(t)
      if(!refs.has(v))refs.set(v,[])
      refs.get(v).push(t)
    }
    for(const data of definitions){
      if(!Array.isArray(data)||data.length!==10)return
      const [at,kind,end,name,type,receiver,scopeEnd,scope,flags,parameters]=data
      if(!natural(at))return
      const token=tokens[at]
      if(!token||token.declaration||!natural(end)||end<token.end||end>units||
        !types.has(kind)&&!['method','parameter','variable','block'].includes(kind)||
        typeof name!=='string'||!qualifiedName.test(name)||name!==token.v&&!name.endsWith('.'+token.v)&&!name.endsWith('$'+token.v)||
        typeof receiver!=='string'||receiver&&!qualifiedName.test(receiver)||(kind==='method')!==!!receiver||
        !natural(scopeEnd)||scopeEnd>units||scopeEnd&&scopeEnd<token.end||
        scope!==-1&&(!natural(scope)||!tokens[scope]?.declaration)||!natural(flags)||flags>7||
        flags&&kind!=='method'||safeType(type)!==type||!Array.isArray(parameters)||parameters.length>count||
        parameters.length&&kind!=='method')return
      const params=[]
      for(const p of parameters){
        if(!Array.isArray(p)||p.length!==2||!natural(p[0])||!tokens[p[0]]||safeType(p[1])!==p[1])return
        params.push({name:tokens[p[0]].v,type:p[1],at:p[0]})
      }
      const word=token.v,args=params.map(p=>style.kt?p.name+': '+p.type:p.type+' '+p.name).join(', ')
      const signature=kind==='method'?(style.kt?'fun '+word+'('+args+'): '+type:type+' '+word+'('+args+')'):
        kind==='variable'||kind==='parameter'?word+': '+type:kind+' '+word
      const item={path,project:packageName,start:token.start,line:token.line,word,at,kind,end,name,type,params,signature,
        receiver:receiver||undefined,local:tokens[scope]?.declaration,scopeEnd:scopeEnd||undefined,
        entry:flags&1?receiver:undefined,runnable:!!(flags&1),test:!!(flags&2),junit:!!(flags&4)}
      token.declaration=item;decls.push(item)
    }
    for(const data of uses){
      if(!Array.isArray(data)||data.length!==4)return
      const [name,start,end,line]=data
      if(typeof name!=='string'||!importName.test(name)||!natural(start)||!natural(end)||end<=start||
        end>units||!natural(line)||line<1||line>start+1)return
      imports.push({name,path,start,end,line})
    }
    const symbols=decls.filter(d=>d.kind!=='variable'&&d.kind!=='parameter')
    return {path,units,rev:doc.rev,cached:true,style,packageName,imports,decls,symbols,tokens,identifiers,refs,problems:[]}
  }

  // Indexes are owned by a mounted workspace. A file record is immutable and
  // may also be in a cancelled, unpublished index. Never store slots on it.
  function combine(files){
    const db={files:new Map(),sources:Object.create(null),symbols:[],slots:new Map(),names:new Map(),
      problems:[],entries:[],tests:[],references:new Map(),receivers:new Map(),prefixes:new Map(),
      units:0,tokens:0,builds:0,kotlinFiles:0,
      get gradle(){return this.builds>0},get maven(){return this.files.has('pom.xml')},get kotlin(){return this.kotlinFiles>0}}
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
      db.units-=prior.units??db.sources[path].length
    }
    if(file){
      db.files.set(path,file)
      db.sources[path]=source;db.units+=file.units??source.length
      contribute(db,file,true)
    }else{
      db.files.delete(path);delete db.sources[path]
    }
    return true
  }
  // Search the indexed declarations (including unloaded cache entries), never
  // all the source texts. Keep the best 80 as we go and yield between batches
  // so rapidly typing a new query can discard a broad search mid-flight.
  let symbolRanks
  async function querySymbols(db,input,methods,path,active=()=>true){
    if(!active())return
    let query=input.trim().slice(0,256)
    const suffix=query.match(/:(\d+)$/),line=suffix?Math.max(1,Math.min(10000000,+suffix[1])):0
    if(suffix)query=query.slice(0,suffix.index).trimEnd()
    let args=null
    if(methods){
      const start=query.indexOf('('),stop=query.lastIndexOf(')')
      if(start>=0&&stop>=start){
        args=query.slice(start+1,stop).replace(/\s+/g,'').toLowerCase()
        query=query.slice(0,start).trimEnd()+' '+query.slice(stop+1)
      }else if(start>=0)query=query.slice(0,start)
    }
    const [pattern,...terms]=query.toLowerCase().trim().split(/\s+/)
    const qualified=pattern.replace(/[$#]/g,'.'),dot=qualified.lastIndexOf('.')
    const owner=qualified.slice(0,Math.max(0,dot)),name=qualified.slice(dot+1)
    const pieces=name.includes('*')?name.split('*').filter(Boolean):null
    function spelling(word){
      if(!name)return 0
      const value=word.toLowerCase()
      if(value===name)return 0
      if(value.startsWith(name))return 1
      if(pieces){
        let from=0
        for(const piece of pieces){
          const at=value.indexOf(piece,from)
          if(at<0)return -1
          from=at+piece.length
        }
        return 2
      }
      if(value.length<name.length)return -1
      if(value.includes(name))return 3
      let i=0,initials=true
      for(const ch of name){
        const at=value.indexOf(ch,i)
        if(at<0)return -1
        if(at>0&&value[at]===word[at]&&word[at-1]!=='_')initials=false
        i=at+ch.length
      }
      return initials?2:4
    }
    symbolRanks??=Array.from({length:5},(_,i)=>[cr('jvm.symbolRank',i,true,true),
      cr('jvm.symbolRank',i,false,true),cr('jvm.symbolRank',i,false,false)])
    const pkg=db.files.get(path)?.packageName,top=[]
    const cmp=(a,b)=>a===b?0:a<b?-1:1
    const compare=(a,b)=>a.rank-b.rank||cmp(a.d.word,b.d.word)||cmp(a.d.name,b.d.name)||
      cmp(a.d.path,b.d.path)||a.d.start-b.d.start
    let count=0,began=performance.now()
    for(let i=0;i<db.symbols.length;i++){
      if((i&255)===255&&performance.now()-began>5){
        await new Promise(resolve=>setTimeout(resolve,0))
        if(!active())return
        began=performance.now()
      }
      const d=db.symbols[i]
      if(methods?d.kind!=='method':!types.has(d.kind))continue
      const quality=spelling(d.word)
      if(quality<0)continue
      if(owner){
        const actual=d.name.slice(0,-d.word.length-1).replaceAll('$','.').toLowerCase()
        if(actual!==owner&&!actual.endsWith('.'+owner))continue
      }
      if(args!==null&&d.params.map(p=>p.type).join(',').replace(/\s+/g,'').toLowerCase()!==args)continue
      if(terms.length){
        const detail=(d.path+' '+d.name+' '+d.signature).toLowerCase()
        if(!terms.every(term=>detail.includes(term)))continue
      }
      count++
      const row={d,rank:symbolRanks[quality][path===d.path?0:d.project===pkg?1:2]}
      if(top.length===80&&compare(row,top[79])>=0)continue
      let lo=0,hi=top.length
      while(lo<hi){
        const mid=(lo+hi)>>1
        if(compare(row,top[mid])<0)hi=mid
        else lo=mid+1
      }
      top.splice(lo,0,row)
      if(top.length>80)top.pop()
    }
    if(active())return {items:top.map(row=>row.d),total:count,line}
  }
  // Join javac/K2 offsets onto existing tokens. A partially matched group never
  // supplies rename edits. A changed generation invalidates the whole table.
  // Validate every tuple before touching the previous compiler index.
  // 0 and 1 are read-only / renameable methods, 2 and 3 are renameable /
  // read-only variables, 4 and 5 are renameable / read-only types. A third
  // coordinate denotes an import shared by multiple overloads.
  function validPacket(packet,linked=false){
    const {files,methods,language,signatures=[],bodies=[],movable=[]}=packet||{}
    if((linked?language!=='JVM':!['Kotlin','Java'].includes(language))||!Array.isArray(files)||!files.length||!Array.isArray(methods))return false
    const suffix=linked?/\.(kt|java)$/:language==='Kotlin'?/\.kt$/:/\.java$/
    if(new Set(files).size!==files.length||files.some(path=>typeof path!=='string'||!suffix.test(path)))return false
    for(const row of methods){
      if(!Array.isArray(row)||row.length<2||![0,1,2,3,4,5].includes(row[0]))return false
      for(let i=1;i<row.length;i++){
        const point=row[i]
        if(!Array.isArray(point)||!Number.isSafeInteger(point[0])||!files[point[0]]||!Number.isSafeInteger(point[1])||
          point[1]<0||!(point.length===2||point.length===3&&i>1&&row[0]<2&&point[2]===1))return false
      }
    }
    if(!Array.isArray(signatures)||signatures.length>methods.length)return false
    const offset=x=>Number.isSafeInteger(x)&&x>=0,flag=x=>x===0||x===1,declared=new Set()
    if(packet.contracts!==undefined||packet.overrides!==undefined||packet.hierarchy!==undefined){
      const roles=new Map(methods.map(row=>[row[1].join(),row[0]]))
      if(roles.size!==methods.length)return false
      for(const key of ['contracts','overrides','hierarchy']){
        const links=packet[key]===undefined?[]:packet[key]
        const contract=key==='contracts'
        if(!Array.isArray(links)||links.length>(contract?methods.length:200000))return false
        const seen=new Set()
        for(const edge of links){
          if(!Array.isArray(edge)||edge.length!==(contract?5:4)||!edge.every(offset))return false
          const a=edge.slice(0,2).join(),b=edge.slice(2,4).join()
          const child=roles.get(a),parent=roles.get(b),id=contract?a:edge.join()
          if(a===b||seen.has(id)||child===undefined||parent===undefined||
            (key==='hierarchy'?child<4:child>1)||(key==='overrides'?parent>1:parent<4)||
            contract&&(edge[0]!==edge[2]||edge[4]>7||(edge[4]&5)===5))return false
          seen.add(id)
        }
      }
    }
    if(packet.placement!==undefined){
      const row=packet.placement
      if(!packet.selection||!Array.isArray(row)||row.length!==3||!row.every(offset)||
        row[0]>=row[1]||row[2]>2||row[0]>packet.selection?.[0]?.[1]||row[1]<packet.selection?.[0]?.[2])return false
    }
    if(packet.constants!==undefined){
      if(!Array.isArray(packet.constants)||packet.constants.length>methods.length)return false
      for(const row of packet.constants){
        if(!Array.isArray(row)||row.length!==7||!row.every(offset)||!files[row[0]]||
          row[2]>=row[1]||row[1]>=row[4]||row[4]>=row[5]||row[5]>row[3]||row[6]<1||row[6]>9)return false
      }
    }
    if(packet.selection!==undefined){
      const items=packet.selection,head=items?.[0]
      if(!Array.isArray(items)||items.length>513||!Array.isArray(head)||head.length!==4||!head.every(offset)||
        !files[head[0]]||head[2]<=head[1]||head[2]-head[1]>16384||head[3]<1||head[3]>9)return false
      let last=head[1]-1
      for(const row of items.slice(1)){
        if(!Array.isArray(row)||row.length!==2||!row.every(offset)||row[0]<=last||row[0]>=head[2]||row[1]>9)return false
        last=row[0]
      }
    }
    if(!Array.isArray(bodies)||bodies.length>methods.length||!Array.isArray(movable)||
      movable.length>files.length||movable.some(index=>!offset(index)||!files[index]))return false
    for(const row of bodies){
      if(!Array.isArray(row)||row.length!==5||!row.every(offset)||!files[row[0]]||row[4]>127||
        row[2]>row[1]||row[1]>=row[3]||declared.has(row.slice(0,2).join()))return false
      declared.add(row.slice(0,2).join())
    }
    declared.clear()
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
        const seen=new Set(),positional=files[site[0]].endsWith('.java')||files[call[0]].endsWith('.java')
        for(const a of call.slice(4)){
          if(!Array.isArray(a)||a.length!==5||!a.every(offset)||a[2]>=params.length-2||seen.has(a[2])||
            !flag(a[3])||!flag(a[4])||positional&&(a[4]!==0||a[2]!==seen.size))return false
          seen.add(a[2])
        }
      }
    }
    return true
  }
  // Both compilers must describe the same snapshot. K2 gives Java references
  // by declaration offset. javac sees compiled Kotlin, so those links use the
  // JVM owner's binary name and exact parameter descriptor supplied by K2.
  // Create new tuples instead of mutating the packets kept for the next check.
  function joinPackets(packets){
    if(!Array.isArray(packets)||!packets.length||packets.length>2||packets.some(p=>!validPacket(p)))return
    if(packets.length===1)return !packets[0].interop?packets[0]:undefined
    const java=packets.find(p=>p.language==='Java'),kotlin=packets.find(p=>p.language==='Kotlin')
    if(!java||!kotlin||packets.some(p=>p.interop?.version!==1||!Array.isArray(p.interop.foreign))||
      !Array.isArray(kotlin.interop.exports))return
    const files=java.files.concat(kotlin.files),methods=[],bodies=[],signatures=new Map(),declarations=new Map(),exportable=new Set()
    const contracts=[],hierarchy=[],overrides=[],blocked=new Set()
    const shift=(p,n)=>[p[0]+n,...p.slice(1)]
    const offset=java.files.length
    const isPoint=(s,files)=>Array.isArray(s)&&s.length===2&&s.every(i=>Number.isSafeInteger(i)&&i>=0)&&!!files[s[0]]
    const isKey=k=>typeof k==='string'&&k.length>0&&k.length<=131072&&/^[A-Za-z0-9+/]+={0,2}$/.test(k)
    for(const packet of [java,kotlin]){
      const n=packet===java?0:offset
      for(const body of packet.bodies||[])bodies.push(shift(body,n))
      const include=(records,dest)=>{
        for(const [a,b,c,d,...rest] of records||[])dest.push([a+n,b,c+n,d,...rest])
      }
      include(packet.contracts,contracts);include(packet.hierarchy,hierarchy);include(packet.overrides,overrides)
      for(const [flag,...points] of packet.methods){
        const row=[flag,...points.map(p=>shift(p,n))],key=row[1].join()
        if(declarations.has(key))return
        if(n&&flag===1){exportable.add(row);row[0]=0} // Require an explicit, supported JVM mapping.
        declarations.set(key,row);methods.push(row)
      }
      for(const [site,params,...calls] of packet.signatures||[]){
        const point=shift(site,n),key=point.join()
        if(!declarations.has(key))return
        signatures.set(key,[point,params,...calls.map(c=>shift(c,n))])
      }
    }
    const exported=new Map()
    for(const pair of kotlin.interop.exports){
      if(!Array.isArray(pair)||pair.length!==2||!isKey(pair[0])||!isPoint(pair[1],kotlin.files))return
      const [name,site]=pair,row=declarations.get(shift(site,offset).join())
      if(!exportable.delete(row))return
      if(exported.has(name)){
        const other=exported.get(name)
        if(other)other[0]=0
        exported.set(name,null)
      }else{exported.set(name,row);row[0]=1}
    }
    // A read-only interface declaration also needs a JVM descriptor to link
    // an override or a call from Java. It does not become editable alone.
    const domain=new Map()
    if(kotlin.interop.members!==undefined&&!Array.isArray(kotlin.interop.members))return
    for(const pair of kotlin.interop.members||[]){
      if(!Array.isArray(pair)||pair.length!==2||!isKey(pair[0])||!isPoint(pair[1],kotlin.files))return
      const [name,site]=pair,row=declarations.get(shift(site,offset).join())
      if(!row||[2,3].includes(row[0]))return
      if(domain.has(name)){
        const other=domain.get(name)
        if(other)blocked.add(other)
        blocked.add(row);domain.set(name,null)
      }else domain.set(name,row)
    }
    const linked=new Set(),relations=new Set()
    for(const source of [java,kotlin]){
      const n=source===java?0:offset
      const destination=dest=>n?declarations.get(dest.join()):domain.has(dest)?domain.get(dest):exported.get(dest)
      if(source.interop.parents!==undefined&&!Array.isArray(source.interop.parents))return
      for(const edge of source.interop.parents||[]){
        if(!Array.isArray(edge)||edge.length!==3||![0,1].includes(edge[0])||!isPoint(edge[1],source.files)||
          (n?!isPoint(edge[2],java.files):!isKey(edge[2])))return
        const [method,site,dest]=edge,child=declarations.get(shift(site,n).join()),parent=destination(dest)
        if(!child)return
        if(!parent){if(method)blocked.add(child);continue}
        const link=child[1].concat(parent[1]),key=link.join()
        if(!relations.has(key))(method?overrides:hierarchy).push(link)
        relations.add(key)
      }
      // Cross-language types use the JVM binary name in Java and the source
      // declaration site in Kotlin. They can be navigated from either side
      // without enabling a file rename on incomplete mixed-language evidence.
      const types=source.interop.types===undefined?[]:source.interop.types
      if(!Array.isArray(types)||types.length>200000)return
      for(const group of types){
        if(!Array.isArray(group)||group.length!==2)return
        const [dest,sites]=group
        if((n?!isPoint(dest,java.files):!isKey(dest))||!Array.isArray(sites)||!sites.length||sites.length>200000)return
        const row=destination(dest)
        if(row&&(![4,5].includes(row[0])||linked.has(row)))return
        if(row)linked.add(row)
        for(const site of sites){
          if(!isPoint(site,source.files))return
          if(row)row.push(shift(site,n))
        }
      }
      for(const group of source.interop.foreign){
        if(!Array.isArray(group)||group.length!==4)return
        const [dest,eligible,sites,calls]=group
        if(![0,1].includes(eligible)||!Array.isArray(sites)||!(calls===null||Array.isArray(calls))||
          (n?!isPoint(dest,java.files):!isKey(dest)))return
        const row=destination(dest)
        if(!row)continue // SDK, dependency or unsupported declaration.
        if(row[0]>=2||linked.has(row))return
        linked.add(row)
        if(!eligible){row[0]=0;blocked.add(row)}
        for(const site of sites){
          if(!Array.isArray(site)||!isPoint(site.slice(0,2),source.files))return
          row.push(shift(site,n))
        }
        const key=row[1].join(),signature=signatures.get(key)
        if(!signature)continue
        if(!calls){signatures.delete(key);continue}
        for(const call of calls){
          if(!Array.isArray(call)||!isPoint(call.slice(0,2),source.files))return
          signature.push(shift(call,n))
        }
      }
    }
    for(const row of contracts){
      const decl=declarations.get(row.slice(0,2).join())
      if(blocked.has(decl)){row[4]=row[4]&2|4;decl[0]=0}
    }
    const result={language:'JVM',files,methods,bodies,contracts,hierarchy,overrides,signatures:[...signatures.values()]}
    result.constants=[...(java.constants||[]),...(kotlin.constants||[]).map(row=>shift(row,offset))]
    if(java.placement||kotlin.placement)result.placement=java.placement||kotlin.placement
    if(java.selection&&kotlin.selection)return
    if(java.selection)result.selection=java.selection
    if(kotlin.selection)result.selection=[shift(kotlin.selection[0],offset),...kotlin.selection.slice(1)]
    return validPacket(result,true)?result:undefined
  }
  function bindMethods(db,packets,current){
    const byFile=new Map(),byMethod=new Map(),templates=new Map()
    const packet=joinPackets(Array.isArray(packets)?packets:[packets])
    if(!packet)return
    const mixed=packet.language==='JVM',kt=packet.language==='Kotlin',compiler=mixed?'javac + K2':kt?'K2':'javac'
    const files=packet.files.map(path=>db.files.get(path))
    if(new Set(files).size!==files.length||files.some(f=>!f)||
      files.length!==[...db.files.keys()].filter(p=>/\.(kt|java)$/.test(p)).length)return
    let methods=0,variables=0
    for(const [flag,...points] of packet.methods){
      let target
      const sites=[],inside=[],variable=flag===2||flag===3,type=flag>=4
      for(const [index,start,shared] of points){
        const f=files[index]
        let token=at(f,start)
        if(!token&&target&&f.style.kt){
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
        if((type?!['class','interface'].includes(target?.kind):variable?!['variable','parameter'].includes(target?.kind):target?.kind!=='method')||token.v!==target.word)break
        sites.push({path:f.path,start,end:token.end,line:token.line,sharedImport:shared===1})
      }
      if(!sites.length||sites.length!==points.length)continue
      sites.sort((a,b)=>a.path.localeCompare(b.path)||a.start-b.start)
      const property=mixed&&target.path.endsWith('.java')&&/^(get|set|is)[A-Z]/.test(target.word)
      const binding={target,sites,compiler,rename:(flag===1&&!property)||flag===2||flag===4&&!mixed,mixed}
      if(variable)variables++
      else if(!type)methods++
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
    for(const [index,offset,start,end,bits] of packet.bodies||[]){
      const path=files[index].path,item=byFile.get(path)?.get(offset)
      if(item&&item.target.start===offset&&item.target.path===path&&
        end<=db.sources[path]?.length&&end>=offset+item.target.word.length)
        item.body={start,end,static:!!(bits&1),private:!!(bits&2),public:!!(bits&4),local:!!(bits&8),movable:!!(bits&16),abstract:!!(bits&32),intHelper:!!(bits&64)}
    }
    for(const row of packet.signatures||[]){
      const [index,start]=row[0],path=files[index].path
      const item=byFile.get(path)?.get(start)
      if(item?.target.kind==='method'&&item.target.path===path&&item.target.start===start)
        item.signature={files:packet.files,row}
    }
    const table={byFile,byMethod,current,compiler,templates,methods,variables,packet}
    linkHierarchy(table)
    if(mixed||kt)db.k2=table
    if(mixed||!kt)db.javac=table
  }
  // Edges come from compiler identities, never class or method names alone.
  // Keep the graph separate from the disk cache and discard it as soon as
  // a file changes. Only source declarations have navigable coordinates.
  function linkHierarchy({packet,byFile}){
    const declared=(file,offset)=>{
      const path=packet.files[file],item=byFile.get(path)?.get(offset)
      return item?.target.path===path&&item.target.start===offset?item:undefined
    }
    for(const [file,offset,ownerFile,point,flags] of packet.contracts||[]){
      const item=declared(file,offset),owner=declared(ownerFile,point)
      if(!item)continue
      const property=item.mixed&&item.target.path.endsWith('.java')&&/^(get|set|is)[A-Z]/.test(item.target.word)
      item.contract={owner,editable:!!(owner&&(flags&1)&&!property),abstract:!!(flags&2),external:!!(flags&4)}
      if(item.contract.external)item.rename=false
      if(owner)(owner.members??=[]).push(item)
    }
    for(const relation of ['hierarchy','overrides']){
      for(const [a,b,c,d] of packet[relation]||[]){
        const child=declared(a,b),parent=declared(c,d),method=relation==='overrides'
        if(method){
          if(child)child.rename=false
          if(parent)parent.rename=false
        }
        if(!child||!parent||method&&child.target.word!==parent.target.word){
          if(child)child.incomplete=true
          if(parent)parent.incomplete=true
          continue
        }
        ;(child.parents??=new Set()).add(parent)
        ;(parent.children??=new Set()).add(child)
      }
    }
  }
  function walkHierarchy(root,directions){
    const seen=new Set([root]),queue=[{item:root,depth:0}]
    for(let i=0;i<queue.length;i++){
      const {item,depth}=queue[i]
      for(const direction of directions)for(const next of item[direction]||[]){
        if(seen.has(next))continue
        queue.push({item:next,depth:depth+1})
        seen.add(next)
      }
    }
    return queue
  }
  function hierarchy(item,concrete=false){
    if(!item||!['class','interface','method'].includes(item.target.kind))
      throw Error('Select a project class, interface or method declaration, or one of its resolved uses.')
    const method=item.target.kind==='method'
    const parents=concrete?[]:walkHierarchy(item,['parents']).slice(1)
    const children=walkHierarchy(item,['children']).slice(1).filter(({item})=>!concrete||
      (method?item.contract&&!item.contract.abstract:item.target.kind==='class'&&item.body&&!item.body.abstract))
    const members=method||concrete?[]:Array.from(item.members||[],item=>({item,depth:0}))
    return {parents,children,members,method}
  }
  function family(binding){
    if(binding?.target.kind!=='method'||!binding.children&&!binding.parents)return
    const members=walkHierarchy(binding,['parents','children']).map(x=>x.item)
    const complete=!members.some(x=>x.incomplete||x.contract?.external)
    const supported=members.every(x=>x.contract?.editable&&x.target.word===binding.target.word&&
      !x.sites.some(s=>s.sharedImport)&&!x.target.junit&&!x.target.runnable)
    return {mode:cr('jvm.familyMode',members.length,complete,supported),members,sites:members.flatMap(x=>x.sites)}
  }
  function binding(db,file,token){
    const table=file.style.java?db.javac:db.k2
    return token&&table?.current()?table.byFile.get(file.path)?.get(token.start):undefined
  }
  // Record where unchanged source spans land. Checking the new method alone
  // can miss an inner call or variable which still compiles under a different
  // binding. Project each retained declaration and its references separately.
  function transform(db,target){
    const copies=new Map(),edits=Object.create(null),changed=new Set()
    function spans(path){
      if(!copies.has(path))copies.set(path,[])
      return copies.get(path)
    }
    function begin(path){
      const source=db.sources[path],chunks=[]
      if(typeof source!=='string'||db.files.get(path)?.cached)throw Error('Load the source and sync before refactoring.')
      let length=0
      spans(path)
      const write=text=>{chunks.push(text);length+=text.length}
      const copy=(from,to,fromPath=path)=>{
        if(from===to)return
        const input=db.sources[fromPath]
        if(typeof input!=='string'||from<0||to<from||to>input.length)throw Error('Invalid source range. Sync the project and retry.')
        spans(fromPath).push([from,to,length-from,path])
        changed.add(fromPath)
        write(input.slice(from,to))
      }
      const finish=()=>{
        const result=chunks.join('')
        if(result!==source)edits[path]=result
      }
      return {source,copy,write,finish,get position(){return length}}
    }
    function project({path,start}){
      const spans=copies.get(path)
      if(!spans)return path+'\0'+start
      if(changed.delete(path)){
        spans.sort((a,b)=>a[0]-b[0])
        for(let i=1;i<spans.length;i++)if(spans[i-1][1]>spans[i][0])
          throw Error('Two edits overlap. Change one declaration at a time.')
      }
      let lo=0,hi=spans.length
      while(lo<hi){const m=(lo+hi)>>>1;if(spans[m][1]<=start)lo=m+1;else hi=m}
      const span=spans[lo]
      if(span&&span[0]<=start)return span[3]+'\0'+(start+span[2])
    }
    function peers(){
      const table=target.path.endsWith('.kt')?db.k2:db.javac
      if(!table?.current())return
      const claims=new Map()
      // Retain claims even for declarations the lightweight syntax index
      // cannot display, such as references inside a complex string template.
      const {files,methods}=table.packet
      const position=([file,start])=>({path:files[file],start})
      for(const row of methods){
        const item=position(row[1])
        if(item.path===target.path&&item.start===target.start)continue
        const decl=project(item)
        if(!decl)continue // Removed parameter.
        const sites=row.slice(1).map(s=>project(position(s))).filter(Boolean)
        claims.set(decl,sites)
      }
      return claims
    }
    return {edits,begin,peers,project}
  }
  // A family edit must preserve every source reference and override in the
  // compiler's graph. Recompilation alone can silently rebind an overload.
  function projectedGraph(packet,project,membersOnly=false){
    const fingerprints=new Set()
    const at=(file,offset)=>project(packet.files[file],offset)
    for(const [flags,decl,...refs] of packet.methods){
      if(membersOnly&&(flags===2||flags===3))continue
      const owner=at(...decl)
      if(!owner)return
      const sites=refs.map(ref=>at(...ref))
      if(sites.some(s=>!s))return
      fingerprints.add(JSON.stringify(['declaration',owner,flags,refs.length]))
      sites.forEach((site,i)=>fingerprints.add(JSON.stringify(['use',owner,site,refs[i][2]||0])))
    }
    for(const relation of ['contracts','overrides','hierarchy']){
      for(const [a,b,c,d,bits] of packet[relation]||[]){
        const child=at(a,b),base=at(c,d)
        if(!child||!base)return
        fingerprints.add(JSON.stringify([relation,child,base,bits]))
      }
    }
    return fingerprints
  }
  function familyPlan(db,binding,replacement){
    const {target}=binding,table=target.path.endsWith('.kt')?db.k2:db.javac
    const group=family(binding)
    if(!table?.current()||table.byMethod.get(target)!==binding||group?.mode!=='verify')
      throw Error('This override family is incomplete or changed. Sync and check the hierarchy again.')
    if(!/^[A-Za-z_]\w*$/.test(replacement)||db.names.has(replacement)||
      group.members.some(x=>db.files.get(x.target.path)?.style.keywords.has(replacement)))
      throw Error('Choose a new method name valid in all affected languages.')
    const build=transform(db,target),positions=new Map(),byFile=new Map()
    for(const site of group.sites){
      if(!byFile.has(site.path))byFile.set(site.path,[])
      byFile.get(site.path).push(site)
    }
    for(const [path,sites] of byFile){
      const out=build.begin(path)
      let cursor=0
      for(const site of sites.sort((a,b)=>a.start-b.start)){
        if(site.start<cursor||out.source.slice(site.start,site.end)!==target.word)
          throw Error('An override or caller changed. Sync and repeat the rename.')
        out.copy(cursor,site.start)
        positions.set(path+'\0'+site.start,path+'\0'+out.position)
        out.write(replacement)
        cursor=site.end
      }
      out.copy(cursor,out.source.length)
      out.finish()
    }
    const graph=projectedGraph(table.packet,(path,start)=>positions.get(path+'\0'+start)||build.project({path,start}))
    if(!graph)throw Error('Could not verify every method and caller. Sync and repeat the rename.')
    return {edits:build.edits,family:graph,files:new Set(table.packet.files),
      proof:group.members.length+' related declarations · project callers and overrides verified · check external callers'}
  }
  function methodSpan(db,binding){
    const {target,body}=binding,source=db.sources[target.path]
    if(!body||typeof source!=='string'||body.start>target.start||body.end<target.start+target.word.length||
      body.end>source.length||source.slice(target.start,target.start+target.word.length)!==target.word)
      throw Error('The compiler could not verify this method’s source range. Sync and try again.')
    let {start,end}=body
    // The Kotlin PSI can include KDoc. javac starts after the Javadoc.
    // Carry the adjacent documentation, leaving unrelated comments in place.
    let p=start
    while(p>0&&/[ \t\r\n]/.test(source[p-1]))p--
    if(source.slice(p-2,p)==='*/'&&!source.slice(start).startsWith('/**')){
      const comment=source.lastIndexOf('/*',p-2)
      if(comment>=0&&source.startsWith('/**',comment)&&source.indexOf('*/',comment+2)===p-2&&
        !/\n[ \t]*\r?\n/.test(source.slice(p,start)))start=comment
    }
    const line=source.lastIndexOf('\n',start-1)+1
    const standalone=/^[ \t]*$/.test(source.slice(line,start))
    let from=standalone?line:start,to=end
    if(source[to]===';'&&target.path.endsWith('.kt'))to++
    while(to<source.length&&/[ \t]/.test(source[to]))to++
    if(standalone){
      if(source.startsWith('\r\n',to))to+=2
      else if(source[to]==='\n')to++
      else if(to<source.length)from=start
    }
    return {start,end,from,to}
  }
  // The editor requests one exact AST node from javac/K2. Only primitive
  // operations over already computed locals and parameters are eligible.
  // Passing a field, getter, call or mutation could change evaluation order.
  function extractionInfo(db,selection){
    const {path,start,end}=selection,file=db.files.get(path),kt=file?.style.kt,table=kt?db.k2:db.javac
    const source=db.sources[path],packet=table?.packet,head=packet?.selection?.[0]
    if(!file||file.cached||!table?.current()||!head||packet.files[head[0]]!==path||
      head[1]!==start||head[2]!==end||end>source?.length)
      throw Error('Select a complete expression with a primitive or text result. Check that it compiles.')
    const binding=[...table.byMethod.values()].filter(b=>b.target.path===path&&b.target.kind==='method'&&
      b.body&&b.target.start<start&&end<=b.body.end).sort((a,b)=>b.body.start-a.body.start)[0]
    if(!binding||binding.body.local)throw Error('Select an expression in a regular method or top-level function.')
    const value=source.slice(start,end)
    if(/\+\+|--|[^<>!=]=(?!=)|\\u/.test(value.replace(/={2,3}/g,' ')))
      throw Error('Extract a calculation without assignments, increments or escaped source characters.')
    const tokens=file.tokens.filter(t=>start<=t.start&&t.end<=end)
    if(!tokens.length||tokens[0].start!==start||tokens.at(-1).end!==end)
      throw Error('Select the entire calculation, without surrounding comments or whitespace.')
    const types=new Map(packet.selection.slice(1)),captures=new Map(),uses=[]
    const unavailable='Select arithmetic, text or boolean operations on non-null primitive or text locals and parameters.'
    for(const token of tokens){
      if(token.color==='num'&&token.v!=='null'||token.color==='str'&&
        !(kt&&token.v.includes('$'))&&!token.v.startsWith('"""')||
        token.v.length===1&&'+-*/%()!<>=&|^~?:'.includes(token.v))continue
      if(!token.id||!types.get(token.start))throw Error(unavailable)
      const target=table.byFile.get(path)?.get(token.start)?.target
      if(!target||target.path!==path||!['parameter','variable'].includes(target.kind)||
        target.start<=binding.target.start||target.start>=start||target.word!==token.v||
        !/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(token.v))throw Error(unavailable)
      const code=types.get(token.start)
      if(!captures.has(target))captures.set(target,{target,code,type:cr('jvm.extractionType',kt,code)})
      const capture=captures.get(target)
      if(capture.code!==code)throw Error('This variable changes type in the selection. Extract a smaller expression.')
      uses.push({token,capture})
    }
    if(captures.size>32)throw Error('Extract a smaller calculation with at most 32 inputs.')
    const result=cr('jvm.extractionType',kt,head[3])
    return {binding,table,kt,selection,captures:[...captures.values()],uses,result,typeCode:head[3]}
  }
  function localPlan(db,info,name){
    const {table,kt,selection,uses,result,typeCode}=info,{path,start,end}=selection
    const style=db.files.get(path)?.style,placement=table.packet.placement
    if(!table.current())throw Error('Source changed. Repeat the extraction.')
    if(!placement)throw Error('Select a return value or local initializer inside a block. Avoid conditional or earlier side effects.')
    if(!/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name)||style.keywords.has(name)||style.types.has(name)||name==='_')
      throw Error('Use a variable name beginning with a letter or underscore.')
    if(db.files.get(path).tokens.some(t=>t.v===name))
      throw Error('Choose a new name. '+name+' already appears in this file.')
    const [statement,stop,kind]=placement,build=transform(db,{path}),out=build.begin(path),{source}=out
    if(statement>=start||stop>source.length||stop<end||kind&&(!kt||stop!==end||!/^=\s*$/.test(source.slice(statement,start))))
      throw Error('Could not verify the containing statement. Select a simpler calculation.')
    const prefix=cr('jvm.localBinding',kt,name,result)
    const point=offset=>path+'\0'+offset
    const line=source.lastIndexOf('\n',statement-1)+1,indent=/^[ \t]*/.exec(source.slice(line))[0]
    const split=source.slice(line,statement)===indent
    const newline=source.includes('\r\n')?'\r\n':'\n'
    const nested=indent+(indent.includes('\t')?'\t':'    ')
    if(kind){
      const head=source.slice(0,statement).trimEnd().length
      out.copy(0,head)
      out.write((kind===2?': '+result:'')+' {'+newline+nested)
    }else out.copy(0,statement)
    const declaration=point(out.position+(kt?4:prefix.length-name.length-3))
    out.write(prefix)
    const expression={path,start:out.position}
    const references=uses.map(({token,capture})=>[out.position+(token.start-start),capture.code])
    out.copy(start,end)
    expression.end=out.position
    if(kind)out.write(newline+nested+'return ')
    else{
      if(!kt||!split)out.write(';')
      out.write(split?newline+indent:' ')
      out.copy(statement,start)
    }
    const use=point(out.position)
    out.write(name)
    if(kind)out.write(newline+indent+'}')
    out.copy(end,source.length)
    out.finish()
    return {edits:build.edits,declaration,expected:new Set([declaration,use]),files:new Set(table.packet.files),
      flag:2,peers:build.peers(),selection:expression,typeCode,references,result,
      proof:'compiled and confirmed '+result+' initializer and local reference'}
  }
  function inlinePlan(db,binding){
    if(!binding?.rename||binding.target.kind!=='variable')throw Error('Choose an immutable local declaration or one of its uses.')
    const {target,sites}=binding,{path,start,word}=target,file=db.files.get(path),kt=file.style.kt
    const table=kt?db.k2:db.javac
    if(!table?.current())throw Error('Sync the current sources before inlining.')
    const {files,constants}=table.packet
    const row=constants?.find(([index,offset])=>files[index]===path&&offset===start)
    if(!row)throw Error('Choose a final Java local initialized with a literal calculation or a Kotlin val initialized with a literal.')
    const [,,begin,stop,first,last,code]=row
    const build=transform(db,target),out=build.begin(path),{source}=out
    const literal=source.slice(first,last),uses=sites.filter(s=>s.path!==path||s.start!==start)
    if(!uses.length)throw Error('This constant has no uses to inline.')
    if(stop>source.length||last-first>16384||uses.length*(last-first)>512000||
        source.slice(start,start+word.length)!==word||!/^\s*=\s*$/.test(source.slice(start+word.length,first).replace(/^\s*:\s*[\w.]+/,''))
        ||/\/[/*]|\\u|"""/.test(source.slice(begin,stop)))
      throw Error('Choose a small declaration without embedded comments or escaped source tokens.')
    let from=begin,to=stop
    if(kt&&source[to]===';')to++
    const line=source.lastIndexOf('\n',from-1)+1
    const tail=/^[ \t]*(?:\r?\n|$)/.exec(source.slice(to))
    if(tail&&/^[ \t]*$/.test(source.slice(line,begin))){
      from=line
      to+=tail[0].length
    }else while(/[ \t]/.test(source[to]||''))to++
    out.copy(0,from)
    const replacement=cr('jvm.inlineLiteral',kt,literal,code)
    for(const use of uses){
      const token=at(file,use.start)
      if(use.path!==path||use.start<to||use.end>source.length||token?.v!==word||token.start!==use.start||
          token.end!==use.end||source.slice(use.start,use.end)!==word)
        throw Error('Inlining requires ordinary references in this file. Check string templates and escaped names.')
      out.copy(to,use.start)
      out.write(replacement)
      to=use.end
    }
    out.copy(to,source.length)
    out.finish()
    return {edits:build.edits,files:new Set(files),deleted:true,expected:new Set(),peers:build.peers(),
      proof:'compiled after replacing '+uses.length+' local '+(uses.length===1?'reference':'references')}
  }
  function inlineMethodPlan(db,binding){
    const reason='Choose a private static Java method or private top-level Kotlin function over integers.'
    if(!binding?.rename||binding.target.kind!=='method'||family(binding))throw Error(reason)
    const {target,body}=binding,{path}=target,file=db.files.get(path),source=db.sources[path]
    const kt=file.style.kt,table=kt?db.k2:db.javac
    if(!table?.current()||table.byMethod.get(target)!==binding)throw Error('Sync the current sources before inlining.')
    const eligible=body?.intHelper&&body.private&&body.static&&!body.local&&!!binding.signature
    if(!eligible)throw Error(reason)
    const {header,parameters,calls}=signatureInfo(db,binding),span=methodSpan(db,binding)
    const clean=text=>!/(?:\/[/*]|\\u|\+\+|--|@)/.test(text)
    const bounded=span.end-span.start<=4096&&calls.length<=512&&parameters.length<=32
    const pure=calls.every(c=>c.path===path&&c.items.every(item=>item.harmless))
    const mode=cr('jvm.inlineMethodMode',eligible,calls.length,pure,bounded)
    if(mode==='unused')throw Error('No direct calls to inline. Use Safe Delete to remove an unused helper.')
    if(mode==='effects')throw Error('Calls must use simple integer inputs in this file. Store side effects in separate statements first.')
    if(mode!=='verify')throw Error('Inline a smaller helper with at most 32 parameters and 512 calls.')
    const unsupported='Choose a single return expression with only integer literals, parameters, parentheses, +, − and ×.'
    const after=source.slice(header.close+1,span.end)
    const expr=kt?(after.match(/^\s*(?::\s*(?:kotlin\.)?Int\s*)?=\s*([\s\S]+?)\s*$/)||
      after.match(/^\s*:\s*(?:kotlin\.)?Int\s*\{\s*return\s+([\s\S]+?)\s*;?\s*\}\s*$/)):
      after.match(/^\s*\{\s*return\s+([\s\S]+?)\s*;\s*\}\s*$/)
    const prefix=source.slice(span.start,target.start).trim()
    if(!expr||!clean(source.slice(span.start,span.end))||
      !(kt?/^private\s+fun$/:/^(?:private\s+static|static\s+private)\s+int$/).test(prefix))throw Error(unsupported)
    const expression=expr[1],start=header.close+1+after.lastIndexOf(expression),end=start+expression.length
    const tokens=file.tokens.filter(t=>t.start>=start&&t.end<=end),inputs=[]
    const lookup=where=>table.byFile.get(path)?.get(where)?.target
    const digits=/^(?:0|[1-9][0-9_]*)$/
    let cursor=start,operand=true
    for(const token of tokens){
      if(source.slice(cursor,token.start).trim())throw Error(unsupported)
      cursor=token.end
      if(token.v==='('&&operand)continue
      if(token.v===')'&&!operand)continue
      if(['+','-'].includes(token.v)||token.v==='*'&&!operand){operand=true;continue}
      if(!operand)throw Error(unsupported)
      operand=false
      if(token.color==='num'&&digits.test(token.v))continue
      const origin=lookup(token.start)
      const p=parameters.find(p=>p.name===token.v&&origin?.kind==='parameter'&&origin.path===path&&
        p.from<=origin.start&&origin.start<p.to)
      if(!p)throw Error(unsupported)
      inputs.push({from:token.start-start,to:token.end-start,index:p.index})
    }
    if(operand||cursor!==end||inputs.length>128||parameters.some(p=>!inputs.some(a=>a.index===p.index)))throw Error(unsupported)
    const build=transform(db,target),out=build.begin(path),claims=[]
    // A substituted parameter can occur repeatedly. Project each read back
    // to the original caller variable so a new binding fails verification.
    const edits=[{start:span.from,end:span.to},...calls.map(call=>({start:call.start,end:call.close+1,call}))]
    let pos=0,size=0
    for(const edit of edits.sort((a,b)=>a.start-b.start)){
      if(edit.start<pos)throw Error('Inline a nonrecursive helper without nested calls to itself.')
      out.copy(pos,edit.start)
      pos=edit.end
      if(!edit.call)continue
      const token=at(file,edit.start),prior=file.tokens[token?.i-1]?.v
      if(token?.v!==target.word||token.start!==edit.start||prior==='.'||prior===':'||
         !clean(source.slice(edit.start,edit.end)))throw Error('Inline ordinary calls without qualifiers, comments or escapes.')
      const values=new Map()
      for(const arg of edit.call.items){
        const raw=arg.named?arg.text.replace(/^[\p{L}_][\p{L}\p{N}_]*\s*=\s*/u,''):arg.text
        if(!/^[+-]?(?:0|[1-9][0-9_]*)$/.test(raw)){
          const origin=lookup(arg.to-raw.length)
          if(!origin||origin.word!==raw||origin.path!==path||!['variable','parameter'].includes(origin.kind))
            throw Error('Use integer literals, Java primitive locals or integer parameters at every call.')
          values.set(arg.index,{raw,origin})
        }else values.set(arg.index,{raw})
      }
      let value='',copied=0
      for(const input of inputs){
        value+=expression.slice(copied,input.from)
        const arg=values.get(input.index)
        if(!arg)throw Error('Could not match every input. Sync and try again.')
        const text=cr('jvm.inlineInput',kt,arg.raw)
        if(arg.origin)claims.push([arg.origin,path+'\0'+(out.position+1+value.length+text.lastIndexOf(arg.raw))])
        value+=text
        copied=input.to
      }
      const replacement=cr('jvm.inlineLiteral',kt,value+expression.slice(copied),1)
      size+=replacement.length
      if(size>512000)throw Error('This expansion is too large to preview safely.')
      out.write(replacement)
    }
    out.copy(pos,source.length)
    out.finish()
    const peers=build.peers()
    for(const [owner,site] of claims){
      const uses=peers.get(build.project(owner))
      if(!uses)throw Error('Could not verify the input binding. Sync and try again.')
      uses.push(site)
    }
    return {edits:build.edits,files:new Set(table.packet.files),deleted:true,exact:true,expected:new Set(),peers,
      proof:'compiled '+calls.length+' inlined '+(calls.length===1?'call':'calls')+' · confirmed surviving references · check reflection'}
  }
  function extractionPlan(db,info,name){
    const {binding,table,kt,selection,captures,uses,result,typeCode}=info
    const {path,start,end}=selection,style=db.files.get(path)?.style
    if(!/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name)||style.keywords.has(name)||style.types.has(name)||name==='_')
      throw Error('Use a method name beginning with a letter or underscore.')
    if(db.names.has(name))throw Error('Choose a new name. '+name+' is already declared in this project.')
    if(!table.current())throw Error('Source changed. Repeat the extraction.')
    const build=transform(db,{path}),out=build.begin(path),{source}=out
    const point=()=>path+'\0'+out.position,signature=new Map(),inputs=new Map()
    let insert=methodSpan(db,binding).end
    // Leave an existing trailing comment attached to the old declaration.
    const tail=/^(?:;)?[ \t]*(?:\/\/[^\r\n]*)?(?=\r?\n|$)/.exec(source.slice(insert))
    if(tail)insert+=tail[0].length
    const line=source.lastIndexOf('\n',binding.body.start-1)+1
    const indent=/^[ \t]*/.exec(source.slice(line,binding.body.start))[0]
    out.copy(0,start)
    const call=point()
    out.write(name+'(')
    for(const capture of captures){
      if(inputs.size)out.write(', ')
      inputs.set(capture,point())
      out.write(capture.target.word)
    }
    out.write(')')
    out.copy(end,insert)
    out.write('\n\n'+indent+cr('jvm.extractionPrefix',kt,result))
    const declaration=point()
    out.write(name+'(')
    for(const capture of captures){
      if(signature.size)out.write(', ')
      if(!kt)out.write(capture.type+' ')
      signature.set(capture,[point()])
      out.write(capture.target.word)
      if(kt)out.write(': '+capture.type)
    }
    out.write(cr('jvm.extractionBody',kt,result))
    const expression={path,start:out.position},references=[]
    let cursor=start
    for(const {token,capture} of uses){
      out.copy(cursor,token.start)
      signature.get(capture).push(point())
      references.push([out.position,capture.code])
      out.write(token.v)
      cursor=token.end
    }
    out.copy(cursor,end)
    expression.end=out.position
    if(!kt)out.write('; }')
    out.copy(insert,source.length);out.finish()
    const peers=build.peers()
    for(const [capture,sites] of signature){
      const original=peers.get(build.project(capture.target))
      if(!original)throw Error('Could not verify one of the captured inputs.')
      original.push(inputs.get(capture))
      peers.set(sites[0],sites)
    }
    const expectedCalls=new Map([[call,captures.map((_,i)=>i)]])
    return {edits:build.edits,declaration,expected:new Set([declaration,call]),files:new Set(table.packet.files),
      flag:1,peers,expectedCalls,arity:captures.length,selection:expression,typeCode,references,result}
  }
  function deletePlan(db,binding){
    const {target,body,sites}=binding
    const eligible=!!(binding.rename&&body&&target.kind==='method'&&!target.runnable&&!target.junit)
    const mode=cr('jvm.deletionMode',eligible,!!(body?.private||body?.local),sites.length-1)
    if(mode==='used')throw Error('Other code uses '+target.word+'. Review its references before deleting it.')
    if(mode==='visible')throw Error('This method is visible to outside callers. Safe Delete needs a private or local function.')
    if(mode!=='verify')throw Error('Choose an unannotated private method or local function.')
    const {from,to}=methodSpan(db,binding)
    const build=transform(db,target),out=build.begin(target.path)
    out.copy(0,from);out.copy(to,out.source.length);out.finish()
    const files=new Set([...db.files.keys()].filter(path=>/\.(kt|java)$/.test(path)))
    return {edits:build.edits,files,deleted:true,expected:new Set(),peers:build.peers()}
  }
  function moveInfo(db,binding){
    const {target,body,mixed}=binding,file=db.files.get(target.path),kt=file.style.kt
    const table=kt?db.k2:db.javac,{files,movable=[]}=table.packet
    const ready=new Set(movable.map(i=>files[i]))
    const owners=kt?[]:[...table.byMethod.values()].filter(b=>b.target.kind==='class'&&b.body?.movable&&b.rename)
    const owner=owners.find(b=>b.target.path===target.path&&b.target.name===target.receiver)
    const regular=!!(binding.rename&&body&&target.kind==='method'&&!target.junit&&!target.runnable)
    const mode=cr('jvm.moveMode',regular,!!body?.static,!!(body?.private||body?.local),
      kt?!ready.has(target.path):!owner||!body?.movable,!!mixed)
    if(mode==='scope')throw Error('This method is private. Moving it would change its visibility or break its callers.')
    if(mode==='mixed')throw Error('A move changes the JVM owner. Move methods within a single-language project.')
    if(mode==='initializer')throw Error(kt?'Use a file without top-level state or file annotations.':
      'Use an unsynchronized method in a class without custom inheritance or static initialization.')
    if(mode!=='verify')throw Error('Choose a Java static method or a top-level Kotlin function.')
    const folder=path=>path.slice(0,path.lastIndexOf('/')+1)
    const available=path=>path!==target.path&&folder(path)===folder(target.path)&&
      db.files.get(path)?.packageName===file.packageName
    // Keep moves in one source directory. Modules and test source sets
    // may contain the same package but have different visibility.
    const choices=kt?[...ready].filter(available).map(path=>({path,name:path})):
      owners.filter(b=>available(b.target.path)&&(!owner.body.public||b.body.public)&&
        !db.files.get(b.target.path).decls.some(d=>d.receiver===b.target.name&&d.word===target.word))
        .map(b=>({path:b.target.path,name:b.target.name+' · '+b.target.path,owner:b}))
    if(!choices.length)throw Error(kt?'Add another Kotlin file in the same package and folder without top-level state.':
      'Add a Java class in the same package and folder with matching visibility and no static initialization.')
    return {binding,owner,kt,file,table,choices:choices.sort((a,b)=>a.name.localeCompare(b.name))}
  }
  function movePlan(db,info,destination){
    const {binding,owner,kt,file,table,choices}=info,{target,sites}=binding
    const {path,owner:next}=destination,other=db.files.get(path)
    if(!table.current()||!choices.includes(destination)||!other)throw Error('The project changed. Start the move again.')
    const {start,end,from,to}=methodSpan(db,binding),build=transform(db,target)
    const edits=new Map()
    function add(path,from,to,replacement){
      if(!edits.has(path))edits.set(path,[])
      edits.get(path).push({from,to,replacement})
    }
    // Reject ambiguous imported names even when resolving them in the
    // destination would still yield a program that compiles.
    const names=new Set(file.tokens.filter(t=>t.start>=start&&t.start<end&&t.id).map(t=>t.v))
    const relevant=f=>f.imports.map(i=>i.name.trim()).filter(s=>s.endsWith('.*')||names.has(s.split(/[. ]/).at(-1))).sort().join('\n')
    if(relevant(file)!==relevant(other))throw Error('Match the imports used by the method in both files before moving it.')
    add(target.path,from,to,()=>{})
    let insertAt=db.sources[path].length,indent=''
    if(!kt){
      const brace=next.body.end-1
      if(db.sources[path][brace]!=='}')throw Error('The compiler could not locate the destination class.')
      const line=db.sources[path].lastIndexOf('\n',brace-1)+1
      insertAt=/^[ \t]*$/.test(db.sources[path].slice(line,brace))?line:brace
      indent=/[ \t]*$/.exec(db.sources[target.path].slice(0,start))[0]||'    '
    }
    add(path,insertAt,insertAt,out=>{
      const prev=out.source.slice(0,insertAt)
      if(prev&&!prev.endsWith('\n'))out.write('\n')
      if(prev&&!prev.endsWith('\n\n')&&!prev.trimEnd().endsWith('{'))out.write('\n')
      out.write(indent);out.copy(start,end,target.path);out.write('\n')
    })
    for(const site of sites){
      if(site.path===target.path&&site.start===target.start)continue
      if(site.sharedImport)throw Error('Split imports shared by several overloads before moving this method.')
      if(kt)continue // The Kotlin qualified name is unchanged.
      if(site.path===target.path&&site.start>=start&&site.start<end)
        throw Error('This method calls itself. Update recursive calls before moving the method.')
      const f=db.files.get(site.path),token=at(f,site.start),i=token?.i,tokens=f.tokens
      const prev=tokens[i-1]?.v,refer=prev===':'&&tokens[i-2]?.v===':'
      if(prev==='.'||prev==='::'||refer){
        const receiver=tokens[i-(refer?3:2)]
        if(!receiver||table.byFile.get(site.path)?.get(receiver.start)!==owner)
          throw Error('Use the declaring class as the receiver. Moving an instance-qualified call could skip evaluation.')
        const full=tokens[receiver.i-1]?.v==='.'
        add(site.path,receiver.start,receiver.end,out=>out.write(full?next.target.word:next.target.name))
      }else{
        if(!token||tokens[i+1]?.v!=='('||prev==='>'||prev===':')
          throw Error('A reference cannot be safely qualified. Use a direct call before moving the method.')
        add(site.path,site.start,site.start,out=>out.write(next.target.name+'.'))
      }
    }
    for(const [path,changes] of edits){
      const out=build.begin(path)
      let cursor=0
      for(const edit of changes.sort((a,b)=>a.from-b.from)){
        out.copy(cursor,edit.from);edit.replacement(out);cursor=edit.to
      }
      out.copy(cursor,out.source.length);out.finish()
    }
    const declaration=build.project(target),expected=new Set(sites.map(build.project))
    if(!declaration||expected.has(undefined)||expected.size!==sites.length)
      throw Error('The compiler could not project all uses to the destination.')
    return {edits:build.edits,declaration,expected,files:new Set(table.packet.files),flag:1,moved:true,peers:build.peers()}
  }
  // Build edits and independently predicted post-edit coordinates in one
  // forward pass. A shared named import stays in place for other overloads.
  function renamePlan(db,target,sites,replacement){
    const build=transform(db,target),expected=new Set(),grouped=new Map()
    let declaration
    for(const site of sites){
      if(!grouped.has(site.path))grouped.set(site.path,[])
      grouped.get(site.path).push(site)
    }
    for(const [path,changes] of grouped){
      const out=build.begin(path),{source}=out
      let cursor=0
      for(const s of changes.sort((a,b)=>a.start-b.start)){
        if(s.start<cursor||source.slice(s.start,s.end)!==target.word)
          throw Error('The index changed. Check the project and repeat the rename.')
        const key=path+'\0'+(out.position+s.start-cursor)
        if(s.start===target.start&&path===target.path)declaration=key
        expected.add(key)
        if(s.sharedImport){
          const start=source.lastIndexOf('\n',s.start-1)+1,prefix=source.slice(start,s.start)
          if(start<cursor||!/^\s*import\s+(?:static\s+)?(?:[\w$]+\.)+$/.test(prefix))
            throw Error('This import needs a manual edit. Place each import on its own line and sync again.')
          out.copy(cursor,start)
          out.write(prefix+replacement+(path.endsWith('.java')?';':'')+'\n')
          cursor=start
        }else{
          out.copy(cursor,s.start);out.write(replacement)
          cursor=s.end
        }
      }
      out.copy(cursor,source.length);out.finish()
    }
    if(!declaration||expected.size!==sites.length)throw Error('Could not verify the declaration. Sync and try again.')
    const files=new Set([...db.files.keys()].filter(path=>/\.(kt|java)$/.test(path)))
    const type=types.has(target.kind),extension=target.path.endsWith('.java')?'.java':'.kt'
    const rename=type&&target.path.split('/').at(-1)===target.word+extension?
      {from:target.path,to:target.path.slice(0,-(target.word+extension).length)+replacement+extension}:null
    return {edits:build.edits,declaration,expected,files,rename,flag:type?4:target.kind==='method'?1:2,peers:build.peers()}
  }
  // The compiler supplies every list boundary, argument position, binding and
  // purity bit. The editor independently checks the intervening source so it
  // cannot silently discard a comment, spread, alias or unsupported use.
  function signatureInfo(db,binding){
    const group=family(binding)
    if(!group)return signatureShape(db,binding,false)
    if(group.mode!=='verify')throw Error('A declaration in this override family is outside the project or cannot be edited.')
    const related=group.members.map(member=>signatureShape(db,member,true))
    const first=related[0]
    if(related.some(shape=>shape.parameters.length!==first.parameters.length))
      throw Error('The compiler could not match every parameter across these methods.')
    // A parameter can be unused in the interface but essential in an override.
    // Preserve each declaration's own parameter names, modifiers and types.
    const parameters=first.parameters.map((p,i)=>({...p,used:related.some(s=>s.parameters[i].used)}))
    return {...first,parameters,related,calls:related.flatMap(s=>s.calls)}
  }
  function signatureShape(db,binding,related){
    if((related?!binding?.contract?.editable:!binding?.rename)||!binding.signature)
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
        if(!definition)return {index:id,from,to,text,harmless:flag===1,named:named===1}
        const token=at(db.files.get(path),id)
        if(!token||token.start!==id||id<from||token.end>to||!/^[$_\p{L}][$_\p{L}\p{N}]*$/u.test(token.v))bad()
        return {index,from,to,text,name:token.v,used:flag===1}
      })
      const tail=source.slice(cursor,close)
      if(tail.trim()&&(!path.endsWith('.kt')||!items.length||tail.trim()!==','))comments()
      const prefix=items.length?source.slice(open+1,parts[0][0]):''
      const separator=prefix.includes('\n')?',\n'+prefix.split('\n').at(-1):', '
      return {path,start,open,close,items,prefix,separator,tail:items.length?tail:''}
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
    const {target,binding,calls,parameters,kotlin,types}=info
    const related=info.related||[info]
    const current=kotlin?db.k2:db.javac
    if(!current?.current()||related.some(part=>current.byMethod.get(part.target)!==part.binding))
      throw Error('The source changed. Sync before changing the signature.')
    if(items.length>128)throw Error('Use at most 128 parameters.')
    const retained=[],known=new Set(related.flatMap(part=>part.parameters.map(p=>p.name))),additions=[]
    const patterns={
      int:/^-?(?:0|[1-9]\d*)$/,long:/^-?(?:0|[1-9]\d*)L?$/,
      float:/^-?(?:0|[1-9]\d*)(?:\.\d+)?[fF]$/,double:/^-?(?:0|[1-9]\d*)\.\d+$/,
      boolean:/^(?:true|false)$/,string:/^"(?:[^"\\$\u0000-\u001f]|\\["\\ntrbf])*"$/
    }
    for(const item of items){
      if(item.index!==-1){
        if(!Number.isSafeInteger(item.index)||!parameters[item.index]||retained.includes(item.index))
          throw Error('Each existing parameter can appear only once.')
        retained.push(item.index)
        continue
      }
      const {name,type,literal}=item
      if(!/^[A-Za-z_]\w*$/.test(name)||name==='_'||related.some(part=>syntax(part.target.path).keywords.has(name))||known.has(name)||db.names.has(name))
        throw Error('Use an unused identifier for each new parameter.')
      known.add(name)
      if(!types.includes(type)||typeof literal!=='string'||literal.length>512||!patterns[type.toLowerCase()].test(literal))
        throw Error('Enter a '+type+' literal for every call. Expressions and interpolated strings are unsupported.')
      additions.push(item)
    }
    const moved=retained.some((id,i)=>i>0&&id<retained[i-1])
    const removed=parameters.filter(p=>!retained.includes(p.index))
    const dropsEffect=calls.some(c=>c.items.some(a=>!retained.includes(a.index)&&!a.harmless))
    const named=(part,call)=>cr('jvm.canNameArguments',part.kotlin,call.path.endsWith('.kt'))
    const movesEffect=moved&&related.some(part=>part.calls.some(c=>!named(part,c)&&c.items.some(a=>!a.harmless)))
    const mode=cr('jvm.signatureMode',kotlin,moved,removed.some(p=>p.used),dropsEffect,movesEffect)
    if(mode==='used')throw Error('Remove the use of '+removed.find(p=>p.used).name+' in the method body before dropping that parameter.')
    if(mode==='drop')throw Error('A removed argument may have side effects. Keep the parameter or evaluate the expression separately.')
    if(mode==='reorder')throw Error('Reordering these Java arguments may change evaluation order. Store expressions in primitive locals first.')
    if(!['positional','named'].includes(mode))throw Error('The signature could not be checked.')
    if(!moved&&!removed.length&&!additions.length)throw Error('Change at least one parameter.')
    const groups=new Map(),build=transform(db,target),expected=new Set(),shared=new Set(),expectedCalls=new Map()
    const declarations=new Set()
    let declaration
    function change(part,values,order){
      groups.set(part.path+'\0'+part.start,{...part,values,order})
    }
    for(const part of related){
      change(part.header,items.map(p=>p.index<0?
        {text:cr('jvm.parameterText',part.kotlin,p.name,part.types[types.indexOf(p.type)])}:part.parameters[p.index]))
      for(const call of part.calls){
        if(named(part,call)){
          const args=call.items.filter(a=>retained.includes(a.index)),values=[],order=[]
          for(const a of args){
            values.push(a.named?a:{...a,prefix:part.parameters[a.index].name+' = '})
            order.push(items.findIndex(p=>p.index===a.index))
          }
          for(const p of additions){values.push({text:p.name+' = '+p.literal});order.push(items.indexOf(p))}
          change(call,values,order)
        }else change(call,items.map(p=>p.index===-1?{text:p.literal}:call.items[p.index]),items.map((_,i)=>i))
      }
    }
    const grouped=new Map()
    const allSites=related.flatMap(part=>part.binding.sites)
    for(const site of allSites){
      if(!grouped.has(site.path))grouped.set(site.path,[])
      grouped.get(site.path).push(site)
    }
    const invalid=()=>{throw Error('The compiler could not verify every nested call. Sync and try again.')}
    for(const [path,sites] of grouped){
      const out=build.begin(path)
      sites.sort((a,b)=>a.start-b.start)
      let next=0
      // A call can contain another call to the same declaration. Render
      // retained argument spans recursively so each nested name gets its
      // actual new coordinate, including prefixes from Kotlin named arguments.
      const render=(start,end,depth)=>{
        if(depth>128)invalid()
        let cursor=start
        while(next<sites.length&&sites[next].start<end){
          const s=sites[next++]
          if(s.start<cursor||s.end>end)invalid()
          out.copy(cursor,s.start);cursor=s.start
          const key=path+'\0'+out.position
          if(path===target.path&&s.start===target.start)declaration=key
          expected.add(key)
          if(s.sharedImport)shared.add(key)
          const change=groups.get(path+'\0'+s.start)
          if(!change)continue
          if(change.order)expectedCalls.set(key,change.order)
          else declarations.add(key)
          if(change.close>=end)invalid()
          out.copy(cursor,change.open+1);cursor=change.close
          if(change.values.length)out.write(change.prefix)
          for(let i=0;i<change.values.length;i++){
            const item=change.values[i]
            if(i)out.write(change.separator)
            if(item.prefix)out.write(item.prefix)
            if(item.from===undefined)out.write(item.text)
            else render(item.from,item.to,depth+1)
          }
          if(change.values.length)out.write(change.tail)
          if(next<sites.length&&sites[next].start<=cursor)invalid()
        }
        out.copy(cursor,end)
      }
      render(0,out.source.length,0)
      out.finish()
    }
    if(!declaration||declarations.size!==related.length||expected.size!==allSites.length||expectedCalls.size!==calls.length||!build.edits[target.path])
      throw Error('The compiler could not verify every call. Sync and try again.')
    const plan={edits:build.edits,declaration,declarations,expected,files:new Set(binding.signature.files),flag:1,shared,
      expectedCalls,arity:items.length,peers:build.peers()}
    if(info.related){
      plan.family=projectedGraph(current.packet,(path,start)=>build.project({path,start}),true)
      if(!plan.family)throw Error('The compiler could not verify the hierarchy. Check each override and its callers.')
      plan.proof='compiled '+related.length+' related declarations · verified '+calls.length+' calls and their argument order · check external callers'
    }
    return plan
  }
  // Compilation alone cannot catch a successful call that bound to another
  // overload. Require the new declaration and every use to match one group.
  function matchesCandidate(plan,packets){
    let packet=joinPackets(packets)
    if(!packet||!plan.family&&!plan.deleted&&(!plan.declaration||!plan.expected.size))return false
    if(plan.rename){
      if(!packet.files.includes(plan.rename.to)||packet.files.includes(plan.rename.from))return false
      packet={...packet,files:packet.files.map(path=>path===plan.rename.to?plan.rename.from:path)}
    }
    if(packet.files.length!==plan.files.size||packet.files.some(p=>!plan.files.has(p)))return false
    if(plan.family){
      const graph=projectedGraph(packet,(path,start)=>path+'\0'+start,!!plan.expectedCalls)
      if(!graph||graph.size!==plan.family.size||[...graph].some(link=>!plan.family.has(link)))return false
      if(!plan.expectedCalls)return true
    }
    const key=site=>packet.files[site[0]]+'\0'+site[1]
    if(plan.selection){
      const {path,start,end}=plan.selection,head=packet.selection?.[0]
      if(!head||packet.files[head[0]]!==path||head[1]!==start||head[2]!==end||head[3]!==plan.typeCode)return false
      const references=new Map(packet.selection.slice(1))
      if(plan.references.some(([offset,code])=>references.get(offset)!==code))return false
    }
    if(plan.expectedCalls){
      const targets=plan.declarations||new Set([plan.declaration])
      const seen=new Set(),heads=new Set()
      for(const [symbol,params,...calls] of packet.signatures||[]){
        const id=key(symbol)
        if(!targets.has(id))continue
        if(heads.has(id)||params.length!==plan.arity+2)return false
        heads.add(id)
        for(const call of calls){
          const site=key(call),order=plan.expectedCalls.get(site)
          if(!order||seen.has(site)||call.length!==order.length+4||order.some((index,i)=>call[i+4][2]!==index))return false
          seen.add(site)
        }
      }
      if(heads.size!==targets.size||seen.size!==plan.expectedCalls.size)return false
    }
    let matched=0,peers=0
    const declarations=new Set()
    for(const row of packet.methods){
      const declaration=key(row[1])
      if(declarations.has(declaration))return false
      declarations.add(declaration)
      if(plan.family||declaration!==plan.declaration){
        const peer=plan.peers?.get(declaration)
        if(peer){
          const actual=new Set(row.slice(1).map(key))
          if(plan.exact&&actual.size!==peer.length||peer.some(site=>!actual.has(site)))return false
          peers++
        }
        if(!plan.family)for(let i=1;i<row.length;i++)if(plan.expected.has(key(row[i]))&&!(row[i][2]===1&&plan.shared?.has(key(row[i]))))return false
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
    return peers===(plan.peers?.size||0)&&(!!plan.family||(plan.deleted?matched===0&&declarations.size===peers:matched===1))
  }
  function resolve(db,file,t,includePossible=false){
    if(!t)return []
    const resolved=binding(db,file,t)
    if(resolved)return [resolved.target]
    if(t.declaration)return [t.declaration]
    const local=file.decls.findLast(d=>d.word===t.v&&d.scopeEnd&&d.start<=t.start&&d.scopeEnd>=t.end)
    if(local&&!t.qualifier&&file.tokens[t.i-1]?.v!=='.')return [local]
    const all=db.names.get(t.v)||[]
    let list=all.filter(d=>!d.scopeEnd)
    const receiver=t.qualifier?{v:t.qualifier}:file.tokens[t.i-1]?.v==='.'&&file.tokens[t.i-2]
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
    if(list.length>1&&t.arity>=0){
      const fits=list.filter(d=>d.params.length===t.arity)
      if(fits.length)list=fits
    }else if(list.length>1&&open?.v==='('&&open.mate!==undefined){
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
    const list=file.identifiers||file.tokens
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
    let signature=null,call=null,level=0,arg=0
    for(let k=file.tokens.length-1;k>=0;k--){
      const t=file.tokens[k]
      if(t.start>=offset)continue
      if(t.line<line-12)break
      if(closers.has(t.v))level++
      if(t.v===','&&level===0)arg++
      if(Object.hasOwn(pairs,t.v)&&!level--){
        if(t.v==='('&&file.tokens[k-1]?.id){
          const token=file.tokens[k-1],method=resolve(db,file,token,true)[0]
          call={name:token.v,active:arg,offset:token.start}
          if(method)signature={name:method.word,parameters:method.params,active:arg,type:method.type,documentation:method.documentation}
        }
        break
      }
    }
    return {prefix,items:[...items.values()].sort((a,b)=>a.priority-b.priority||a.label.localeCompare(b.label)).slice(0,90),signature,hover,call}
  }
  return {language,syntax,rowTokens,index,serialize,deserialize,cacheVersion,combine,update,querySymbols,resolve,usages,locate,complete,bindMethods,renamePlan,
    hierarchy,family,familyPlan,signatureInfo,signaturePlan,deletePlan,moveInfo,movePlan,extractionInfo,extractionPlan,localPlan,inlinePlan,inlineMethodPlan,matchesCandidate}
})()
