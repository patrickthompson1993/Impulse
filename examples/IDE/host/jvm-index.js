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
      if(next==='('&&tokens[i+1].mate&&prev!=='.'&&prev!=='@'){
        const close=tokens[i+1].mate
        const kt=style.kt&&(prev==='fun'||prev==='>'&&tokens.slice(Math.max(0,i-12),i).some(token=>token.v==='fun'))
        const ctor=parent&&v===parent.word
        const java=style.java&&parent&&parent.kind!=='method'&&(ctor||prev==='void'||tokens[i-1]?.id||prev===']'||prev==='>')&&
          ['{','throws',';'].includes(val(close+1))&&!['return','new','throw'].includes(prev)
        if(kt||java){
          const after=bodyAfter(close+1),body=val(after)==='{'&&(!kt||tokens[after].line<=tokens[close].line+3)
          const top=after>close?tokens[after].start:tokens[close].end
          const end=body?tokens[tokens[after].mate]?.end||doc.source.length:doc.end(tokens[close].line-1)
          const params=parseParams(i+1,close),receiver=parent?.name||[packageName,fileClass].filter(Boolean).join('.')
          const returns=kt?(val(close+1)===':'?raw(close+2,(after>close?after:close+3)-1):body?'Unit':'inferred'):ctor?parent.word:prev
          const item=add(t,'method',{...header(tokens[i-1],top),end,type:returns,params,receiver,name:receiver+'.'+v})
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
    const result={path,rev:doc.rev,rows,style,packageName,imports,decls,tokens,refs,problems}
    cache.set(doc,result)
    return result
  }

  function combine(files){
    const symbols=[],names=new Map(),problems=[],entries=[],tests=[]
    for(const f of files.values()){
      problems.push(...f.problems)
      for(const d of f.decls){
        if(!names.has(d.word))names.set(d.word,[])
        names.get(d.word).push(d)
        if(!['variable','parameter'].includes(d.kind))symbols.push(d)
        if(d.runnable&&!d.test)entries.push(d)
        if(d.test||d.junit)tests.push(d)
      }
    }
    return {files,symbols,names,problems,entries,tests,gradle:[...files.keys()].some(p=>/(^|\/)(settings|build)\.gradle(\.kts)?$/.test(p)),
      kotlin:[...files.keys()].some(p=>p.endsWith('.kt'))}
  }
  // Join javac offsets onto existing tokens. A partially matched group never
  // supplies rename edits. A changed generation invalidates the whole table.
  function bindMethods(db,packet,current){
    const byFile=new Map(),byMethod=new Map()
    const files=packet.files.map(path=>db.files.get(path))
    if(files.some(f=>!f||!f.style.java)||files.length!==[...db.files.values()].filter(f=>f.style.java).length)return
    for(const [flag,...points] of packet.methods){
      let target
      const sites=[]
      for(const [index,start] of points){
        const f=files[index],token=f&&at(f,start)
        if(!token||token.start!==start)break
        if(!sites.length)target=token.declaration
        if(target?.kind!=='method'||token.v!==target.word)break
        sites.push({path:f.path,start,end:token.end,line:token.line})
      }
      if(!sites.length||sites.length!==points.length)continue
      sites.sort((a,b)=>a.path.localeCompare(b.path)||a.start-b.start)
      const binding={target,sites,rename:flag===1&&!db.kotlin}
      byMethod.set(target,binding)
      for(const s of sites){
        if(!byFile.has(s.path))byFile.set(s.path,new Map())
        byFile.get(s.path).set(s.start,binding)
      }
    }
    db.javac={byFile,byMethod,current}
  }
  function binding(db,file,token){
    return token&&db.javac?.current()?db.javac.byFile.get(file.path)?.get(token.start):undefined
  }
  function resolve(db,file,t,includePossible=false){
    if(!t)return []
    const resolved=binding(db,file,t)
    if(resolved)return [resolved.target]
    if(t.declaration)return [t.declaration]
    const all=db.names.get(t.v)||[]
    const local=all.filter(d=>d.path===file.path&&d.scopeEnd&&d.start<=t.start&&d.scopeEnd>=t.end)
    if(local.length&&file.tokens[t.i-1]?.v!=='.')return [local.at(-1)]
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
    const resolved=db.javac?.current()&&db.javac.byMethod.get(definition)
    if(resolved)return resolved.sites.slice()
    const sites=[]
    for(const file of db.files.values()){
      if(definition.scopeEnd&&definition.path!==file.path)continue
      for(const t of file.refs.get(definition.word)||[]){
        const found=resolve(db,file,t)
        if(found.length===1&&found[0]===definition)sites.push({path:file.path,start:t.start,end:t.end,line:t.line})
      }
    }
    return sites
  }
  function locate(db,file,offset){
    const token=at(file,offset)
    return {token,locations:resolve(db,file,token,true),resolved:binding(db,file,token)}
  }
  function at(file,offset){
    const list=file.tokens
    let a=0,b=list.length
    while(a<b){const k=(a+b)>>>1;if(list[k].end<offset)a=k+1;else b=k}
    if(list[a]?.start<=offset&&list[a].id)return list[a]
    return list[a+1]?.start===offset&&list[a+1].id?list[a+1]:undefined
  }
  function complete(db,doc,offset){
    const file=index(doc),style=file.style,{start,end,word}=getWord(doc.source,offset),prefix=doc.source.slice(start,offset)
    const lower=prefix.toLowerCase(),items=new Map(),text=doc.source.slice(Math.max(0,start-600),start)
    const add=(item,priority)=>{
      const label=item.label,key=label.toLowerCase()
      if(!key.startsWith(lower)||items.has(label))return
      items.set(label,{...item,priority:priority+(label.startsWith(prefix)?0:4)})
    }
    const before=text.match(/([\w$]+)\s*\.\s*$/)?.[1],all=[...file.decls,...db.symbols.filter(s=>s.path!==doc.path)]
    const receiver=before&&(file.decls.findLast(d=>d.word===before&&d.scopeEnd>offset)?.type||before)
    for(const d of all){
      if(d.scopeEnd&&(d.path!==file.path||d.start>offset||d.scopeEnd<offset))continue
      if(before&&d.kind!=='method')continue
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
  return {language,syntax,rowTokens,index,combine,resolve,usages,locate,complete,bindMethods}
})()
