/**
 * Local source index. The scanner keeps exact UTF-16 offsets and raw lexemes,
 * including Unicode arithmetic. Refactor.cradle decides which declarations are
 * visible and builds immutable text edits. The caller compiles and tests the
 * whole proposed files object before committing any edits to the workspace.
 */
function createRefactor(cr, aliases = {}) {
  const call = (method,...args) => cr('refactor.'+method,...args)
  const batches = (method,values) => {
    const result=[]
    for(let i=0;i<values.length;i+=256) result.push(...call(method,values.slice(i,i+256)))
    return result
  }
  const fail = message => {throw new Error(message)}
  const required = (condition,message) => {if(!condition)fail(message)}
  const open = new Map([['(',')'],['{','}'],['[',']']])
  const closed = new Set(open.values())
  const primitive = new Set(['number','bool','text','void','f64','f32','i64','i32','u64','u32'])
  const modifiers = new Set(['tool','pub','export','realtime','mut','function','fn','batch'])
  const symbolNames = {'→':'->','×':'*','·':'*','÷':'/','−':'-','≤':'<=','≥':'>=','≠':'!=','∧':'&&','∨':'||','¬':'!','π':'pi','√':'sqrt'}
  const lookupAlias = key => aliases instanceof Map ? aliases.get(key) : Object.hasOwn(aliases,key) ? aliases[key] : null
  const site = (path,start,end,key='') => ({path,start,end,key})
  const patch = token => site(token.file.path,token.start,token.end,token.key)
  const point = token => ({path:token.file.path,start:token.start,end:token.end,line:token.row+1,column:token.column+1})
  const word = token => token?.kind==='word'
  const skip = t => t.pair>t.i ? t.pair+1 : t.i+1
  const bound = t => t?.binding
  const problem = (file,row,text) => {file.issue ||= file.path+' line '+(row+1)+' — '+text}
  let cache

  function scan(path,source) {
    const starts=[0], lines=[]
    for(const br of source.matchAll(/\r\n|\r|\n/g)) starts.push(br.index+br[0].length)
    for(const start of starts)lines.push({start,tokens:[],comment:'',indent:''})
    const file={path,source,lines,eol:source.match(/\r\n|\r|\n/)?.[0]||'\n',tokens:[],heads:[],statements:[],
      symbols:[],byName:new Map(),imports:new Map(),issue:''}
    const tokens=file.tokens, stack=[]
    const lexer=/\/\/[^\r\n]*|#[^\r\n]*|"(?:\\[^\r\n]|[^"\\\r\n])*"?|[A-Za-z_][A-Za-z_0-9]*|(?:\d+(?:\.(?!\.)\d*)?|\.\d+)(?:[Ee][+-]?\d+)?|\.\.|[+*\/-]=|->|=>|==|!=|<=|>=|&&|\|\||\S/gu
    let row=0
    for(const match of source.matchAll(lexer)){
      const raw=match[0], start=match.index, end=start+raw.length
      while(starts[row+1]<=start)row++
      const line=lines[row]
      if(raw.startsWith('//')||raw.startsWith('#')){
        line.comment=raw;line.commentAt=start
        continue
      }
      const kind=raw[0]==='"'?'text':/^[A-Za-z_]/.test(raw)?'word':/^(?:[0-9]|\.\d)/.test(raw)?'number':'punct'
      if(kind==='text'&&!/^"(?:\\.|[^"\\])*"$/u.test(raw))problem(file,row,'Close the quoted text before refactoring.')
      const text=Object.hasOwn(symbolNames,raw)?symbolNames[raw]:raw
      const t={file,i:tokens.length,row,column:start-line.start,start,end,text,raw,kind,parent:stack.at(-1)??-1,depth:stack.length,pair:-1}
      if(closed.has(text)){
        const left=tokens[stack.pop()]
        if(!left||open.get(left.text)!==text)problem(file,row,'Match the brackets before refactoring.')
        else {t.pair=left.i;left.pair=t.i}
      } else if(open.has(text))stack.push(t.i)
      if(stack.length>256)fail('Split this deeply nested expression before refactoring.')
      tokens.push(t)
      line.tokens.push(raw)
    }
    if(stack.length)problem(file,tokens[stack.at(-1)].row,'Close the open bracket before refactoring.')
    return file
  }

  // A top-level entry owns everything up to the next declaration. Skip paired
  // groups so declarations in a block do not leak into the module namespace.
  function headers(file){
    const ts=file.tokens, heads=file.heads
    for(let i=0;i<ts.length;){
      const start=i
      const anchored=ts[i].text==='@'
      if(anchored){
        ts[i++].ignore=true
        if(ts[i])ts[i++].ignore=true
      }
      const prefix=[]
      while(modifiers.has(ts[i]?.text)&&ts[i+1]?.text!=='{'){
        prefix.push(ts[i].text)
        ts[i++].ignore=true
      }
      const first=ts[i], wordAt=first?.text
      let kind='', name, next=i+1
      if(prefix.length&&wordAt!=='const'&&wordAt!=='let'){
        if(prefix.includes('tool')&&ts[i+1]?.kind==='text'){
          // Web route tools use a literal URL, not a lexical function body.
          first.ignore=true;i+=2;continue
        }
        kind='function';name=first
      } else if(['const','let','record','class','interface','simulation'].includes(wordAt)){
        if(wordAt==='record'&&(!word(ts[i+1])||ts[i+2]?.text!=='{')){
          // Numeric projects also allow a binding named "record".
          i++;continue
        }
        kind=wordAt;name=ts[i+1];next=i+2
      } else if(wordAt==='use'){
        kind='use'
        if(ts[i+1])ts[i+1].ignore=true
        if(['service','library'].includes(ts[i+1]?.text))name=ts[i+2]
        next=i+(name?3:2)
      } else if(['test','expose','export','realtime','budget'].includes(wordAt)){
        kind=wordAt
      } else if(anchored||!ts[start-1]||ts[start-1].row!==first?.row||ts[start-1].text===';'){
        // Numeric patch notation, e.g. @gain_id 2 -> gain. A declaration
        // starts at an anchor, a new statement or a new line.
        if(!anchored&&['->','=>','.',','].includes(wordAt)){i++;continue}
        for(let j=i;j<ts.length&&ts[j].row===first?.row;j=skip(ts[j])){
          if([';','=','=>'].includes(ts[j].text))break
          if(ts[j].text==='->'&&word(ts[j+1])){kind='node';name=ts[j+1];next=j+2;break}
        }
      }
      if(!kind){i=skip(ts[start]);continue}
      if(first&&name!==first&&kind!=='node')first.ignore=true
      heads.push({start,i,kind,name,anchored,prefix})
      i=Math.max(next,start+1)
    }
    for(const [index,h] of heads.entries()){
      h.end=heads[index+1]?.start??ts.length
      if(ts[h.end-1]?.text===';')h.end--
      for(let i=h.start;i<h.end;i++)ts[i].head=h
    }
  }

  function bind(project,token,kind,first,last,depth,scope,extra={}){
    if(!word(token))return null
    if(token.binding)return token.binding
    const file=token.file, ts=file.tokens
    const name=token.text
    const start=ts[first]?.start??file.source.length, end=ts[last]?.start??file.source.length
    const id=project.symbols.length
    const item={id,name,kind,file,token,scope,depth,start,end,type:'',uses:[],...extra}
    project.symbols.push(item)
    file.symbols.push(item)
    if(!file.byName.has(name))file.byName.set(name,[])
    file.byName.get(name).push(item)
    token.binding=item
    token.declaration=true
    return item
  }

  const isArrow=t=>t?.text==='->'||t?.text==='=>'
  function annotation(ts,i,end,bodyFollows=false) {
    if(![':','->'].includes(ts[i]?.text)||i>=end)return {next:i,type:''}
    const marker=i, from=++i
    let levels=0
    while(i<end&&ts[i]?.text==='List'&&ts[i+1]?.text==='<'){i+=2;levels++}
    if(word(ts[i])){
      i++
      if(ts[i]?.text==='.'&&word(ts[i+1]))i+=2
      while(i<end){
        if(ts[i]?.text==='['&&ts[i+1]?.text===']')i+=2
        else if(levels&&ts[i]?.text==='>'){levels--;i++}
        else break
      }
    }
    // A single arrow starts an inferred expression. Its first identifier
    // is a reference, even when the expression starts with a dotted name.
    if(bodyFollows&&ts[marker].text==='->'&&!isArrow(ts[i]))return {next:marker,type:''}
    for(let j=from;j<i;j++)if(word(ts[j]))ts[j].typeUse=true
    return {next:i,type:ts.slice(from,i).map(t=>t.raw).join('')}
  }
  function params(project,left,from,until,depth,scope){
    const ts=left.file.tokens
    for(let j=left.i+1;j<left.pair;j=skip(ts[j])){
      const t=ts[j]
      if(word(t)&&['(',','].includes(ts[j-1].text)){
        const info=annotation(ts,j+1,left.pair)
        bind(project,t,'parameter',from,until,depth,scope,{type:info.type})
      }
    }
  }

  function declare(project,file){
    const ts=file.tokens
    headers(file)
    for(const h of file.heads){
      let kind=h.kind, type='', left
      if(kind==='use'){
        if(h.name){
          const mode=ts[h.i+1].text
          const item=bind(project,h.name,'project',0,ts.length,0,'module',{mode,target:lookupAlias(h.name.text)})
          if(item)file.imports.set(item.name,item)
        }
        continue
      }
      if(['expose','export','realtime','budget'].includes(kind)){
        if(kind!=='budget'){
          for(const t of ts.slice(h.i+1,h.end))if(word(t))t.metadata=kind
        }
        continue
      }
      if(kind==='test'){
        h.body=h.i+2
        continue
      }
      if(!word(h.name)){
        problem(file,ts[h.start].row,'Complete the declaration before refactoring.');continue
      }
      const first=h.name.i+1
      if(['const','let'].includes(kind)){
        const info=annotation(ts,first,h.end)
        type=info.type
        if(ts[info.next]?.text!=='='){problem(file,h.name.row,'Finish the value after this declaration.');continue}
        const value=info.next+1
        const candidate=ts[value]
        kind=kind==='const'?'constant':'variable'
        h.body=value
        if(candidate?.text==='('&&candidate.pair<h.end){
          const result=annotation(ts,candidate.pair+1,h.end,true)
          if(isArrow(ts[result.next])){
            ts[result.next].functionArrow=true
            kind='function';left=candidate;type=result.type||type;h.body=result.next+1;h.arrow=true
          }
        }
      } else if(kind==='function'||kind==='simulation'){
        left=ts[first]
        if(left?.text!=='('){problem(file,h.name.row,'Complete the function signature.');continue}
        const result=annotation(ts,left.pair+1,h.end)
        type=result.type
        h.body=result.next+(ts[result.next]?.text==='='?1:0)
      } else if(kind==='record'){
        const fields=ts[first]
        if(fields?.text==='{'){
          for(let j=fields.i+1;j<fields.pair;j++){
            if(ts[j+1]?.text===':'){ts[j].ignore=true;annotation(ts,j+1,fields.pair)}
          }
        }
      }
      const symbol=bind(project,h.name,kind,0,ts.length,0,'module',{
        type,head:h,anchored:h.anchored,linked:h.prefix.some(x=>['pub','tool','export','batch'].includes(x))
      })
      if(!symbol)continue
      h.symbol=symbol
      if(left){h.params=left;params(project,left,h.body,h.end,1,'function:'+h.start)}
    }
  }


  // Local scope starts *after* the initializer. This includes semicolon-free
  // blocks and a final result expression on its own line.
  function expressionEnd(ts,from,stop) {
    const boundaries = new Set([';',',','let','const','async','join','state','next','return','for','repeat'])
    const leading = new Set(['if','else','match','new','share','await','in'])
    let i=from
    for(;i<stop;i=skip(ts[i])){
      const prev=ts[i-1], t=ts[i]
      if(boundaries.has(t.text))break
      if(i===from||leading.has(prev.text)||t.text==='else')continue
      if((word(prev)||prev.kind==='number'||prev.kind==='text'||closed.has(prev.text)) &&
          (word(t)||t.kind==='number'||t.kind==='text'))break
    }
    return i
  }

  function registerClass(project,h) {
    const ts=h.name.file.tokens
    let block=h.name.i+1
    while(block<h.end&&ts[block].text!=='{')block=skip(ts[block])
    if(block>=h.end)return
    if(ts[h.name.i+1]?.text==='(') {
      const left=ts[h.name.i+1]
      // Fields also participate in inheritance and dynamic dispatch. They
      // cannot be renamed reliably as free identifiers in a lexical index.
      for(let j=left.i+1;j<left.pair;j++){
        if(ts[j+1]?.text===':'){
          ts[j].ignore=true
          annotation(ts,j+1,left.pair)
        }
      }
      for(let j=left.pair+1;j<block;j++){
        if(ts[j].parent!==-1)ts[j].ignore=true
      }
    }
    for(let j=block+1;j<ts[block].pair;j=skip(ts[j])){
      const t=ts[j]
      if(!word(t)||ts[j-1]?.text==='.')continue
      if(['override','private','public','mut'].includes(t.text)){t.ignore=true;continue}
      if(ts[j+1]?.text===':'){t.ignore=true;annotation(ts,j+1,h.end);continue}
      if(ts[j+1]?.text!=='='||ts[j+2]?.text!=='(')continue
      t.ignore=true
      const left=ts[j+2]
      const info=annotation(ts,left.pair+1,h.end)
      const arrow=ts[info.next]
      if(!isArrow(arrow)){
        for(let k=left.i+1;k<left.pair;k++)if(ts[k+1]?.text===':')ts[k].ignore=true
        continue
      }
      arrow.functionArrow=true
      const from=arrow.i+1
      const end=expressionEnd(ts,from,ts[block].pair)
      params(project,left,from,end,3,'method:'+j)
      j=end-1
    }
  }

  const recordBrace = (ts,t) => {
    if(t?.text!=='{')return false
    const prev=ts[t.i-1], first=ts[t.i+1], second=ts[t.i+2]
    if(['record','interface','class','export','expose','realtime'].includes(t.head?.kind))return false
    if(['(', '[', '=', ':', ',','return'].includes(prev?.text))return true
    if(word(first)&&[':',','].includes(second?.text))return true
    if(isArrow(prev)&&word(first)&&word(second)&&first.row!==second.row&&
       !['let','const','return','if','match','state','async','new','share'].includes(first.text))return true
    if(!word(prev))return false
    return t.file.byName.get(prev.text)?.some(item=>item.kind==='record')||
      (ts[t.i-2]?.text==='.'&&t.file.imports.has(ts[t.i-3]?.text))
  }

  function registerScopes(project,file) {
    const ts=file.tokens
    for(const h of file.heads)if(h.kind==='class'||h.kind==='interface')registerClass(project,h)
    for(const t of ts){
      const i=t.i, parent=ts[t.parent], prev=ts[i-1]
      if(t.text==='{')t.object=recordBrace(ts,t)
      if(!parent)continue
      if(t.text==='for'&&word(ts[i+1])&&ts[i+2]?.text==='in'){
        let block=i+3
        while(block<parent.pair&&ts[block].text!=='{')block=skip(ts[block])
        if(block<parent.pair)bind(project,ts[i+1],'local',block+1,ts[block].pair,t.depth*2+1,'for:'+block)
      }
      if(['let','const','async','state'].includes(t.text)&&word(ts[i+1])&&prev?.text!=='.'){
        const info=annotation(ts,i+2,parent.pair)
        if(ts[info.next]?.text!=='=')continue
        const from=info.next+1
        const end=expressionEnd(ts,from,parent.pair)
        const kind={const:'constant',let:'local',async:'async',state:'state'}[t.text]
        const statement={start:i,from,end,form:'block',h:t.head}
        const item=bind(project,ts[i+1],kind,end,parent.pair,t.depth*2,'block:'+t.parent,
          {type:info.type,statement})
        t.local=item
        if(item)statement.symbol=item
      }
      if(isArrow(t)&&!t.functionArrow&&parent.text==='('){
        const from=i+1, end=expressionEnd(ts,from,parent.pair), depth=t.depth*2+1
        const scope='lambda:'+i
        if(word(prev)&&['(',','].includes(ts[i-2]?.text))bind(project,prev,'parameter',from,end,depth,scope)
        else if(prev?.text===')'&&['(',','].includes(ts[prev.pair-1]?.text)){
          params(project,ts[prev.pair],from,end,depth,scope)
        }
      }
      if(word(t)&&parent.object){
        if(ts[i+1]?.text===':')t.ignore=true
        else if((['{',','].includes(prev?.text)||prev?.row<t.row)&&
           ([',','}'].includes(ts[i+1]?.text)||ts[i+1]?.row>t.row))t.key=t.text
      }
    }
    for(const h of file.heads){
      const body=ts[h.body]
      if(!body||h.body>=h.end)continue
      if(h.symbol?.kind==='function'&&body.text==='{'&&!body.object){
        let start=h.body+1
        while(start<body.pair){
          if(ts[start].text===';'){start++;continue}
          if(ts[start].local){
            const statement=ts[start].local.statement
            if(!['constant','local'].includes(ts[start].local.kind))break
            file.statements.push(statement)
            start=statement.end
          }else{
            const from=start+(ts[start].text==='return'?1:0)
            let end=body.pair
            if(ts[end-1]?.text===';')end--
            if(from<end)file.statements.push({start,from,end,h,form:'block'})
            break
          }
        }
      } else if(['function','constant','variable'].includes(h.symbol?.kind)){
        const form=h.symbol.kind==='function'?'arrow':'global'
        const statement={start:h.start,from:h.body,end:h.end,h,form,symbol:h.symbol}
        h.symbol.statement=statement
        file.statements.push(statement)
      }
    }
  }

  function candidates(file,name,offset,qualified=false) {
    const options=[]
    for(const {id,start,end,depth} of file?.byName.get(name)||[]){
      if(qualified&&depth!==0)continue
      options.push({id,start,end,depth})
    }
    return {offset,options}
  }
  function resolve(project,tokens,requests){
    if(!tokens.length)return
    const ids=batches('resolveAll',requests)
    for(const [n,id] of ids.entries()){
      const t=tokens[n]
      if(id===-2)problem(t.file,t.row,'More than one binding can mean “'+t.text+'”. Give them distinct names.')
      if(id<0)continue
      const item=project.symbols[id]
      t.binding=item
      item.uses.push(t)
      if(t.metadata||t.qualified)item.linked=true
    }
  }

  const syntax = new Set(['let','const','fn','function','return','if','else','true','false','match','test','expose','export',
    'use','async','join','state','next','for','in','repeat','while','tool','pub','realtime','class','extends','implements',
    'new','this','mut','private','public','override','share','batch','budget','_'])
  function index(files){
    const entries=Object.entries(files).filter(([path,source])=>path.endsWith('.cradle')&&typeof source==='string')
    if(cache&&cache.files.size===entries.length&&entries.every(([path,source])=>cache.files.get(path)?.source===source))return cache
    const project={files:new Map(),symbols:[],references:[],issue:''}
    for(const [path,source] of entries){
      const file=scan(path,source)
      project.files.set(path,file)
      if(file.issue)continue
      declare(project,file)
      if(!file.issue)registerScopes(project,file)
    }
    const bare=[], dotted=[]
    for(const file of project.files.values()){
      if(file.issue)continue
      for(const t of file.tokens){
        if(t.declaration||t.ignore||!word(t))continue
        const prev=file.tokens[t.i-1]
        if(prev?.text==='.')dotted.push(t)
        else if((!syntax.has(t.text)||file.byName.has(t.text))&&!(t.typeUse&&primitive.has(t.text))){
          if(file.tokens[t.i+1]?.text===':'&&!t.typeUse)continue
          bare.push(t)
          project.references.push(t)
        }
      }
    }
    resolve(project,bare,bare.map(t=>candidates(t.file,t.text,t.start)))
    const linked=[], queries=[]
    for(const t of dotted){
      const alias=bound(t.file.tokens[t.i-2])
      if(alias?.kind!=='project')continue
      t.qualified=true
      const target=project.files.get(alias.target)
      if(!target)t.linkIssue='Open the connected project “'+alias.name+'” to follow this reference.'
      else{
        linked.push(t)
        project.references.push(t)
        queries.push(candidates(target,t.text,target.tokens[0]?.start??0,true))
      }
    }
    resolve(project,linked,queries)
    for(const f of project.files.values()){
      project.issue ||= f.issue
      for(const item of f.symbols)item.uses.sort((a,b)=>a.file.path.localeCompare(b.file.path)||a.start-b.start)
    }
    cache=project
    return project
  }

  function lookup(project,path,offset){
    const file=project.files.get(path)
    required(file,'Choose a Cradle source file in the open project.')
    required(!file.issue,file.issue)
    required(Number.isSafeInteger(offset)&&offset>=0&&offset<=file.source.length,'Place the cursor on a name in the file.')
    const token=file.tokens.find(t=>word(t)&&t.start<=offset&&offset<=t.end)
    required(token,'Place the cursor on a declared name or one of its uses.')
    required(!token.linkIssue,token.linkIssue)
    required(token.binding,token.ignore||file.tokens[token.i-1]?.text==='.'
      ?'Member names and syntax markers need type information. Choose a local binding or module declaration.'
      :'No declaration for “'+token.text+'” in the open projects.')
    return token.binding
  }

  // Edits always refer to the same original snapshot. A failing precondition
  // returns the original buffers, even if another file had a valid edit.
  function apply(files,edits){
    const output={...files}, groups=new Map()
    for(const e of edits){
      required(Object.hasOwn(files,e.path)&&typeof e.text==='string','The edited file is no longer open.')
      if(!groups.has(e.path))groups.set(e.path,[])
      groups.get(e.path).push(e)
    }
    for(const [path,list] of groups){
      const original=files[path], fragments=[]
      let cursor=original.length
      for(const {start,end,text} of list.sort((a,b)=>b.start-a.start||b.end-a.end)){
        required(Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&0<=start&&start<=end&&end<=cursor,
          'These edits overlap. Re-select the expression in its current version.')
        fragments.push(original.slice(end,cursor),text)
        cursor=start
      }
      output[path]=original.slice(0,cursor)+fragments.reverse().join('')
    }
    return output
  }

  const renameGuard = item => required(item.kind!=='project',
    'A project name belongs to the workspace manifest. Rename a declaration in the connected file instead.')
  function checkName(name,original,collision){
    const error=call('nameError',String(name??''),original,collision)
    required(!error,error)
  }

  function rename(project,files,item,name){
    renameGuard(item)
    checkName(name,item.name,item.file.byName.get(name)?.some(s=>s.scope===item.scope)??false)
    const edits=call('replaceSites',[patch(item.token),...item.uses.map(patch)],name)
    const updated=index(apply(files,edits))
    verifyBindings(project,updated)
    return edits
  }
  function verifyBindings(project,updated){
    required(!updated.issue,updated.issue)
    // Rebuild instead of checking spelling alone. Declaration IDs are allocated
    // in lexical order and remain stable through renames and shorthand expansion.
    required(updated.symbols.length===project.symbols.length&&
      updated.references.length===project.references.length&&project.references.every((t,i)=>
        bound(t)?.id===bound(updated.references[i])?.id),
      'This rename would capture a different binding or hide a use. Choose a more specific name.')
  }

  // Delimiters and whitespace stay put. A comment can belong to either
  // neighbour, so moving it speculatively would be unsafe.
  function argumentsOf(left){
    const file=left.file,ts=file.tokens,parts=[]
    required(left.text==='('&&left.pair>left.i,'Finish the argument list in '+file.path+'.')
    let first=left.i+1
    for(let j=first;j<=left.pair;j=skip(ts[j])){
      if(j!==left.pair&&ts[j].text!==',')continue
      if(first<j)parts.push({first:ts[first],last:ts[j-1]})
      else required(j===left.pair,'Complete the argument before the comma in '+file.path+'.')
      first=j+1
    }
    return parts
  }
  function functionParameters(item){
    required(item.kind==='function'&&item.head?.params,'Place the cursor on a named Cradle function or a direct call.')
    const args=argumentsOf(item.head.params)
    required(args.length,'This function has no parameters to rename or reorder.')
    return args.map(({first})=>{
      required(first.binding?.kind==='parameter','Only simple named parameters are supported.')
      return first.binding
    })
  }
  function signature(files,path,start){
    try{
      const project=index(files)
      required(!project.issue,project.issue)
      const item=lookup(project,path,start)
      const parameters=functionParameters(item).map(({name,type},index)=>({name,type,index}))
      const uses=item.uses.filter(t=>!t.metadata)
      return {ok:true,name:item.name,parameters,linked:item.linked,path:item.file.path,uses:uses.length,
        files:new Set([item.file.path,...uses.map(t=>t.file.path)]).size}
    }catch(error){return {ok:false,message:error.message}}
  }
  function changeSignature(project,files,item,order){
    const params=functionParameters(item)
    required(Array.isArray(order)&&order.length===params.length&&
      order.every(p=>Number.isSafeInteger(p?.index)&&params[p.index]&&typeof p.name==='string')&&
      new Set(order.map(p=>p.index)).size===params.length,'Include each original parameter once.')
    required(new Set(order.map(p=>p.name)).size===order.length,'Give each parameter a unique name.')
    const renames=[]
    for(const {index:i,name} of order){
      const param=params[i]
      if(param.name===name)continue
      checkName(name,param.name,false)
      renames.push(...call('replaceSites',[patch(param.token),...param.uses.map(patch)],name))
    }
    const renamed=apply(files,renames)
    const updated=index(renamed)
    verifyBindings(project,updated)
    if(!order.some((p,i)=>p.index!==i))return renames
    const target=updated.symbols[item.id], permutations=[]
    function reorder(left,declaration=false){
      const ts=left.file.tokens,parts=argumentsOf(left)
      const where=left.file.path+':'+(left.row+1)
      required(parts.length===params.length,'Check the argument count at '+where+'.')
      required(!hasComment(left.file,left.start,ts[left.pair].end),'Move the comment outside the argument list at '+where+' before reordering.')
      const values=parts.map(({first,last})=>{
        if(!declaration){
          for(let j=first.i;j<=last.i;j++){
            const t=ts[j],prev=ts[j-1]
            const safe=t.kind==='number'||t.kind==='text'||word(t)&&!['new','join','async','await','mut','return','if','match'].includes(t.text)||
              ['+','-','*','/','%','>','<','>=','<=','==','!=','&&','||','!',')'].includes(t.text)||
              t.text==='('&&!word(prev)&&![')',']','}'].includes(prev.text)
            required(safe,'Extract the expression at '+where+' into a local value first. Reordering could change evaluation order.')
          }
        }
        return left.file.source.slice(first.start,last.end)
      })
      const result=call('rearrange',values,order.map(p=>p.index))
      parts.forEach(({first,last},i)=>{
        if(result[i]!==values[i])permutations.push({path:left.file.path,start:first.start,end:last.end,text:result[i]})
      })
    }
    reorder(target.head.params,true)
    for(const t of target.uses){
      if(t.metadata)continue
      const left=t.file.tokens[t.i+1]
      required(left?.text==='(','The function is used as a value at '+t.file.path+':'+(t.row+1)+'. Update that use before reordering.')
      reorder(left)
    }
    // The two transforms used different snapshots. Publish one atomic patch per
    // affected file against the original, never offsets from the interim index.
    const output=apply(renamed,permutations)
    return Object.keys(files).filter(path=>output[path]!==files[path]).map(path=>({
      path,start:0,end:files[path].length,text:output[path]}))
  }

  const precedence=new Map([['||',1],['&&',2],['==',3],['!=',3],['>',4],['>=',4],['<',4],['<=',4],
    ['+',5],['-',5],['*',6],['/',6],['%',6]])
  const numericFunctions=new Set(['abs','min','max','floor','ceil','sqrt','sin','cos','exp','log','log10'])
  function typeOf(item) {
    if(!item)return ''
    if(item.type)return item.type
    if(item.kind==='node')return 'number'
    if(!item.statement||item.busy)return ''
    item.busy=true
    try {
      item.type=expressions(item.file,item.statement)?.root.type||''
      return item.type
    }finally{item.busy=false}
  }

  // Parse only the expression subset for which we can preserve grouping and
  // evaluation order. The actual CRADLE compiler remains the source of truth.
  function expressions(file,statement) {
    if('expressions' in statement)return statement.expressions
    statement.expressions=null
    const ts=file.tokens, end=statement.end, nodes=[]
    let i=statement.from, level=0, conditional=0
    const peek=()=>i<end?ts[i].text:''
    const need=text=>{if(peek()!==text)throw Error();i++}
    const remember=(from,type,pure,atomic=false)=>{
      const node={from,end:i,type,pure,atomic,conditional:conditional>0}
      nodes.push(node)
      return node
    }
    function expression(min=0){
      if(++level>128||i>=end)throw Error()
      const from=i, t=ts[i++], text=t.text
      let lhs
      if(text==='('){
        const nested=expression()
        need(')')
        lhs=remember(from,nested.type,nested.pure,true)
      }else if(text==='-'||text==='!'){
        const value=expression(7)
        lhs=remember(from,text==='!'?'bool':'number',value.pure)
      }else if(text==='if'){
        const condition=expression()
        conditional++
        need('{')
        const yes=expression()
        need('}')
        need('else')
        const nested=peek()==='if'
        if(!nested)need('{')
        const no=expression()
        if(!nested)need('}')
        conditional--
        lhs=remember(from,yes.type===no.type?yes.type:'',condition.pure&&yes.pure&&no.pure)
      }else if(t.kind==='number'||t.kind==='text'||text==='true'||text==='false'){
        lhs=remember(from,word(t)?'bool':t.kind,true,true)
      }else if(word(t)||text==='pi'||text==='sqrt'){
        let name=t
        if(peek()==='.'&&bound(t)?.kind==='project'){i++;name=ts[i++]}
        if(peek()==='('){
          i++
          while(i<end&&peek()!==')'){
            expression()
            if(peek()!==',')break
            i++
          }
          need(')')
          const result=bound(name)?.type||(!bound(name)&&numericFunctions.has(name.text)?'number':'')
          lhs=remember(from,result,false)
        }else{
          const item=bound(name)
          const pi=!item&&text==='pi'
          lhs=remember(from,pi?'number':typeOf(item),pi||['constant','parameter','node'].includes(item?.kind),true)
        }
        while(peek()==='.'||peek()==='['){
          if(peek()==='['){
            i++;expression();need(']')
            lhs=remember(from,lhs.type.endsWith('[]')?lhs.type.slice(0,-2):'',false)
          }else{
            i++
            if(!word(ts[i]))throw Error()
            const field=ts[i++]
            lhs=remember(from,field.text==='length'?'number':'',false)
          }
        }
      }else throw Error()
      while(i<end){
        const op=peek(), strength=precedence.get(op)
        if(!strength||strength<min)break
        i++
        if(strength<=2)conditional++
        const rhs=expression(strength+1)
        if(strength<=2)conditional--
        const result=strength<=4?'bool':op==='+'&&(lhs.type==='text'||rhs.type==='text')?'text':
          lhs.type===rhs.type?lhs.type:''
        lhs=remember(from,result,lhs.pure&&rhs.pure)
      }
      level--
      return lhs
    }
    try {
      const root=expression()
      if(i===end)statement.expressions={root,nodes}
    }catch{/* Unsupported expressions are never edited speculatively. */}
    return statement.expressions
  }

  function hasComment(file,start,end){
    return file.lines.some(line=>line.commentAt>=start&&line.commentAt<end)
  }
  function inlineInfo(item){
    const {file,statement,uses}=item
    const ts=file.tokens
    const root=item.kind==='constant'&&statement&&expressions(file,statement)?.root
    let pure=!!root?.pure,captured=false,expression='',declaration
    if(pure){
      const first=ts[statement.start], value=ts[root.from], last=ts[root.end-1]
      let start=first.start, end=last.end
      if(ts[root.end]?.text===';')end=ts[root.end].end
      expression=file.source.slice(value.start,last.end)
      pure=!hasComment(file,start,end)
      const line=file.lines[first.row], next=file.lines[last.row+1]?.start??file.source.length
      if(!file.source.slice(line.start,start).trim()&&!file.source.slice(end,next).trim()){
        start=line.start;end=next
      }else{
        while(/[ \t]/.test(file.source[end]||''))end++
      }
      declaration=site(file.path,start,end)
      const dependencies=new Map()
      for(const t of ts.slice(root.from,root.end)){
        const dep=bound(t)
        if(t.qualified||dep?.id===item.id||(!dep&&word(t)&&!['true','false'].includes(t.text))){
          pure=false;break
        }
        if(dep)dependencies.set(dep.id,dep)
      }
      for(const dep of dependencies.values()){
        const resolved=batches('resolveAll',uses.map(t=>candidates(t.file,dep.name,t.start)))
        if(resolved.some(id=>id!==dep.id)){captured=true;break}
      }
    }
    const issue=call('inlineError',item.kind,!!(item.linked||item.anchored),uses.length,pure,captured)
    return {issue,declaration,expression,atomic:!!root?.atomic}
  }
  function inline(item){
    const {issue,declaration,expression,atomic}=inlineInfo(item)
    required(!issue,issue)
    return call('inlineValue',declaration,item.uses.map(patch),expression,atomic)
  }

  function extract(file,{kind,start,end,name}){
    const {source,tokens:ts,eol}=file
    required(Number.isInteger(start)&&Number.isInteger(end)&&start>=0&&end>start&&end<=source.length,
      'Select a complete expression first.')
    while(start<end&&/\s/u.test(source[start]))start++
    while(end>start&&/\s/u.test(source[end-1]))end--
    required(end>start,'Select a complete expression first.')
    const from=ts.findIndex(t=>t.start===start)
    const last=ts.findIndex(t=>t.end===end)
    required(from>=0&&last>=from&&!hasComment(file,start,end),
      'Select whole tokens. Keep comments outside the selection.')
    const statement=file.statements.find(s=>s.from<=from&&last<s.end)
    required(statement,'Choose a calculation inside a function body or a module value.')
    const parsed=expressions(file,statement)
    const node=parsed?.nodes.find(n=>n.from===from&&n.end===last+1)
    required(node,'Select a complete calculation. Include its operands and any grouping parentheses.')
    const helper=kind==='extractFunction'
    required(helper||!node.conditional,
      'Moving this value before the branch would evaluate it unconditionally. Extract a function here instead.')
    const h=statement.h
    if(!helper&&node.from!==statement.from){
      const movedAcrossCall=ts.slice(statement.from,node.from).some(t=>t.text===')'&&
        t.pair>=statement.from&&word(ts[t.pair-1])&&!numericFunctions.has(ts[t.pair-1].text))
      required(!movedAcrossCall,'This move could change the order of calls. Extract a function to keep the original order.')
    }
    const global=helper||statement.form==='global'
    const first=ts[global?h.start:statement.start]
    const line=file.lines[first.row]
    const prefix=source.slice(line.start,first.start)
    const indent=prefix.match(/^[ \t]*/)[0]
    const collision=file.tokens.some(t=>word(t)&&t.text===name&&
      !t.ignore&&ts[t.i-1]?.text!=='.'&&(global||t.head===h||t.binding?.scope==='module'))
    checkName(name,'',collision)
    let insert=first.start, form=statement.form
    let place=site(file.path,start,end),before='',after=''
    if(helper){
      // Keep attached documentation and anchors on the original declaration.
      let row=first.row
      while(row>0&&!file.lines[row-1].tokens.length&&file.lines[row-1].comment)row--
      if(!prefix.trim())insert=file.lines[row].start
    }else if(form==='arrow'){
      required(h.arrow,'Extract a function or convert this declaration to an arrow function first.')
      const left=ts[statement.from].start, right=ts[statement.end-1].end
      place=site(file.path,left,right)
      before=source.slice(left,start)
      after=source.slice(end,right)
    }else if(form==='block'&&prefix.trim())form='inline'
    const local=new Map()
    for(const t of ts.slice(from,last+1)){
      const item=bound(t)
      if(!item||item.scope==='module')continue
      required(item.kind!=='async'&&item.kind!=='state'&&!item.scope.startsWith('lambda:'),
        'Keep state, asynchronous joins and lambda parameters in their original scope.')
      if(!local.has(item.id))local.set(item.id,{name:item.name,type:typeOf(item)})
    }
    const inputs=[...local.values()]
    const result=node.type||((node===parsed.root&&statement.symbol?.type)||'')
    const selection={site:place,insert,expression:source.slice(start,end),result,inputs,indent,eol,form,before,after}
    const issue=call('extractError',kind,selection)
    required(!issue,issue)
    return call(kind,name,selection)
  }

  function arrows(project){
    const candidates=[]
    for(const {path,source,tokens,issue} of project.files.values()){
      required(!issue,issue)
      for(const t of tokens){
        if(t.kind!=='punct'||![':','=>','→'].includes(t.raw))continue
        const site={path,start:t.start,end:t.end,key:''}
        candidates.push({site,token:t.raw,previous:tokens[t.i-1]?.text||'',
          left:t.start>0&&!/\s/u.test(source[t.start-1]),right:t.end<source.length&&!/\s/u.test(source[t.end])})
      }
    }
    return batches('arrowEdits',candidates)
  }

  function format(file){
    let depth=0
    const lines=file.lines.map(({tokens,comment})=>{
      let leading=0
      while(leading<tokens.length&&closed.has(tokens[leading]))leading++
      const indent='    '.repeat(Math.max(0,depth-leading))
      for(const t of tokens)depth+=open.has(t)?1:closed.has(t)?-1:0
      return {tokens,comment,indent}
    })
    const rendered=batches('format',lines)
    const edits=[], chunks=[]
    for(const [i,row] of file.lines.entries()){
      const end=file.lines[i+1]?.start??file.source.length
      const original=file.source.slice(row.start,end)
      const eol=original.match(/(\r\n|\r|\n)$/)?.[0]||''
      const text=rendered[i]
      if(text+eol!==original)edits.push({path:file.path,start:row.start,end:end-eol.length,text})
      chunks.push(text,eol)
    }
    const formatted=scan(file.path,chunks.join(''))
    required(!formatted.issue&&formatted.lines.length===file.lines.length&&file.lines.every((line,i)=>
      line.comment===formatted.lines[i].comment&&line.tokens.length===formatted.lines[i].tokens.length&&
      line.tokens.every((word,j)=>word===formatted.lines[i].tokens[j])),
      'Formatting would change a token or comment. Add an explicit separator and retry.')
    return edits
  }

  function analyze(files,path,offset){
    try{
      const project=index(files), item=lookup(project,path,offset)
      const can=[]
      if(!project.issue&&item.kind!=='project'){
        can.push('rename')
        if(item.kind==='constant'&&!inlineInfo(item).issue)can.push('inlineConstant')
      }
      const usages=item.uses.map(point)
      const message=project.issue||(item.kind==='project'?'The workspace manifest owns this project name.':
        item.name+' has '+usages.length+(usages.length===1?' use.':' uses.'))
      return {ok:true,message,name:item.name,kind:item.kind,definition:point(item.token),usages,can}
    }catch(error){
      return {ok:false,message:error.message,name:'',kind:'',definition:null,usages:[],can:[]}
    }
  }

  function plan(files,request){
    try{
      const {kind,path,start,name}=request
      const project=index(files), file=project.files.get(path)
      required(file,'Choose a CRADLE source file in the open project.')
      required(!file.issue,file.issue)
      let edits
      if(kind==='arrows')edits=arrows(project)
      else if(kind==='format')edits=format(file)
      else{
        required(!project.issue,project.issue)
        if(kind==='rename')edits=rename(project,files,lookup(project,path,start),name)
        else if(kind==='changeSignature')edits=changeSignature(project,files,lookup(project,path,start),request.parameters)
        else if(kind==='inlineConstant')edits=inline(lookup(project,path,start))
        else if(kind==='extractVariable'||kind==='extractFunction')edits=extract(file,request)
        else fail('Choose rename, extract variable, extract function, inline constant or format.')
      }
      const output=apply(files,edits)
      const count=new Set(edits.map(e=>e.path)).size
      const message=edits.length===0?(kind==='arrows'?'This project already uses ->.':'Already formatted.'):
        edits.length+(edits.length===1?' edit':' edits')+' in '+count+(count===1?' file.':' files.')
      return {ok:true,message,files:output,edits}
    }catch(error){
      return {ok:false,message:error.message,files:{...files},edits:[]}
    }
  }

  return {analyze,signature,plan}
}
