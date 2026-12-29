// Local language support for request files, SQL and Spring configuration.
// A catalog contains identifiers and types, never rows or HTTP responses.
const requestFile=path=>/\.(?:rest|http)$/i.test(path)
const serviceSource=path=>/\.(?:sql|http|rest|properties|ya?ml|xml)$/i.test(path)
const canSuggest=path=>hasLanguage(path)||serviceSource(path)||!!pluginLanguages.get(path)
const canHighlight=path=>canSuggest(path)||/\.(?:[cm]?[jt]sx?|json)$/i.test(path)
let sqlVocabulary,httpVerbs
const sqlWords=()=>sqlVocabulary??=new Set(cr('editing.sqlWords'))
const httpMethods=()=>httpVerbs??=cr('editing.methods')
const configurationHints=[
  ['server.port','number','Port for the embedded web server.'],['server.address','text','Bind the application to a local address.'],
  ['server.servlet.context-path','text','Base path for servlet routes.'],
  ['spring.application.name','text','Name used to identify this Spring application.'],
  ['spring.profiles.active','text','Comma-separated active profile names.'],
  ['spring.config.activate.on-profile','text','Use this configuration document for a matching profile.'],
  ['spring.datasource.url','text','JDBC URL for the data source.'],
  ['spring.jpa.show-sql','bool','Log SQL statements during development.'],
  ['spring.jpa.hibernate.ddl-auto','text','Choose the database schema initialization policy.'],
  ['logging.level.root','text','Default logging level.']
]
const httpHeaders=[
  ['Accept','application/json','Media types the client accepts.'],
  ['Content-Type','application/json','Media type of the request body.'],
  ['Cache-Control','no-cache','Cache directives for this request.'],
  ['If-None-Match','*','Make a request conditional on the entity tag.']
]
// Emit every character including whitespace so visual offsets agree with
// selections, highlights, diagnostics and the editable text.
// A POM is data. Inspect only the bounded text in the open buffer. Never
// resolve external entities, settings, remote metadata or environment values.
const pomFile=path=>/(?:^|[\\/])pom\.xml$/i.test(path)
function xmlTokens(line){
  const tokens=[]
  let inTag=false
  for(const m of line.matchAll(/<!--.*?(?:-->|$)|<!\[CDATA\[.*?(?:\]\]>|$)|<\/?[\w.:-]+|\$\{[^}]*\}?|"[^"]*"?|'[^']*'?|\/?>|\s+|[\w.:-]+|./g)){
    const part=m[0],start=m.index
    let color=''
    if(part.startsWith('<!--'))color='comment'
    else if(part.startsWith('<!['))color='str'
    else if(part[0]==='<'){inTag=true;color='kw'}
    else if(part.endsWith('>')){inTag=false;color='punc'}
    else if(part.startsWith('$'+'{'))color='field'
    else if(/^\s/.test(part))color=''
    else if(/^['"]/.test(part))color='str'
    else if(part==='=')color='op'
    else if(inTag)color='param'
    else if(/^\d/.test(part))color='num'
    else color='str'
    tokens.push({start,end:start+part.length,color})
  }
  return tokens
}
function xmlHints(doc,range,before,add){
  const start=range.start,left=doc.source.slice(Math.max(0,start-131072),start)
  const tail=doc.source.slice(range.end,range.end+128)
  const stack=[],properties=new Set(['project.version','project.artifactId','project.groupId','project.basedir','project.build.directory'])
  const pom=pomFile(doc.path)
  let comment=false
  for(const tag of left.matchAll(/<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<(\/?)([a-zA-Z_][\w.:-]*)\b([^<>]*)>/g)){
    if(!tag[2]){comment=!tag[0].endsWith('>');continue}
    if(tag[1]){if(stack.at(-1)===tag[2])stack.pop();continue}
    if(stack.at(-1)==='properties')properties.add(tag[2])
    if(!tag[3].trimEnd().endsWith('/'))stack.push(tag[2])
  }
  if(comment)return
  const parent=stack.at(-1)||''
  if(before.endsWith('</')&&parent){
    add(parent,'element','Close <'+parent+'>',parent+(tail.startsWith('>')?'':'>'))
  }else if(pom&&before.endsWith('<')){
    for(const tag of cr('editing.pomChildren',parent)){
      const paired=!/^(?:\s*[/>]|\s+[\w.:-]+=)/.test(tail)
      const hasClose=tail.startsWith('</'+tag+'>')
      const item=add(tag,'element','Maven · '+(parent||'document')+' / '+tag,
        paired?tag+'>'+(hasClose?'':'</'+tag+'>'):tag)
      if(item&&paired)item.selection={start:tag.length+1,end:tag.length+1}
    }
  }else if(pom&&before.endsWith('$'+'{')){
    for(const prop of properties)add(prop,'property','Maven property · '+prop,prop+(tail.startsWith('}')?'':'}'))
  }else if(pom&&/>\s*$/.test(before)){
    const options={scope:['compile','provided','runtime','test','system','import'],packaging:['jar','pom','war','ear','maven-plugin'],optional:['true','false'],modelVersion:['4.0.0']}
    if(Object.hasOwn(options,parent))for(const value of options[parent])add(value,'value','Maven '+parent)
  }
}
function dataTokens(path,line){
  if(/\.xml$/i.test(path))return xmlTokens(line)
  const parts=[],push=(start,end,color)=>{if(end>start)parts.push({start,end,color})}
  if(/\.sql$/i.test(path)){
    const pattern=/--.*|\/\*.*?(?:\*\/|$)|'(?:''|[^'])*'?|"(?:""|[^"])*"?|\x60[^\x60]*\x60?|\b\d+(?:\.\d+)?|\w+|\s+|./g
    for(const match of line.matchAll(pattern)){
      const token=match[0],word=token.toLowerCase(),start=match.index,end=start+token.length
      const color=token.startsWith('--')||token.startsWith('/*')?'comment':token[0]==="'"?'str':
        /^[\x60"]/.test(token)?'field':/^\d/.test(token)?'num':/^\s/.test(token)?'':
        /^(?:true|false|null)$/.test(word)?'num':/^\w/.test(word)&&line[end]==='('?'fn':
        sqlWords().has(word)?'kw':/^\w/.test(token)?'id':/^[(),.;]$/.test(token)?'punc':'op'
      push(start,end,color)
    }
    return parts
  }
  if(/^\s*(?:#|\/\/)/.test(line))return [{start:0,end:line.length,color:/^\s*###/.test(line)?'tag':'comment'}]
  const request=requestFile(path)
  const method=request&&line.match(/^\s*([A-Z]+)\s+/)
  const key=line.match(/^\s*(?:-\s+)?[@\w\-.]+\s*[:=]/)
  let from=0
  if(method&&httpMethods().includes(method[1])){
    from=method[0].length;push(0,from,'kw')
  }else if(key){
    from=key[0].length;push(0,from-1,'param');push(from-1,from,'op')
  }else if(request)return lexLine(line)
  for(const match of line.slice(from).matchAll(/\{\{[^}]*\}\}|\$\{[^}]*\}|\s+#.*|[^{$\s]+|\s+|./g)){
    const token=match[0],start=from+match.index
    const color=/^(?:\{\{|\$\{)/.test(token)?'field':/^\s+#/.test(token)?'comment':
      /^(?:true|false|null|[-+]?\d+(?:\.\d+)?)$/i.test(token)?'num':'str'
    push(start,start+token.length,color)
  }
  return parts
}
function serviceWord(doc,at){
  const chars=/\.(?:properties|xml)$/i.test(doc.path)?/[\w.-]/:/\.sql$/i.test(doc.path)?/[\w$]/:/[\w-]/
  let start=at,end=at
  while(start>0&&chars.test(doc.source[start-1]))start--
  while(end<doc.source.length&&chars.test(doc.source[end]))end++
  return {start,end,word:doc.source.slice(start,end)}
}
function serviceCompletions(doc,offset){
  const range=serviceWord(doc,offset),prefix=doc.source.slice(range.start,offset)
  const line=doc.row(offset),before=doc.source.slice(doc.starts[line],range.start)
  const items=[],seen=new Set(),query=prefix.toLowerCase()
  let hover
  const add=(label,kind,detail,insert=label,type='')=>{
    const id=label.toLowerCase()
    if(!id.startsWith(query)||seen.has(id))return
    seen.add(id)
    const item={label,kind,insert,detail,type}
    if(id===range.word.toLowerCase())hover=item
    if(items.length<120)items.push(item)
    return item
  }
  if(!/^\s*(?:#|--|\/\/)/.test(before)){
    if(/\.xml$/i.test(doc.path)){
      xmlHints(doc,range,before,add)
    }else if(requestFile(doc.path)){
      if(!before.trim()){
        for(const method of httpMethods())add(method,'keyword',method+' · HTTP request method')
        for(const [header,value,detail] of httpHeaders)add(header,'header',detail,header+': '+value)
      }
    }else if(/\.sql$/i.test(doc.path)){
      const hints=services.schemaHints?.()||[]
      const tableContext=/\b(?:from|join|update|into|table)\s+$/i.test(before)
      const qualifier=before.match(/([\w$]+)\.$/)?.[1]?.toLowerCase()
      let table=qualifier
      if(qualifier){
        const statement=doc.source.slice(Math.max(0,offset-8192),Math.min(doc.source.length,offset+8192))
        const names=[...statement.matchAll(/\b(?:from|join)\s+([\w$]+)\s+(?:as\s+)?([\w$]+)/gi)]
          .filter(m=>m[2].toLowerCase()===qualifier).map(m=>m[1].toLowerCase())
        if(new Set(names).size===1)table=names[0]
      }
      for(const hint of hints){
        if(tableContext&&hint.kind==='column')continue
        if(table&&!(hint.kind==='column'&&hint.table?.toLowerCase()===table))continue
        const name=hint.label
        if(!name||/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name))continue
        const plain=/^[a-z_][a-z0-9_$]*$/.test(name)&&!sqlWords().has(name)
        add(name,hint.kind,hint.detail||hint.table||hint.kind,plain?name:'"'+name.replaceAll('"','""')+'"')
      }
      if(!qualifier)for(const word of sqlWords())add(word.toUpperCase(),'keyword','SQL · '+word.toUpperCase(),
        prefix&&prefix===query?word:word.toUpperCase())
    }else if(!before.trim()){
      const yaml=/\.ya?ml$/i.test(doc.path),parents=[]
      if(yaml){
        let indent=before.length
        for(let r=line-1;r>=Math.max(0,line-128)&&indent>0;r--){
          const key=doc.line(r).match(/^(\s*)([\w-]+):\s*(?:#.*)?$/)
          if(key&&key[1].length<indent){parents.unshift(key[2]);indent=key[1].length}
        }
      }
      for(const [path,type,description] of configurationHints){
        const parts=path.split('.')
        if(yaml&&parents.some((p,i)=>p!==parts[i]))continue
        const label=yaml?parts[parents.length]:path
        if(!label)continue
        const branch=yaml&&parts.length>parents.length+1
        const suffix=/^\s*[:=]/.test(doc.line(line).slice(range.end-doc.starts[line]))?'':yaml?': ':'='
        add(label,'property',branch?'Spring configuration · '+label:description,label+suffix,branch?'group':type)
      }
    }
  }
  return {prefix,range,items,hover}
}
