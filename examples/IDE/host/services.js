// Spring source exploration and the local SQLite console share a transient
// workspace. Never index an HTTP response, a query result or a live database.
const services = (() => {
  // This function also runs in an isolated worker. Keep it self-contained.
  // Tokens carry UTF-16 offsets, the same coordinates the editor navigates to.
  function parseFile(path,source) {
    const output={beans:[],routes:[],requests:[],properties:[],references:[],tables:[],entities:[],shapes:[],partial:false}
    const module=path.match(/^(.*?)\/?src\/(?:main|test)\//)?.[1]||''
    const profile=path.match(/(?:^|\/)application(?:-([^.\/]+))?\.(?:ya?ml|properties)$/i)?.[1]||''
    const kotlin=/\.kt$/i.test(path)
    const loc=token=>({path,start:token.start,end:token.end,module})
    if(/(?:^|\/)http-client\.env\.json$/i.test(path))return output
    if(/\.(?:http|rest)$/i.test(path)) {
      // Keep source ranges, never header/body/variable values, in the shared
      // parse cache. Resolve the selected document only when opened.
      const vars=new Map()
      let offset=0,row=0,request=null,title='',unsupported=false,checks=[]
      const heading=value=>/^[\p{L}\d][\p{L}\d ._/-]{0,63}$/u.test(value)&&
        !/(?:\b(?:bearer|basic)\s|token|password|credential|secret|api[_-]?key|\b[A-Za-z0-9_-]{28})/i.test(value)?value:''
      for(const raw of source.split('\n')) {
        const start=offset,line=raw.trim()
        offset+=raw.length+1;row++
        if(line.startsWith('###')) {
          if(request)request.until=start
          request=null
          title=heading(line.slice(3).trim())
          unsupported=false;checks=[]
          if(output.requests.length>=500){output.partial=true;break}
        } else if(!line||request)continue
        else if(line.startsWith('#')||line.startsWith('//')) {
          const name=/^(?:#|\/\/)\s*@name\s+(.+)$/.exec(line)
          if(name)title=heading(name[1])
          if(/^(?:#|\/\/)\s*@expect\b/.test(line)) {
            if(checks.length>=16)unsupported=true
            else checks.push({start,end:start+raw.length,row})
          }
        } else if(line.startsWith('@')) {
          const declared=/^@([A-Za-z_][\w-]{0,47})\s*=\s*/.exec(line)
          if(!declared||vars.size>=64)unsupported=true
          else vars.set(declared[1],{name:declared[1],start:start+raw.indexOf('@')+declared[0].length,end:start+raw.length})
        } else {
          const verb=/^([A-Z]{2,12})\s+/i.exec(line)?.[1]
          if(!verb){unsupported=true;continue}
          const at=start+raw.indexOf(verb)
          request={...loc({start:at,end:at+verb.length}),until:source.length,row,verb:verb.toUpperCase(),
            name:title||'Request '+(output.requests.length+1),variables:Array.from(vars.values()),unsupported,checks}
          output.requests.push(request)
        }
      }
      return output
    }
    // Store reference names and source ranges only. Fallback literals can
    // themselves be credentials, including when the key looks harmless.
    function placeholders(raw,start) {
      const keys=[]
      for(const match of raw.matchAll(/\$\{([A-Za-z_][\w.-]{0,159})([:}])/g)) {
        if(keys.length>=16){output.partial=true;break}
        const position=start+match.index+2
        keys.push({key:match[1],fallback:match[2]===':',path,module,start:position,end:position+match[1].length})
      }
      return keys
    }
    if(/\.(?:properties|ya?ml)$/i.test(path)) {
      const yaml=/\.ya?ml$/i.test(path)
      const parents=[], documents=[[]]
      const safe=/^(?:server\.port|server\.servlet\.context-path|spring\.webflux\.base-path|spring\.mvc\.servlet\.path|spring\.application\.name|spring\.profiles\.active|spring\.config\.activate\.on-profile|management\.server\.port|management\.endpoints\.web\.base-path)$/
      let offset=0
      for(const line of source.split('\n')) {
        const start=offset
        offset+=line.length+1
        if(line.length>8192){output.partial=true;continue}
        if(yaml?/^---\s*(?:#.*)?$/.test(line):/^[#!]---\s*$/.test(line)) {
          parents.length=0;documents.push([]);continue
        }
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
        const literal=safe.test(key)&&/^[\w.,/ -]{1,160}$/.test(value)?value:
          key==='spring.config.activate.on-profile'&&/^[\w.!()&| -]{1,160}$/.test(value)?value:''
        const position=start+line.indexOf(name)
        const refs=placeholders(value,start+line.indexOf(value,position-start+name.length))
        documents.at(-1).push({key,literal,path,profile,module,refs,start:position,end:position+name.length})
        if(documents.at(-1).length>=2500){output.partial=true;break}
      }
      for(const document of documents) {
        const activation=document.find(item=>item.key==='spring.config.activate.on-profile')
        if(activation&&!activation.literal){output.partial=true;continue}
        const on=activation?.literal||profile
        for(const property of document)output.properties.push({...property,profile:on,sourceProfile:profile})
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
        const columns=[],constraints=[]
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
                const relation=start+fk+2+(key(start+fk+3)==='.'?2:0)
                columns.push({name:first.text,type:attributes[0]||'',primary:attributes.includes('PRIMARY'),
                  required:attributes.some((a,index)=>a==='NOT'&&attributes[index+1]==='NULL'),unique:attributes.includes('UNIQUE'),
                  target:fk>=0?tokens[relation]?.text||'':'',reference:fk>=0&&key(relation+1)==='('?tokens[relation+2]?.text||'':'',...loc(first)})
              } else if(j>start) {
                const at=first.key==='CONSTRAINT'?start+2:start, rule=key(at)
                const left=at+(rule==='UNIQUE'?1:2)
                if(['PRIMARY','FOREIGN','UNIQUE'].includes(rule)&&key(left)==='(') {
                  let next=left+1,names=[]
                  while(next<j&&key(next)!==')') {
                    if(next===left+1||key(next-1)===',')names.push(tokens[next].text)
                    next++
                  }
                  if(rule==='PRIMARY')constraints.push({rule,names})
                  if(rule==='UNIQUE'&&names.length===1)constraints.push({rule,names})
                  if(rule==='FOREIGN'&&names.length===1&&key(next+1)==='REFERENCES') {
                    const relation=next+2+(key(next+3)==='.'?2:0)
                    constraints.push({rule,names,target:tokens[relation]?.text||'',
                      reference:key(relation+1)==='('?tokens[relation+2]?.text||'':''})
                  }
                }
              }
              start=j+1
            }
          }
        }
        const byName=new Map(columns.map(col=>[col.name.toLowerCase(),col]))
        for(const constraint of constraints)for(const item of constraint.names) {
          const column=byName.get(item.toLowerCase())
          if(!column)continue
          if(constraint.rule==='PRIMARY')column.primary=true
          if(constraint.rule==='UNIQUE')column.unique=true
          if(constraint.rule==='FOREIGN'){column.target=constraint.target;column.reference=constraint.reference}
        }
        output.tables.push({name:table.text,type,columns,...loc(table)})
        i=j-1
      }
      return output
    }

    if(!/@|\brecord\s+\w+|\bdata\s+class\b|(?:Crud|Jpa|ReactiveCrud|PagingAndSorting|CoroutineCrud|Mongo|ReactiveMongo)?Repository\s*</.test(source))return output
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
        if(['Optional','Provider','ObjectProvider','Lazy','List','Set','Collection','MutableList','Array','Iterable','Mono','Flux'].includes(name)&&t(i+1)==='<')continue
        return name
      }
      return ''
    }
    function reference(ann,bean) {
      const item=arg(ann,'value')[0],raw=item?.value||''
      if(!raw)return
      for(const ref of placeholders(source.slice(item.start,item.end),item.start))
        output.references.push({...ref,bean:bean?.name||''})
    }
    const inject=anns=>find(anns,'Autowired')||find(anns,'Inject')
    function parameter(start,end,bean,extra=[],isField=false) {
      const anns=[...extra]
      while(start<end) {
        if(t(start)==='@'){const ann=annotation(start);anns.push(ann);start=ann.next;continue}
        if(preposition(t(start))){start++;continue}
        break
      }
      const config=find(anns,'Value')
      if(config&&!isField)reference(config,bean)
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
      const words=tokens.slice(start,split).map(item=>item.text)
      const multiple=words.some(item=>['List','MutableList','Set','Iterable','Collection','Array','Flux','['].includes(item))
      if(isField) {
        const json=find(anns,'JsonProperty')
        if(find(anns,'JsonIgnore')||arg(json,'access').some(item=>item.text==='READ_ONLY'))return null
        const raw=value(json,'value'),wire=/^[\w.-]{1,96}$/.test(raw)?raw:name
        const constraints=anns.map(item=>item.name).filter(name=>['NotBlank','NotEmpty','NotNull','Email','Positive','PositiveOrZero','Negative','NegativeOrZero','Size','Min','Max'].includes(name))
        const mandatory=constraints.some(name=>['NotBlank','NotEmpty','NotNull'].includes(name))||
          arg(json,'required').some(item=>item.text==='true')||kotlin&&required
        return {name,type,wire,multiple,constraints,mandatory,...loc(tokens[nameAt])}
      }
      const lazy=!!find(anns,'Lazy')||words.some(name=>['ObjectProvider','Provider','Lazy'].includes(name))
      const optional=arg(inject(anns),'required').some(item=>item.text==='false')||!!find(anns,'Nullable')
      return {name,type,multiple,wire:value(binding,'name','value')||name,kind:config?'Value':binding?.name||'',
        binding:value(find(anns,'Param'),'value'),qualifier:value(find(anns,'Qualifier')||find(anns,'Named'),'value'),
        lazy,required:required&&!optional,...loc(tokens[nameAt])}
    }
    function params(open,bean) {
      if(!pairs.has(open))return []
      return split(open+1,pairs.get(open),true).map(([a,b])=>parameter(a,b,bean)).filter(Boolean)
    }
    function addBean(token,role,ann,anns,types) {
      const inferred=token.text.match(/^[A-Z]{2}/)?token.text:token.text[0].toLowerCase()+token.text.slice(1)
      const declared=role==='ConfigurationProperties'?[]:literals(ann,'value','name').filter(Boolean)
      const name=declared[0]||(role==='Bean'?token.text:inferred)
      const aliases=[...new Set(declared.slice(1))],qualifiers=literals(find(anns,'Qualifier'),'value')
      const conditions=anns.map(item=>item.name).filter(name=>name.startsWith('Conditional'))
      const bean={name,aliases,qualifiers,conditions,role,types:[...new Set(types.filter(Boolean))],type:types[0]||token.text,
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
    function memberRanges(primary,body,member) {
      if(primary>=0&&pairs.has(primary))for(const [a,b] of split(primary+1,pairs.get(primary),true))member(a,b,true)
      if(t(body)==='{'&&pairs.has(body)) {
        const end=pairs.get(body)
        for(let i=body+1;i<end;) {
          if(t(i)===';'){i++;continue}
          const start=i
          while(i<end&&(t(i)==='@'||preposition(t(i))))i=t(i)==='@'?annotation(i).next:i+1
          const first=i
          while(i<end&&!['=',';','{','(','@'].includes(t(i))) {
            if(kotlin&&i>first&&lines(i-1,i)&&t(i-1)!==':'&&t(i-1)!=='<')break
            i=next(i)
          }
          member(start,i)
          if(t(i)==='(') {
            i=next(i)
            while(i<end&&!['{',';','=','@'].includes(t(i))&&(!kotlin||!lines(i-1,i)))i=next(i)
          }
          if(t(i)==='=') {
            i++
            while(i<end&&t(i)!==';'&&(!kotlin||!lines(i-1,i)))i=next(i)
          }
          if(t(i)==='{'||t(i)===';')i=next(i)
          if(i<=start)i++
        }
      }
    }
    function configurationFields(bean,primary,body) {
      const fields=new Map()
      const kebab=text=>text.replace(/([A-Z])([A-Z][a-z])/g,'$1-$2').replace(/([a-z0-9])([A-Z])/g,'$1-$2').replace(/_/g,'-').toLowerCase()
      function member(start,end,constructor=false) {
        let i=start
        const annotations=[]
        while(i<end&&(t(i)==='@'||preposition(t(i)))) {
          if(t(i)==='@'){const ann=annotation(i);annotations.push(ann);i=ann.next}
          else if(['static','transient','fun'].includes(t(i)))return
          else i++
        }
        if(!constructor&&t(end)==='('||i>=end||['class','interface','enum','record'].includes(t(i)))return
        if(find(annotations,'Value')||find(annotations,'Autowired')||find(annotations,'Inject'))return
        const field=parameter(start,end,null,[],true)
        if(!field)return
        const explicit=value(find(annotations,'Name'),'value')
        if(explicit&&!/^[\w.-]{1,128}$/.test(explicit))return
        const key=bean.prefix+'.'+(explicit||kebab(field.name))
        const defaulted=!!find(annotations,'DefaultValue')||t(end)==='='||tokens.slice(i,end).some(token=>token.text==='=')
        if(fields.size>=128){output.partial=true;return}
        fields.set(key,{key,name:field.name,type:field.type,defaulted,path,module,start:field.start,end:field.end})
      }
      memberRanges(primary,body,member)
      return [...fields.values()]
    }

    // JPA supports both fields and properties. Use the placement of @Id unless
    // @Access is explicit. Skip mappings whose physical layout needs a provider.
    function entityFor(name,anns,primary,body) {
      const snake=name=>name.replace(/([A-Z])([A-Z][a-z])/g,'$1_$2').replace(/([a-z0-9])([A-Z])/g,'$1_$2').toLowerCase()
      const table=find(anns,'Table'), explicit=value(table,'name')
      const entity={name:name.text,table:explicit||snake(name.text),schema:value(table,'schema'),
        inferred:!explicit,fields:[],skipped:0,...loc(name)}
      const candidates=[]
      const access=anns=>arg(find(anns,'Access'),'value').some(token=>token.text==='PROPERTY')?'property':
        arg(find(anns,'Access'),'value').some(token=>token.text==='FIELD')?'field':''
      const isFalse=(ann,key)=>arg(ann,key)[0]?.text==='false'
      const isTrue=(ann,key)=>arg(ann,key)[0]?.text==='true'
      function member(left,right,constructor=false) {
        let first=left,property=false
        const annotations=[]
        while(first<right) {
          if(t(first)==='@') {const marker=annotation(first);annotations.push(marker);first=marker.next;continue}
          if(!preposition(t(first)))break
          if(['static','transient','fun'].includes(t(first)))return
          if(['val','var'].includes(t(first)))property=true
          first++
        }
        if(find(annotations,'Transient')||first>=right)return
        let at, type, field,kind='field'
        if(kotlin) {
          if(!property)return
          if(t(first+1)!==':'){entity.skipped++;return}
          at=first
          type=typeAt(first+2,right)
        } else {
          if(!constructor&&t(right)==='(') {
            at=right-1
            if(!/^(get|is)[A-Z]/.test(t(at))||t(right+1)!==')'||t(first)==='void')return
            kind='property'
            field=t(at).replace(/^(get|is)/,'').replace(/^[A-Z](?![A-Z])/,c=>c.toLowerCase())
          } else {
            at=right-1
            while(at>first&&t(at)===']')at-=2
            if(at<=first||tokens.slice(first,at).some(token=>token.text===',')){entity.skipped++;return}
          }
          if(['interface','class','enum','record'].includes(t(first)))return
          type=typeAt(first,at)
        }
        if(!isWord(t(at))||!type)return
        const primary=!!find(annotations,'Id')
        const association=find(annotations,'ManyToOne')||find(annotations,'OneToOne')
        const special=annotations.some(a=>['Embedded','EmbeddedId','IdClass','OneToMany','ManyToMany','JoinColumns',
          'ElementCollection','Formula','Convert','JoinTable','SecondaryTable','AttributeOverrides','MapsId'].includes(a.name))
        const column=find(annotations,association?'JoinColumn':'Column')
        if(special||value(column,'table')||association&&value(association,'mappedBy')||arg(column,'name').length&&!value(column,'name')) {
          entity.skipped++;return
        }
        field=field||t(at)
        const explicit=value(column,'name'),reference=association?value(column,'referencedColumnName'):''
        const key=explicit||snake(field)+(association?'_'+(reference||'id'):'')
        candidates.push({kind,access:access(annotations),item:{name:field,column:key,type,primary,
          required:primary||isFalse(column,'nullable')||isFalse(association||find(annotations,'Basic'),'optional')||!!find(annotations,'NotNull'),
          unique:isTrue(column,'unique'),generated:!!find(annotations,'GeneratedValue'),relation:association?type:'',
          reference,inferred:!explicit,...loc(tokens[at])}})
      }
      memberRanges(primary,body,member)
      entity.access=access(anns)||candidates.find(c=>c.item.primary)?.kind||'field'
      const selected=candidates.filter(c=>(c.access||entity.access)===c.kind)
      if(selected.length>128){entity.skipped+=selected.length-128;output.partial=true}
      entity.fields=selected.slice(0,128).map(c=>c.item)
      return entity
    }
    // Repository annotations can contain secrets and embedded expression
    // languages. Keep identifier references only, discarding literal values.
    function declaredQuery(ann,domain) {
      const raw=arg(ann,'value')
      const type=ann.name==='NativeQuery'||arg(ann,'nativeQuery')[0]?.text==='true'?'Native SQL':'JPQL'
      if(raw.length!==1||!raw[0].value||raw[0].value.length>16384||/[#$]\{/.test(raw[0].value))return {type,partial:true}
      const sql=raw[0].value.replace(/--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'?|"(?:""|[^"])*"?|::[a-z_][\w.]*/gi,' ')
      const labels=new Set(),positions=new Set(),properties=new Set(),aliases=new Set()
      for(const hit of sql.matchAll(/:([A-Za-z_][\w]{0,47})\b|\?([0-9]{1,4})\b/g)) {
        if(hit[1])labels.add(hit[1])
        else positions.add(Number(hit[2]))
      }
      if(type==='JPQL') {
        for(const hit of sql.matchAll(/\bfrom\s+(?:[\w$]+\.)*([\w$]+)\s+(?:as\s+)?([\w$]+)/gi))
          if(hit[1]===domain)aliases.add(hit[2])
        for(const hit of sql.matchAll(/\b([a-z_][\w$]*)\s*\.\s*([a-z_][\w$]*)/gi))
          if(aliases.has(hit[1]))properties.add(hit[2])
      }
      if(labels.size+positions.size+properties.size>64)return {type,partial:true}
      return {type,labels:[...labels],positions:[...positions],properties:[...properties]}
    }
    function addRepositoryMethod(parent,method,after,annotations,items,end) {
      const bean=parent.bean,query=find(annotations,'Query')||find(annotations,'NativeQuery')
      if(!bean?.repository||method.text.length>256||
        !query&&!/^(?:(?:find|read|get|query|search|stream|exists|count|delete|remove).*By|findAll$|count$)/.test(method.text))return
      let tail=after
      if(kotlin&&t(tail)===':') {
        tail++
        while(tail<end&&!['{','=',';','@','fun','}'].includes(t(tail)))tail=next(tail)
      }
      if(['{','='].includes(t(tail))||!kotlin&&![';','throws'].includes(t(tail)))return
      if(bean.queries.length>=128||items.length>64){output.partial=true;return}
      bean.queries.push({name:method.text,...loc(method),modifying:!!find(annotations,'Modifying'),
        query:query?declaredQuery(query,bean.domain):null,
        inputs:items.filter(item=>!['Pageable','Sort','Limit','ScrollPosition'].includes(item.type)),
        options:items.filter(item=>['Pageable','Sort','Limit','ScrollPosition'].includes(item.type)).map(item=>item.type)})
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
            if(kotlin&&['class','interface','fun','object','val','var','data','sealed','open','internal','private','public','abstract','enum','typealias'].includes(t(j))&&lines(j-1,j))break
            if(t(j)==='('&&!inherit&&pairs.has(j)&&primary<0)primary=j
            if(t(j)==='constructor')constructor=true
            if(t(j)==='<')angle++
            if(t(j)==='>'&&angle>0)angle--
            if(!angle&&['implements','extends',':'].includes(t(j)))inherit=true
            if(!angle&&inherit&&isWord(t(j))&&!['implements','extends','where','by'].includes(t(j))&&t(j+1)!=='.')types.push(t(j))
            j=next(j)
          }
          const role=anns.find(item=>['SpringBootApplication','RestController','Controller','Service','Repository','Configuration','Component','Named','ControllerAdvice','RestControllerAdvice','ConfigurationProperties'].includes(item.name))
          const repo=word==='interface'&&types.some(name=>/^(?:Jpa|Crud|ListCrud|ReactiveCrud|PagingAndSorting|ListPagingAndSorting|CoroutineCrud|Mongo|ReactiveMongo)?Repository$/.test(name))
          const bean=role||repo?addBean(name,role?.name||'Spring Data',role,anns,types):null
          if(bean?.prefix&&/^[\w.-]{1,128}$/.test(bean.prefix))bean.fields=configurationFields(bean,primary,j)
          if(bean&&primary>=0&&(kotlin||word==='record'||constructor)&&!bean.prefix)bean.inputs=params(primary,bean).filter(item=>!item.kind)
          if(primary>=0&&(word==='record'||kotlin&&t(i-1)==='data')) {
            const fields=split(primary+1,pairs.get(primary),true)
            if(fields.length>128)output.partial=true
            output.shapes.push({name:name.text,fields:fields.slice(0,128).map(([a,b])=>parameter(a,b,null,[],true)).filter(Boolean),...loc(name)})
          }
          if(find(anns,'Entity'))output.entities.push(entityFor(name,anns,primary,j))
          if(bean&&repo)for(let n=i+2;n<j;n++)if(/Repository$/.test(t(n))&&t(n+1)==='<') {
            bean.domain=typeAt(n+2,Math.min(n+10,j));bean.repository=t(n);bean.queries=[];break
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
          const repository=parent.bean?.repository&&(!kotlin||t(i-2)==='fun')
          if(anns.length||method.text===parent.type||repository) {
            const parameters=params(i,parent.bean)
            if(repository)addRepositoryMethod(parent,method,after,anns,parameters,end)
            const factory=find(anns,'Bean')
            if(factory) {
              const type=kotlin?typeAt(after+1,Math.min(after+8,end)):typeAt(declaration,i-1)
              const bean=addBean(method,'Bean',factory,anns,[type||method.text])
              bean.inputs=parameters.filter(item=>!item.kind).map(item=>({...item,mode:'factory'}))
            }
            if(parent.bean&&method.text===parent.type)constructors.push({inputs:parameters.filter(item=>!item.kind),explicit:!!inject(anns)})
            else if(parent.bean&&inject(anns))parent.bean.inputs.push(...parameters.filter(item=>!item.kind).map(item=>({...item,mode:'method'})))
            addRoutes(anns,parent,method,parameters)
          }
          i=after;declaration=i;anns=[];continue
        }
        if(parent?.bean&&inject(anns)&&(!preposition(word)||['val','var'].includes(word))) {
          let j=i
          while(j<end&&![';','(','=','{','@'].includes(t(j))&&!(kotlin&&j>i&&lines(j-1,j)))j++
          if(t(j)!=='(') {
            const input=parameter(i,j,null,anns)
            if(input&&!input.kind)parent.bean.inputs.push({...input,mode:'field'})
            i=j;declaration=i;anns=[];continue
          }
        }
        if(word==='{') { i=next(i);anns=[];declaration=i;continue }
        if(word===';'||word==='=') { anns=[];declaration=i+1 }
        i=next(i)
      }
      if(parent?.bean&&!parent.bean.prefix&&constructors.length) {
        const chosen=constructors.find(item=>item.explicit)||(constructors.length===1?constructors[0]:null)
        if(chosen)parent.bean.inputs.push(...chosen.inputs)
      }
    }
    scope(0,tokens.length,null)
    return output
  }

  const cache=new WeakMap()
  const supported=path=>/\.(?:java|kt|sql|http|rest)$/i.test(path)||/(?:^|\/)http-client\.env\.json$/.test(path)||/(?:^|\/)application(?:-[^/.]+)?\.(?:ya?ml|properties)$/i.test(path)
  const priority=path=>/application[^/]*\.(?:ya?ml|properties)$|\.(?:sql|http|rest)$/i.test(path)?0:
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
    return {routes:[],requests:[],beans:[],references:[],properties:[],entities:[],tables:[],
      byConfig:new Map(),byField:new Map(),byPlaceholder:new Map(),
      byType:new Map(),shapes:new Map(),byBean:new Map(),byPath:new Map(),byKey:new Map(),byInput:new Map(),byReference:new Map(),
      files:0,omitted:0,partial:false,profiles:new Set(),active:'',ready:false}
  }

  function indexFile(index,result) {
    if(!result){index.omitted++;return}
    if(result.partial)index.partial=true
    for(const shape of result.shapes)add(index.shapes,shape.name,shape)
    for(const bean of result.beans) {
      const entry={...bean,id:index.beans.length}
      index.beans.push(entry)
      for(const name of [bean.name,...bean.aliases])add(index.byBean,name,entry)
      if(bean.profile)for(const term of bean.profile.match(/[\w.-]+/g)||[])if(term!=='default')index.profiles.add(term)
      for(const type of bean.types)add(index.byType,type,entry)
      for(const input of bean.inputs)add(index.byInput,input.type,{input,entry})
      for(const field of bean.fields||[])add(index.byField,propertyID(field.key),{field,entry})
    }
    for(const reference of result.references) {
      index.references.push(reference)
      add(index.byReference,propertyID(reference.key),reference)
    }
    for(const property of result.properties) {
      index.properties.push(property)
      add(index.byKey,property.key,property)
      add(index.byConfig,propertyID(property.key),property)
      for(const ref of property.refs)add(index.byPlaceholder,propertyID(ref.key),{ref,property})
      if(property.profile) {
        for(const term of property.profile.match(/[\w.-]+/g)||[])if(term!=='default')index.profiles.add(term)
      }
      else if(property.key==='spring.profiles.active'&&property.literal)index.active=property.literal
    }
    index.requests.push(...result.requests)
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
    if(index.requests.length) {
      const modules=new Set(index.properties.map(item=>item.module))
      index.requests=index.requests.map(item=>{
        if(item.module)return item
        // Requests often live beside the build file, outside src/main.
        const folders=item.path.split('/')
        while(folders.length>1) {
          folders.pop()
          const module=folders.join('/')
          if(modules.has(module))return {...item,module}
        }
        return item
      })
    }
    index.routes.sort((a,b)=>compare(a.endpoint,b.endpoint)||compare(a.verb,b.verb))
    index.beans.sort(byName)
    index.properties.sort((a,b)=>compare(a.key,b.key)||compare(a.profile,b.profile))
    index.tables.sort(byName)
    index.ready=true
    if(index.active&&/^[\w.-]+$/.test(index.active))index.profiles.add(index.active)
    ctx.profile=index.profiles.has(index.active)?index.active:''
  }

  function provider(index,source) {
    return (index.byBean.get(source.bean)||[]).find(bean=>bean.path===source.path)
  }
  // Spring profile expressions permit a single operator at each nesting level.
  // For unknown syntax keep the candidate visible and label the declared profile.
  function profileMatch(expression,profile) {
    if(!expression)return true
    const active=profile||'default'
    if(/^!?[\w.-]+$/.test(expression))return expression[0]==='!'?active!==expression.slice(1):active===expression
    if(expression.length>256)return null
    const tokens=expression.match(/[\w.-]+|[^\s]/g)||[]
    let cursor=0
    function group(depth) {
      if(depth>24)return null
      let result=null,op=null
      for(;;) {
        const negate=tokens[cursor]==='!'
        if(negate)cursor++
        const name=tokens[cursor++]
        let value
        if(name==='(') {
          value=group(depth+1)
          if(value===null||tokens[cursor++]!==')')return null
        } else if(name&&/^[\w.-]+$/.test(name))value=active===name
        else return null
        if(negate)value=!value
        result=op==='&'?result&&value:op==='|'?result||value:value
        if(cursor===tokens.length||tokens[cursor]===')')return result
        if(!['&','|'].includes(tokens[cursor])||op&&op!==tokens[cursor])return null
        op=tokens[cursor++]
      }
    }
    const value=group(0)
    return cursor===tokens.length?value:null
  }
  function applicable(bean,profile) {
    return !bean.profile||bean.profile.split(', ').some(value=>profileMatch(value,profile)!==false)
  }
  function binding(index,input,profile) {
    if(index.activeTypes?.profile!==profile)index.activeTypes={profile,byType:new Map(),resolved:new WeakMap()}
    const {byType,resolved}=index.activeTypes
    if(resolved.has(input))return resolved.get(input)
    if(!byType.has(input.type))byType.set(input.type,(index.byType.get(input.type)||[]).filter(item=>applicable(item,profile)))
    const providers=byType.get(input.type)
    if(!providers.length)return {items:providers,evidence:'External or unresolved'}
    if(providers.length>256||input.multiple) {
      const items=input.qualifier?providers.filter(item=>item.name===input.qualifier||item.aliases.includes(input.qualifier)||
        item.qualifiers.includes(input.qualifier)):providers
      return {items,evidence:items.length?'Several candidates':'External or unresolved'}
    }
    const available=providers.map(({id,name,aliases,qualifiers,types,primary})=>({id,name,aliases,qualifiers,types,primary}))
    const {type,qualifier,name}=input
    const selected=cr('services.bindings',available,[{type,qualifier,name}])[0]
    const ids=new Set(selected.candidates)
    const result={items:providers.filter(item=>ids.has(item.id)),evidence:selected.evidence}
    resolved.set(input,result)
    return result
  }
  // Resolve only the active profile. Trace loops through unambiguous, eager
  // constructor and factory parameters. Setter injection and lazy providers
  // have different lifecycle rules. Do not predict startup failures from them.
  function nameConflicts(index,entry,profile) {
    if(!applicable(entry,profile))return []
    const matches=new Set()
    for(const name of [entry.name,...entry.aliases]) {
      for(const other of index.byBean.get(name)||[]) {
        if(other!==entry&&other.module===entry.module&&applicable(other,profile))matches.add(other)
        if(matches.size>=16)break
      }
    }
    return Array.from(matches)
  }
  async function auditWiring(ctx) {
    const {index,profile}=ctx
    if(ctx.audit)return
    const audit={label:'Checking…'}
    ctx.audit=audit
    render(ctx)
    const active=()=>ctx.alive()&&ctx.audit===audit
    const issues=new Map(),loops=new Map(),edges=new Map()
    const report=(bean,issue)=>{
      if(!issues.has(bean))issues.set(bean,new Set())
      issues.get(bean).add(issue)
    }
    const yieldView=async progress=>{
      audit.label=progress
      const current=ctx.frame.querySelector('.svc-audit-progress')
      if(current)current.textContent=progress
      await nextTurn()
    }
    try {
      let last=performance.now(),done=0,limited=false
      for(const entry of index.beans) {
        if(performance.now()-last>10) {
          await yieldView(Math.round(100*done/index.beans.length)+'%')
          if(!active())return
          last=performance.now()
        }
        done++
        if(!applicable(entry,profile))continue
        const links=[]
        edges.set(entry,links)
        if(nameConflicts(index,entry,profile).length)report(entry,'Shared name')
        const inputs=entry.inputs.slice(0,256)
        if(inputs.length<entry.inputs.length)limited=true
        for(const input of inputs) {
          const {items}=binding(index,input,profile)
          if(!items.length&&input.required&&!input.multiple&&!input.lazy)report(entry,'Unresolved')
          else if(items.length>1&&!input.multiple)report(entry,'Ambiguous')
          else if(items.length===1&&items[0].module===entry.module&&input.required&&!input.lazy&&!input.multiple&&
            (!input.mode||input.mode==='factory'))links.push(items[0])
        }
      }
      // Use an explicit stack. A large chain of constructor references must not
      // overflow the JS stack. Store a path once and share it between members.
      const seen=new Set(),path=new Map(),stack=[]
      const push=bean=>{
        seen.add(bean)
        path.set(bean,stack.length)
        stack.push({bean,children:edges.get(bean)||[],next:0})
      }
      for(const bean of edges.keys()) {
        if(seen.has(bean))continue
        push(bean)
        while(stack.length) {
          if(performance.now()-last>10) {
            await yieldView('Checking loops…')
            if(!active())return
            last=performance.now()
          }
          const frame=stack.at(-1)
          if(frame.next===frame.children.length) {
            path.delete(frame.bean)
            stack.pop()
            continue
          }
          const child=frame.children[frame.next++]
          if(path.has(child)) {
            if(loops.has(frame.bean)&&loops.has(child))continue
            const members=stack.slice(path.get(child)).map(frame=>frame.bean)
            for(const member of members) {
              if(!loops.has(member))loops.set(member,members)
              report(member,'Cycle')
            }
          }else if(!seen.has(child))push(child)
        }
      }
      if(!active())return
      ctx.review={profile,issues,loops,limited}
      if(ctx.tab==='beans'&&issues.size) {
        ctx.issuesOnly=true
        ctx.filters.beans=''
        if(!issues.has(ctx.entry))ctx.entry=issues.keys().next().value
      }
    } catch(err) {
      if(active())ctx.error='Could not finish the wiring check. '+errorText(err)
    } finally {
      if(active()){ctx.audit=null;render(ctx)}
    }
  }
  function auditActions(ctx) {
    if(ctx.audit)return actions(span('svc-audit-progress',ctx.audit.label),
      button('Cancel check',()=>{ctx.audit=null;render(ctx)},'soft'))
    if(!ctx.review)return button('Check wiring',()=>auditWiring(ctx),'soft','link')
    const n=ctx.review.issues.size
    const switchView=button(ctx.issuesOnly?'Show all beans':'Review '+n+' flagged',()=>{
      ctx.issuesOnly=!ctx.issuesOnly
      ctx.filters.beans=''
      if(ctx.issuesOnly&&!ctx.review.issues.has(ctx.entry))ctx.entry=ctx.review.issues.keys().next().value
      render(ctx)
    },'soft')
    return actions(n?badge(n+' flagged','warn'):badge('No issues found','ok'),n?switchView:null,
      ctx.review.limited?badge('Partial','warn'):null)
  }
  function loopView(ctx,entry) {
    const loop=ctx.review?.loops.get(entry)
    if(!loop)return null
    const start=loop.indexOf(entry),visible=[]
    for(let step=0;step<Math.min(16,loop.length);step++)visible.push(loop[(start+step)%loop.length])
    return group('Dependency cycle',note('This source path returns to the same bean through constructor or factory inputs. Check active conditions and consider separating shared work.','warn'),
      visible.map((bean,index)=>beanLink(ctx,bean,'Step '+(index+1))),
      loop.length>visible.length?small('Showing 16 of '+loop.length+' steps.'):beanLink(ctx,entry,'Returns here'))
  }
  // Dots preserve navigation levels. Only canonical names participate in
  // relaxed @Value lookup. Compare equivalent spellings in the inspector.
  const propertyID=key=>key.replace(/[_-]/g,'').toLowerCase()
  const canonicalKey=key=>/^[a-z0-9.-]+$/.test(key)
  const receivesKey=(ref,entry)=>canonicalKey(ref.key)||ref.key===entry.key
  function propertyFor(ctx,key,module,profile=ctx.profile,relaxed=false) {
    const candidates=relaxed||canonicalKey(key)?ctx.index.byConfig.get(propertyID(key)):ctx.index.byKey.get(key)
    let found,rank=-1
    for(const item of candidates||[]) {
      if(item.module&&item.module!==module||/(?:^|\/)src\/test\//.test(item.path))continue
      if(item.sourceProfile&&item.sourceProfile!==(profile||'default'))continue
      if(item.profile&&profileMatch(item.profile,profile)!==true)continue
      const weight=(item.module===module?16:0)+(item.sourceProfile?8:0)+
        (/\.properties$/i.test(item.path)?4:0)+(item.profile?2:0)+(item.key===key?1:0)
      if(weight>=rank){found=item;rank=weight}
    }
    return found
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
    if(!ctx.alive()||!item?.path||!await ctx.leave())return false
    await navigate(item)
    return activePath()===item.path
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
    ctx.configCompare=null
    if(ctx.tab!==tab&&item)ctx.filters[tab]=''
    if(tab==='beans'&&item&&!ctx.review?.issues.has(item))ctx.issuesOnly=false
    ctx.tab=tab
    ctx.entry=item
    render(ctx)
  }
  function goBack(ctx) {
    const previous=ctx.back.pop()
    if(!previous)return
    ctx.configCompare=null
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

  const launches=new WeakMap()
  function bootButtons(ctx,item) {
    const source=ctx.index.beans.find(bean=>bean.role==='SpringBootApplication'&&bean.module===item.module)||item
    const task=cr('services.bootTask',item.module)
    const gradle=['build.gradle','build.gradle.kts'].some(file=>ctx.space.docs.has(file)||ctx.space.docs.has(item.module+'/'+file))
    if(!gradle)return null
    if(!launches.has(ctx.space))launches.set(ctx.space,new Map())
    const profiles=launches.get(ctx.space)
    const names=Array.from(ctx.index.profiles).filter(name=>/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)&&!privateField(name)).sort()
    if(!names.includes(profiles.get(item.module)))profiles.delete(item.module)
    const profile=names.length?dropdown('Launch profile',[['','Launch · App defaults'],...names.map(name=>[name,'Launch · '+name])],
      profiles.get(item.module)||'',name=>{profiles.set(item.module,name)}):null
    if(profile)profile.title='Run and debug this module with SPRING_PROFILES_ACTIVE. Preview settings stay separate.'
    const launch=async action=>{
      if(!await reveal(ctx,source)||S.space!==ctx.space||!isJvm(activePath()))return
      await jvm.runGradle(action,task,{springProfile:profiles.get(item.module)||''})
    }
    const run=button('Run',()=>launch('run'),'soft','play')
    const debug=button('Debug',()=>launch('debug'),'soft','bug')
    run.title='Run Gradle '+task
    debug.title='Debug Gradle '+task
    return box('svc-actions',profile,run,debug)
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
    let db,c,w,names,id,until,Database,original,committed,pending,sequence=0
    let initialNames,priorNames,review
    async function attach(data) {
      const module=await WebAssembly.compile(data.wasm)
      const sqlite=await init({instantiateWasm(info,callback){callback(new WebAssembly.Instance(module,info))}})
      c=sqlite.capi;w=sqlite.wasm
      Database=sqlite.oo1.DB
      original=db=new Database(':memory:','c')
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
      configure()
      return catalog(data,sqlite)
    }
    function configure() {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA cell_size_check=ON; PRAGMA query_only=ON')
      const limits={LENGTH:2097152,SQL_LENGTH:65536,COLUMN:256,EXPR_DEPTH:80,COMPOUND_SELECT:10,VDBE_OP:40000,
        FUNCTION_ARG:32,ATTACHED:0,LIKE_PATTERN_LENGTH:1024,VARIABLE_NUMBER:32,TRIGGER_DEPTH:0,WORKER_THREADS:0}
      for(const [name,value] of Object.entries(limits))c.sqlite3_limit(db,c['SQLITE_LIMIT_'+name],value)
      until=performance.now()+2000
      c.sqlite3_progress_handler(db,1000,()=>performance.now()>until?1:0,0)
    }
    function tableCatalog() {
      const tables=db.selectObjects("SELECT name,type FROM sqlite_schema WHERE type IN ('table','view') "+
        "AND substr(name,1,7)<>'sqlite_' AND upper(substr(sql,1,20))<>'CREATE VIRTUAL TABLE' "+
        "ORDER BY type,name COLLATE NOCASE LIMIT 1025").filter(item=>item.name&&item.name.length<=1024)
      if(tables.length>1024)fail('The schema exceeds this explorer’s limit of 1,024 entries.')
      return tables
    }
    function catalog(data,sqlite) {
      const tables=tableCatalog()
      initialNames=names=new Set(tables.map(table=>table.name));id=data.id
      return {name:data.name||'Relay lab · in memory',tables,id,version:sqlite.version.libVersion}
    }
    function relationships() {
      const links=[]
      let total=0
      const utf=new TextEncoder()
      for(const from of [...names].sort()) {
        if(performance.now()>until)fail('Schema inspection timed out.')
        const rows=db.selectArrays("PRAGMA main.foreign_key_list('"+from.replaceAll("'","''")+"')")
        if(rows.length>512)fail('The table exceeds this explorer’s limit of 512 references.')
        const batch=rows.map(([id,order,table,column,target,update,remove])=>({id,order,from,table,column,target,
          implicit:target==null,update,delete:remove}))
        for(const row of batch)for(const value of Object.values(row))if(typeof value==='string')total+=utf.encode(value).length
        if(links.length+batch.length>1024||total>512*1024)return {links,partial:true}
        links.push(...batch)
      }
      return {links,partial:false}
    }
    function inspect(table,connection=db,entries=names) {
      if(!entries.has(table))fail('Select a table or view in this snapshot.')
      const read=(kind,object=table)=>{
        const rows=connection.selectArrays('PRAGMA main.'+kind+"('"+object.replaceAll("'","''")+"')")
        if(rows.length>512)fail('The table exceeds this explorer’s limit of 512 entries.')
        return rows.map(row=>row.map(text=>typeof text==='string'&&text.length>1024?'':text))
      }
      const columns=read('table_xinfo').map(([,name,type,required,,primary,hidden])=>
        ({name,type,required:!!required,primary,generated:hidden>=2,sensitive:sensitive(name)}))
      const links=read('foreign_key_list'),counts=new Map()
      for(const [key] of links)counts.set(key,(counts.get(key)||0)+1)
      const foreignKeys=links.map(([key,,table,column,target,update,remove])=>
        ({table,column,target,update,delete:remove,single:counts.get(key)===1}))
      let terms=0
      const indexes=read('index_list').map(([,name,unique,origin,partial])=>{
        const fields=(name?read('index_xinfo',name):[]).filter(term=>term[5])
          .map(([,cid,name,descending])=>({name,expression:cid===-2,descending:!!descending}))
        terms+=fields.length
        if(terms>1024)fail('Choose a table with fewer than 1,024 indexed terms.')
        return {name,unique:!!unique,origin,fields,partial:!!partial}
      })
      return {columns,foreignKeys,indexes}
    }
    const stageOnly='Stage one INSERT, UPDATE or DELETE on a regular table. Omit RETURNING, triggers and sensitive fields.'
    const schemaOnly='Use CREATE TABLE, CREATE INDEX or ALTER TABLE ADD COLUMN with simple constraints.'
    // Allow SQLite's own catalog maintenance. Keep data changes, virtual
    // tables, views, execution of triggers and secondary databases blocked.
    function ddlPermission(step,op,a,b,schema,source) {
      if(source||schema&&schema!=='main')return false
      switch(op) {
        case c.SQLITE_INSERT:
        case c.SQLITE_UPDATE:return a==='sqlite_master'&&schema==='main'
        case c.SQLITE_CREATE_TABLE:
          if(step.kind!=='TABLE'||schema!=='main')return false
          if(!step.table)step.table=a
          return true
        case c.SQLITE_CREATE_INDEX:
          if(step.kind==='ADD'||schema!=='main')return false
          if(step.kind==='INDEX'){step.index=a;step.table=b}
          return true
        case c.SQLITE_REINDEX:return step.kind==='INDEX'&&step.index===a
        case c.SQLITE_ALTER_TABLE:
          if(step.kind!=='ADD'||a!=='main')return false
          step.table=b
          return true
        case c.SQLITE_READ:return a==='sqlite_master'||a===step.table&&!sensitive(b)
        case c.SQLITE_FUNCTION:return step.kind==='ADD'&&['printf','substr','length'].includes(String(b).toLowerCase())
        default:return false
      }
    }
    function previewDDL(statements,retain) {
      if(!Array.isArray(statements)||!statements.length||statements.length>16||
         encoder.encode(statements.join('')).length>65536)
        fail('Select one to sixteen schema statements, up to 64 KiB in total.')
      const start=performance.now()
      const steps=statements.map((sql,i)=>{
        try {
          const kind=/^\s*CREATE\s+TABLE\b/i.test(sql)?'TABLE':
            /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(sql)?'INDEX':
            /^\s*ALTER\s+TABLE\s+(?:[a-z_][a-z0-9_$]*|"(?:""|[^"])+")\s+ADD\b/i.test(sql)?'ADD':''
          if(!kind)fail(schemaOnly)
          const step={kind,table:'',index:'',columns:[],skipped:false}
          const before=db.selectValue('PRAGMA main.schema_version')
          query(sql,null,step)
          if(before===db.selectValue('PRAGMA main.schema_version')) {
            step.skipped=true
            step.table=step.index=''
          } else {
            if(!step.table||encoder.encode(step.table).length>512||encoder.encode(step.index).length>512||
               unsafe.test(step.table)||unsafe.test(step.index))fail(schemaOnly)
            if(kind!=='INDEX') {
              const fields=db.selectArrays("PRAGMA main.table_xinfo('"+step.table.replace(/'/g,"''")+"')")
              step.columns=(kind==='ADD'?fields.slice(-1):fields).map(([,name,type,required,,primary])=>
                ({name,type,required:!!required,primary:!!primary}))
            }
          }
          return step
        } catch(e) {fail('Statement '+(i+1)+' · '+e.message+' Preview discarded.')}
      })
      if(db.selectValue('PRAGMA main.foreign_key_check')!==undefined)fail('Foreign key check failed. Preview discarded.')
      const tables=tableCatalog(),entries=new Set(tables.map(item=>item.name))
      const changes=steps.filter(step=>!step.skipped),diff=[]
      let bytes=encoder.encode(JSON.stringify(steps)).length
      for(const table of new Set(changes.map(step=>step.table))) {
        const before=names.has(table)?inspect(table,committed||original):{}
        const after=inspect(table,db,entries)
        const change={table,before,after}
        bytes+=encoder.encode(JSON.stringify(change)).length
        if(bytes>524288)fail('Review a smaller schema change. Preview discarded.')
        diff.push(change)
      }
      const report={steps,diff,rolledBack:!retain,changes:changes.length,ms:performance.now()-start}
      if(retain) {
        if(!changes.length)fail('This script leaves the schema unchanged.')
        db.exec('PRAGMA query_only=ON')
        priorNames=names
        names=entries
        pending={...report,kind:'MIGRATION',token:String(++sequence),tables}
        return pending
      }
      db.exec('ROLLBACK')
      if(changes.length) {
        report.reviewToken=String(++sequence)
        review={token:report.reviewToken,statements}
      }
      return report
    }
    function bind(stmt,values=[]) {
      const count=c.sqlite3_bind_parameter_count(stmt)
      if(!Array.isArray(values)||values.length!==count||count>32)
        fail('Supply one value per :name, up to 32. Positional parameters are unavailable.')
      const seen=new Set()
      for(let i=1;i<=count;i++) {
        const parameter=c.sqlite3_bind_parameter_name(stmt,i)||''
        const name=parameter.slice(1)
        const item=values.find(value=>value?.name===name)
        const {value,kind}=item||{}
        if(!/^:[a-z_][a-z0-9_]{0,47}$/i.test(parameter)||seen.has(name)||typeof value!=='string'||
           encoder.encode(value).length>1024||value.includes('\0')||sensitive(name)||unsafe.test(value))
          fail('Use distinct :names and non-sensitive values up to 1,024 bytes.')
        seen.add(name)
        let status
        if(kind==='integer') {
          if(!/^[+-]?\d+$/.test(value)||BigInt(value)<-9223372036854775808n||BigInt(value)>9223372036854775807n)
            fail('Use a signed 64-bit integer.')
          status=c.sqlite3_bind_int64(stmt,i,BigInt(value))
        } else if(kind==='decimal') {
          if(!/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)||!Number.isFinite(Number(value)))fail('Use a finite decimal number.')
          status=c.sqlite3_bind_double(stmt,i,Number(value))
        } else if(kind==='text')status=c.sqlite3_bind_text(stmt,i,value,-1,0)
        else fail('Choose Text, Integer or Decimal for every SQL parameter.')
        if(status!==c.SQLITE_OK)fail('Could not bind a SQL parameter.')
      }
    }
    function query(sql,stage=null,migration=null,bindings=[]) {
      if(sql.includes('\0')||encoder.encode(sql).length>65536)fail('Enter a query under 64 KiB without null bytes.')
      const start=performance.now()
      let masked=false,clipped=false,truncated=false,size=0
      function authorize(_,op,a,b,schema,source) {
        if(migration)return ddlPermission(migration,op,a,b,schema,source)?c.SQLITE_OK:c.SQLITE_DENY
        if(stage) {
          if(source||schema&&schema!=='main')return c.SQLITE_DENY
          if(op===c.SQLITE_INSERT||op===c.SQLITE_UPDATE||op===c.SQLITE_DELETE) {
            if(!names.has(a)||schema!=='main'||stage.table&&stage.table!==a||op===c.SQLITE_UPDATE&&sensitive(b))return c.SQLITE_DENY
            stage.table=a
            stage.kind=stage.kind||(op===c.SQLITE_INSERT?'INSERT':op===c.SQLITE_UPDATE?'UPDATE':'DELETE')
            return op===c.SQLITE_DELETE?c.SQLITE_IGNORE:c.SQLITE_OK
          }
        }
        if(op===c.SQLITE_SELECT||op===c.SQLITE_RECURSIVE)return c.SQLITE_OK
        if(op===c.SQLITE_READ&&(!schema||schema==='main')) {
          if(sensitive(b)){masked=true;return stage?c.SQLITE_DENY:c.SQLITE_IGNORE}
          return c.SQLITE_OK
        }
        if(op===c.SQLITE_FUNCTION&&functions.has(String(b).toLowerCase()))return c.SQLITE_OK
        return c.SQLITE_DENY
      }
      function failure(rc) {
        if(rc===c.SQLITE_INTERRUPT)fail(timeout)
        if(rc===c.SQLITE_AUTH||rc===c.SQLITE_READONLY)fail(migration?schemaOnly:stage?stageOnly:readOnly)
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
            if((stage||migration)&&c.sqlite3_bind_parameter_count(stmt)>0)fail('SQL parameters are available in read-only queries only.')
            bind(stmt,bindings)
            if(migration) {
              if(n!==0||c.sqlite3_stmt_isexplain(stmt))fail(schemaOnly)
              const state=c.sqlite3_step(stmt)
              if(state!==c.SQLITE_DONE)failure(state)
              if(c.sqlite3_get_autocommit(db))fail(schemaOnly)
              return
            }
            if(stage) {
              if(!stage.table||n!==0||c.sqlite3_stmt_isexplain(stmt)||c.sqlite3_stmt_readonly(stmt))fail(stageOnly)
              const state=c.sqlite3_step(stmt)
              if(state!==c.SQLITE_DONE)failure(state)
              if(c.sqlite3_get_autocommit(db))fail('The staged transaction ended unexpectedly.')
              stage.changes=c.sqlite3_changes(db)
              return stage
            }
            if(!c.sqlite3_stmt_readonly(stmt)||n===0)fail(readOnly)
            const headers=Array.from({length:n},(_,i)=>c.sqlite3_column_name(stmt,i))
            if(encoder.encode(headers.join('')).length>=16384)fail('Use shorter column names.')
            const hidden=headers.map(sensitive),columns=headers.map(name=>unsafe.test(name)?mask:name)
            const origins=headers.map((_,i)=>{
              const table=c.sqlite3_column_table_name(stmt,i),column=c.sqlite3_column_origin_name(stmt,i)
              return !table||!column||hidden[i]||sensitive(column)||unsafe.test(table)||unsafe.test(column)||
                encoder.encode(table).length>512||encoder.encode(column).length>512?{}:{table,column}
            })
            const rows=[]
            for(;;) {
              const status=c.sqlite3_step(stmt)
              if(status===c.SQLITE_DONE)break
              if(status!==c.SQLITE_ROW)failure(status)
              if(rows.length>=300||size>768*1024){truncated=true;break}
              rows.push(headers.map((_,i)=>cell(stmt,i,hidden[i])))
              size+=n*12
            }
            return {columns,origins,rows,truncated,clipped,masked,ms:performance.now()-start}
          } finally {c.sqlite3_finalize(stmt)}
        })
      } finally {c.sqlite3_set_authorizer(db,null,0)}
    }
    function stage(sql,statements=null,retain=false) {
      if(pending)fail('Commit or roll back the pending change first.')
      review=null
      const limit=32*1024*1024
      const bytes=c.sqlite3_js_db_export(db.pointer)
      if(bytes.length<100||bytes.length>limit)fail('Working copies support databases up to 32 MiB.')
      const page=bytes[16]*256+bytes[17],pageSize=page===1?65536:page
      if(pageSize<512||pageSize>65536||(pageSize&(pageSize-1)))fail('The SQLite page size is invalid.')
      const draft=new Database(':memory:','c')
      db=draft
      try {
        const ptr=c.sqlite3_malloc(bytes.length)
        if(!ptr)fail('Not enough memory for a private working copy.')
        w.heap8u().set(bytes,ptr)
        if(c.sqlite3_deserialize(db,'main',ptr,BigInt(bytes.length),BigInt(bytes.length),
            c.SQLITE_DESERIALIZE_RESIZEABLE|c.SQLITE_DESERIALIZE_FREEONCLOSE)!==c.SQLITE_OK)fail(invalid)
        configure()
        db.exec('PRAGMA foreign_keys=ON; PRAGMA max_page_count='+Math.floor(limit/pageSize)+'; PRAGMA query_only=OFF; BEGIN IMMEDIATE')
        if(statements) {
          const result=previewDDL(statements,retain)
          if(retain)return result
          db=committed||original
          draft.close()
          return result
        }
        const change={token:String(++sequence),kind:'',table:'',rowids:[],changes:0}
        c.sqlite3_update_hook(db,(_,op,schema,table,rowid)=>{
          if(change.rowids.length<20&&table===change.table)change.rowids.push(String(rowid))
        },0)
        try {query(sql,change)}
        finally {c.sqlite3_update_hook(db,null,0)}
        if(db.selectValue('PRAGMA main.foreign_key_check')!==undefined)
          fail('A foreign key check failed. The proposed change was rolled back.')
        db.exec('PRAGMA query_only=ON')
        pending=change
        return change
      } catch(e) {
        try {if(!c.sqlite3_get_autocommit(draft))draft.exec('ROLLBACK')}catch{}
        db=committed||original
        draft.close()
        throw e
      }
    }
    function operate(data) {
      if(data.id!==id||!db)fail('Reopen the selected database.')
      switch(data.action) {
        case 'inspect':return inspect(data.table)
        case 'relations':return relationships()
        case 'sql':{
          const current=db
          if(data.before)db=committed||original
          try {return query(data.sql,null,null,data.bindings)}
          finally {db=current}
        }
        case 'stage':return stage(data.sql)
        case 'migration':return stage('',data.statements||[])
        case 'stageMigration':
          if(!review||data.reviewToken!==review.token)fail('Run a fresh dry run before staging this migration.')
          return stage('',review.statements,true)
        case 'commit':
        case 'rollback':
          if(!pending||data.token!==pending.token)fail('This change is no longer staged.')
          if(data.action==='commit') {
            db.exec('COMMIT')
            committed?.close()
            committed=db
          } else {
            db.exec('ROLLBACK')
            db.close()
            db=committed||original
            if(priorNames)names=priorNames
          }
          priorNames=null
          pending=null
          return {done:true}
        case 'discard':
          if(pending)fail('Roll back or commit the pending change first.')
          committed?.close()
          committed=null
          db=original
          names=initialNames
          review=null
          return {done:true}
        case 'exportCopy':
          if(!committed||pending)fail('Commit to a working copy before exporting.')
          return {bytes:c.sqlite3_js_db_export(committed.pointer)}
        default:fail('Unknown database operation.')
      }
    }
    self.onmessage=async ({data})=>{
      try {
        until=performance.now()+2000
        if(data.action==='open')self.postMessage({value:await attach(data)})
        else {
          const value=operate(data)
          self.postMessage({value},value.bytes?[value.bytes.buffer]:[])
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
    implementation 'org.springframework.boot:spring-boot-starter-actuator'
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
    "http-client.env.json":`{
  "dev": { "base": "http://127.0.0.1:8181" }
}
`,
    "Relay.http":`@base = http://127.0.0.1:8080
@relay = 2

### Slow relays
# @expect status = 200
# @expect $.length >= 1
# @expect $[0].latency > 15
GET {{base}}/api/relays?slow=true
Accept: application/json

### Inspect one
# @expect status = 200
# @expect $.id = 2
# @expect $.name = "Catalog"
GET {{base}}/api/relays/{{relay}}

### Simulate a delay
# @expect status = 200
# @expect $.name = "Echo"
# @expect $.latency < 42
POST {{base}}/api/relays/simulate
Content-Type: application/json

{
  "id": {{relay}},
  "name": "Echo",
  "latency": 42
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
    if(!ctx.alive()||!await ctx.leave()||!await workspaceGuard())return
    const space=sampleSpace('Relay Lab',starter())
    space.id+=':'+uid()
    await mountWorkspace(space)
    await open(ctx.tab==='requests'?'httpClient':'services',false)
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
    stop.hidden=!ctx.busy||ctx.db.work&&(!nativeServices||!/^Running|^Reading|^Checking/.test(ctx.busy))
    if(ctx.busy)status.textContent=ctx.busy
    else if(!index.ready)status.textContent='Reading sources…'
    else {
      const files=index.files.toLocaleString()
      status.textContent=files+' source file'+(index.files===1?'':'s')+
        (index.partial||index.omitted?' · Partial index'+(index.omitted?' · '+index.omitted+' skipped':''):'')+
        (ctx.tab==='runtime'?' · One-time checks':ctx.tab==='database'?ctx.db.work?' · Closing discards your private copy':isPostgres(ctx.db)?' · Local PostgreSQL · Read only':' · Read-only snapshots':' · Source analysis')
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
        hintCache.delete(ctx.space)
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
  const privateField=name=>cr('services.sensitive',name.replace(/[^a-zA-Z0-9]/g,''))||/^(?:key|session|ssn)$/i.test(name)
  const pathFor=(ctx,route)=>cr('services.pathJoin',settings(ctx,route.module).base,route.endpoint)

  // Build examples from declarations. Literal source values, defaults, server
  // responses and credentials never enter the template.
  function requestSketch(ctx,route,input) {
    if(!input)return null
    const examples={UUID:'00000000-0000-4000-8000-000000000001',LocalDate:'2025-01-01',
      LocalDateTime:'2025-01-01T12:00:00',OffsetDateTime:'2025-01-01T12:00:00Z',
      ZonedDateTime:'2025-01-01T12:00:00Z',Instant:'2025-01-01T12:00:00Z',
      URL:'https://example.test/',URI:'https://example.test/',char:'A',Character:'A'}
    const fields=[],trace=new Set()
    let partial=false,remaining=64
    function shapeFor(name) {
      const options=ctx.index.shapes.get(name)||[]
      for(const choices of [options.filter(shape=>shape.path===route.path),
        options.filter(shape=>shape.module===route.module),options]) {
        if(choices.length)return choices.length===1?choices[0]:null
      }
      return null
    }
    function build(item,prefix,depth) {
      const {type,wire,multiple,constraints=[]}=item
      const name=depth?prefix+wire:prefix
      const kind=cr('services.jsonKind',type)
      const children=[]
      let literal,shape
      if(kind==='string')literal=Object.hasOwn(examples,type)?examples[type]:
        /email/i.test(wire)||constraints.includes('Email')?'relay@example.test':'Example'
      else if(kind==='boolean')literal=true
      else if(kind==='integer'||kind==='number')literal=(kind==='integer'?1:41.2)*
        (constraints.some(value=>value.startsWith('Negative'))?-1:1)
      else {
        shape=shapeFor(type)
        if(!shape||trace.has(shape)||depth>=5){partial=true;return null}
        trace.add(shape)
        literal=Object.create(null)
        for(const field of shape.fields) {
          if(--remaining<0){partial=true;break}
          if(privateField(field.wire)||privateField(field.name)){partial=true;continue}
          const nested=build(field,name+(multiple?'[]':'')+(name||multiple?'.':''),depth+1)
          if(!nested)continue
          literal[field.wire]=nested.example
          children.push(nested)
        }
        trace.delete(shape)
      }
      const entry={field:item,name,kind:kind||'object',shape,children,example:multiple?[literal]:literal}
      if(depth)fields.push(entry)
      return entry
    }
    const tree=build(input,'',0)
    if(!tree?.shape)return null
    return {tree,fields:fields.sort((a,b)=>compare(a.name,b.name)),partial,example:JSON.stringify(tree.example,null,2)}
  }
  function requestHints(sketch,value) {
    if(!sketch)return ''
    const issues=[]
    function check(node,actual,label) {
      if(issues.length>=3)return
      if(actual==null) {
        if(node.field.mandatory)issues.push(label+' is expected')
        return
      }
      const array=node.field.multiple
      if(array&&!Array.isArray(actual)) {issues.push(label+' expects an array');return}
      const one=array?actual[0]:actual
      if(array&&!actual.length)return
      if((node.kind==='integer'?!Number.isInteger(one):typeof one!==node.kind)||one===null||Array.isArray(one)) {
        issues.push(label+' expects '+node.field.type+(array?' items':''))
        return
      }
      if(node.kind==='object')for(const child of node.children) {
        const name=child.field.wire
        check(child,Object.hasOwn(one,name)?one[name]:undefined,child.name)
      }
    }
    check(sketch.tree,value,sketch.tree.field.type)
    return issues.length?'Check the declared shape. '+issues.join(' · '):''
  }
  function sketchDetails(ctx,sketch) {
    if(!sketch)return null
    const {tree,fields,partial}=sketch
    const sources=fields.map(({field,name})=>{
      const row=sourceButton(ctx,field,'','svc-link','type')
      row.append(span('clip',name),small(field.type+(field.multiple?'[]':'')),
        field.mandatory?badge('Expected','info'):'',icon('right'))
      row.title=field.path+(field.constraints.length?'\n'+field.constraints.map(c=>'@'+c).join(' '):'')
      return row
    })
    return el('details','svc-shape',el('summary','','Request fields · '+tree.shape.name+(tree.field.multiple?'[]':'')),
      ...sources,small('Example values are synthetic. Check validation rules and serialization settings before use.'),
      partial&&small('Some fields were skipped because they are sensitive, ambiguous, recursive or unsupported.'))
  }
  const inlineSensitive=/(?:\b(?:bearer|basic)\s+\S+|:\/\/[^/:\s]+:[^/\s]+@|(?:auth(?:orization)?|api[_-]?key|password|passwd|credential|token|secret|cookie)["'\s]*[:=]|-----BEGIN [^\n]*PRIVATE KEY|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/i
  function payloadRestriction(object) {
    let remaining=2048
    function check(value,depth) {
      if(depth>30||--remaining<0)return 'Simplify the JSON structure.'
      if(value&&typeof value==='object') {
        for(const [key,child] of Object.entries(value)) {
          if(privateField(key))return 'Remove sensitive fields from the request body.'
          const reason=check(child,depth+1)
          if(reason)return reason
        }
      }else if(typeof value==='string'&&inlineSensitive.test(value))return 'Remove credentials from the request body.'
      return ''
    }
    return check(object,0)
  }
  const requestVerbs=['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS']
  function environmentsFor(ctx,path) {
    const known=ctx.environments.get(path)
    if(known)return known
    const folder=path.slice(0,path.lastIndexOf('/')+1)
    const file=[folder+'http-client.env.json','http-client.env.json'].find(name=>ctx.space.docs.has(name))
    const values=new Map(),key=name=>/^[a-zA-Z_][\w-]{0,47}$/.test(name)&&!privateField(name)
    const state={values,name:'',file,error:''}
    ctx.environments.set(path,state)
    if(!file)return state
    const raw=ctx.space.docs.get(file)?.source
    if(!raw||raw.length>65536){state.error='Use a public http-client.env.json up to 64 KiB.';return state}
    try {
      const json=JSON.parse(raw)
      if(!json||Array.isArray(json)||typeof json!=='object'||Object.keys(json).length>24)throw Error()
      for(const [name,items] of Object.entries(json)) {
        if(!key(name)||!items||Array.isArray(items)||typeof items!=='object')continue
        const bindings=new Map()
        for(const [name,value] of Object.entries(items)) {
          if(!key(name)||bindings.size>=64||!['number','string','boolean'].includes(typeof value))continue
          const text=String(value)
          if(!text||text.length>1024||/[{}\x00-\x1f]/.test(text)||inlineSensitive.test(text))continue
          bindings.set(name,text)
        }
        if(bindings.size)values.set(name,bindings)
      }
    } catch {
      values.clear()
      state.error='Check http-client.env.json. Use up to 24 named objects with simple public values.'
    }
    return state
  }
  function requestChecks(source,entry) {
    const checks=[]
    for(const block of entry.checks||[]) {
      if(block.end-block.start>384)return {error:'Limit each @expect line to 384 characters.'}
      const line=source.slice(block.start,block.end).trim()
      const match=/^(?:#|\/\/)\s*@expect\s+(status|elapsed|\$(?:\.[a-zA-Z_][\w-]{0,63}|\[\d{1,6}\]){0,12})\s+(?:(exists)|(!=|<=|>=|=|<|>)\s+(.+))$/.exec(line)
      const error='Check @expect on line '+block.row+'. Try status = 200, elapsed < 500 or $.items[0].id exists.'
      if(!match)return {error}
      const [,target,exists,test,raw]=match
      const op=exists||test
      const steps=Array.from(target.matchAll(/\.([a-zA-Z_][\w-]*)|\[(\d+)\]/g),part=>part[1]||Number(part[2]))
      if(steps.some(name=>typeof name==='string'&&(privateField(name)||['__proto__','prototype','constructor'].includes(name))))
        return {error:'Leave sensitive and reserved field names out of checks.'}
      let expected
      if(!exists) {
        try{expected=JSON.parse(raw)}catch{return {error}}
        if(typeof expected==='string'&&(expected.length>128||inlineSensitive.test(expected)||/[\x00-\x1f]/.test(expected)))
          return {error:'Use a short, non-sensitive JSON string in a check.'}
        if(expected!==null&&typeof expected==='object'||typeof expected==='number'&&(!Number.isFinite(expected)||
          Number.isInteger(expected)&&!Number.isSafeInteger(expected)))return {error}
        if(typeof expected!=='number'&&(!['=','!='].includes(op)||target[0]!=='$'))return {error}
      }
      const label=target+' '+op+(exists?'':' '+JSON.stringify(expected))
      checks.push({target,steps,op,expected,label,path:entry.path,module:entry.module,start:block.start,end:block.end})
    }
    return {checks}
  }
  function evaluateChecks(checks,result) {
    if(!checks?.length)return []
    let body
    try{body=JSON.parse(result.body)}catch{body=undefined}
    const records=checks.map(({target,steps,op,expected})=>{
      let actual=target==='status'?result.status:target==='elapsed'?result.ms:body
      for(const step of steps) {
        if(!actual||typeof actual!=='object'||!Object.hasOwn(actual,step)||
           Array.isArray(actual)&&typeof step!=='number'&&step!=='length'||!Array.isArray(actual)&&typeof step==='number') {
          actual=undefined
          break
        }
        actual=actual[step]
      }
      const found=actual!==undefined&&actual!=='••••'&&!(typeof actual==='number'&&(!Number.isFinite(actual)||
        Number.isInteger(actual)&&!Number.isSafeInteger(actual)))&&(op==='exists'||actual===null||typeof actual!=='object')
      const numeric=found&&typeof actual==='number'&&typeof expected==='number'
      return {op,found,same:actual===expected,numeric,actual:numeric?actual:0,expected:numeric?expected:0}
    })
    const passed=cr('services.responseChecks',records)
    return checks.map((check,i)=>({check,passed:passed[i],found:records[i].found}))
  }
  function checksView(ctx,checks,result) {
    if(!checks?.length)return null
    const outcomes=result&&evaluateChecks(checks,result)
    return group(outcomes?'Checks · '+outcomes.filter(item=>item.passed).length+' / '+checks.length:'Response checks · '+checks.length,
      checks.map((check,i)=>actions(sourceButton(ctx,check,check.label,'svc-link','code'),
        outcomes&&badge(outcomes[i].passed?'Passed':outcomes[i].found?'Failed':'Unavailable',outcomes[i].passed?'ok':'bad'))))
  }
  function requestSource(ctx,entry) {
    const source=ctx.space.docs.get(entry.path)?.source
    if(entry.draft)return {port:settings(ctx,'').port,path:'/',body:'',variables:[]}
    if(!source||source.slice(entry.start,entry.end).toUpperCase()!==entry.verb)
      return {error:'The source changed. Reopen the request file.'}
    if(entry.unsupported||!requestVerbs.includes(entry.verb))return {error:'Use a supported HTTP method and simple file variables. Scripts and includes are unavailable.'}
    if(entry.until-entry.start>65536)return {error:'Limit this request to 64 KiB.'}
    const checks=requestChecks(source,entry)
    if(checks.error)return checks
    const env=environmentsFor(ctx,entry.path)
    const overrides=env.values.get(env.name)
    const lines=source.slice(entry.start,entry.until).trim().split(/\r?\n/)
    const request=/^[A-Z]+[ \t]+([^ \t]+)(?:[ \t]+HTTP\/1\.1)?[ \t]*$/i.exec(lines[0])
    if(!request)return {error:'Start with a method and a local URL on one line.'}
    const seen=new Set(),used=new Set()
    let i=1
    for(;i<lines.length&&lines[i].trim();i++) {
      const supported=/^(Accept|Content-Type)\s*:\s*application\/json(?:\s*;\s*charset=utf-8)?$/i.exec(lines[i].trim())
      if(!supported||seen.has(supported[1].toLowerCase()))return {error:'Only JSON Accept and Content-Type headers are allowed. Remove other headers and scripts from this request.'}
      seen.add(supported[1].toLowerCase())
    }
    let invalid=false,total=0
    function fill(text) {
      return text.replace(/\{\{\s*([A-Za-z_][\w-]{0,47})\s*\}\}/g,(_,name)=>{
        if(invalid||++total>128){invalid=true;return ''}
        const item=entry.variables.find(item=>item.name===name)
        if(!item&&!overrides?.has(name)||privateField(name)){invalid=true;return ''}
        const value=overrides?.get(name)??source.slice(item.start,item.end).trim()
        if(!value||value.length>1024||/[{}\x00-\x1f]/.test(value)||inlineSensitive.test(value)){invalid=true;return ''}
        used.add(name)
        return value
      })
    }
    const url=fill(request[1]),body=fill(lines.slice(i+1).join('\n').trim())
    if(invalid||url.includes('{{')||body.includes('{{'))return {error:'Use non-sensitive @name = value declarations above the request. Nested or dynamic values are unavailable.'}
    const components=/^(?:http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5}))?(\/(?!\/)[^\s#]*)$/i.exec(url)
    if(!components)return {error:'Use a path beginning with / or a loopback URL such as http://127.0.0.1:8080/path.'}
    const port=components[1]||settings(ctx,entry.module).port
    const path=components[2]
    try {
      const decoded=decodeURIComponent(path)
      if(path.length>2048||decoded.startsWith('//')||/[\\\x00-\x1f]/.test(decoded))throw Error()
      if(inlineSensitive.test(decoded)||[...new URL('http://127.0.0.1'+path).searchParams.keys()].some(privateField))
        return {error:'Remove credentials and sensitive query parameters from the source request.'}
    } catch{return {error:'Check the path length and URL encoding in the source request.'}}
    if(body) {
      if(!['POST','PUT','PATCH'].includes(entry.verb))return {error:'JSON bodies are supported for POST, PUT and PATCH only.'}
      if(new TextEncoder().encode(body).length>32768)return {error:'Limit JSON to 32 KiB.'}
      try {
        const parsed=JSON.parse(body)
        if(!parsed||typeof parsed!=='object')throw Error()
        const reason=payloadRestriction(parsed)
        if(reason||inlineSensitive.test(body))return {error:reason||'Remove credentials from the request body.'}
      } catch{return {error:'Use a JSON object or array. File uploads, includes and response scripts are unavailable.'}}
    }
    return {port,path,body,variables:Array.from(used),checks:checks.checks,environment:env.name}
  }
  function matchingHandlers(ctx,target,method) {
    // Only compare literal path segments and simple path variables. Never
    // compile project regexes. A match is a navigation hint, not a router.
    const parts=target.split('?')[0].split('/'),bases=new Map(),matches=[]
    for(const route of ctx.index.routes) {
      if(route.verb!==method&&route.verb!=='ANY')continue
      if(!bases.has(route.module))bases.set(route.module,settings(ctx,route.module).base.replace(/\/+$/,''))
      const base=bases.get(route.module)
      const path=(base+route.endpoint).split('/')
      if(path.length!==parts.length)continue
      if(path.every((segment,i)=>segment===parts[i]||parts[i]&&/^\{[^/]+\}$/.test(segment)))matches.push(route)
      if(matches.length>=8)break
    }
    return matches
  }
  function collectionState(ctx,entry) {
    const env=environmentsFor(ctx,entry.path)
    const key=[entry.path,ctx.profile,env.name].join('\0')
    if(!ctx.collections.has(key)) {
      if(ctx.collections.size>=4)ctx.collections.delete(ctx.collections.keys().next().value)
      ctx.collections.set(key,{active:false,selected:null,results:new Map(),error:'',env})
    }
    return ctx.collections.get(key)
  }
  function collectionBar(ctx,entry,state) {
    const {env}=state
    const select=env.values.size&&dropdown('HTTP environment',[['','File defaults'],...Array.from(env.values.keys(),name=>[name,'Environment · '+name])],
      env.name,name=>{
        const active=state.active
        env.name=name
        collectionState(ctx,entry).active=active
        render(ctx)
      })
    if(select)select.disabled=!!ctx.busy
    return box('svc-group',
      actions(select||null,grow(),button(state.active?'Back to request':'Review collection',()=>{
        state.active=!state.active;render(ctx)
      },'soft',state.active?'left':'list')),
      env.error&&note(env.error,'warn'))
  }
  function collectionView(ctx,entry,state,bar) {
    const collection=ctx.index.requests.filter(item=>item.path===entry.path)
    const entries=collection.slice(0,150).map(item=>{
      const draft=requestSource(ctx,item),method=item.verb,port=Number(draft.port)
      const error=draft.error||cr('services.requestBlock',method,draft.path,port,[])||
        (!/^[\x21-\x7e]+$/.test(draft.path)||/[{}]/.test(draft.path)?'Use a complete URL-encoded path.':'')
      const data=error?null:{method,port,path:draft.path,body:draft.body}
      const write=!['GET','HEAD','OPTIONS'].includes(method)
      return {item,data,error,write,checks:draft.checks||[]}
    })
    if(!state.selected)state.selected=new Set(entries.filter(row=>row.data&&!row.write).slice(0,16).map(row=>row.item.start))
    const selected=()=>entries.filter(row=>row.data&&state.selected.has(row.item.start))
    const local=nativeServices&&ctx.space.kind==='native'
    const count=small(''),limits=box('svc-feedback')
    const run=button('Run collection',submit,'primary','play')
    const inputs=[]
    const visible=entries.map(({item,data,error,checks,write})=>{
      const toggle=el('input','svc-check')
      toggle.type='checkbox'
      toggle.setAttribute('aria-label','Include '+item.name)
      toggle.checked=!!data&&state.selected.has(item.start)
      toggle.onchange=()=>{
        if(toggle.checked)state.selected.add(item.start)
        else state.selected.delete(item.start)
        update()
      }
      inputs.push([toggle,!!data])
      const result=state.results.get(item.start)
      const status=result&&evaluateChecks(checks,result)
      const passed=status?.every(check=>check.passed)
      const label=button(item.name,()=>{state.active=false;visit(ctx,'requests',item)},'svc-link')
      const panel=el('details','svc-collection-extra')
      if(data?.body||checks.length||result)panel.append(el('summary','','Request details'+(result?' and response':'')),
        data?.body?el('pre','svc-preview',data.body):'',
        checksView(ctx,checks,result)||'',result?el('pre','svc-preview',result.body||'Empty body'):'')
      return box('svc-collection-item',actions(toggle,badge(item.verb,item.verb),label,write&&badge('May write','warn'),
        grow(),result?[badge('HTTP '+result.status,tone(result.status)),small(Number(result.ms).toFixed(1)+' ms')]:null,
        checks.length>0&&badge(status?status.filter(test=>test.passed).length+' / '+status.length+' checks':checks.length+' checks',
          status?passed?'ok':'bad':'info'),sourceButton(ctx,item,'Source','soft','code')),
        data?code('127.0.0.1:'+data.port+data.path):small(error),panel)
    })
    function update() {
      const rows=selected()
      count.textContent=rows.length+' selected · '+rows.filter(row=>row.write).length+' may write'
        +' · '+rows.reduce((n,row)=>n+row.checks.length,0)+' checks'
      const size=rows.reduce((n,row)=>n+new TextEncoder().encode(row.data.body).length,0)
      const error=!rows.length?'Select at least one valid request.':rows.length>16?'Select up to 16 requests.':
        size>65536?'Reduce the combined JSON bodies to 64 KiB.':''
      limits.replaceChildren(...(error?[note(error,'warn')]:[]))
      run.disabled=!local||!!ctx.busy||!!error
      for(const [toggle,valid] of inputs)toggle.disabled=!valid||!!ctx.busy
    }
    async function submit() {
      if(run.disabled||!ctx.alive())return
      const rows=selected()
      state.results.clear()
      state.error=''
      ctx.nativeOpened=true
      await operation(ctx,'Sending local collection',async()=>{
        const reply=await nativeCall(ctx,'suite',{requests:rows.map(row=>row.data)})
        if(!ctx.alive())return
        if(reply.cancelled){state.error='Collection canceled.';return}
        if(reply.error)state.error=reply.error
        for(const [n,result] of (reply.results||[]).entries())state.results.set(rows[n].item.start,result)
      },error=>{state.error=error})
      if(ctx.alive()&&ctx.tab==='requests')render(ctx)
    }
    function setSelection(rows) {
      if(ctx.busy)return
      state.selected=new Set(rows.slice(0,16).map(row=>row.item.start))
      for(let i=0;i<inputs.length;i++)inputs[i][0].checked=state.selected.has(entries[i].item.start)
      update()
    }
    ctx.refreshRequest=update
    update()
    const done=entries.filter(row=>state.results.has(row.item.start))
    const outcomes=done.flatMap(row=>evaluateChecks(row.checks,state.results.get(row.item.start)))
    const failed=outcomes.filter(check=>!check.passed).length
    return box('svc-detail',heading(fileName(entry.path),run),bar,
      small('Uses the open file, in source order. Preview edits are excluded. Checks use redacted responses and run after sending.'),
      actions(button('Read only',()=>setSelection(entries.filter(row=>row.data&&!row.write)),'soft'),
        button('Clear selection',()=>setSelection([]),'soft'),count),limits,
      !local&&note('Sending requires a trusted folder in Impulse for Mac.'),
      collection.length>entries.length&&note('Showing the first 150 requests. Split this file to run additional requests.','warn'),
      state.error&&note(state.error,'warn'),
      done.length>0&&actions(badge('Last run · '+done.length+' responses','info'),
        outcomes.length>0&&badge((outcomes.length-failed)+' of '+outcomes.length+' checks passed',failed?'bad':'ok'),
        button('Clear results',()=>{state.results.clear();state.error='';render(ctx)},'soft')),
      group('Requests · '+entries.length,visible))
  }
  function requestFileView(ctx,entry) {
    const state=!entry.draft&&collectionState(ctx,entry)
    const bar=state&&collectionBar(ctx,entry,state)
    if(state.active)return collectionView(ctx,entry,state,bar)
    const request=requestSource(ctx,entry)
    const head=entry.draft?heading('Scratch request'):
      actions(badge(entry.verb,entry.verb),heading(entry.name),grow(),sourceButton(ctx,entry))
    const origin=entry.draft?small('This draft stays in memory. Open a .http or .rest file to reuse saved requests.'):
      small(entry.path+' · Line '+entry.row)
    if(request.error)return box('svc-detail',head,origin,bar,note(request.error,'warn'),
      small('No request was sent. Open the file to edit the source.'))
    const handlers=entry.draft?[]:matchingHandlers(ctx,request.path,entry.verb)
    const handler=handlers.length===1?handlers[0]:null
    const route={...entry,parameters:handler?.parameters.filter(item=>item.kind==='RequestBody')||[]}
    return box('svc-detail',head,origin,bar,
      handlers.length?group('Possible handlers for the saved path',handlers.map(item=>actions(routeLink(ctx,item),
        sourceButton(ctx,item,item.owner+'.'+item.handler,'svc-link','code')))):null,
      request.variables.length?actions(small('File variables'),request.variables.map(name=>badge('@'+name,'info'))):null,
      httpEditor(ctx,route,request),
      !entry.draft&&small('Editing the preview leaves the request file unchanged. Reopen the explorer to reload it.'))
  }
  function httpEditor(ctx,route,imported) {
    const config=settings(ctx,route.module), key=ctx.profile+'\0'+(imported?'file:'+route.path+':'+route.start+':'+(imported.environment||''):ctx.index.routes.indexOf(route))
    const model=ctx.requests.get(key)||{verb:route.verb==='ANY'?'GET':route.verb,port:imported?.port||config.port,
      path:imported?.path||pathFor(ctx,route),values:new Map(),body:imported?.body||'',answer:null}
    if(!ctx.requests.has(key)&&ctx.requests.size>=24)ctx.requests.delete(ctx.requests.keys().next().value)
    ctx.requests.set(key,model)
    const method=route.verb==='ANY'?dropdown('Request method',requestVerbs,model.verb,v=>{model.verb=v;refresh()}):badge(model.verb,model.verb)
    const port=field('Local port',model.port,'8080')
    port.inputMode='numeric';port.maxLength=5
    const path=field('Local path',model.path,'/path')
    path.maxLength=2048
    const line=box('svc-url',method,span('svc-host','127.0.0.1'),port,path)
    const args=box('svc-args'),bodyType=route.parameters.find(p=>p.kind==='RequestBody')
    const sketch=requestSketch(ctx,route,bodyType)
    const body=multiline('JSON request body',model.body,sketch?.example||'{\n  "value": "Example"\n}')
    const insert=sketch&&button('Insert example',()=>{
      if(body.value.trim())return
      body.value=sketch.example
      body.focus()
      body.setSelectionRange(0,0)
      refresh()
    },'soft','code')
    const sketchTools=sketch&&box('svc-group',actions(insert,sourceButton(ctx,sketch.tree.shape,'Open '+bodyType.type,'soft','type'),
      small(sketch.partial?'Partial example':'From declarations')),sketchDetails(ctx,sketch))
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
      if(sketchTools) {
        sketchTools.hidden=bodyArea.hidden
        insert.disabled=!!body.value.trim()
        insert.title=insert.disabled?'Clear the current draft before inserting the example.':'Insert synthetic JSON values'
      }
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
        if([...url.searchParams.keys()].some(privateField)||inlineSensitive.test(decoded))reason='Leave sensitive parameters out of the query.'
      } catch{reason='Check the path and percent encoding.'}
      let hint=''
      if(!reason&&payload) {
        try {
          const json=JSON.parse(payload)
          if(!json||typeof json!=='object')reason='Use a JSON object or array.'
          else if(new TextEncoder().encode(payload).length>32768)reason='Limit JSON to 32 KiB.'
          else {
            reason=payloadRestriction(json)
            if(!reason)hint=requestHints(sketch,json)
          }
        }catch{reason='Enter valid JSON.'}
      }
      if(!reason&&route.parameters.some(p=>['RequestHeader','CookieValue','RequestPart'].includes(p.kind)&&p.required))
        reason='This handler requires a header, cookie or multipart input. Use a separate HTTP client.'
      if(!reason&&target.length>2048)reason='Shorten the path to 2,048 characters.'
      request=reason?null:{method:model.verb,port:number,path:target,body:payload}
      http=model.verb+' http://127.0.0.1:'+port.value+target+'\nAccept: application/json'+
        (payload?'\nContent-Type: application/json\n\n'+payload:'')
      preview.textContent=reason?'Complete the request to preview HTTP.':http
      feedback.textContent=''
      send.disabled=!canSend||!request||!!ctx.busy
      duplicate.disabled=!request
      warning.replaceChildren(...(reason?[note(reason,'warn')]:hint?[note(hint)]:[]))
      showAnswer()
    }
    function showAnswer() {
      const result=model.answer
      response.replaceChildren()
      if(!result) {
        if(imported?.checks?.length)response.append(checksView(ctx,imported.checks,null))
        return
      }
      if(model.sent!==http)response.append(note('Previous request · '+model.sent.split('\n')[0]))
      if(result.pending){response.append(note('Waiting for the local server…'));return}
      if(result.error){response.append(note(result.error,'bad'));return}
      if(result.cancelled){response.append(note('Request canceled.'));return}
      response.append(actions(badge('HTTP '+result.status,tone(result.status)),small(Number(result.ms).toFixed(1)+' ms'),
        small(humanSize(result.bytes))),el('pre','svc-preview',result.body||'Empty body'))
      if(imported?.checks?.length)response.append(checksView(ctx,imported.checks,result))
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
    const panel=box('svc-http',line,args,sketchTools,bodyArea,preview,warning,actions(duplicate,feedback,grow(),send),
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
      runtimeObservation(ctx,'mappings',route),
      box('svc-stats',datum('Application',app.name||moduleLabel(route)),datum('Profile',ctx.profile||'Default'),
        datum('Source',fileName(route.path))),
      overlaps.length?group('Overlapping paths',note('Other handlers share this path and method. Check their mapping conditions.','warn'),
        overlaps.slice(0,8).map(item=>sourceButton(ctx,item,item.owner+'.'+item.handler))):null,
      bean&&!applicable(bean,ctx.profile)?note('This controller is outside the preview profile. Check the active server configuration.','warn'):null,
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
      input.qualifier?small('@Qualifier("'+input.qualifier+'")'):null,
      input.mode&&badge(input.mode),input.lazy&&badge('Lazy'),!input.required&&badge('Optional'),
      grow(),badge(label,ambiguous||missing&&input.required&&!input.lazy&&!input.multiple?'warn':'ok')))
    if(missing)row.append(small('No matching source declaration in this profile. Check library beans, auto-configuration and the active profile.'))
    if(ambiguous)row.append(small('Multiple matching declarations. Check the qualifier, primary bean and module dependencies.'))
    for(const provider of choice.items.slice(0,24))row.append(beanLink(ctx,provider,provider.type))
    if(choice.items.length>24)row.append(small('Showing the first 24 candidates.'))
    return row
  }
  // Keep the focused node in the center and page high-fanout graphs. The
  // connector coordinates use the same grid ratios as the HTML buttons, so
  // resizing and theme changes never need a layout observer or a canvas.
  function relationshipGraph({center,left,right,before,after,empty}) {
    const canvas=box('svc-graph'),detail=box('svc-graph-detail')
    detail.setAttribute('aria-live','polite')
    const prev=button('Previous',()=>draw(page-1),'svc-switch','back')
    const next=button('Next',()=>draw(page+1),'svc-switch','forward')
    const count=small()
    const pageSize=4,pages=Math.ceil(Math.max(left.length,right.length)/pageSize)
    let page=0
    function draw(number) {
      page=Math.max(0,Math.min(pages-1,number))
      prev.disabled=!page
      next.disabled=page>=pages-1
      count.textContent='Page '+(page+1)+' of '+pages
      const start=page*pageSize
      const sides=[left,right].map(items=>items.slice(start,start+pageSize))
      const rows=Math.max(2,...sides.map(items=>items.length)),height=rows*78
      const graph=box('svc-graph-body')
      graph.style.height=height+'px'
      const svg=name=>document.createElementNS('http://www.w3.org/2000/svg',name)
      const lines=svg('svg')
      lines.setAttribute('viewBox','0 0 1000 '+height)
      lines.setAttribute('preserveAspectRatio','none')
      lines.setAttribute('aria-hidden','true')
      const point=(x,y)=>x+' '+y
      const controls=[]
      const card=(item,role,click)=>{
        const node=click?button('',click,'svc-graph-node '+role):box('svc-graph-node focus')
        node.append(actions(icon(item.icon),el('strong','clip',item.title)),small(item.subtitle))
        if(item.hint)node.append(span('clip',item.hint))
        node.title=[item.title,item.subtitle,item.hint].filter(Boolean).join(' · ')
        if(item.warning)node.classList.add('flagged')
        return node
      }
      graph.append(lines,card(center))
      sides.forEach((items,side)=>{
        const n=items.length
        const column=box('svc-graph-column '+(side?'right':'left'),box('svc-label',side?after:before))
        if(!n)column.append(small('—'))
        items.forEach((item,i)=>{
          const y=height/2+78*(i-(n-1)/2)
          const hub=height/2+12*(i-(n-1)/2)
          const [x1,y1,x2,y2]=side?[650,hub,700,y]:[300,y,350,hub]
          const line=svg('path')
          line.setAttribute('d','M'+point(x1,y1)+' C'+point(x1+30,y1)+' '+point(x2-30,y2)+' '+point(x2,y2)+
            ' M'+point(x2-8,y2-4)+' L'+point(x2,y2)+' L'+point(x2-8,y2+4))
          if(item.warning)line.classList.add('flagged')
          lines.append(line)
          const select=()=>{
            for(const control of controls) {
              control.node.setAttribute('aria-pressed',String(node===control.node))
              control.line.classList.toggle('active',line===control.line)
            }
            detail.replaceChildren(item.detail())
          }
          const node=card(item,side?'right':'left',select)
          node.setAttribute('aria-label',(side?after:before)+' · '+node.title)
          controls.push({node,line,select})
          column.append(node)
        })
        graph.append(column)
      })
      canvas.replaceChildren(graph)
      if(controls.length)controls[0].select()
      else detail.replaceChildren(note(empty))
    }
    draw(0)
    const total=left.length+right.length
    return box('svc-graph-wrap',actions(badge(total+' connection'+(total===1?'':'s'),'info'),small('Choose a node to inspect its connection.'),
      grow(),pages>1&&actions(prev,count,next)),canvas,detail)
  }

  function beanGraph(ctx,entry,consumers) {
    const left=[],right=[]
    const show=(from,to,input,status,warning)=>{
      const bean=from===entry?to:from
      return {title:bean?.name||input.type,icon:bean?iconFor(bean.role):'warning',warning,
        subtitle:input.name+' · '+input.type,hint:status,detail:()=>box('svc-graph-card',
          actions(code(from?.name||input.type),icon('forward'),code(to.name+'.'+input.name),badge(status,warning?'warn':'ok')),
          actions(badge(input.mode||'Constructor'),input.qualifier&&badge('Qualifier · '+input.qualifier,'info'),
            input.lazy&&badge('Lazy'),!input.required&&badge('Optional'),input.multiple&&badge('Multiple'),
            bean&&small(moduleLabel(bean))),
          actions(sourceButton(ctx,input,'Go to injection'),bean&&sourceButton(ctx,bean,'Go to declaration'),grow(),
            bean&&bean!==entry&&button('Focus '+bean.name,()=>visit(ctx,'beans',bean),'soft','nodes')),
          !bean&&small('No matching project declaration. Check library beans, configuration and profiles.'))}
    }
    let clipped=entry.inputs.length>64
    for(const input of entry.inputs.slice(0,64)) {
      const choice=binding(ctx.index,input,ctx.profile)
      const ambiguous=choice.items.length>1&&!input.multiple
      if(!choice.items.length)left.push(show(null,entry,input,'Unresolved',input.required&&!input.lazy&&!input.multiple))
      if(choice.items.length>24)clipped=true
      for(const provider of choice.items.slice(0,24))left.push(show(provider,entry,input,ambiguous?'Ambiguous':choice.evidence,ambiguous))
    }
    for(const [consumer,input] of consumers) {
      const choice=binding(ctx.index,input,ctx.profile)
      const ambiguous=choice.items.length>1&&!input.multiple
      right.push(show(entry,consumer,input,ambiguous?'Ambiguous':choice.evidence,ambiguous))
    }
    return box('svc-detail',
      actions(badge('Dependency graph','info'),small(ctx.profile||'Default profile'),grow(),
        button('Bean details',()=>{ctx.beanGraph=false;render(ctx)},'soft','list')),
      heading(entry.name,sourceButton(ctx,entry)),
      entry.profile&&!applicable(entry,ctx.profile)&&note('This bean is outside the preview profile.','warn'),
      relationshipGraph({center:{title:entry.name,icon:iconFor(entry.role),subtitle:entry.type,hint:'@'+entry.role},
        left,right,before:'Providers',after:'Consumers',empty:'No matching injection points in the source index.'}),
      clipped&&note('Showing up to 64 inputs with 24 candidates each.','warn'),
      small('Arrows follow dependency injection from provider to consumer. Source analysis can differ from runtime conditions and auto-configuration.'))
  }

  // Derive source-level hints from one method at a time. Domain and column
  // names come from the Java/Kotlin entity index, never from database values.
  const repositoryOperators=[
    ['PRESENT','IsNotNull NotNull'],['NULL','IsNull Null'],['TRUE','IsTrue True'],['FALSE','IsFalse False'],
    ['BETWEEN','IsBetween Between'],['<=','IsLessThanEqual LessThanEqual'],['>=','IsGreaterThanEqual GreaterThanEqual'],
    ['<','IsLessThan LessThan IsBefore Before'],['>','IsGreaterThan GreaterThan IsAfter After'],
    ['<>','IsNot Not'],['LIKE','IsLike Like'],['=','Is Equals'],
    ['','IsContaining Containing Contains IsNotContaining NotContaining NotContains IsLikeNot NotLike IsNotLike IsStartingWith StartingWith StartsWith IsEndingWith EndingWith EndsWith IsIn In IsNotIn NotIn IsEmpty Empty IsNotEmpty NotEmpty Exists Regex MatchesRegex Matches Near Within']
  ].flatMap(([op,suffixes])=>suffixes.split(' ').map(suffix=>({op,suffix}))).sort((a,b)=>b.suffix.length-a.suffix.length)
  function repositoryLookup(ctx,bean,method) {
    const model=name=>{
      const eligible=ctx.index.entities.filter(item=>item.name===name),own=eligible.filter(item=>item.module===bean.module)
      return own.length===1?own[0]:eligible.length===1?eligible[0]:null
    }
    const entity=model(bean.domain), issues=[],links=[],terms=[],order=[],parameters=new Map()
    const {inputs,query}=method
    const result={issues,links,terms,parameters,kind:'read',sql:'',hint:'',title:'Lookup'}
    const blocked=reason=>{if(!result.hint)result.hint=reason}
    const link=(entity,field)=>{if(!links.some(item=>item.field===field))links.push({entity,field})}
    const upper=name=>name.replace(/^[a-z]/,x=>x.toUpperCase())
    const safe=value=>value&&value.length<=120&&!/[\0-\x1f\x7f]/.test(value)&&!inlineSensitive.test(value)
    if(!entity)blocked('A unique JPA entity is needed to resolve columns.')
    if(/Mongo/.test(bean.repository))blocked('SQL previews are available for relational mappings.')
    if(method.modifying)blocked('Modifying queries are available for source review only.')
    // Resolve a direct property before splitting camel-case relation paths.
    // Only a single owning foreign key may stand in for its associated ID.
    function property(path,primary=false) {
      if(!entity)return null
      let current=entity,tail=path,owner=null
      for(let i=0;i<4;i++) {
        const candidates=current.fields
        const direct=primary?candidates.filter(field=>field.primary):candidates.filter(field=>upper(field.name)===tail)
        if(direct.length===1) {
          const field=direct[0]
          link(current,field)
          if(!owner) {
            if(field.relation)blocked('Entity-valued parameters need a provider.')
            return field
          }
          if(i===1&&(owner.reference?field.column===owner.reference:field.primary&&candidates.filter(item=>item.primary).length===1))return owner
          blocked('This property path requires a join. Use the database diagram to compose one.')
          return field
        }
        const relation=!primary&&candidates.filter(field=>field.relation&&tail.startsWith(upper(field.name))&&
          /[A-Z_]/.test(tail[field.name.length]||'')).sort((a,b)=>b.name.length-a.name.length)[0]
        if(!relation)break
        link(current,relation)
        owner=relation
        current=model(relation.relation)
        if(!current){blocked('A related entity is missing or ambiguous.');return null}
        tail=tail.slice(relation.name.length).replace(/^_/,'')
      }
      issues.push(primary?'No single identifier mapped on '+entity.name+'.':
        'No mapped property for '+path+' on '+entity.name+'. Check spelling, inherited fields and custom mappings.')
      return null
    }
    if(query) {
      result.title=query.type
      result.kind='declared'
      if(query.partial) {blocked('Open the declaration to inspect dynamic or complex query text.');return result}
      for(const name of query.properties)property(upper(name))
      for(const label of query.labels)if(!inputs.some(item=>(item.binding||item.name)===label))
        issues.push('No parameter named :'+label+'. Check @Param or the argument name.')
      for(const pos of query.positions)if(pos<1||pos>inputs.length)issues.push('No argument for ?'+pos+'.')
      if(query.labels.length||query.positions.length)for(const [i,item] of inputs.entries())
        if(!query.labels.includes(item.binding||item.name)&&!query.positions.includes(i+1))
          issues.push('No direct reference to '+item.name+' in the query. Check bindings and projections.')
      blocked('Inspect the declaration to see the original query. Impulse only indexes its references.')
      return result
    }
    const reserved=/^(?:find(?:All)?|delete(?:All)?|exists)ById$/.test(method.name)
    const match=/^(find|read|get|query|search|stream|exists|count|delete|remove)(.*?)By(.*)$/.exec(method.name)
    const [,action,subject,expression]=match||['',method.name,'','']
    const count=action==='count',exists=action==='exists',deletes=action==='delete'||action==='remove'
    const cap=subject.match(/(?:First|Top)(\d*)/),limit=cap?Math.min(100,Number(cap[1]||1)):100
    result.kind=deletes||method.modifying?'write':count?'count':exists?'exists':'read'
    result.title={write:'Modifying method',count:'Count',exists:'Existence check',read:cap?'First '+limit:'Lookup'}[result.kind]
    if(result.kind==='write')blocked('Modifying methods are available for source review only.')
    if(reserved&&subject==='All')blocked('This query needs a collection of identifiers.')
    if(method.options.length)result.option=method.options.join(', ')+' is supplied at runtime.'
    const [conditions,sort]=expression.split('OrderBy')
    if(/(?:All)?Ignor(?:e|ing)Case/.test(expression))blocked('IgnoreCase depends on provider and collation settings.')
    let offset=0,joiner=''
    const pieces=conditions.replace(/AllIgnor(?:e|ing)Case/g,'').split(/(And|Or)(?=[A-Z_])/)
    for(const [i,part] of pieces.entries()) {
      if(!part)continue
      if(i%2===1){joiner=part.toUpperCase();continue}
      const token=part.replace(/Ignor(?:e|ing)Case/g,'')
      const operator=repositoryOperators.find(item=>token.length>item.suffix.length&&token.endsWith(item.suffix))
      const op=operator?operator.op:'=',suffix=operator?.suffix||''
      const path=token.slice(0,token.length-suffix.length)
      const field=property(path,reserved)
      const arity=op==='BETWEEN'?2:['NULL','PRESENT','TRUE','FALSE'].includes(op)||/Empty$/.test(suffix)?0:1
      const args=inputs.slice(offset,offset+arity)
      offset+=arity
      if(!op)blocked('The '+suffix+' predicate needs provider-specific handling.')
      if(!field)continue
      if(!safe(field.column)||privateField(field.column))blocked('Previews omit sensitive or unusual column names.')
      const names=args.map(item=>{
        const name=item.name
        if(!/^[a-z_][a-z0-9_]{0,47}$/i.test(name)||privateField(name)||parameters.has(name))
          blocked('Use simple, unique, non-sensitive parameter names for SQL.')
        if(item.multiple)blocked('Collection values need a provider.')
        const kind=cr('services.jsonKind',item.type)
        parameters.set(name,kind==='integer'?'integer':kind==='number'?'decimal':'text')
        return name
      })
      terms.push({joiner,column:field.column,op,first:names[0]||'',second:names[1]||''})
    }
    if(offset!==inputs.length)issues.push('Expected '+offset+' query argument'+(offset===1?'':'s')+', found '+inputs.length+'. Check the method name and parameters.')
    if(sort)for(const token of sort.matchAll(/(.+?)(Asc|Desc)(?=[A-Z_]|$)|(.+)$/g)) {
      const field=property(token[1]||token[3])
      if(field) {
        if(!safe(field.column)||privateField(field.column))blocked('Previews omit sensitive or unusual column names.')
        order.push({column:field.column,descending:token[2]==='Desc'})
      }
    }
    if(entity&&!safe(entity.table))blocked('Check the entity table name.')
    if(entity?.schema)blocked('Use the SQL console to choose the explicitly mapped schema.')
    if(parameters.size>32)blocked('The console accepts up to 32 parameters.')
    if(result.kind==='count'&&(order.length||subject.includes('Distinct')))blocked('Distinct or sorted counts require provider-specific projection.')
    if(!result.hint&&!issues.length&&entity)result.sql=cr('services.repositoryQuery',entity.table,result.kind,terms,order,limit,subject.includes('Distinct'))
    return result
  }

  function repositoryView(ctx,bean) {
    const methods=bean.queries
    const selected=ctx.repositorySelection.get(bean)||0,panel=box('svc-repository-body')
    const choices=methods.map((item,i)=>[String(i),item.name+'('+item.inputs.map(arg=>arg.type).join(', ')+')'])
    const selector=dropdown('Repository method',choices,String(selected),value=>show(Number(value)))
    function show(i) {
      const method=methods[i]
      if(!method)return
      selector.title=method.name
      ctx.repositorySelection.set(bean,i)
      const analysis=repositoryLookup(ctx,bean,method)
      const {sql,issues,links,kind,parameters,hint,title,option}=analysis
      const preview=sql&&button('Open SQL preview',()=>{
        if(ctx.busy||ctx.db.pending)return
        switchDraft(ctx,{id:'',sql})
        ctx.db.repository={sql:sql.trim(),parameters}
        visit(ctx,'database',null)
      },'primary','database')
      if(preview)preview.disabled=!!ctx.busy||!!ctx.db.pending
      const fields=links.map(({entity,field})=>sourceButton(ctx,field,entity.name+'.'+field.name+' → '+field.column,'svc-link','code'))
      const inputs=method.inputs.map(input=>{
        const label=input.binding&&/^[a-z_][a-z0-9_]{0,47}$/i.test(input.binding)?input.binding:input.name
        return sourceButton(ctx,input,':'+label+' · '+input.type+(input.multiple?'[]':''),'svc-link','code')
      })
      panel.replaceChildren(actions(badge(title,issues.length||kind==='write'?'warn':'info'),
        option&&small(option),grow(),sourceButton(ctx,method,'Method source')))
      if(issues.length)panel.append(note(issues.slice(0,5).join(' ')+(issues.length>5?' More hints in the declaration.':''),'warn'))
      if(fields.length||inputs.length)panel.append(box('svc-repository-links',
        fields.length?group('Mapped properties',fields):null,inputs.length?group('Arguments',inputs):null))
      if(hint)panel.append(small(hint))
      if(sql)panel.append(el('pre','svc-derived',sql),actions(
        small(ctx.db.pending?'Resolve the staged write first.':(kind==='exists'?'One matching row. ':'')+'Source estimate only. Review and run in SQL console.'),
        grow(),preview))
    }
    show(selected)
    return group('Repository queries · '+methods.length,box('svc-binding svc-repository',selector,panel))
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
    if(ctx.beanGraph)return beanGraph(ctx,entry,consumers)
    const conflicts=nameConflicts(index,entry,ctx.profile)
    const config=entry.prefix?index.properties.filter(item=>propertyID(item.key).startsWith(propertyID(entry.prefix)+'.')&&(!item.module||item.module===entry.module)):[]
    const overrides=entry.profile&&!applicable(entry,ctx.profile)
    const bootstrap=entry.role==='SpringBootApplication'
    return box('svc-detail',
      actions(badge('@'+entry.role,'info'),entry.primary&&badge('Primary','ok'),entry.profile&&badge('@Profile · '+entry.profile),
        grow(),bootButtons(ctx,entry)),
      heading(entry.name,actions(button('Dependency graph',()=>{ctx.beanGraph=true;render(ctx)},'soft','nodes'),
        sourceButton(ctx,entry))),code(entry.type),
      runtimeObservation(ctx,'beans',entry),
      box('svc-stats',datum('Module',moduleLabel(entry)),datum('Source',fileName(entry.path)),
        datum('Injection points',String(entry.inputs.length))),
      overrides?note('This declaration is outside the selected profile. Change the profile to inspect its wiring.','warn'):null,
      loopView(ctx,entry),
      entry.domain&&group('Domain model',index.entities.some(entity=>entity.name===entry.domain)?
        index.entities.filter(entity=>entity.name===entry.domain).slice(0,16).map(entity=>entityButton(ctx,entity)):
        small(entry.domain+' · No matching JPA entity in the project.')),
      entry.queries?.length?repositoryView(ctx,entry):null,
      entry.aliases.length||entry.qualifiers.length?group('Declared names',actions(entry.aliases.map(name=>badge('Alias · '+name)),
        entry.qualifiers.map(name=>badge('@Qualifier · '+name,'info')))):null,
      entry.conditions.length?group('Runtime conditions',actions(entry.conditions.map(name=>badge('@'+name)))):null,
      conflicts.length?group('Shared bean name',note('Other declarations use this name. Check conditions and scan boundaries.','warn'),
        conflicts.slice(0,16).map(other=>beanLink(ctx,other,other.type))):null,
      entry.types.length>1?group('Also provides',actions(entry.types.slice(1,20).map(type=>badge(type)))):null,
      links.length?group('Endpoints',links.slice(0,64).map(route=>routeLink(ctx,route))):null,
      entry.inputs.length?group('Injected dependencies',entry.inputs.slice(0,64).map(input=>wiring(ctx,entry,input))):null,
      consumers.size?group('Injected into',Array.from(consumers.entries()).slice(0,64)
        .map(([item,input])=>beanLink(ctx,item,input.name+' · '+input.type))):null,
      references.length?group('Configuration values',references.slice(0,64).map(ref=>{
        const property=propertyFor(ctx,ref.key,entry.module)
        return actions(property?propertyLink(ctx,property):sourceButton(ctx,ref,ref.key+' · '+(ref.fallback?'Default available':'Runtime value'),'svc-link','knobs'),
          property&&ref.fallback&&badge('Has default'),sourceButton(ctx,ref,'@Value'))
      })):null,
      entry.fields?.length?group('Bound fields',entry.fields.map(field=>{
        const item=propertyFor(ctx,field.key,entry.module)
        return actions(sourceButton(ctx,field,field.name+' · '+field.type,'svc-link','code'),
          item?propertyLink(ctx,item):small(field.key),
          !item&&badge(field.defaulted?'Has default':'Check at runtime',field.defaulted?'':'warn'))
      })):null,
      entry.prefix?group('@ConfigurationProperties · '+entry.prefix,
        config.length?config.slice(0,64).map(item=>propertyLink(ctx,item)):small('No matching property declarations in this workspace.')):null,
      bootstrap?group('Application',index.beans.filter(item=>item!==entry&&item.module===entry.module)
        .slice(0,48).map(item=>beanLink(ctx,item,item.role))):null,
      note('Connections come from source declarations. Runtime conditions, external libraries and component scans can change the active beans.'))
  }
  function configurationComparison(ctx,entry) {
    const state=ctx.configCompare,names=['',...Array.from(ctx.index.profiles).sort()]
    const label=name=>name||'Default'
    const select=dropdown('Compare profile',names.filter(name=>name!==ctx.profile).map(name=>[name,label(name)]),
      state.against,against=>{state.against=against;render(ctx)})
    const table=el('table','svc-config-table'),body=el('tbody')
    const toggle=button(state.all?'Only differences':'Include inherited',()=>{
      state.all=!state.all
      render(ctx)
    },'soft')
    const filter=el('input','')
    filter.placeholder='Filter keys'
    filter.value=state.filter||''
    filter.setAttribute('aria-label','Filter compared keys')
    const headers=['Key',label(ctx.profile),label(state.against),'Change']
    table.append(el('thead','',el('tr','',headers.map(name=>el('th','',name)))),body)
    table.setAttribute('aria-label','Profile differences')
    const summary=small(),more=button('Show more keys',()=>append(), 'svc-link','down')
    const rows=[],indexes=new Set()
    let visited=0,offset=0
    const modules=new Set(['',entry.module])
    // Bound the comparison to keep even generated config files responsive.
    for(const item of ctx.index.properties) {
      if(!modules.has(item.module))continue
      const id=propertyID(item.key)
      if(indexes.has(id))continue
      indexes.add(id)
      if(++visited>4096)break
      const left=propertyFor(ctx,item.key,entry.module,ctx.profile,true)
      const right=propertyFor(ctx,item.key,entry.module,state.against,true)
      if(!left&&!right||left===right&&!state.all)continue
      rows.push({key:(right||left).key,id,left,right})
    }
    let matches
    function cell(item) {
      if(!item)return el('td','',small('No local key'))
      const link=button('',()=>visit(ctx,'properties',item),'svc-link')
      const hidden=privateField(item.key)
      link.append(span('clip',hidden?'••••':item.literal||'Open declaration'),small(fileName(item.path)))
      link.title=item.path
      link.setAttribute('aria-label','Inspect '+item.key+' · '+(item.profile||'Default'))
      return el('td','',link)
    }
    function append() {
      const slice=matches.slice(offset,offset+60)
      for(const row of slice) {
        const {key,left,right}=row
        const publicValues=!!left?.literal&&!!right?.literal&&!privateField(key)
        const label=cr('services.profileDifference',!!left,!!right,left===right,publicValues,publicValues&&left.literal===right.literal)
        const tone=label==='Changed'?'info':label==='Absent'?'warn':label==='Added'?'ok':''
        body.append(el('tr','',el('th','',code(key)),cell(left),cell(right),el('td','',badge(label,tone))))
      }
      offset+=slice.length
      summary.textContent=matches.length?offset+' of '+matches.length+' keys':'No matching differences'
      more.hidden=offset>=matches.length
    }
    function show() {
      offset=0
      state.filter=filter.value
      const term=propertyID(filter.value.trim())
      matches=rows.filter(row=>row.id.includes(term))
      body.replaceChildren()
      append()
    }
    filter.oninput=show
    show()
    return box('svc-detail',actions(badge(moduleLabel(entry),'info'),grow(),
      button('Key details',()=>{ctx.configCompare=null;render(ctx)},'soft','back')),
      heading('Compare profiles'),
      actions(small('Preview'),code(label(ctx.profile)),icon('right'),select,toggle),
      actions(filter,grow(),summary),
      visited>4096&&note('Showing the first 4,096 keys in this module.','warn'),
      table,more,
      small('Only public routing literals appear here. “Different source” identifies a new declaration. Values can still match.'),
      small('Local preview only. Test resources, imported files, environment variables and launch overrides are outside this comparison.'))
  }
  function propertyView(ctx,entry) {
    const id=propertyID(entry.key)
    const related=ctx.index.byConfig.get(id)||[]
    const effective=propertyFor(ctx,entry.key,entry.module,ctx.profile,true)
    const selected=effective===entry
    const hidden=privateField(entry.key)
    const sameModule=item=>!entry.module||item.module===entry.module
    const uses=(ctx.index.byReference.get(id)||[]).filter(ref=>sameModule(ref)&&receivesKey(ref,entry))
    const placeholders=(ctx.index.byPlaceholder.get(id)||[]).filter(item=>sameModule(item.property)&&receivesKey(item.ref,entry))
    const fields=(ctx.index.byField.get(id)||[]).filter(item=>sameModule(item.entry))
    const classes=ctx.index.beans.filter(bean=>bean.prefix&&sameModule(bean)&&id.startsWith(propertyID(bean.prefix)+'.'))
    const value=item=>hidden?'••••':item.literal||'Open source to view'
    const routing=/^(?:server\.port|server\.servlet\.contextpath|spring\.mvc\.servlet\.path|spring\.webflux\.basepath)$/.test(id)
    const affected=routing?ctx.index.routes.filter(route=>propertyFor(ctx,entry.key,route.module,ctx.profile,true)===entry):[]
    const compare=ctx.index.profiles.size?button('Compare profiles',()=>{
      const against=ctx.profile?'':Array.from(ctx.index.profiles).sort()[0]
      ctx.configCompare={against,from:ctx.profile}
      render(ctx)
    },'soft','compare'):null
    return box('svc-detail',
      actions(badge(entry.profile||'Default','info'),selected&&badge('Preview value','ok'),hidden&&badge('Masked','warn'),grow(),compare,sourceButton(ctx,entry)),
      heading(entry.key),
      box('svc-stats',datum('Source',fileName(entry.path)),datum('Module',moduleLabel(entry)),datum('Declaration',value(entry))),
      group('Profile preview · '+(ctx.profile||'Default'),
        effective?actions(propertyLink(ctx,effective),code(value(effective))):note('This key has no declaration for the selected profile.'),
        small('Preview uses local declarations. Runtime flags, external files and environment variables can override these values.')),
      group('Declarations',related.slice(0,80).map(item=>actions(
        button((item.profile||'Default')+' · '+item.path,()=>visit(ctx,'properties',item),'svc-link '+(entry===item?'selected':''),'file'),
        item.key!==entry.key&&code(item.key),code(value(item)),sourceButton(ctx,item,'Go to')))),
      !hidden&&entry.refs.length?group('Placeholder sources',entry.refs.map(ref=>{
        const source=propertyFor(ctx,ref.key,entry.module)
        const label=privateField(ref.key)?'Masked reference':ref.key
        return actions(source&&!privateField(ref.key)?propertyLink(ctx,source):sourceButton(ctx,ref,label,'svc-link','knobs'),
          ref.fallback&&badge('Has default'),!source&&badge('Runtime value'))
      })):null,
      placeholders.length?group('Referenced by',placeholders.slice(0,64).map(item=>actions(
        propertyLink(ctx,item.property),item.ref.fallback&&badge('Has default'),sourceButton(ctx,item.ref,'Placeholder')))):null,
      uses.length?group('@Value references',uses.slice(0,64).map(ref=>{
        const bean=provider(ctx.index,ref)
        return actions(sourceButton(ctx,ref,fileName(ref.path)),ref.fallback&&badge('Has default'),bean&&beanLink(ctx,bean,bean.role))
      })):null,
      fields.length?group('Bound fields',fields.slice(0,64).map(item=>actions(
        sourceButton(ctx,item.field,item.field.name+' · '+item.field.type,'svc-link','code'),beanLink(ctx,item.entry,'@ConfigurationProperties')))):null,
      classes.length&&!fields.length?group('Bound configuration',classes.slice(0,32).map(bean=>beanLink(ctx,bean,bean.prefix))):null,
      affected.length?group('Used in local request previews',affected.slice(0,32).map(route=>routeLink(ctx,route))):null,
      hidden?note('Sensitive configuration stays in the source file. The explorer indexes keys only.'):null)
  }


  // Local files follow the same allowlist as the native Actuator adapter.
  // Keep only labels, handler identities and dependency edges in memory.
  function projectRuntime(kind,source) {
    const data=JSON.parse(source),entries=[]
    let partial=false,budget=448*1024,found=false
    const label=(value,isPath=false)=>{
      if(typeof value!=='string'||value.length>256)return ''
      const match=isPath?/^\/[a-zA-Z0-9_.\/:*{},\[\]-]*$/:/^[a-zA-Z0-9._#$-]+$/
      return match.test(value)&&!secretWord(value)?value:''
    }
    function secretWord(text) {
      const name=text.toLowerCase().replace(/[^a-z0-9]/g,'')
      return /^(key|pwd|auth|jwt|session)$|password|passwd|passphrase|token|secret|credential|cookie|privatekey|signingkey|apikey|accesskey|authorization|sessionid|bearer|clientkey|refreshkey/.test(name)||
        /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(text)
    }
    const invalid=()=>Error('No compatible '+kind+' data. Choose an Actuator response for this section.')
    const add=item=>{
      const cost=JSON.stringify(item).length+2
      if(entries.length===2048||budget<cost){partial=true;budget=0;return}
      budget-=cost;entries.push(item)
    }
    function *items(object,maximum) {
      if(!object||typeof object!=='object'||Array.isArray(object))return
      let count=0
      for(const key in object)if(Object.hasOwn(object,key)) {
        if(!budget||count++===maximum){partial=true;return}
        yield [key,object[key]]
      }
    }
    const list=(values,max)=>{
      if(!Array.isArray(values))return []
      if(values.length>max)partial=true
      return values.slice(0,max)
    }
    if(kind==='health') {
      const states=['UP','DOWN','OUT_OF_SERVICE','UNKNOWN']
      if(!states.includes(data?.status))throw invalid()
      for(const [key,part] of items(data.components,256)) {
        if(!label(key)||!states.includes(part?.status)){partial=true;continue}
        add({name:key,state:part.status})
      }
      return {entries,state:data.status,partial}
    }
    const contexts=[...items(data?.contexts,8)]
    const slots=new Map(contexts.map(([name],i)=>[name,i]))
    const parents=contexts.map(([,app],i)=>{
      if(app?.parentId==null)return -1
      const parent=slots.get(app.parentId)
      if(parent!==i&&parent!==undefined)return parent
      partial=true
      return -1
    })
    for(const [key,app] of contexts) {
      const body=app?.[kind]
      if(!body||typeof body!=='object'||Array.isArray(body))continue
      found=true
      const context=label(key)||'application'
      if(kind==='beans')for(const [name,bean] of items(body,4096)) {
        if(!label(name)||!label(bean?.type)){partial=true;continue}
        const refs=(values,size)=>{
          const result=list(values,size).filter(name=>label(name))
          if(Array.isArray(values)&&result.length!==values.length)partial=true
          return result
        }
        add({name,type:bean.type,scope:label(bean.scope)||'unknown',dependencies:refs(bean.dependencies,24),aliases:refs(bean.aliases,8),context,slot:slots.get(key)})
      }
      else for(const key of ['dispatcherHandlers','dispatcherServlets'])for(const [,handlers] of items(body[key],16)) {
        for(const {details} of list(handlers,2048).filter(Boolean)) {
          if(!budget)break
          const method=details?.handlerMethod,rule=details?.requestMappingConditions
          if(!label(method?.name)||!label(method?.className)||!rule)continue
          for(const path of list(rule.patterns,32)) {
            if(!label(path,true)){partial=true;continue}
            for(const verb of list(rule.methods?.length?rule.methods:['ANY'],8)) {
              if(!['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS','TRACE','ANY'].includes(verb)){partial=true;continue}
              add({context,path,verb,owner:method.className,handler:method.name})
            }
          }
        }
      }
    }
    if(!found)throw invalid()
    return kind==='beans'?{partial,entries,parents}:{partial,entries}
  }

  function runtimeCompare(index,kind,report) {
    if(kind==='health')return report.entries.slice().sort((a,b)=>a.name.localeCompare(b.name))
    const routes=kind==='mappings'
    const catalog=routes?index.routes:index.beans
    const byName=new Map(),seen=new Set()
    const routeKey=path=>path.replace(/\{[^/{}]*(?:\{[^/{}]*\}[^/{}]*)?\}/g,'{}')
    const register=(key,item)=>{
      if(!byName.has(key))byName.set(key,[])
      const group=byName.get(key)
      if(group.length<64)group.push(item)
      else report.partial=true
    }
    for(const entry of catalog) {
      if(routes)register(routeKey(entry.endpoint),entry)
      else for(const name of new Set([entry.name,...entry.aliases]))register(name,entry)
    }
    const rows=[]
    const simple=value=>value.split('$$')[0].split('.').at(-1)
    for(const actual of report.entries) {
      const direct=byName.get(actual.name)
      const potential=routes?byName.get(routeKey(actual.path))||[]:direct||[...new Set(actual.aliases.flatMap(name=>byName.get(name)||[]))].slice(0,64)
      const candidates=routes?potential.filter(item=>item.verb===actual.verb||item.verb==='ANY'||actual.verb==='ANY'):potential
      const matches=candidates.filter(item=>routes?item.owner===simple(actual.owner)&&item.handler===actual.handler:
        item.type===simple(actual.type)||item.types.includes(simple(actual.type)))
      const sources=matches.length?matches:candidates
      for(const item of sources)seen.add(item)
      rows.push({sources,actual,same:!!matches.length,
        label:routes?actual.path:actual.name,
        detail:routes?actual.owner+'.'+actual.handler:actual.type,
        category:sources.length?'linked':'runtime'})
    }
    for(const item of catalog)if(!seen.has(item))rows.push({sources:[item],label:routes?item.endpoint:item.name,
      detail:routes?item.owner+'.'+item.handler:item.type,category:'source'})
    const category={linked:0,source:1,runtime:2}
    return rows.sort((a,b)=>category[a.category]-category[b.category]||a.label.localeCompare(b.label))
  }

  // Names are scoped to an application context. An alias in a child
  // shadows a same-named bean in its parent, never one in a sibling.
  function runtimeLinks(snapshot) {
    if(snapshot.wiring)return snapshot.wiring
    const records=new Map(),groups=new Map()
    const parents=snapshot.report.parents||[]
    for(const row of snapshot.rows)if(row.actual) {
      const bean=row.actual
      records.set(row,{needs:[],consumers:[]})
      if(!groups.has(bean.slot))groups.set(bean.slot,new Map())
      const group=groups.get(bean.slot)
      for(const name of new Set([bean.name,...bean.aliases])) {
        if(!group.has(name))group.set(name,[])
        group.get(name).push(row)
      }
    }
    for(const [consumer,record] of records) {
      for(const name of new Set(consumer.actual.dependencies)) {
        let slot=consumer.actual.slot
        const visited=new Set()
        let matches=[]
        while(Number.isInteger(slot)&&slot>=0&&slot<8&&!visited.has(slot)) {
          visited.add(slot)
          matches=groups.get(slot)?.get(name)||[]
          if(matches.length)break
          slot=parents[slot]
        }
        const provider=matches.length===1?matches[0]:null
        const edge={provider,consumer,name,ambiguous:matches.length>1,
          parent:slot!==consumer.actual.slot,candidates:matches.length}
        record.needs.push(edge)
        if(provider)records.get(provider).consumers.push(edge)
      }
    }
    snapshot.wiring=records
    return records
  }
  function visitRuntimeSource(ctx,source,tab='beans') {
    ctx.back.push(['runtime',null])
    if(ctx.back.length>80)ctx.back.shift()
    if(tab==='beans')ctx.beanGraph=false
    visit(ctx,tab,source)
  }
  function runtimeGraph(ctx,state,snapshot) {
    const focus=snapshot.focus
    const record=runtimeLinks(snapshot).get(focus)
    const previous=snapshot.history||[]
    const show=(row,history=[])=>{
      snapshot.focus=row
      snapshot.history=history
      render(ctx)
    }
    const find=name=>{
      state.scope='all';state.filter=name
      show(null)
    }
    function sources(row) {
      if(!row?.sources.length)return small('No matching declaration in the project.')
      const list=actions()
      for(const item of row.sources.slice(0,4)) {
        list.append(button(item.name,()=>visitRuntimeSource(ctx,item),'svc-link','box'),
          sourceButton(ctx,item,fileName(item.path),'svc-link'))
        if(item.profile)list.append(badge('@Profile · '+item.profile))
      }
      if(row.sources.length>4)list.append(small('+'+(row.sources.length-4)+' possible declarations'))
      return list
    }
    function trace(edge) {
      const {provider,consumer}=edge
      if(!provider?.same||!consumer.same||provider.sources.length!==1||consumer.sources.length!==1)return null
      const from=provider.sources[0],to=consumer.sources[0]
      const matches=[]
      for(const input of to.inputs.slice(0,64)) {
        if(!from.types.includes(input.type))continue
        const choice=binding(ctx.index,input,ctx.profile)
        if(choice.items.includes(from))matches.push(input)
      }
      return matches.length?actions(small('Possible injection sites'),matches.slice(0,4).map(input=>
        sourceButton(ctx,input,to.name+'.'+input.name,'svc-link','code'))):
        small('No direct source injection matched in the preview profile. This dependency may be configured at runtime.')
    }
    function relation(edge,incoming) {
      const {consumer,provider,name}=edge
      const node=incoming?consumer:provider
      const alias=!!provider&&provider.label!==name
      const evidence=cr('services.runtimeRelationship',edge.candidates,edge.parent,alias)
      const extra=node?.actual
      const title=node?.label||name
      return {title,icon:node?'box':'warning',warning:!node,subtitle:extra?.context||'Unresolved',hint:evidence,
        detail:()=>box('svc-graph-card',
          actions(code(provider?.label||name),icon('forward'),code(consumer.label),badge(evidence,node?'info':'warn'),
            alias&&badge('Alias · '+name)),
          node?[code(node.detail),sources(node),trace(edge)]:
            small(edge.ambiguous?'Several beans declare this name in one context. Select the provider explicitly.':
              'This name was reported as a dependency. No matching provider was found in this context or its recorded parents.'),
          actions(button('Filter by '+name,()=>find(name),'svc-link','search'),grow(),
            node&&node!==focus&&button('Focus '+title,()=>show(node,[...previous,focus].slice(-32)),'soft','nodes')))}
    }
    const row=focus.actual
    const center={title:focus.label,subtitle:row.context,hint:row.scope,icon:'box'}
    const left=record.needs.map(edge=>relation(edge,false))
    const right=record.consumers.map(edge=>relation(edge,true))
    return box('svc-detail svc-runtime-graph',
      actions(button('Bean list',()=>show(null),'svc-link','back'),
        previous.length>0&&button('Previous focus',()=>show(previous.at(-1),previous.slice(0,-1)),'soft','back'),grow(),
        badge('Runtime · '+cr('services.runtimeEvidence',true,focus.sources.length,!!focus.same),'info')),
      actions(el('strong','',focus.label),code(focus.detail),grow(),sources(focus)),
      row.aliases.length>0&&actions(small('Aliases'),row.aliases.map(name=>badge(name))),
      relationshipGraph({center,left,right,before:'Needs',after:'Used by',empty:'No direct connections were reported in this snapshot.'}),
      small('Edges follow Actuator dependency names and aliases, within a context first and then its parents. Source matches are hints.'+
        (snapshot.report.partial?' Some runtime names or entries were omitted.':'')))
  }

  function runtimeObservation(ctx,kind,entry) {
    const state=ctx.runtime
    const snapshot=state?.reports.get(kind)
    const rows=snapshot?.linked?.get(entry)
    if(!rows?.length)return null
    const observation=rows.find(row=>row.same)||rows[0]
    const evidence=cr('services.runtimeEvidence',!!observation.actual,observation.sources.length,!!observation.same)
    return actions(badge('Runtime · '+evidence,evidence==='Both'?'ok':'info'),
      small([snapshot.url?'Loopback':'JSON',snapshot.time,observation.actual?.context].filter(Boolean).join(' · ')),
      grow(),kind==='beans'&&rows.length===1&&observation.actual&&button('Runtime graph',()=>{
        snapshot.focus=observation
        snapshot.history=[]
        state.kind=kind
        visit(ctx,'runtime',null)
      },'soft','nodes'),
      button('Compare runtime',()=>{
        snapshot.focus=null
        snapshot.history=[]
        state.filter=observation.label;state.kind=kind;state.scope='all'
        visit(ctx,'runtime',null)
      },'soft','pulse'))
  }
  function runtimeState(ctx) {
    if(ctx.runtime)return ctx.runtime
    const module=ctx.index.beans.find(item=>item.role==='SpringBootApplication')?.module||''
    const config=settings(ctx,module)
    const mgmt=propertyFor(ctx,'management.server.port',module)?.literal
    const port=/^\d+$/.test(mgmt)?mgmt:config.port
    const root=mgmt&&mgmt!==config.port?'':propertyFor(ctx,'server.servlet.context-path',module)?.literal||''
    const api=propertyFor(ctx,'management.endpoints.web.base-path',module)?.literal||'/actuator'
    return ctx.runtime={port,base:cr('services.pathJoin',root,api),kind:'health',
      reports:new Map(),error:'',filter:'',scope:'all'}
  }
  function runtimeView(ctx) {
    const state=runtimeState(ctx),kind=state.kind,reading=state.reports.get(kind)
    const redraw=()=>{if(ctx.alive()&&ctx.tab==='runtime')render(ctx)}
    const native=nativeServices&&ctx.space.kind==='native'
    const kinds={health:'Health',mappings:'Mappings',beans:'Beans'}
    const port=field('Management port',state.port,'8080'),base=field('Actuator base path',state.base,'/actuator')
    function request() {
      const number=Number(state.port)
      if(!/^\d+$/.test(state.port)||number<1024||number>65535||state.base.length>224||
        !/^\/[a-zA-Z0-9_-][a-zA-Z0-9_./-]*$/.test(state.base)||/\/\/|\/\.|\.\.|\/$/.test(state.base)||
        cr('services.sensitive',state.base))return null
      return {kind,base:state.base,port:number}
    }
    const path=box('svc-preview svc-runtime-preview'),feedback=small()
    const copyURL=button('Copy URL',()=>copy(ctx,path.textContent,feedback),'soft','copy')
    const send=button('Inspect once',async()=>{
      const input=request()
      if(!input||!native||ctx.busy)return
      ctx.nativeOpened=true
      const url=path.textContent
      await inspect('Reading Spring Boot '+kind,async()=>{
        const reply=await nativeCall(ctx,'actuator',input)
        if(!reply.cancelled)save({...reply,url})
      })
    },'primary','pulse')
    const file=el('input','')
    file.type='file'
    file.accept='.json,application/json'
    file.hidden=true
    const load=button('Load JSON',()=>file.click(),'soft','folder')
    file.onchange=async()=>{
      const input=file.files?.[0]
      file.value=''
      if(!input||ctx.busy)return
      await inspect('Reading runtime snapshot',async()=>{
        if(!/\.json$/i.test(input.name)||input.size>4*1024*1024)throw Error('Choose a JSON response up to 4 MiB.')
        let report
        try{report=projectRuntime(kind,await input.text())}
        catch{throw Error('Select the '+kinds[kind]+' section and load its Actuator response as a JSON object.')}
        save({report})
      })
    }
    function save(reply) {
      if(!ctx.alive())return
      const report=reply.report
      const rows=report?runtimeCompare(ctx.index,kind,report):[]
      const linked=new WeakMap()
      for(const row of rows)for(const source of row.sources||[]) {
        if(!linked.has(source))linked.set(source,[])
        linked.get(source).push(row)
      }
      state.reports.set(kind,{...reply,rows,linked,time:new Date().toLocaleTimeString()})
      state.scope='all'
      state.filter=''
    }
    async function inspect(title,task) {
      state.error=''
      await operation(ctx,title,task,error=>{state.error=error})
      redraw()
    }
    const switches=Object.entries(kinds).map(([key,title])=>{
      const buttonNode=button(title,()=>{
        if(ctx.busy)return
        state.kind=key;state.filter='';state.scope='all';state.error=''
        redraw()
      },'svc-runtime-choice'+(key===kind?' selected':''))
      buttonNode.setAttribute('aria-pressed',String(key===kind))
      if(state.reports.get(key)?.report)buttonNode.append(icon('check'))
      return buttonNode
    })
    const view=box('svc-runtime-body')
    function refresh() {
      const input=request()
      port.disabled=base.disabled=load.disabled=!!ctx.busy
      switches.forEach(node=>node.disabled=!!ctx.busy)
      send.disabled=!native||!input||!!ctx.busy
      copyURL.disabled=!input
      path.textContent=input?'http://127.0.0.1:'+input.port+input.base+'/'+kind:'Check the port and base path.'
      path.title=path.textContent
    }
    port.oninput=base.oninput=()=>{
      state.port=port.value.trim()
      state.base=base.value.trim()
      state.reports.clear()
      state.error=''
      feedback.textContent=''
      redraw()
    }
    ctx.refreshRequest=refresh
    refresh()
    const introduction=kind==='health'?'Check the local service and component status. Details stay private.':
      kind==='mappings'?'Compare MVC and WebFlux handler methods with endpoint declarations.':
      'Match runtime bean names, types and direct dependencies to the project.'
    const controls=box('svc-runtime-head',
      actions(box('svc-runtime-choices',...switches),grow(),labelField('Port',port),labelField('Base path',base)),
      actions(path,copyURL,feedback,grow(),file,load,send),
      state.error&&note(state.error,'bad'))
    if(reading)controls.append(actions(badge(reading.url?'Loopback':'JSON file','info'),small(reading.time),
      reading.status&&badge('HTTP '+reading.status,tone(reading.status)),
      reading.url&&small(Number(reading.ms).toFixed(1)+' ms'),grow(),
      button('Clear snapshot',()=>{state.reports.delete(kind);state.error='';redraw()},'svc-link','x')))
    if(!reading)view.append(box('svc-center',icon('pulse'),heading('Spring Boot '+kinds[kind].toLowerCase()),small(introduction),
      small(native?'Each inspection prompts for approval in Impulse. No automatic checks or saved credentials.':
        'Open a JSON snapshot from a local Actuator endpoint. Live checks require a trusted project in Impulse for Mac.'),
      note('Only health is typically exposed by default. Keep sensitive endpoints behind access controls.')))
    else if(!reading.report)view.append(note(cr('services.runtimeHint',reading.status),'warn'))
    else if(kind==='health') {
      const tone=state=>state==='UP'?'ok':state==='DOWN'?'bad':'warn'
      view.append(box('svc-detail',heading('Service health',badge(reading.report.state,tone(reading.report.state))),
        reading.rows.length?group('Components',...reading.rows.map(item=>actions(span('svc-name',item.name),grow(),badge(item.state,tone(item.state))))):
          note('No individual component statuses were reported.'),
        reading.report.partial&&small('Some component names or statuses were omitted.'),
        small('Only status values are displayed. Health details and error messages are excluded.')))
    } else if(kind==='beans'&&reading.focus)view.append(runtimeGraph(ctx,state,reading))
    else view.append(runtimeResults(ctx,state,reading))
    return box('svc-runtime',controls,view)
  }


  function runtimeResults(ctx,state,snapshot) {
    const routes=state.kind==='mappings'
    const rows=snapshot.rows
    const counts={all:rows.length,linked:0,runtime:0,source:0}
    for(const item of rows)counts[item.category]++
    const search=field('Filter runtime entries',state.filter,routes?'Handler or path…':'Name, type or dependency…','search')
    const scope=dropdown('Runtime comparison',Object.entries({all:'All',linked:'Linked',runtime:'Runtime only',source:'Source only'})
      .map(([key,label])=>[key,label+' · '+counts[key]]),state.scope,value=>{state.scope=value;fill()})
    const count=small(),list=box('svc-runtime-list')
    function rowView(row) {
      const {actual,sources,same,label,detail}=row
      const evidence=cr('services.runtimeEvidence',!!actual,sources.length,!!same)
      const tone=evidence==='Both'?'ok':evidence==='Runtime only'||evidence==='Source only'?'':'warn'
      const entry=box('svc-runtime-item',
        box('svc-runtime-title',routes?badge(actual?.verb||sources[0].verb,actual?.verb||sources[0].verb):icon('box'),
          span('clip',label),grow(),badge(evidence,tone)),
        box('svc-runtime-code',span('clip',detail),grow(),actual&&small([actual.context,actual.scope].filter(Boolean).join(' · '))))
      entry.title=label+'\n'+detail
      if(!routes&&actual) {
        const graph=button('Runtime graph',()=>{
          snapshot.focus=row
          snapshot.history=[]
          render(ctx)
        },'svc-link','nodes')
        graph.setAttribute('aria-label','Runtime graph · '+label)
        entry.querySelector('.svc-runtime-title').append(graph)
      }
      if(sources.length) {
        const links=actions()
        for(const source of sources.slice(0,8)) {
          const title=routes?source.owner+'.'+source.handler:source.name
          const buttonNode=button(title,()=>visitRuntimeSource(ctx,source,routes?'routes':'beans'),'svc-link',routes?'globe':'box')
          buttonNode.title=source.path
          links.append(buttonNode,sourceButton(ctx,source,fileName(source.path),'svc-link'))
          if(!routes&&source.profile)links.append(badge('@Profile · '+source.profile))
        }
        if(sources.length>8)links.append(small('+'+(sources.length-8)+' possible sources'))
        entry.append(links)
      }
      if(!routes&&actual?.dependencies?.length) {
        const dependencies=actions(small('Needs'))
        for(const dependency of actual.dependencies.slice(0,8)) {
          const link=button(dependency,()=>{
            state.scope='all';scope.value='all'
            search.value=state.filter=dependency
            fill()
          },'svc-link','nodes')
          link.title='Filter dependencies by '+dependency
          dependencies.append(link)
        }
        if(actual.dependencies.length>8)dependencies.append(small('+'+(actual.dependencies.length-8)))
        entry.append(dependencies)
      }
      return entry
    }
    function fill() {
      const text=state.filter.toLowerCase().trim()
      const items=rows.filter(row=>(state.scope==='all'||row.category===state.scope)&&(!text||
        [row.label,row.detail,row.actual?.context,row.actual?.verb,...(row.actual?.dependencies||[]),...(row.actual?.aliases||[])]
          .some(value=>value?.toLowerCase().includes(text))))
      count.textContent=items.length.toLocaleString()+' entries'
      list.replaceChildren()
      list.scrollTop=0
      if(!items.length)list.append(box('svc-empty',small('No matching entries. Change the comparison or filter.')))
      let seen=0
      const next=button('More entries',more,'svc-link','down')
      function more() {
        next.remove()
        list.append(...items.slice(seen,seen+40).map(rowView))
        seen+=40
        if(seen<items.length)list.append(next)
      }
      more()
    }
    search.oninput=()=>{state.filter=search.value;fill()}
    fill()
    return box('svc-runtime-results',
      box('svc-runtime-filter',actions(search,scope,grow(),count),
        small('Source and runtime can differ by profile, module or generated code. Missing entries are hints.'+
          (snapshot.report.partial||ctx.index.partial?' Some names or entries were omitted.':''))),list)
  }

  const tabs={routes:['Endpoints','globe'],beans:['Beans','nodes'],properties:['Configuration','knobs'],requests:['Requests','file'],runtime:['Runtime','pulse'],database:['Database','database']}
  function searchable(tab,item) {
    return (tab==='requests'?[item.verb,item.name]:tab==='routes'?[item.verb,item.endpoint,item.owner,item.handler,...item.parameters.map(param=>param.type)]:tab==='beans'?[item.name,item.role,...item.types,item.profile,...item.aliases,...item.qualifiers,item.domain,...(item.queries||[]).map(method=>method.name)]:
      [item.key,item.profile]).concat(item.path).join(' ').toLowerCase()
  }
  function entryRow(ctx,item) {
    const tab=ctx.tab
    const line=tab==='requests'?actions(item.draft?icon('edit'):badge(item.verb,item.verb),span('clip',item.name)):
      tab==='routes'?actions(badge(item.verb,item.verb),span('clip svc-path',item.endpoint)):
      tab==='beans'?actions(icon(iconFor(item.role)),span('clip',item.name),item.primary&&badge('Primary','ok'),
        ctx.review?.issues.has(item)&&badge(ctx.review.issues.get(item).values().next().value,'warn')):
      actions(icon('knobs'),span('clip',item.key))
    const detail=tab==='requests'?(item.draft?'Local draft':fileName(item.path)+' · Line '+item.row):
      tab==='routes'?item.owner+'.'+item.handler+'()':tab==='beans'?item.role+' · '+item.type:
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
    const items=tab==='requests'?[...index.requests,ctx.draft]:tab==='beans'&&ctx.issuesOnly?index.beans.filter(bean=>ctx.review?.issues.has(bean)):index[tab],title=tabs[tab][0]
    if(!index.ready)return box('svc-center',icon('pulse'),el('strong','','Indexing Spring sources'),small('Browse a database while the source index loads.'))
    if(!items.length)return box('svc-center',icon(tabs[tab][1]),el('strong','','No '+title.toLowerCase()+' found'),
      small(tab==='routes'?'Open a Spring project with annotated Java or Kotlin controllers, or try the Relay Lab example.':
        tab==='beans'?'Look for annotated components, repositories and bean factories.':'Open application.properties or application.yml in this project.'),
      actions(button('Explore SQLite',()=>visit(ctx,'database',null),'soft','database')))
    if(!ctx.entry||!items.includes(ctx.entry))ctx.entry=items.find(item=>item.path===activePath())||items[0]
    const filter=field('Filter '+title.toLowerCase(),ctx.filters[tab]||'',tab==='routes'?'Method, path, handler…':tab==='requests'?'Method, name, file…':tab==='beans'?'Name, type, role…':'Key, profile, file…','search')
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
    const sidebar=box('svc-side',box('svc-list-head',actions(back,filter),tab==='beans'?auditActions(ctx):null,count),list)
    const detail=tab==='requests'?requestFileView(ctx,ctx.entry):tab==='routes'?routeView(ctx,ctx.entry):tab==='beans'?beanView(ctx,ctx.entry):ctx.configCompare?configurationComparison(ctx,ctx.entry):propertyView(ctx,ctx.entry)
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
  const freshPage=()=>({offset:0,filter:{column:'',value:'',exact:false},sort:{column:'',descending:false},data:null,sql:'',error:''})
  // The file editor receives a bounded list of names and type labels only.
  // Never retain handles, queries, row data or authentication across a close.
  const hintCache=new WeakMap()
  const schemaHints=()=>hintCache.get(S.space)||[]
  function retainSchemaHints(ctx) {
    const db=ctx.db
    if(!db.info||S.space!==ctx.space)return
    const names=[],fields=[],engine=isPostgres(db)?'PostgreSQL':'SQLite'
    const safe=value=>typeof value==='string'&&/^[\p{L}_][\p{L}\d_$ -]{0,126}$/u.test(value)
    for(const item of db.info.tables.slice(0,1024)) {
      if(!safe(item.name)||privateField(item.name))continue
      const kind=item.type==='view'?'view':'table'
      names.push(Object.freeze({label:item.name,kind,detail:engine+' · '+kind}))
      if(fields.length>=2048)continue
      for(const col of db.schemas.get(item.name)?.columns||[]) {
        if(fields.length>=2048)break
        if(col.sensitive||!safe(col.name)||privateField(col.name))continue
        const type=/^[a-z][\w ]{0,31}$/i.test(col.type||'')?col.type:'column'
        fields.push(Object.freeze({label:col.name,kind:'column',table:item.name,detail:item.name+' · '+type}))
      }
    }
    hintCache.set(ctx.space,Object.freeze(names.concat(fields)))
  }
  // SQL drafts are explicit, bounded and private to this live project.
  // No automatic saving, disk or shared index. Bindings are never retained.
  const draftStores=new WeakMap()
  const drafts=ctx=>draftStores.get(ctx.space)||[]
  function draftEditor(ctx) {
    const {db}=ctx,store=drafts(ctx),item=store.find(it=>it.id===db.draft)
    const title=field('SQL draft name',item?.name||'','','text')
    title.maxLength=50
    title.placeholder='e.g. Slow requests'
    const cancel=button('Cancel',()=>{db.pin=null;renderIfDatabase(ctx)},'soft')
    const error=small()
    error.setAttribute('role','alert')
    function save(update) {
      const name=title.value.trim()
      if(!/^[\p{L}\d][\p{L}\d ._/-]{0,49}$/u.test(name))return error.textContent='Use a name starting with a letter or number.'
      if(store.some(it=>it.name.toLowerCase()===name.toLowerCase()&&(!update||item!==it)))return error.textContent='Choose a different name.'
      if(!update&&store.length>=24)return error.textContent='This project has 24 drafts. Forget a draft to make room.'
      if(!db.query.trim())return error.textContent='Write a query first.'
      if(new TextEncoder().encode(db.query).length>65536)return error.textContent='A draft can be up to 64 KiB.'
      const value={id:update?item.id:uid(),name,sql:db.query}
      draftStores.set(ctx.space,[value,...store.filter(it=>it.id!==value.id)])
      db.pin=null;db.draft=value.id;ctx.filters.database=''
      renderIfDatabase(ctx)
    }
    function forget() {
      if(!item)return
      if(db.pin!=='forget'){db.pin='forget';renderIfDatabase(ctx);return}
      draftStores.set(ctx.space,store.filter(it=>it!==item))
      db.pin=null;db.draft=''
      renderIfDatabase(ctx)
    }
    if(db.pin==='forget'&&item)return box('svc-draft-editor',actions(
      small('Forget “'+item.name+'”? The SQL will stay in this editor.'),grow(),cancel,button('Forget draft',forget,'primary')))
    title.onkeydown=e=>{
      if(e.key==='Enter'){e.preventDefault();save(!!item)}
      if(e.key==='Escape'){e.stopPropagation();e.preventDefault();cancel.click()}
    }
    queueMicrotask(()=>{if(title.isConnected){title.focus();title.select()}})
    return box('svc-draft-editor',actions(title,item&&button('Forget',forget,'soft','x'),grow(),cancel,
      item&&button('Save a copy',()=>save(false),'soft'),
      button(item?'Update draft':'Keep draft',()=>save(!!item),'primary')),
      small('SQL text stays in this project until you reload or change projects. Keep credentials out of your queries.'),error)
  }
  function switchDraft(ctx,item) {
    const db=ctx.db
    if(db.pending||ctx.busy)return
    if(db.query&&db.query!==item.sql)db.previousDraft=db.query
    db.view='console';db.source=null;db.pin=null;db.draft=item.id
    db.query=item.sql
    clearConsole(db)
    renderIfDatabase(ctx)
  }
  function keepConsole(prev,next) {
    if(prev.info||prev.view!=='console'||prev.source||!prev.query.trim())return
    next.query=prev.query
    next.view='console'
    next.draft=prev.draft
    next.repository=prev.repository
  }
  function offlineCatalog(ctx) {
    const list=new Map()
    const schemas=new Map()
    for(const item of ctx.index.tables.slice(0,1024)) {
      list.set(item.name,{name:item.name,type:'Project table'})
      schemas.set(item.name,{columns:item.columns.filter(it=>!privateField(it.name))})
    }
    for(const field of schemaHints()) {
      if(field.kind==='column') {
        if(!schemas.has(field.table))schemas.set(field.table,{columns:[]})
        const {columns}=schemas.get(field.table)
        if(!columns.some(it=>sourceMatches(it.name,field.label)))columns.push({name:field.label,type:field.detail.slice(field.table.length+3)})
      } else list.set(field.label,{name:field.label,type:field.detail})
    }
    return {tables:[...list.values()],schemas}
  }
  function emptyDatabase() {
    return {info:null,error:'',selected:'',view:'rows',schemas:new Map(),history:[],source:null,trail:[],
      query:'',recent:'',results:null,plan:null,planSql:'',page:freshPage(),queryError:'',
      sample:false,work:false,pending:null,commits:0,confirm:'',before:null,feedback:'',originalQuery:''}
  }
  // Native authentication prompts own PostgreSQL connection details. Only
  // connection IDs, catalog names, grid options and user queries cross this boundary.
  const isPostgres=db=>db.info?.engine==='postgres'
  const pageOptions=db=>({table:db.selected,offset:db.page.offset,column:db.page.filter.column,
    value:db.page.filter.value,exact:db.page.filter.exact,sort:db.page.sort.column,descending:db.page.sort.descending})
  async function connectPostgres(ctx,refresh=false) {
    if(ctx.busy||ctx.db.work||!nativeServices||ctx.space.kind!=='native')return
    ctx.nativeOpened=true
    ctx.db.error=''
    await operation(ctx,refresh?'Refreshing the PostgreSQL schema…':'Waiting for the local PostgreSQL connection…',async()=>{
      const info=refresh?await sqlCall(ctx,'pgRefresh',{}):await nativeCall(ctx,'pgOpen')
      if(info.cancelled||!ctx.alive())return
      const db=emptyDatabase()
      db.info=info
      if(refresh) {
        db.history=ctx.db.history
        db.query=ctx.db.query
        db.draft=ctx.db.draft
        if(ctx.db.view==='console')db.view='console'
      }else keepConsole(ctx.db,db)
      // Deliberately wait for an explicit table choice before reading data.
      hintCache.delete(ctx.space)
      ctx.db=db
    },error=>{ctx.db.error=error})
    renderIfDatabase(ctx)
  }
  async function explainPostgres(ctx) {
    const db=ctx.db
    if(ctx.busy||!isPostgres(db)||!db.selected)return
    db.page.error=''
    await operation(ctx,'Preparing the PostgreSQL plan…',async()=>{
      const result=await sqlCall(ctx,'pgExplain',pageOptions(db))
      db.page.plan=result.plan
      db.page.planPartial=result.partial
    },error=>{db.page.error=error})
    renderIfDatabase(ctx)
  }
  // The text in SQLite's EXPLAIN QUERY PLAN is for human inspection and
  // varies across releases. Classify only familiar prefixes and show the raw
  // step as well. A pinned plan keeps aggregate numbers, never SQL or values.
  function planOperation(text,pg) {
    if(pg) {
      if(text==='Seq Scan')return 'scan'
      if(/^(?:Index (?:Only )?Scan|Bitmap (?:Index|Heap) Scan)$/.test(text))return 'lookup'
      if(/^(?:Incremental )?Sort$/.test(text))return 'sort'
      if(text==='Nested Loop'||/ Join$/.test(text))return 'join'
      if(text==='Aggregate'||text==='Group')return 'group'
      if(text==='Materialize'||text==='Memoize')return 'buffer'
      if(text==='Limit')return 'limit'
    }else {
      if(/^SEARCH\b/.test(text))return 'lookup'
      if(/^SCAN\b/.test(text))return /\bUSING (?:COVERING )?INDEX\b/.test(text)?'index':'scan'
      if(/^USE TEMP B-TREE\b/.test(text))return 'sort'
      if(/^MATERIALIZE\b/.test(text))return 'buffer'
    }
    return 'other'
  }
  function planSteps(plan,pg) {
    if(pg)return plan.map(item=>({...item,kind:planOperation(item.type,true)}))
    const depths=new Map(),labels={scan:'Scan',index:'Index scan',lookup:'Lookup',sort:'Temp tree',buffer:'Materialize'}
    return plan.rows.map(row=>{
      const [id,parent]=row,detail=cellText(row[3])
      const depth=parent?(depths.get(parent)??-1)+1:0
      depths.set(id,depth)
      const kind=planOperation(detail,false)
      return {type:labels[kind]||'Step '+id,kind,id,depth,detail}
    })
  }
  function planSummary(steps,pg) {
    const count=kind=>steps.filter(it=>it.kind===kind).length
    const numbers=[['Steps',steps.length],['Scans',count('scan')],['Lookups',count('lookup')]]
    if(pg)numbers.push(['Sorts',count('sort')],['Joins',count('join')],['Est. rows',steps[0]?.rows],['Total cost',steps[0]?.cost])
    else numbers.push(['Index scans',count('index')],['Temp trees',count('sort')])
    return numbers.filter(row=>Number.isFinite(row[1]))
  }
  function planComparison(previous,current) {
    const table=el('table','svc-plan-delta',el('thead','',el('tr','',['Metric','Pinned','Current','Change'].map(name=>el('th','',name)))))
    table.setAttribute('aria-label','Compare query plans')
    const scores=new Map(previous),body=el('tbody')
    for(const [label,value] of current) {
      const before=scores.get(label)
      if(!Number.isFinite(before))continue
      const decimals=label==='Total cost'?2:0
      const show=n=>n.toLocaleString(undefined,{minimumFractionDigits:decimals,maximumFractionDigits:decimals})
      const delta=value-before
      const change=delta?(delta>0?'+':'−')+show(Math.abs(delta)):'—'
      body.append(el('tr',delta?'changed':'',el('th','',label),el('td','',show(before)),el('td','',show(value)),el('td','',change)))
    }
    table.append(body)
    return table
  }
  function queryPlan(ctx,page,pg) {
    const steps=planSteps(page.plan,pg)
    const partial=pg?page.planPartial:page.plan.truncated||page.plan.clipped
    const totals=planSummary(steps,pg)
    const details=box('svc-plan')
    const toggle=button(ctx.db.baseline?'Unpin plan':'Pin plan',()=>{
      ctx.db.baseline=ctx.db.baseline?null:totals
      renderIfDatabase(ctx)
    },'soft')
    toggle.disabled=!!partial&&!ctx.db.baseline
    toggle.title=ctx.db.baseline?'Forget the comparison numbers':'Keep these numbers to compare the next plan on this connection'
    if(partial)details.append(note('Partial plan. Compare complete plans only.','warn'))
    else if(ctx.db.baseline)details.append(planComparison(ctx.db.baseline,totals))
    else details.append(actions(...totals.filter(([name,value])=>value&&name!=='Total cost'&&name!=='Est. rows').map(([name,value])=>badge(name+' '+value))))
    for(const step of steps) {
      const line=el('details','svc-plan-step')
      const title=el('summary','',badge(step.type,step.kind==='sort'?'warn':'info'))
      if(pg) {
        if(step.table)title.append(code(step.table))
        if(step.parallel)title.append(badge('Parallel','info'))
        title.append(small(Number(step.rows).toLocaleString()+(Number(step.rows)===1?' estimated row · cost ':' estimated rows · cost ')+Number(step.cost).toFixed(2)))
      }else title.append(code(step.detail))
      line.append(title,small(cr('services.planHint',step.kind)))
      if(pg&&Number.isFinite(step.startup))line.append(small('Startup cost '+step.startup.toFixed(2)+' · estimated width '+Number(step.width).toLocaleString()+' bytes per row'))
      line.style.marginInlineStart=Math.min(6,step.depth)*11+'px'
      details.append(line)
    }
    return box('svc-plan-box',actions(badge(pg?'PostgreSQL plan':'Query plan','info'),page.planSql&&span('clip',page.planSql),grow(),toggle,
      ib('Close query plan','x',()=>{page.plan=null;renderIfDatabase(ctx)})),details,
      small(pg?'Estimates only. Costs include child work and use planner units.':'SQLite · '+Number(page.plan.ms).toFixed(2)+' ms to read the plan. Select a step for details.'))
  }
  function renderIfDatabase(ctx) {
    if(ctx.alive()&&ctx.tab==='database')render(ctx)
  }
  async function schemaFor(ctx,db,table) {
    if(db.schemas.has(table))return db.schemas.get(table)
    const schema=await sqlCall(ctx,isPostgres(db)?'pgInspect':'inspect',{table})
    db.schemas.set(table,schema)
    return schema
  }
  async function fetchPage(ctx,db) {
    const {page,selected}=db
    page.error=''
    const schema=await schemaFor(ctx,db,selected)
    if(!page.filter.column)page.filter.column=schema.columns.find(item=>!item.sensitive&&item.canFilter!==false)?.name||''
    page.plan=null
    if(isPostgres(db)) {
      page.data=await sqlCall(ctx,'pgPage',pageOptions(db))
      return
    }
    page.sql=cr('services.page',selected,page.filter,page.sort,page.offset)
    page.data=await sqlCall(ctx,'sql',{sql:page.sql})
  }
  async function openDatabase(ctx,file,sample=false) {
    if(ctx.busy||ctx.db.work)return
    await operation(ctx,sample?'Loading the sample database…':'Opening a private SQLite snapshot…',async()=>{
      const info=await connect(ctx,file,sample)
      if(!ctx.alive()||info?.cancelled)return
      hintCache.delete(ctx.space)
      const previous=ctx.db,db=ctx.db=emptyDatabase()
      db.info=info
      db.sample=sample
      db.selected=info.tables[0]?.name||''
      db.query=sample?illustratedQuery:db.selected?cr('services.inspectQuery',db.selected):'SELECT sqlite_version();'
      keepConsole(previous,db)
      if(db.selected&&db.view!=='console')await fetchPage(ctx,db)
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
    if(ctx.busy||ctx.db.work)return
    ctx.sqlSession?.dispose()
    ctx.sqlSession=null
    if(ctx.nativeOpened)nativeCall(ctx,'close').catch(fault)
    hintCache.delete(ctx.space)
    ctx.db=emptyDatabase()
    renderIfDatabase(ctx)
  }
  // Group by constraint identity, never just the table names. Two foreign
  // keys between the same tables can describe different relationships.
  async function loadRelationships(ctx,db) {
    if(db.relations)return
    const catalog=await sqlCall(ctx,isPostgres(db)?'pgRelations':'relations',{})
    const canonical=name=>isPostgres(db)?name:name?.replace(/[A-Z]/g,char=>char.toLowerCase())
    const names=new Map(db.info.tables.map(item=>[canonical(item.name),item.name]))
    const groups=new Map()
    let partial=!!catalog.partial
    for(const link of catalog.links) {
      const from=names.get(canonical(link.from)),table=names.get(canonical(link.table))
      if(!from||!table){partial=true;continue}
      const id=JSON.stringify([from,link.id])
      let group=groups.get(id)
      if(!group) {
        group={from,table,columns:[],update:link.update,delete:link.delete}
        groups.set(id,group)
      }
      if(!link.column||!link.target&&!link.implicit||group.table!==table) {
        partial=group.invalid=true
      }
      group.columns.push({child:link.column,parent:link.target||'',order:link.order??group.columns.length})
    }
    const safe=[...groups.values()].filter(group=>!group.invalid)
    for(const group of safe)group.columns.sort((a,b)=>a.order-b.order)
    db.relations={groups:safe,partial}
  }
  function diagramKey(schema,name,pg) {
    if(!name)return
    const lower=s=>s.replace(/[A-Z]/g,ch=>ch.toLowerCase())
    return schema.columns.find(item=>item.name===name||!pg&&lower(item.name)===lower(name))
  }
  async function composeJoin(ctx,group) {
    const {db}=ctx
    if(ctx.busy||!db.info||db.pending)return
    db.error=''
    await operation(ctx,'Resolving foreign key columns…',async()=>{
      const child=await schemaFor(ctx,db,group.from),parent=await schemaFor(ctx,db,group.table)
      const pk=parent.columns.filter(col=>col.primary).sort((a,b)=>Number(a.primary)-Number(b.primary))
      const pg=isPostgres(db)
      const keys=group.columns.map((item,i)=>{
        const a=diagramKey(child,item.child,pg)
        const b=diagramKey(parent,item.parent,pg)||(!item.parent&&pk.length===group.columns.length?pk[i]:null)
        if(!a||!b||a.sensitive||b.sensitive||a.canSort===false||b.canSort===false)
          throw Error('Use a complete foreign key with visible, comparable columns. Check Structure or refresh the schema.')
        return {child:a.name,parent:b.name}
      })
      const fields=[]
      // Include both join keys and a small preview of leading visible fields.
      // Prefix aliases so duplicate names remain distinguishable in the grid.
      for(const [i,schema] of [child,parent].entries()) {
        const visible=schema.columns.filter(item=>!item.sensitive)
        const selected=new Set(keys.map(key=>i?key.parent:key.child))
        for(const item of visible.slice(0,5))selected.add(item.name)
        for(const column of selected) {
          let label=(i?'p_':'c_')+column
          if(new TextEncoder().encode(label).length>63)label=(i?'parent_':'child_')+(fields.length+1)
          if(fields.some(field=>field.label===label))label='field_'+fields.length
          fields.push({column,label,parent:!!i})
        }
      }
      const sql=cr('services.joinQuery',group.from,group.table,fields,keys)
      if(!sql||new TextEncoder().encode(sql).length>(pg?16:64)*1024)
        throw Error('This relationship needs a shorter query. Write the join in SQL console.')
      if(db.query&&db.query!==sql)db.previousDraft=db.query
      db.query=sql
      clearConsole(db)
      db.source=null
      db.view='console'
    },error=>{db.error=error})
    renderIfDatabase(ctx)
  }
  function diagramView(ctx) {
    const {db}=ctx,{selected,relations}=db
    const schema=db.schemas.get(selected)
    if(!relations||!schema)return box('svc-detail',note(db.page.error||'Schema unavailable.','warn'),
      actions(button('Retry diagram',()=>openTable(ctx,selected,'diagram'),'soft')))
    const left=[],right=[]
    const node=(group,source)=>{
      const name=source?group.table:group.from
      const child=group.columns.map(col=>col.child).join(', '),parent=group.columns.map(col=>col.parent||'Primary key').join(', ')
      const many=group.columns.length>1
      return {title:name,icon:'database',subtitle:source?parent:child,
        hint:many?'Composite key · '+group.columns.length:source?'Referenced key':'Foreign key',
        detail:()=>{
          const join=button('Compose JOIN',()=>composeJoin(ctx,group),'soft','code')
          join.disabled=!!db.pending||group.columns.length>8||group.columns.some(item=>!item.child||privateField(item.child)||privateField(item.parent))
          join.title=join.disabled?'Requires a complete, visible key of up to eight columns and no staged change.':
            'Build an editable LEFT JOIN in SQL console. No query will run.'
          const table=group.from===group.table?'Self reference':'Foreign key'
          return box('svc-graph-card',
            actions(badge(table,'info'),badge('Delete · '+group.delete),badge('Update · '+group.update)),
            group.columns.map(item=>actions(code(group.from+'.'+item.child),icon('forward'),code(group.table+'.'+(item.parent||'Primary key')))),
            actions(join,grow(),sourceTables(ctx,name).slice(0,1).map(item=>
              button('Migration',()=>showMigration(ctx,item),'soft','file')),
              name!==selected&&button('Focus '+name,()=>openTable(ctx,name,'diagram'),'soft','nodes')))
        }}
    }
    for(const group of relations.groups) {
      if(group.from===selected)left.push(node(group,true))
      else if(group.table===selected)right.push(node(group,false))
    }
    const primary=schema.columns.filter(col=>col.primary).map(col=>col.name)
    return box('svc-detail',heading(selected,badge(isPostgres(db)?'Live schema':'SQLite snapshot','info')),
      relationshipGraph({center:{title:selected,icon:'database',subtitle:schema.columns.length+' columns',
        hint:primary.length?'PK · '+primary.join(', '):'No primary key'},
        left,right,before:'References',after:'Referenced by',empty:'No visible foreign keys connect this table in the current schema.'}),
      relations.partial&&note('Only complete, visible relationships within the catalog limits are shown.','warn'),
      small('Arrows point from the referenced table to the table holding its key. Compose JOIN prepares an editable query without running it.'))
  }

  async function openTable(ctx,selected,view='rows') {
    const db=ctx.db
    if(ctx.busy||!db.info||db.pending?.migration)return
    if(!db.info.tables.some(item=>item.name===selected)) {
      db.error='Table not found. Refresh the catalog or choose another database.'
      renderIfDatabase(ctx)
      return
    }
    db.error=''
    db.view=view;db.source=null
    if(selected!==db.selected){db.page=freshPage();db.selected=selected;db.trail=[]}
    if(view==='rows'||view==='schema'||view==='diagram') {
      await operation(ctx,'Reading '+selected+'…',async()=>{
        await schemaFor(ctx,db,selected)
        if(view==='diagram')await loadRelationships(ctx,db)
        if(view==='rows')await fetchPage(ctx,db)
      },error=>{db.page.error=error;db.page.data=null})
    }
    renderIfDatabase(ctx)
  }
  function tableView(ctx,view) {
    const db=ctx.db
    if(!db.info||ctx.busy||db.pending?.migration)return
    if(view==='console'&&isPostgres(db)&&!db.query&&!db.history.length) {
      const target=db.selected||db.info.tables[0]?.name
      if(target)db.query=cr('services.inspectQuery',target)
    }
    db.source=null
    if(view==='diagram'&&!db.relations)return openTable(ctx,db.selected,view)
    if(view!=='console'&&!db.schemas.has(db.selected))return openTable(ctx,db.selected,view)
    if(view==='rows'&&!db.page.data)return openTable(ctx,db.selected)
    db.view=view
    renderIfDatabase(ctx)
  }
  function clearQueryResults(db) {
    db.page=freshPage()
    db.trail=[]
    clearConsole(db)
  }
  function clearConsole(db) {
    db.bindings=null
    db.resultRevision=db.planRevision=''
    db.results=db.plan=db.before=null
    db.queryError=db.recent=db.planSql=''
  }
  function beginCopy(ctx) {
    const db=ctx.db
    if(ctx.busy||!db.info||db.work)return
    db.work=true
    db.feedback=''
    db.error=''
    db.view='console'
    db.source=null
    db.originalQuery=db.query
    db.originalTables=db.info.tables
    if(db.sample&&db.query===illustratedQuery)db.query='UPDATE requests SET status = 200 WHERE status = 503;'
    clearQueryResults(db)
    renderIfDatabase(ctx)
  }
  // Compare the same SELECT against the last commit and the staged transaction.
  // Only replace the two grids as one unit, even if just one of the reads fails.
  async function compareCopy(ctx,db,sql,args={}) {
    const before=await sqlCall(ctx,'sql',{sql,before:true,...args})
    const after=await sqlCall(ctx,'sql',{sql,...args})
    if(!ctx.alive())return
    db.before=before
    db.results=after
    db.recent=sql
  }
  async function stageWrite(ctx,sql,grid=null) {
    const db=ctx.db
    if(ctx.busy||!db.work||db.pending||db.confirm)return
    db.queryError=db.feedback=db.error=''
    const draft=db.query
    await operation(ctx,'Checking a private transaction…',async()=>{
      const change=await sqlCall(ctx,'stage',{sql})
      if(!ctx.alive())return
      const locked=!!grid&&(grid.table!==change.table||grid.action.toUpperCase()!==change.kind||change.changes!==1)
      db.pending={...change,statement:sql,draft,grid,locked}
      db.view='console'
      if(locked)throw Error('The statement did not identify one row. Roll back and inspect its key.')
      clearQueryResults(db)
      db.query=''
      const schema=await schemaFor(ctx,db,change.table)
      const key=['_rowid_','rowid','oid'].find(name=>!schema.columns.some(col=>sourceMatches(col.name,name)))
      const ids=key?change.rowids.filter(id=>/^-?\d+$/.test(id)):[]
      const exact=grid?.keys.length&&grid.action!=='insert'
      db.pending.sample=!exact&&!ids.length
      db.pending.sql=exact?cr('services.reviewRow',change.table,grid.keys):cr('services.review',change.table,key||'',ids)
      db.query=db.pending.sql
      await compareCopy(ctx,db,db.query)
    },error=>{db.queryError=db.pending?'The change is staged. Preview unavailable. '+error:error})
    renderIfDatabase(ctx)
  }
  async function settleCopy(ctx,action) {
    const db=ctx.db
    if(ctx.busy||!db.work||!db.pending)return
    db.error=''
    const {token,draft,grid,locked,migration,tables,diff}=db.pending
    if(locked&&action!=='rollback')return
    await operation(ctx,action==='rollback'?'Rolling back…':'Committing to the private copy…',async()=>{
      await sqlCall(ctx,action,{token})
      if(action==='commit') {
        db.commits++
        db.feedback='Committed in memory. Export to keep the copy.'
        if(migration) {
          replaceCatalog(ctx,tables,diff)
          db.feedback='Schema committed to the private copy. Export to keep your changes.'
        }
      } else {
        db.query=draft
        db.feedback='Rolled back the staged change.'
      }
      db.pending=null
      db.view='console'
      db.source=null
      clearQueryResults(db)
      if(grid) {
        db.query=draft
        db.view='rows'
        db.selected=grid.table
        db.page={...freshPage(),offset:grid.offset,sort:grid.sort,filter:grid.filter}
        try {await fetchPage(ctx,db)}
        catch(error){db.page.error=errorText(error)}
      }
    },error=>{db.error=error})
    renderIfDatabase(ctx)
  }
  async function discardCopy(ctx) {
    const db=ctx.db
    if(ctx.busy||!db.work||db.pending)return
    await operation(ctx,'Returning to the original snapshot…',async()=>{
      await sqlCall(ctx,'discard')
      clearQueryResults(db)
      db.confirm=db.feedback=db.error=''
      db.work=false
      db.commits=0
      if(db.originalTables)replaceCatalog(ctx,db.originalTables)
      db.originalTables=null
      db.query=db.originalQuery
      db.originalQuery=''
      db.source=null
      db.view='console'
    },error=>{db.error=error})
    renderIfDatabase(ctx)
  }
  async function exportCopy(ctx) {
    const db=ctx.db
    if(ctx.busy||!db.work||db.pending||db.confirm!=='export')return
    db.feedback=db.error=''
    db.confirm=''
    await operation(ctx,'Exporting a new database…',async()=>{
      const result=await sqlCall(ctx,'exportCopy')
      if(!ctx.alive()||result.cancelled)return
      if(nativeServices)db.feedback='Saved '+result.name+' · '+humanSize(result.size)
      else {
        const name='Impulse-'+uid().slice(0,12)+'.sqlite3'
        if(host) {
          let raw=''
          for(let i=0;i<result.bytes.length;i+=16384)raw+=String.fromCharCode(...result.bytes.subarray(i,i+16384))
          const response=await host.request('export',{name,base64:btoa(raw),newOnly:true})
          if(!response||response.cancelled)return
          db.feedback='Exported a new SQLite file.'
        } else {
          await saveFile(name,result.bytes,'application/vnd.sqlite3')
          db.feedback='Requested a download of '+name+'.'
        }
      }
    },error=>{db.error=error})
    renderIfDatabase(ctx)
  }
  function copyControls(ctx) {
    const db=ctx.db
    const prompt=key=>{if(!ctx.busy){db.confirm=key;renderIfDatabase(ctx)}}
    if(!db.work)return [badge('Read only','ok'),button('New working copy',()=>beginCopy(ctx),'soft','copy'),
      ib('Disconnect snapshot','x',()=>detach(ctx))]
    const state=badge(db.pending?'Change staged':'Private copy · '+db.commits+' commit'+(db.commits===1?'':'s'),'warn')
    if(db.pending||db.confirm)return state
    const save=button('Export copy',()=>prompt('export'),'soft')
    save.disabled=!db.commits
    return [state,button('Discard copy',()=>db.commits?prompt('discard'):discardCopy(ctx),'soft'),save]
  }
  function transactionBar(ctx) {
    const db=ctx.db
    const detail=box('svc-transaction')
    if(db.pending) {
      const pending=db.pending
      if(pending.migration) {
        detail.append(actions(badge('Schema staged','warn'),small('Private transaction · Foreign keys checked'),
          grow(),button('Roll back',()=>settleCopy(ctx,'rollback'),'soft'),
          button('Commit to copy',()=>settleCopy(ctx,'commit'),'primary')))
        return detail
      }
      const review=el('details','svc-statement',
        el('summary','',pending.kind+' · '+pending.table+' · '+pending.changes+' row'+(pending.changes===1?'':'s')),
        el('pre','svc-preview',pending.statement))
      const sample=pending.sample?'No row IDs available. Comparing table samples.':
        pending.changes>pending.rowids.length?'Preview covers the first '+pending.rowids.length+' recorded row IDs.':''
      detail.append(actions(review,grow(),small('Foreign keys checked'),
        button('Roll back',()=>settleCopy(ctx,'rollback'),'soft'),
        pending.locked?badge('Roll back required','bad'):button('Commit to copy',()=>settleCopy(ctx,'commit'),'primary')))
      if(sample)detail.append(small(sample))
    } else if(db.confirm) {
      const saving=db.confirm==='export'
      const message=saving?'This exports the full database with all original sensitive values. Save it in a private folder.':
        'Discard all changes in this working copy and return to the original snapshot?'
      detail.append(actions(small(message),grow(),button('Cancel',()=>{db.confirm='';renderIfDatabase(ctx)},'soft'),
        button(saving?'Export new file':'Discard changes',()=>saving?exportCopy(ctx):discardCopy(ctx),'primary')))
    } else {
      const hint=db.feedback||'Stage one INSERT, UPDATE or DELETE. Review it before committing to memory. The original stays read only.'
      detail.append(small(hint))
    }
    return detail
  }
  // The UI recognizes slots only. Native SQLite, WASM SQLite and the
  // PostgreSQL parser separately verify every placeholder and value.
  const sqlTokens=/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'?|"(?:""|[^"])*"?|\x60(?:\x60\x60|[^\x60])*\x60?|\[[^\]]*\]?|:[A-Za-z_][\w$]*|\b\d+(?:\.\d+)?\b|[A-Za-z_][\w$]*/g
  function querySlots(input) {
    const names=new Set()
    for(const hit of input.matchAll(sqlTokens)) {
      if(hit[0][0]!==':')continue
      const name=hit[0].slice(1)
      if(!/^[a-z_][a-z0-9_]{0,47}$/i.test(name)||privateField(name))
        return {error:'Use short :names without spaces. Keep sensitive parameters out of SQL.'}
      names.add(name)
      if(names.size>32)return {error:'A query accepts up to 32 distinct parameters.'}
    }
    return {names:[...names]}
  }
  function parameterError(slot) {
    const {kind,value,name}=slot
    if(new TextEncoder().encode(value).length>1024||value.includes('\0')||inlineSensitive.test(value))
      return ':'+name+' needs a non-sensitive value up to 1,024 bytes.'
    if(kind==='integer'&&(!/^[+-]?\d+$/.test(value)||BigInt(value)<-9223372036854775808n||BigInt(value)>9223372036854775807n))
      return ':'+name+' needs a signed 64-bit integer.'
    if(kind==='decimal'&&(!/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)||!Number.isFinite(Number(value))))
      return ':'+name+' needs a finite decimal number.'
    return ''
  }
  function bindingEditor(ctx) {
    const {db}=ctx,panel=db.bindings
    const list=box('svc-binding-list')
    const error=small()
    const submit=()=>runQuery(ctx,panel.input,panel.explain)
    const run=button(panel.explain?'Explain with values':'Run with values',submit,'primary','play')
    const clear=button('Clear values',()=>{db.bindings=null;db.queryError='';renderIfDatabase(ctx)},'soft','x')
    const validate=()=>{
      const problem=panel.values.map(parameterError).find(Boolean)
      run.disabled=!!problem
      error.textContent=problem||''
    }
    const changed=()=>{panel.revision=uid();validate()}
    const kinds=[['text','Text'],['integer','Integer'],['decimal','Decimal']]
    for(const item of panel.values) {
      const key=':'+item.name
      const type=dropdown('Type for '+key,kinds,item.kind,value=>{item.kind=value;changed()})
      const value=field('Value for '+key,item.value,'Empty text')
      value.maxLength=1024
      value.autocomplete='off'
      value.spellcheck=false
      value.oninput=()=>{item.value=value.value;changed()}
      value.onkeydown=event=>{
        if(event.key==='Enter'){
          event.preventDefault();event.stopPropagation()
          if(!run.disabled)run.click()
        }
        if(event.key==='Escape'){
          event.preventDefault();event.stopPropagation();clear.click()
        }
      }
      list.append(box('svc-sql-slot',code(key),type,value))
    }
    validate()
    if(panel.focus) {
      panel.focus=false
      queueMicrotask(()=>{if(list.isConnected)list.querySelector('input')?.focus()})
    }
    return box('svc-bindings',actions(badge('Parameters','info'),small('Values stay out of drafts and query history.'),grow(),clear,run),list,error)
  }
  async function runQuery(ctx,sql,explain=false) {
    if(ctx.busy||!ctx.db.info)return
    const db=ctx.db
    db.queryError=''
    if(db.pending)explain=false
    const input=sql.trim()
    if(!input){db.queryError='Enter or select a query first.';renderIfDatabase(ctx);return}
    const {names,error}=querySlots(input)
    if(error){db.queryError=error;renderIfDatabase(ctx);return}
    if(!names.length)db.bindings=null
    else if(db.bindings?.input!==input) {
      db.pin=null
      const kinds=db.repository?.sql===input?db.repository.parameters:null
      db.bindings={input,values:names.map(name=>({name,kind:kinds?.get(name)||'text',value:''})),explain,revision:uid(),focus:true}
      renderIfDatabase(ctx)
      return
    }
    if(db.bindings) {
      db.bindings.explain=explain
      const problem=db.bindings.values.map(parameterError).find(Boolean)
      if(problem){db.queryError=problem;renderIfDatabase(ctx);return}
    }
    const args=db.bindings?{bindings:db.bindings.values.map(item=>({...item}))}:{}
    const revision=db.bindings?.revision||''
    await operation(ctx,explain?'Preparing query plan…':'Running read-only query…',async()=>{
      const pg=isPostgres(db)
      const submitted=cr('services.query',input,explain&&!pg)
      if(db.pending)await compareCopy(ctx,db,submitted,args)
      else {
        const action=pg?(explain?'pgSQLPlan':'pgSQL'):'sql'
        const result=await sqlCall(ctx,action,{sql:submitted,...args})
        if(!ctx.alive())return
        if(explain) {
          db.plan=pg?result.plan:result
          db.planPartial=result.partial
          db.planSql=input
          db.planRevision=revision
          if(db.recent!==input||(db.resultRevision||'')!==revision)db.results=null
        } else {
          db.results=result
          db.recent=input
          db.resultRevision=revision
          if(db.planSql!==input||(db.planRevision||'')!==revision)db.plan=null
        }
      }
      db.history=[input,...db.history.filter(item=>item!==input)].slice(0,30)
    },error=>{db.queryError=error})
    renderIfDatabase(ctx)
  }
  const columnLabel=(name,type)=>name+(type?' · '+type:'')
  const sourceMatches=(a,b)=>String(a).toLowerCase()===String(b).toLowerCase()
  const sourceTables=(ctx,name)=>ctx.index.tables.filter(item=>sourceMatches(item.name,name))
  const entitiesFor=(ctx,name)=>ctx.index.entities.filter(item=>sourceMatches(item.table,name))
  const entityEntry=entity=>({entity,path:entity.path,name:entity.table,columns:[]})
  const mappingKey=text=>String(text||'').toLowerCase()
  function entityButton(ctx,item,label='@Entity · '+item.name) {
    return button(label,()=>{
      ctx.db.sourceGraph=false
      ctx.db.source=entityEntry(item)
      if(ctx.tab==='database')renderIfDatabase(ctx)
      else visit(ctx,'database',null)
    },'svc-link','box')
  }
  function entityLinks(ctx,table) {
    return entitiesFor(ctx,table).slice(0,32).map(item=>entityButton(ctx,item))
  }
  function entityKind(type) {
    if(/^(Byte|Short|Int|Integer|Long|BigInteger|BigDecimal|Float|Double)$/i.test(type))return 'number'
    return /^(Char|Character|String)$/i.test(type)?'text':''
  }
  function sqlKind(type) {
    if(/^(INT|INTEGER|SMALLINT|BIGINT|TINYINT|MEDIUMINT|INT[248]|BIGSERIAL|SERIAL|NUMBER|DOUBLE|NUMERIC|REAL|FLOAT|DECIMAL)\b/i.test(type))return 'number'
    return /^(VARCHAR|N?CHAR|NVARCHAR|CHARACTER|TEXT|CLOB)\b/i.test(type)?'text':''
  }
  function schemaColumns(schema) {
    const unique=new Set((schema?.indexes||[]).filter(item=>item.unique&&!item.partial&&item.fields?.length===1&&!item.fields[0].expression)
      .map(item=>mappingKey(item.fields[0].name)))
    const columns=schema?.columns||[],primary=columns.filter(col=>col.primary)
    return columns.map(item=>{
      const key=mappingKey(item.name)
      const join=schema.foreignKeys?.find(fk=>fk.single!==false&&mappingKey(fk.column)===key)
      return {key,kind:sqlKind(item.type),primary:!!item.primary,required:!!item.required,
        unique:!!item.unique||unique.has(key)||!!item.primary&&primary.length===1,
        target:mappingKey(item.target||join?.table),reference:mappingKey(item.reference||join?.target)}
    })
  }
  function compareFields(ctx,entity,schema) {
    const fields=entity.fields.map(item=>{
      const hits=item.relation?ctx.index.entities.filter(other=>other.name===item.relation):[]
      const preferred=hits.filter(other=>other.module===item.module)
      const relation=preferred.length===1?preferred[0]:hits.length===1?hits[0]:null
      return {item,relation,shape:{key:mappingKey(item.column),kind:entityKind(item.type),primary:item.primary,
        required:item.required,unique:item.unique,target:mappingKey(relation?.table),reference:mappingKey(item.reference)}}
    })
    const columns=schema?.columns||[],mapped=schemaColumns(schema)
    const reports=schema&&cr('services.compareMapping',fields.map(field=>field.shape),mapped)
    const found=new Set()
    for(const [i,field] of fields.entries()) {
      const key=field.shape.key
      const matches=columns.filter(item=>mappingKey(item.name)===key)
      field.column=matches.length===1?matches[0]:null
      field.issues=reports?reports[i].issues:[]
      if(fields.some(other=>other!==field&&other.shape.key===key))field.issues.push('Shared column')
      found.add(key)
    }
    return {fields,extra:columns.filter(item=>!found.has(mappingKey(item.name)))}
  }
  function mappingView(ctx,entry) {
    const {db,index}=ctx,entity=entry.entity,name=entity.table
    const tables=(db.info?.tables||[]).filter(item=>sourceMatches(item.name,name))
    const snapshot=tables.length===1?tables[0]:tables.find(item=>item.name===name)
    const live=db.schemas.get(snapshot?.name),pg=isPostgres(db)
    const migrations=sourceTables(ctx,name).filter(table=>table.columns.length).slice(0,32)
    const choices=[...(live?[[live,pg?'Live schema':'SQLite snapshot']]:[]),...migrations.map(m=>[m,fileName(m.path)])]
    const schema=choices.find(([item])=>item===entry.compare)?.[0]||choices[0]?.[0]
    const {fields,extra}=compareFields(ctx,entity,schema)
    const reviewed=fields.filter(field=>field.issues.length)
    const repos=index.beans.filter(bean=>bean.domain===entity.name)
    const show=()=>{
      const issuesOnly=entry.issuesOnly&&reviewed.length>0
      return (issuesOnly?reviewed:fields).map(({item,column,issues,relation})=>{
        const target=column&&columnLabel(column.name,column.type)
        return box('svc-mapping'+(issues.length?' flagged':''),
          box('svc-map-field',
            sourceButton(ctx,item,columnLabel(item.name,item.type),'svc-link','type'),
            icon('forward'),column?.path?sourceButton(ctx,column,target,'svc-link','file'):code(target||item.column)),
          actions(issues.map(issue=>badge(issue,'warn')),
            item.primary&&badge('ID','ok'),item.generated&&badge('Generated','info'),
            item.required&&!item.primary&&badge('Required'),item.unique&&badge('Unique'),
            relation&&entityButton(ctx,relation,'To '+relation.name),grow(),small(item.inferred?'By convention':'Explicit name')))
      })
    }
    const compare=async()=>{
      await operation(ctx,'Reading schema',async()=>{
        db.error=''
        entry.compare=await schemaFor(ctx,db,snapshot.name)
        retainSchemaHints(ctx)
      },error=>{db.error=error})
      renderIfDatabase(ctx)
    }
    const selector=choices.length>1?dropdown('Compare mapping with',choices.map(([,label],i)=>[String(i),label]),
      String(choices.findIndex(([item])=>item===schema)),value=>{entry.compare=choices[Number(value)][0];renderIfDatabase(ctx)}):
      choices.length?badge(choices[0][1],'info'):null
    return box('svc-detail',
      actions(badge('@Entity · '+entity.name,'info'),small(fileName(entity.path)),grow(),
        button('Entity graph',()=>showMigration(ctx,entry,true),'soft','nodes'),sourceButton(ctx,entity)),
      heading(entity.name+' → '+(entity.schema?entity.schema+'.':'')+name,
        snapshot&&(live?button('Inspect table',()=>openTable(ctx,snapshot.name,'schema'),'soft','database'):
          button(pg?'Compare live schema':'Compare snapshot',compare,'soft','database'))),
      actions(badge(entity.access==='property'?'Property access':'Field access'),entity.inferred&&badge('Inferred table'),
        selector,schema?.path&&button('Open migration',()=>showMigration(ctx,schema),'soft','file'),
        schema&&badge(reviewed.length?reviewed.length+' to review':'No differences found',reviewed.length?'warn':'ok')),
      db.info&&!snapshot&&note(tables.length?'Multiple matching names. Open the exact table from the sidebar.':
        'No matching table in this database. Check the schema and naming strategy.','warn'),
      fields.length?group('Persistent fields · '+fields.length,
        reviewed.length>0&&fields.length>reviewed.length&&button(entry.issuesOnly?'All fields':'Show issues only',()=>{
          entry.issuesOnly=!entry.issuesOnly;renderIfDatabase(ctx)
        },'soft'),show()):note('No direct persistent fields detected. Check inherited, embedded and custom mappings.'),
      extra.length>0&&group('Only in this table · '+extra.length,actions(...extra.slice(0,64).map(column=>code(column.name)))),
      repos.length>0&&group('Spring Data repositories',repos.slice(0,32).map(bean=>beanLink(ctx,bean,bean.type))),
      entity.skipped>0&&note(entity.skipped+' complex or unsupported members omitted.','warn'),
      note('Static review compares names, common type families, keys and declared constraints. Converters, runtime naming, inherited fields and later migrations can change the result.'))
  }
  // Preserve quoted text, including semicolons and escapes. Remove comments
  // only between tokens, so an unsupported operation never becomes another.
  function migrationScript(text) {
    if(!text||!text.trim())return {error:'Select one or more schema statements.'}
    if(text.length>65536||new TextEncoder().encode(text).length>65536||text.includes('\0'))
      return {error:'Select up to 64 KiB of SQL, without null bytes.'}
    const script=[]
    let draft='',line=1,start=0
    const push=()=>{
      const sql=draft.trim()
      draft=''
      if(!sql)return
      const kind=/^CREATE\s+TABLE\b/i.test(sql)?'Create table':
        /^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(sql)?'Create index':
        /^ALTER\s+TABLE\s+(?:[a-z_][a-z0-9_$]*|"(?:""|[^"])+")\s+ADD\b/i.test(sql)?'Add column':''
      script.push({sql,kind,line:start})
      start=0
    }
    for(let i=0;i<text.length;i++) {
      const ch=text[i],next=text[i+1]
      if(ch===';'){push();if(script.length>16)break;continue}
      if(ch==='-'&&next==='-') {
        while(i+1<text.length&&text[i+1]!=='\n')i++
        draft+=' ';continue
      }
      if(ch==='/'&&next==='*') {
        const end=text.indexOf('*/',i+2)
        if(end<0)return {error:'Unfinished comment on line '+line+'.'}
        for(;i<end;i++)if(text[i]==='\n')line++
        i=end+1;draft+=' ';continue
      }
      if(!start&&!/\s/.test(ch))start=line
      draft+=ch
      if(ch==='\n')line++
      if(/['"\x60\[]/.test(ch)) {
        const end=ch==='['?']':ch
        while(++i<text.length){
          draft+=text[i]
          if(text[i]==='\n')line++
          if(text[i]!==end)continue
          if(end!==']'&&text[i+1]===end){draft+=text[++i];continue}
          break
        }
        if(i>=text.length)return {error:'Unfinished quote in the statement on line '+start+'.'}
      }
    }
    push()
    if(!script.length||script.length>16)return {error:'Select one to sixteen statements.'}
    const bad=script.find(item=>!item.kind)
    if(bad)return {error:'Unsupported statement on line '+bad.line+'. Select only CREATE TABLE, CREATE INDEX or ALTER TABLE ADD COLUMN. No part of the script was run.'}
    return {script}
  }
  function replaceCatalog(ctx,tables,diff=[]) {
    const {db}=ctx
    db.info={...db.info,tables}
    db.relations=null
    db.schemas.clear()
    for(const item of diff)db.schemas.set(item.table,item.after)
    if(!tables.some(item=>item.name===db.selected))db.selected=''
    db.trail=[]
    db.page=freshPage()
    retainSchemaHints(ctx)
  }
  // A dry run carries the only handle accepted by the staging API. The
  // engine reruns its own copy of the checked script in a fresh transaction.
  async function stageMigration(ctx,entry) {
    const {db}=ctx
    if(ctx.busy||db.pending||db.confirm||db.source!==entry||!entry.result?.reviewToken)return
    entry.failure=''
    db.error=''
    const {reviewToken}=entry.result
    entry.result.reviewToken=''
    await operation(ctx,'Staging the reviewed schema…',async()=>{
      const change=await sqlCall(ctx,'stageMigration',{reviewToken})
      if(!ctx.alive())return
      if(!db.work) {
        db.work=true
        db.originalQuery=db.query
        db.originalTables=db.info.tables
      }
      db.pending={...change,migration:entry,draft:db.query}
      db.source=entry
      db.view='console'
      db.feedback=''
      clearQueryResults(db)
    },error=>{entry.failure=error})
    renderIfDatabase(ctx)
  }
  function schemaFeatures(schema) {
    const rows=[]
    for(const column of schema.columns||[]) {
      const detail=[column.type||'Any',column.primary?'PK '+column.primary:column.required?'Required':'',
        column.generated?'Generated':''].filter(Boolean).join(' · ')
      rows.push(['Column',column.name,detail])
    }
    for(const index of schema.indexes||[]) {
      const fields=index.fields.map(field=>(field.expression?'Expression':field.name)+(field.descending?' DESC':''))
      const detail=[index.unique?'Unique':'',index.partial?'Partial':'',fields.join(', ')].filter(Boolean).join(' · ')
      rows.push(['Index',index.name,detail])
    }
    for(const key of schema.foreignKeys||[]) {
      const detail=key.table+'.'+(key.target||'primary key')+' · On update '+key.update+' · On delete '+key.delete
      rows.push(['Foreign key',key.column,detail])
    }
    return rows
  }
  function visualDiff(result,staged) {
    const content=box('svc-schema-diff')
    const unchanged=box('svc-diff-groups')
    let expanded=false
    const toggle=button('Include unchanged',()=>{expanded=!expanded;draw()},'soft')
    const blocks=result.diff.map(({table,before,after})=>{
      const seen=new Map()
      for(const item of schemaFeatures(before)) {
        const key=JSON.stringify(item)
        seen.set(key,(seen.get(key)||0)+1)
      }
      const rows=schemaFeatures(after).map(([kind,name,detail])=>{
        const key=JSON.stringify([kind,name,detail]),same=seen.get(key)>0
        if(same)seen.set(key,seen.get(key)-1)
        return {kind,name,detail,same}
      })
      return {table,created:!before.columns,rows,changed:rows.filter(item=>!item.same)}
    })
    const total=blocks.reduce((count,table)=>count+table.changed.length,0)
    const draw=()=>{
      unchanged.replaceChildren()
      toggle.textContent=expanded?'Only additions':'Include unchanged'
      toggle.setAttribute('aria-pressed',String(expanded))
      for(const block of blocks) {
        const rows=expanded?block.rows:block.changed
        const group=box('svc-diff-table',actions(el('strong','',block.table),
          block.created&&badge('New table','ok'),grow(),small('+'+block.changed.length+' of '+block.rows.length)),
          box('svc-diff-row svc-diff-title',span('','Before'),span('',staged?'Staged':'After')))
        let offset=0
        const more=button('More schema entries',append,'svc-link','down')
        function append() {
          const part=document.createDocumentFragment()
          for(const {kind,name,detail,same} of rows.slice(offset,offset+64)) {
            const cell=()=>box('svc-diff-cell',small(kind),el('code','',name),small(detail))
            part.append(box('svc-diff-row'+(same?' unchanged':' added'),same?cell():
              box('svc-diff-cell blank',small(block.created?'Table absent':'Absent')),cell()))
          }
          offset+=64
          more.before(part)
          if(offset>=rows.length)more.remove()
        }
        group.append(more)
        append()
        unchanged.append(group)
      }
    }
    content.append(actions(el('strong','','Schema comparison'),badge('+'+total,'ok'),
      small(blocks.length+' table'+(blocks.length===1?'':'s')),grow(),
      blocks.some(item=>item.changed.length!==item.rows.length)&&toggle),unchanged)
    draw()
    return content
  }
  function migrationReview(ctx,sql,source=null) {
    const {db}=ctx
    if(!db.info||ctx.busy||isPostgres(db)||db.pending)return
    const entry={review:true,source,sql,...migrationScript(sql)}
    db.source=entry
    renderIfDatabase(ctx)
  }
  function rehearsalView(ctx,entry) {
    const {db}=ctx
    const example=[
      '-- The index uses the new column. Review the schema before staging.',
      'ALTER TABLE requests ADD COLUMN priority INTEGER NOT NULL DEFAULT 10;',
      'CREATE INDEX by_priority ON requests(priority DESC, status);',
      'CREATE TABLE alerts(id INTEGER PRIMARY KEY, request_id INTEGER REFERENCES requests(id));'
    ].join('\n')
    const consoleText=sql=>{
      if(ctx.busy)return
      db.query=sql
      db.source=null
      db.view='console'
      renderIfDatabase(ctx)
    }
    const back=button(entry.source?'Back to declaration':'Back to SQL',()=>{
      db.source=entry.source||null
      renderIfDatabase(ctx)
    },'soft','left')
    const run=button('Dry run',async()=>{
      if(ctx.busy||entry.error||!entry.script||db.pending||!ctx.alive())return
      entry.failure=''
      entry.result=null
      await operation(ctx,'Checking schema changes…',async()=>{
        const data=await sqlCall(ctx,'migration',{statements:entry.script.map(item=>item.sql)})
        if(!data?.rolledBack||data.steps?.length!==entry.script.length)throw Error('Incomplete migration preview.')
        entry.result=data
      },error=>{entry.failure=error})
      renderIfDatabase(ctx)
    },'primary','play')
    run.disabled=!!entry.error||!!db.pending
    const staged=!!db.pending?.migration
    const result=staged?db.pending:entry.result
    const stage=!staged&&result?.reviewToken&&button('Stage migration',()=>stageMigration(ctx,entry),'primary')
    if(stage)stage.disabled=!!db.confirm
    const content=box('svc-detail svc-rehearsal',
      !staged&&actions(back,badge('SQLite · Private','info'),entry.source&&small(fileName(entry.source.path)),grow(),
        db.sample&&button('Example migration',()=>consoleText(example),'soft','file'),run,stage),
      heading(staged?'Review staged schema':'Migration preview',result&&!staged&&badge('Rolled back','ok'),
        result&&small(Number(result.ms).toFixed(2)+' ms')),
      note(staged?'Commit keeps this schema in memory. Roll back discards only this migration. The source file remains unchanged.':
        result?'The dry run rolled back. Staging reruns this exact script on a private working copy. You can review it again before committing.':
        'Dry run checks the statements in order on a fresh copy, verifies foreign keys and rolls back. The original database stays unchanged.'),
      entry.error&&note(entry.error,'warn'),entry.failure&&note(entry.failure,'bad'))
    if(!entry.script)return content
    const changed=result?.steps.filter(step=>!step.skipped).length
    const summary=result?changed+' change'+(changed===1?'':'s')+' · '+(entry.script.length-changed)+' skipped':
      entry.script.length+' statement'+(entry.script.length===1?'':'s')+' to review'
    const lines=entry.script.map(({kind,sql,line},i)=>{
      const step=result?.steps[i]
      const label=step?cr('services.migrationStep',step.kind,step.table,step.index,step.columns[0]?.name||'',step.skipped):kind
      const highlighted=entry.failure?.startsWith('Statement '+(i+1)+' ·')
      const details=el('details','svc-ddl'+(highlighted?' flagged':''),
        el('summary','',small(String(i+1).padStart(2,'0')),el('strong','',label),grow(),
          step&&badge(step.skipped?'Skipped':'Verified',step.skipped?'':'ok'),highlighted&&badge('Failed','bad'),small('Line '+line)),
        el('pre','svc-preview',sql+';'))
      details.open=!!highlighted||!result&&i<3
      if(step?.columns.length)details.append(actions(step.columns.slice(0,64).map(column=>
        badge(columnLabel(column.name,column.type)+(column.primary?' · PK':column.required?' · Required':''),'info'))))
      return details
    })
    if(result?.diff?.length)content.append(visualDiff(result,staged))
    content.append(group(summary,...lines))
    return content
  }
  function sourceGraph(ctx,entry) {
    const entity=!!entry.entity
    const current=entry.entity||entry
    const items=entity?ctx.index.entities:ctx.index.tables
    const fields=item=>entity?item.fields:item.columns
    const title=item=>entity?item.table:fileName(item.path)
    const glyph=entity?'box':'file'
    const left=[],right=[]
    // Scope simple class names to the declaring module where possible. SQL
    // migrations prefer a table declared in the same file. Keep ties visible.
    const key=value=>entity?value:mappingKey(value)
    const scope=item=>entity?item.module:item.path
    const names=new Map()
    for(const item of items) {
      const name=key(item.name)
      if(!names.has(name))names.set(name,[])
      names.get(name).push(item)
    }
    function focus(item) {showMigration(ctx,entity?entityEntry(item):item,true)}
    let inspected=0,limited=false
    for(const owner of [current,...items.filter(item=>item!==current)]) {
      const active=owner===current
      for(const field of fields(owner)) {
        const target=entity?field.relation:field.target
        if(!target||!active&&key(target)!==key(current.name))continue
        if(++inspected>512){limited=true;break}
        const available=names.get(key(target))||[]
        const local=available.filter(other=>scope(owner)===scope(other))
        const matches=local.length?local:available
        if(!active&&!matches.includes(current))continue
        const unique=matches.length===1?matches[0]:null
        const other=active?unique:owner
        const endpoint=field.reference||'Primary key'
        const state=!matches.length?'External or missing':!unique?'Ambiguous':title(other)
        const node={title:other?.name||target,icon:glyph,warning:!unique,
          subtitle:entity?field.name+' · '+field.column:field.name+' → '+endpoint,hint:state,
          detail:()=>box('svc-graph-card',
            actions(code(owner.name+'.'+field.name),icon('forward'),code(target),
              badge(entity?'Column · '+field.column:'Key · '+endpoint,'info')),
            !unique&&small(matches.length?'Multiple declarations share this name. Open a candidate to verify.':
              'No matching declaration was indexed in this project.'),
            actions(sourceButton(ctx,field,'Go to reference'),other&&sourceButton(ctx,other,'Go to declaration'),
              grow(),other&&other!==current&&button('Focus '+other.name,()=>focus(other),'soft','nodes')),
            !unique&&matches.slice(0,8).map(item=>sourceButton(ctx,item,item.path,'svc-link','file')))}
        ;(active?left:right).push(node)
      }
      if(limited)break
    }
    const catalog=ctx.db.info?.tables.filter(item=>sourceMatches(item.name,entry.name))||[]
    return box('svc-detail',actions(badge(entity?'Entity graph':'Migration graph','info'),small(fileName(current.path)),grow(),
        button(entity?'Mapping details':'Declaration details',()=>showMigration(ctx,entry),'soft','list')),
      heading(current.name,actions(catalog.length===1&&button('Database diagram',()=>openTable(ctx,catalog[0].name,'diagram'),'soft','database'),
        sourceButton(ctx,current))),
      relationshipGraph({center:{title:current.name,icon:glyph,subtitle:entity?'@Table · '+current.table:current.type,
        hint:fields(current).length+(entity?' fields':' columns')},
        left,right,before:'References',after:'Referenced by',empty:'No direct relationships found in these source declarations.'}),
      limited&&note('Showing the first 512 references.','warn'),
      small(entity?'Source associations include direct owning @ManyToOne and @OneToOne fields. Inherited and embedded associations are omitted.':
        'Source references include simple single-column keys in CREATE TABLE statements. Open a database diagram for enforced composite keys and actions.'))
  }

  function sourceTableDetail(ctx,table) {
    if(table.review)return rehearsalView(ctx,table)
    if(ctx.db.sourceGraph)return sourceGraph(ctx,table)
    if(table.entity)return mappingView(ctx,table)
    const snapshot=ctx.db.info?.tables.find(item=>sourceMatches(item.name,table.name))
    const schema=ctx.db.schemas.get(snapshot?.name)
    const elsewhere=sourceTables(ctx,table.name).filter(item=>item!==table)
    const compare=snapshot&&!schema&&button('Compare schema',async()=>{
      if(ctx.busy)return
      ctx.db.error=''
      await operation(ctx,'Reading '+snapshot.name+'…',()=>schemaFor(ctx,ctx.db,snapshot.name),error=>{ctx.db.error=error})
      renderIfDatabase(ctx)
    },'soft','nodes')
    const shown=table.columns.slice(0,256)
    const reports=schema&&shown.length?cr('services.compareMapping',schemaColumns({columns:shown}),schemaColumns(schema)):null
    const extra=reports?schema.columns.filter(col=>!shown.some(item=>sourceMatches(item.name,col.name))):[]
    const issues=reports?.filter(row=>row.issues.length)
    const columns=shown.map((column,i)=>{
      const target=column.target&&ctx.index.tables.find(item=>sourceMatches(item.name,column.target))
      const actual=schema?.columns.find(item=>sourceMatches(item.name,column.name))
      const mismatches=reports?.[i].issues||[]
      return actions(sourceButton(ctx,column,columnLabel(column.name,column.type),'svc-link','type'),column.primary&&badge('PK','ok'),
        actual&&small('Database · '+actual.type),
        mismatches.map(issue=>badge(issue==='Missing column'?(isPostgres(ctx.db)?'Missing in schema':'Missing in snapshot'):issue,'warn')),
        target?button(target.name,()=>showMigration(ctx,target),'soft','forward'):column.target&&badge(column.target))
    })
    const title='Source '+table.type
    return box('svc-detail',actions(badge(title,'info'),small(fileName(table.path)),grow(),sourceButton(ctx,table)),
      heading(table.name,actions(button('Migration graph',()=>showMigration(ctx,table,true),'soft','nodes'),
        compare,snapshot&&button(isPostgres(ctx.db)?'Inspect local table':'Inspect snapshot',()=>openTable(ctx,snapshot.name,'schema'),'soft','database'),
        ctx.db.info&&!isPostgres(ctx.db)&&!ctx.db.pending&&button('Review migration',()=>migrationReview(ctx,ctx.space.docs.get(table.path)?.source,table),'soft','file'))),
      !snapshot&&ctx.db.info&&note('No matching table in this database. Check schema names and naming strategies.','warn'),
      reports&&actions(badge(issues.length+' possible mismatch'+(issues.length===1?'':'es'),issues.length?'warn':'ok'),
        small('Type families · keys · required fields · references')),
      columns.length?group('Declared columns',columns):null,
      table.columns.length>shown.length&&note('Showing the first 256 declared columns.','warn'),
      extra.length&&table.columns.length===shown.length?group('Additional database columns',
        actions(extra.map(col=>badge(columnLabel(col.name,col.type))))):null,
      elsewhere.length?group('Related declarations',elsewhere.slice(0,16).map(item=>sourceButton(ctx,item,item.path,'svc-link','file'))):null,
      group('Entity mappings',...entityLinks(ctx,table.name),!entitiesFor(ctx,table.name).length&&small('No matching entity in the project.')),
      note('Source declarations are navigation hints. No migration code, application configuration or SQL file runs when you explore this view.'))
  }
  function showMigration(ctx,entry,graph=false) {
    ctx.db.sourceGraph=graph
    ctx.db.source=entry
    renderIfDatabase(ctx)
  }
  // Only complete one-column references can carry a scalar lookup. Loading
  // the target schema lazily keeps a wide catalog out of the hot path.
  function localKeys(db,schema) {
    const names=new Map(db.info.tables.map(item=>[isPostgres(db)?item.name:item.name.toLowerCase(),item.name]))
    const keys=new Map()
    for(const key of schema.foreignKeys) {
      const name=names.get(isPostgres(db)?key.table:String(key.table).toLowerCase())
      if(!name)continue
      const column=schema.columns.find(item=>item.name===key.column||
        (!isPostgres(db)&&sourceMatches(item.name,key.column)))
      if(!column)continue
      if(!keys.has(column.name))keys.set(column.name,[])
      keys.get(column.name).push({...key,table:name})
    }
    return keys
  }
  async function followKey(ctx,key,result) {
    const {db}=ctx,{page}=db
    if(ctx.busy||!db.info||!key.single)return
    db.error=''
    await operation(ctx,'Finding the related row…',async()=>{
      const metadata=await schemaFor(ctx,db,key.table)
      const targets=metadata.columns.filter(item=>key.target?
        (item.name===key.target||!isPostgres(db)&&sourceMatches(item.name,key.target)):item.primary)
      if(targets.length!==1||targets[0].sensitive||targets[0].canFilter===false)
        throw Error('This reference needs a visible single-column key. Open Structure to inspect the relationship.')
      const target=freshPage()
      target.filter={column:targets[0].name,value:String(result),exact:true}
      await fetchPage(ctx,{...db,selected:key.table,page:target})
      // Save only the query options, never the result data or the live connection.
      db.trail.push({table:db.selected,offset:page.offset,filter:{...page.filter},sort:{...page.sort}})
      if(db.trail.length>16)db.trail.shift()
      db.selected=key.table
      db.page=target
    },error=>{db.error=error})
    renderIfDatabase(ctx)
  }
  async function previousTable(ctx) {
    const {db}=ctx
    if(ctx.busy||!db.info||!db.trail.length)return
    const {table,offset,filter,sort}=db.trail.pop()
    db.selected=table
    db.page={...freshPage(),offset,filter,sort}
    await openTable(ctx,table)
  }
  function schemaView(ctx) {
    const {db}=ctx
    const name=db.selected,schema=db.schemas.get(name)
    if(!schema)return note(db.page.error||'Choose a table to inspect its schema.','warn')
    const declarations=sourceTables(ctx,name)
    const mapped=entitiesFor(ctx,name).slice(0,16).flatMap(entity=>entity.fields.map(field=>({entity,field})))
    const keys=localKeys(db,schema)
    const columns=schema.columns.map(column=>{
      const declared=declarations.flatMap(item=>item.columns).find(item=>sourceMatches(item.name,column.name))
      const links=keys.get(column.name)||[]
      const fields=mapped.filter(({field})=>sourceMatches(field.column,column.name))
      const label=columnLabel(column.name,column.type)
      return box('svc-schema-row',
        declared?sourceButton(ctx,declared,label,'svc-link','code'):code(label),
        actions(column.primary?badge(column.primary===true?'PK':'PK '+column.primary,'ok'):null,column.required&&badge('Required'),
          fields.length===1&&sourceButton(ctx,fields[0].field,fields[0].entity.name+'.'+fields[0].field.name,'soft','box'),
          column.sensitive&&badge('Masked','warn'),column.unsupported&&badge('Type only','warn'),column.generated&&badge('Generated','info'),
          links.map(key=>button(key.table+(key.target?'.'+key.target:''),()=>openTable(ctx,key.table,'schema'),'soft','forward'))))
    })
    const migrations=declarations.slice(0,20).map(item=>button(item.path,()=>showMigration(ctx,item),'svc-link','file'))
    const links=[...migrations,...entityLinks(ctx,name)]
    const missing=declarations.flatMap(entry=>entry.columns).filter(item=>!schema.columns.some(col=>sourceMatches(item.name,col.name)))
    return box('svc-schema',
      group('Columns · '+columns.length,columns),
      schema.foreignKeys.length?group('References',schema.foreignKeys.map(key=>box('svc-schema-row',
        code(key.column+' → '+key.table+(key.target?'.'+key.target:' · primary key')),
        actions(key.single===false?badge('Composite'):null,key.delete&&small('On delete · '+key.delete),
          key.update&&small('On update · '+key.update))))):null,
      schema.indexes.length?group('Indexes',schema.indexes.map(item=>box('svc-schema-row',
        actions(code(item.name),item.unique&&badge('Unique','ok'),item.partial&&badge('Partial','info'),small(
          item.origin==='pk'||item.origin==='primary'?'Primary key':item.origin==='u'?'Unique constraint':'Created index')),
        item.fields?.length&&code(item.fields.map(term=>(term.expression?'(expression)':term.name||'…')+
          (term.descending?' DESC':'')).join(', '))))):null,
      links.length?group('Project sources',links):null,
      missing.length?group(isPostgres(db)?'Declared columns absent from local table':'Declared columns absent from snapshot',missing.slice(0,24).map(item=>sourceButton(ctx,item,item.name,'svc-link','warning'))):null,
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
  function originActions(ctx,origin) {
    if(!origin?.table||!origin.column)return null
    const {table,column}=origin
    if(!ctx.db.info?.tables.some(item=>item.name===table))return null
    const inspect=async()=>{
      if(ctx.busy)return
      await openTable(ctx,table,'schema')
      if(!ctx.alive()||ctx.db.selected!==table)return
      const i=ctx.db.schemas.get(table)?.columns.findIndex(item=>item.name===column)
      const row=ctx.frame.querySelector('.svc-schema .svc-group')?.querySelectorAll('.svc-schema-row')[i]
      if(!row)return
      row.tabIndex=-1
      row.focus({preventScroll:true})
      row.scrollIntoView({block:'nearest'})
    }
    const links=[button('Structure · '+table+'.'+column,inspect,'soft','database')]
    if(origin.aggregate)links.push(badge('Aggregate input','info'))
    for(const item of sourceTables(ctx,table)){
      const declared=item.columns.find(field=>sourceMatches(field.name,column))
      if(declared)links.push(sourceButton(ctx,declared,'SQL · '+item.path.split('/').pop(),'soft','code'))
      if(links.length>=4)break
    }
    for(const entity of entitiesFor(ctx,table)){
      const target=entity.fields.find(field=>sourceMatches(field.column,column))
      if(target)links.push(sourceButton(ctx,target,entity.name+'.'+target.name,'soft','box'))
      if(links.length>=6)break
    }
    return links
  }

  function dataGrid(ctx,data,sort=null,compare=null) {
    const head=el('tr'),body=el('tbody'),grid=el('table','svc-grid',el('thead','',head),body)
    const selected=box('svc-cell'),value=el('pre','svc-cell-value')
    selected.hidden=true
    let oldCell
    const showCell=(label,target,result,row)=>{
      oldCell?.classList.remove('picked')
      target.classList.add('picked')
      oldCell=target
      selected.hidden=false
      value.textContent=cellText(result)
      const related=target.classList.contains('svc-key')?sort.links.get(label).map(key=>
        button('View related '+key.table,()=>followKey(ctx,key,result),'soft','forward')):null
      const edits=sort?.edit?.(label,result,row)
      const origin=data.origins?.[target.cellIndex]||sort&&{table:ctx.db.selected,column:label}
      selected.replaceChildren(actions(badge(label,'info'),small(result===null?'NULL':typeof result),grow(),originActions(ctx,origin),related,edits,
        ib('Close cell preview','x',()=>{selected.hidden=true;oldCell?.classList.remove('picked')})),value)
    }
    for(const [index,name] of data.columns.entries()) {
      const origin=data.origins?.[index]
      const active=sort?.column===name
      const control=sort&&!sort.disabled?.has(name)?button(name,()=>sort.change(name),'svc-grid-order',active?(sort.descending?'down':'up'):''):name
      const heading=el('th','',control)
      heading.scope='col'
      heading.title=origin?.table&&origin.column?name+' · '+origin.table+'.'+origin.column+' · Select a value to inspect source':name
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
      for(const [index,row] of data.rows.slice(start,start+count).entries()) {
        const tr=el('tr')
        row.forEach((item,i)=>{
          const cell=el('td',item===null?'null':typeof item,cellText(item))
          if(compare&&compare.rows[start+index]?.[i]!==item)cell.classList.add('svc-changed')
          cell.title=cellText(item).slice(0,256)
          if(sort?.links?.has(data.columns[i])&&item!=null&&item!==''&&item!=='••••'&&
              !/^(?:BLOB|Unsupported) · |…$|[\x00-\x1f]/.test(item)&&String(item).length<=256) {
            cell.classList.add('svc-key')
            cell.title+=' · Select to open related rows'
          }
          cell.tabIndex=index===0&&i===0?0:-1
          cell.onclick=()=>showCell(data.columns[i],cell,item,row)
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
    body.onfocusin=event=>{
      const next=event.target.closest('td')
      if(!next)return
      const prior=body.querySelector('td[tabindex="0"]')
      if(prior)prior.tabIndex=-1
      next.tabIndex=0
    }
    body.onkeydown=event=>{
      const cell=event.target.closest('td')
      if(!cell||event.altKey||event.metaKey||event.ctrlKey)return
      const row=cell.parentElement
      const destinations={ArrowUp:row.previousElementSibling?.cells[cell.cellIndex],
        ArrowDown:row.nextElementSibling?.cells[cell.cellIndex],ArrowLeft:cell.previousElementSibling,
        ArrowRight:cell.nextElementSibling,Home:row.firstElementChild,End:row.lastElementChild}
      if(event.key==='Enter'||event.key===' '){event.preventDefault();event.stopPropagation();cell.click();return}
      const destination=destinations[event.key]
      if(destination){event.preventDefault();event.stopPropagation();destination.focus()}
    }
    const feedback=small()
    const foot=actions(summary,data.rows.length>count?[previous,next]:null,grow(),feedback,
      button('TSV',()=>copy(ctx,copyRows(data,'tsv'),feedback),'soft','copy'),
      button('JSON',()=>copy(ctx,copyRows(data,'json'),feedback),'soft','copy'))
    const flags=[data.masked?'Sensitive values masked':null,data.clipped?'Long cells shortened':null,
      data.truncated?'Result limit reached. Narrow the query or use LIMIT and OFFSET.':null].filter(Boolean)
    return box('svc-result',flags.length?small(flags.join(' · ')):null,viewport,
      !data.rows.length?small('This query returned no rows.'):null,selected,foot)
  }
  // A form can prepare SQL on an isolated SQLite copy. The statement still
  // goes through the same transaction and comparison as a console write.
  const gridSafe=value=>value===null||value!==undefined&&value!=='••••'&&
    !/^(?:BLOB|Unsupported) · |…$|[\x00\r]/.test(value)&&String(value).length<=4096
  function gridKind(field,value) {
    if(value===null)return 'null'
    if(typeof value==='number')return Number.isSafeInteger(value)?'integer':'real'
    if(/\b\w*INT\w*\b/i.test(field.type)&&/^-?\d+$/.test(value))return 'integer'
    return 'text'
  }
  function gridControls(ctx,schema) {
    const {db}=ctx,{page}=db
    if(!db.work||db.pending||db.confirm||isPostgres(db)||
        db.info.tables.find(item=>item.name===db.selected)?.type!=='table')return {}
    const writable=schema.columns.filter(item=>item.name&&!item.sensitive&&!item.generated)
    const primary=schema.columns.filter(item=>item.primary).sort((a,b)=>a.primary-b.primary)
    function start(action,keys,values) {
      if(ctx.busy)return
      page.edit={action,keys,values}
      db.queryError=''
      renderIfDatabase(ctx)
      const first=ctx.frame.querySelector('.svc-edit-form textarea:not([disabled])')||ctx.frame.querySelector('.svc-edit-form select')
      first?.focus()
      if(first?.select)first.select()
    }
    const insert=writable.length&&writable.length<=64?button('Add row',()=>start('insert',[],
      writable.map(field=>({field,kind:'default',value:''}))),'soft','plus'):null
    function edit(label,result,row) {
      const keys=[]
      if(primary.length===0||primary.length>16)return small('A primary key is required to edit this row.')
      for(const field of primary) {
        const value=row[page.data.columns.indexOf(field.name)]
        if(!field.name||field.sensitive||value===null||!gridSafe(value))return small('This row needs a visible primary key.')
        keys.push({column:field.name,kind:gridKind(field,value),value:String(value)})
      }
      const target=writable.find(item=>item.name===label&&!item.primary)
      const update=target&&gridSafe(result)?button('Edit cell',()=>start('update',keys,[
        {field:target,kind:gridKind(target,result),value:result===null?'':String(result)}]),'soft','edit'):null
      return [update,button('Delete row',()=>start('delete',keys,[]),'soft')]
    }
    return {insert,edit}
  }
  function editGrid(ctx) {
    const {db}=ctx,{page,selected}=db
    const {action,keys,values}=page.edit
    const titles={insert:'Add row',delete:'Delete row',update:'Edit cell'}
    const verbs={insert:'Stage insert',delete:'Stage deletion',update:'Stage edit'}
    const prompt=action==='delete'?'This removes one row from the private copy. Review the statement before staging.':
      action==='insert'?'Leave a field at Default to let SQLite choose its value. Generated and sensitive fields are omitted.':
      'Choose a value type and review the SQL. SQLite applies the column’s type affinity.'
    const boxSQL=el('pre','svc-preview'),feedback=small()
    let sql=''
    const cancel=button('Cancel edit',()=>{
      if(ctx.busy)return
      db.queryError=''
      page.edit=null
      renderIfDatabase(ctx)
    },'secondary')
    const stage=button(verbs[action],()=>{
      if(ctx.busy||!sql)return
      return stageWrite(ctx,sql,{action,keys,table:selected,offset:page.offset,filter:{...page.filter},sort:{...page.sort}})
    },'primary')
    function problem(cell) {
      if(cell.kind==='integer') {
        if(!/^[+-]?\d{1,19}$/.test(cell.value)||BigInt(cell.value)<-9223372036854775808n||BigInt(cell.value)>9223372036854775807n)
          return cell.field.name+' needs an integer within the signed 64-bit range.'
      } else if(cell.kind==='real') {
        if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(cell.value)||!Number.isFinite(Number(cell.value)))
          return cell.field.name+' needs a finite decimal value.'
      } else if(cell.kind==='text'&&cell.value.includes('\0'))return cell.field.name+' cannot contain a null byte.'
      return ''
    }
    function update() {
      const explicit=values.filter(item=>item.kind!=='default')
      const error=explicit.map(problem).find(Boolean)
      const inputs=explicit.map(item=>({column:item.field.name,kind:item.kind,value:item.value}))
      const empty=action==='insert'&&!inputs.length
      sql=error||empty?'':cr('services.editRow',selected,action,keys,inputs)
      const tooLong=new TextEncoder().encode(sql).length>65536
      feedback.textContent=error||(empty?'Choose a type for at least one field.':tooLong?'Keep the statement under 64 KiB.':'')
      boxSQL.textContent=sql
      boxSQL.hidden=!sql
      stage.disabled=!sql||tooLong
    }
    const edits=values.map(cell=>{
      const name=cell.field.name
      const choices=[['text','Text'],['integer','Integer'],['real','Decimal']]
      if(!cell.field.required&&!cell.field.primary)choices.push(['null','NULL'])
      if(action==='insert')choices.unshift(['default','Default'])
      const input=multiline('New value for '+name,cell.value,'New value')
      input.maxLength=4096
      input.disabled=cell.kind==='null'||cell.kind==='default'
      input.oninput=()=>{cell.value=input.value;update()}
      const kind=dropdown('Value type for '+name,choices,cell.kind,value=>{
        cell.kind=value
        input.disabled=value==='null'||value==='default'
        update()
        if(!input.disabled)input.focus()
      })
      return box('svc-edit-field',box('svc-edit-name',code(name),small((cell.field.type||'Any')+
        (cell.field.primary?' · Primary key':cell.field.required?' · Required':''))),kind,input)
    })
    update()
    return box('svc-schema svc-edit-form',heading(titles[action]+' · '+selected,grow(),badge('Private copy','warn')),
      small(prompt),edits,box('svc-group',box('svc-caption','SQL preview'),boxSQL,feedback),
      db.queryError&&note(db.queryError,'bad'),actions(grow(),cancel,stage))
  }
  function rowsView(ctx) {
    const {db}=ctx,{page}=db
    const schema=db.schemas.get(db.selected)
    if(!schema)return note(page.error||'Choose a table to browse.','warn')
    const controls=gridControls(ctx,schema)
    if(page.edit&&controls.edit)return editGrid(ctx)
    const allowed=schema.columns.filter(item=>!item.sensitive&&item.canFilter!==false).map(item=>item.name)
    const column=dropdown('Filter column',allowed,page.filter.column,()=>{})
    const comparison=dropdown('Filter comparison',[['contains','Contains'],['exact','Equals']],page.filter.exact?'exact':'contains',()=>{})
    const filter=field('Filter value',page.filter.value,'Filter value…','search')
    filter.maxLength=512
    const apply=()=>{
      if(ctx.busy)return
      page.filter={column:column.value,value:filter.value,exact:comparison.value==='exact'}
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
    const extras=isPostgres(db)?[button('Refresh data',()=>openTable(ctx,db.selected),'soft'),
      button('Explain page',()=>explainPostgres(ctx),'soft','nodes')]:showSql
    const toolbar=actions(allowed.length?[column,comparison,filter,select,clear]:null,grow(),controls.insert,extras)
    const links=localKeys(db,schema)
    for(const [name,keys] of links) {
      const available=keys.filter(key=>key.single)
      if(available.length)links.set(name,available)
      else links.delete(name)
    }
    const sort={...page.sort,links,edit:controls.edit,disabled:new Set(schema.columns.filter(item=>item.canSort===false).map(item=>item.name)),change:name=>{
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
    const grid=page.data&&dataGrid(ctx,{...page.data,rows:page.data.rows.slice(0,100)},sort)
    return box('svc-rows',toolbar,
      page.error&&note(page.error,'bad'),
      page.plan&&isPostgres(db)?box('svc-output svc-compared',grid,queryPlan(ctx,page,true)):grid,
      actions(small('Page '+(page.offset/100+1)),previous,next,grow(),
        db.trail.length?button('Back to '+db.trail.at(-1).table,()=>previousTable(ctx),'soft','left'):
        small(controls.edit?'Select a cell to inspect or edit this copy.':links.size?
          'Select an underlined key to follow its reference.':'Select a column to sort or a cell to inspect.')))
  }


  const sqlKeywords=('SELECT FROM WHERE AND OR NOT JOIN LEFT RIGHT INNER OUTER CROSS ON USING AS GROUP BY HAVING ORDER LIMIT OFFSET '+
    'UNION ALL DISTINCT WITH RECURSIVE OVER PARTITION ASC DESC COUNT SUM AVG MAX MIN ROUND LOWER UPPER CASE WHEN THEN ELSE END '+
    'NULL IS IN BETWEEN LIKE ILIKE NULLS FIRST LAST TRUE FALSE GLOB EXISTS EXPLAIN QUERY PLAN COALESCE DATE DATETIME JSON_EXTRACT CAST INSERT INTO VALUES UPDATE SET DELETE').split(' ')
  const pgKeywords='SELECT FROM WHERE AND OR NOT JOIN LEFT INNER OUTER ON AS GROUP BY ORDER LIMIT OFFSET DISTINCT ASC DESC COUNT SUM AVG MAX MIN NULL IS IN BETWEEN LIKE ILIKE NULLS FIRST LAST TRUE FALSE'.split(' ')
  const sqlWords=new Set(sqlKeywords)
  const sqlName=name=>/^[a-z_][a-z0-9_$]*$/.test(name)&&!sqlWords.has(name.toUpperCase())?name:identifier(name)
  function paintSQL(editor,mirror) {
    const sql=editor.value
    const pattern=sqlTokens
    const nodes=[]
    let start=0
    for(const match of sql.matchAll(pattern)) {
      const value=match[0]
      const cls=/^--|^\/\*/.test(value)?'comment':value.startsWith("'")?'literal':
        value.startsWith(':')?'parameter':/^["\x60\[]/.test(value)?'identifier':/^\d/.test(value)?'numeric':sqlWords.has(value.toUpperCase())?'keyword':''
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
    const {tables,schemas}=db.info?{tables:db.info.tables,schemas:db.schemas}:offlineCatalog(ctx)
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
      const sources=aliases(sql,tables)
      const target=qualifier?(sources.get(qualifier.toLowerCase())||
        tables.find(t=>sourceMatches(t.name,qualifier))?.name):''
      const scope=qualifier?[target]:Array.from(new Set([...sources.values(),db.selected]))
      if(manual&&db.info)for(const name of scope.filter(Boolean).slice(0,8)) {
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
        for(const item of tables) {
          add(item.name,sqlName(item.name),item.type,'database')
          if(options.size>80)break
        }
      }
      if(!qualifier&&afterFrom)addTables()
      for(const name of scope.filter(Boolean)) {
        const schema=schemas.get(name)
        if(schema)for(const item of schema.columns)add(item.name,sqlName(item.name),columnLabel(name,item.type),'type')
      }
      if(!qualifier) {
        if(!afterFrom)addTables()
        const pg=isPostgres(db)
        for(const token of pg?pgKeywords:sqlKeywords)add(token,token,pg?'PostgreSQL':'SQLite','code')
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
    const pg=isPostgres(db)
    const editor=multiline(!db.info?'Project SQL':pg?'PostgreSQL query':'SQLite query',db.query,'SELECT …')
    const pinned=drafts(ctx).find(item=>item.id===db.draft)
    const pin=!db.pending&&button('Save draft',()=>{db.pin='save';renderIfDatabase(ctx)},'soft','file')
    const draftName=pinned&&span('svc-draft-name clip',pinned.name)
    const bindings=db.bindings&&bindingEditor(ctx)
    const clearValues=()=>{
      if(db.bindings){db.bindings=null;bindings?.remove()}
    }
    const markDraft=()=>{if(draftName)draftName.textContent=pinned.name+(pinned.sql===db.query?'':' · Edited')}
    markDraft()
    editor.wrap='off'
    editor.maxLength=pg?16384:65536
    const mirror=el('pre','svc-sql-mirror'),popup=box('svc-completions')
    mirror.setAttribute('aria-hidden','true')
    const complete=sqlSuggestions(ctx,editor,popup)
    const feedback=small()
    const setQuery=value=>{
      editor.value=value
      db.query=value
      clearValues()
      markDraft()
      paintSQL(editor,mirror)
      editor.focus()
      editor.setSelectionRange(value.length,value.length)
    }
    const restore=!db.pending&&db.previousDraft&&button('Restore draft',()=>{
      db.query=db.previousDraft
      db.previousDraft=''
      db.draft=''
      db.pin=null
      clearConsole(db)
      renderIfDatabase(ctx)
    },'soft','back')
    const selection=()=>editor.value.slice(editor.selectionStart,editor.selectionEnd)||editor.value
    const execute=explain=>runQuery(ctx,selection(),explain)
    const stage=db.work&&!db.pending&&!db.confirm&&button('Stage write',()=>stageWrite(ctx,selection()),'soft')
    const review=db.info&&!pg&&!db.pending&&!db.confirm&&button('Review migration',()=>migrationReview(ctx,selection()),'soft','file')
    const run=button('Run query',()=>execute(false),'primary','play')
    const explain=button('Explain',()=>execute(true),'soft','nodes')
    explain.title='Show the '+(pg?'PostgreSQL':'SQLite')+' query plan · '+keys('Mod Shift Enter')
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
    const insert=button('Use table',()=>setQuery(cr('services.inspectQuery',db.selected)),'soft','database')
    const suggestions=db.schemas.get(db.selected)?.columns.filter(item=>!item.sensitive&&item.canSort!==false)||[]
    const grouped=suggestions.length?dropdown('Count rows by field',[['','Group by…'],
      ...suggestions.map(item=>[item.name,item.name])],'',value=>{
        if(value)setQuery(cr('services.summarizeBy',db.selected,value))
        grouped.value=''
      }):null
    const file=/\.sql$/i.test(activePath())?current()?.source:''
    const {start,end}=file?S.active.range():{start:0,end:0}
    const currentSql=end>start?file.slice(start,end):file
    const loadFile=currentSql?button(end>start?'Use selection':'Use editor SQL',()=>setQuery(currentSql),'soft','file'):null
    if(loadFile) {
      const limit=isPostgres(db)?16:64
      loadFile.disabled=currentSql.length>limit*1024||new TextEncoder().encode(currentSql).length>limit*1024
      loadFile.title=loadFile.disabled?'Select up to '+limit+' KiB of SQL.':activePath()+' · Load without running'
    }
    editor.oninput=()=>{db.query=editor.value;clearValues();markDraft();paintSQL(editor,mirror)}
    editor.onscroll=()=>{mirror.scrollTop=editor.scrollTop;mirror.scrollLeft=editor.scrollLeft}
    editor.addEventListener('keydown',e=>{
      if(!e.defaultPrevented&&(e.ctrlKey||e.metaKey)&&e.key==='Enter') {
        e.preventDefault();e.stopPropagation();execute(e.shiftKey).catch(fault)
      }
    })
    paintSQL(editor,mirror)
    const output=box('svc-output')
    if(db.pending&&db.before&&db.results) {
      const exact=db.pending.sql===db.recent&&!db.pending.sample
      const compare=exact&&(db.pending.kind!=='UPDATE'||db.results.rows.length===db.before.rows.length)
      const grid=(label,data,other)=>box('svc-query-result',actions(badge(label,'info'),span('clip',db.recent)),
        dataGrid(ctx,data,null,compare?other:null))
      output.classList.add('svc-compared','svc-diff')
      output.append(grid('Before',db.before,db.results),grid('Staged',db.results,db.before))
    } else if(db.results)output.append(box('svc-query-result',actions(badge(db.queryError?'Previous results':'Results',db.queryError?'warn':'ok'),span('clip',db.recent)),dataGrid(ctx,db.results)))
    if(db.plan) {
      output.append(queryPlan(ctx,db,pg))
      if(db.results&&db.planSql===db.recent)output.classList.add('svc-compared')
    }
    if(!db.info)output.append(box('svc-empty',icon('database'),el('strong','','Write SQL before connecting'),
      small('Use Ctrl Space for project tables and fields. Choose a database to enable Run query. Your SQL opens without running.'),
      actions(button('Open database',()=>chooseSnapshot(ctx),'soft','folder'),
        button('Open sample',()=>openDatabase(ctx,null,true),'soft','database'))))
    else if(!db.results&&!db.plan)output.append(box('svc-empty',pg?
      small('Read up to 300 rows. Use one SELECT with JOIN, WHERE, GROUP BY, ORDER BY, LIMIT or OFFSET. COUNT, MIN, MAX, SUM and AVG are available.'):
      small('Select a query or place the cursor in the editor and run. Explain shows its execution plan.')))
    const help=small((db.info?keys('Mod Enter')+' run · ':'')+'Ctrl Space complete')
    return box('svc-console',
      actions(db.info&&history,db.info&&clearHistory,schema,db.selected&&insert,grouped,loadFile,restore,grow(),review,db.info&&!db.pending&&explain,stage,db.info&&run),
      box('svc-sql-editor',mirror,editor,popup),
      actions(help,grow(),draftName,feedback,pin,ib('Copy SQL','copy',()=>copy(ctx,editor.value,feedback))),
      db.pin&&!db.pending&&draftEditor(ctx),bindings,
      db.queryError&&note(db.queryError,'bad'),output)
  }


  function databaseView(ctx) {
    const {db,index}=ctx
    const choose=button('Open SQLite',()=>chooseSnapshot(ctx),'soft','folder')
    const sample=button('Try sample',()=>openDatabase(ctx,null,true),'soft','play')
    choose.disabled=sample.disabled=db.work
    const input=field('Filter tables',ctx.filters.database||'','Tables, views, entities…','search')
    const connectButton=nativeServices&&button('Connect PostgreSQL',()=>connectPostgres(ctx),'soft','database')
    if(connectButton) {
      connectButton.disabled=db.work||ctx.space.kind!=='native'
      connectButton.title='Connect to 127.0.0.1 from a trusted local folder. Requires libpq 14+.'
    }
    const back=ctx.back.length?ib('Back to previous item','back',()=>goBack(ctx)):null
    if(back)back.disabled=!!db.pending?.migration
    const filter=box('svc-list-head',actions(choose,sample),connectButton,actions(back,input))
    const list=box('svc-list')
    const fill=()=>{
      const needle=input.value.toLowerCase().trim()
      const matches=(item)=>item.name.toLowerCase().includes(needle)||item.path?.toLowerCase().includes(needle)||
        item.entity?.name.toLowerCase().includes(needle)
      const active=(db.info?.tables||[]).filter(matches)
      const declarations=index.tables.filter(matches)
      const entities=index.entities.map(entityEntry).filter(matches)
      list.replaceChildren()
      function section(title,items) {
        if(!items.length)return
        const live=title==='Snapshot'||title==='Live tables'
        list.append(box('svc-caption',title,grow(),small(String(items.length))))
        let start=0
        const next=button('More results',fillMore,'svc-link','down')
        function fillMore() {
          const part=document.createDocumentFragment()
          for(const item of items.slice(start,start+120)) {
            const selected=live?!db.source&&db.selected===item.name:db.source===item||item.entity&&db.source?.entity===item.entity
            const node=button('',()=>live?openTable(ctx,item.name,db.view==='diagram'?'diagram':'rows'):showMigration(ctx,item),'svc-item svc-db-item'+(selected?' selected':''))
            const glyph=live?item.type==='view'?'eye':'database':item.entity?'box':'file'
            node.append(icon(glyph),span('clip',item.entity?.name||item.name),small(live?item.type:item.entity?item.name:fileName(item.path)))
            node.title=item.path||item.name
            node.disabled=!!db.pending?.migration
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
      const kept=drafts(ctx).filter(matches)
      if(kept.length) {
        list.append(box('svc-caption','SQL drafts',grow(),small(String(kept.length))))
        for(const item of kept) {
          const selected=!db.source&&db.view==='console'&&db.draft===item.id
          const node=button('',()=>switchDraft(ctx,item),'svc-item svc-db-item svc-draft'+(selected?' selected':''))
          node.append(icon('code'),span('clip',item.name))
          node.disabled=!!db.pending
          node.setAttribute('aria-current',String(selected))
          node.title=db.pending?'Commit or roll back your staged write first.':'Load '+item.name+' without running'
          list.append(node)
        }
      }
      section(isPostgres(db)?'Live tables':'Snapshot',active)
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
      const pg=isPostgres(db)
      const views=[['rows','Data'],['schema','Structure'],['diagram','Diagram'],['console','SQL console']]
      const buttons=actions(...views.map(([id,label])=>{
        const node=button(label,()=>tableView(ctx,id),'svc-switch'+(!db.source&&db.view===id?' selected':''))
        node.disabled=!!db.pending?.migration||(!db.selected&&id!=='console')
        return node
      }))
      deck.append(box('svc-db-head',actions(icon('database'),span('clip',db.info.name),badge((pg?'PostgreSQL ':'SQLite ')+db.info.version,'info'),
        grow(),pg?[badge('Live · Read only','ok'),button('Refresh schema',()=>connectPostgres(ctx,true),'soft'),
          ib('Disconnect PostgreSQL','x',()=>detach(ctx))]:copyControls(ctx)),
        actions(buttons,grow(),db.selected&&span('clip svc-object',db.selected))))
      if(db.work)deck.append(transactionBar(ctx))
      if(pg&&db.info.partial)deck.append(note('Showing the first 1,024 safe table names in this schema.','warn'))
    }
    if(db.error)deck.append(note(db.error,'bad'))
    if(!db.info)deck.append(box('svc-db-head',actions(
      button('Connections',()=>{db.source=null;db.view='rows';renderIfDatabase(ctx)},'svc-switch'+(!db.source&&db.view!=='console'?' selected':'')),
      button('SQL console',()=>{db.source=null;db.view='console';renderIfDatabase(ctx)},'svc-switch'+(!db.source&&db.view==='console'?' selected':'')),
      grow(),db.source?span('clip',db.source.path):badge('This project','info'))))
    if(db.pending?.migration)deck.append(rehearsalView(ctx,db.pending.migration))
    else if(db.source)deck.append(sourceTableDetail(ctx,db.source))
    else if(!db.info&&db.view==='console')deck.append(consoleView(ctx))
    else if(!db.info) {
      const size=nativeServices?'128':'64'
      const how=nativeServices?'Close active writers before choosing a file.':'Use a standalone non-WAL export from a closed database.'
      deck.append(box('svc-center',icon('database'),el('strong','','Explore a SQLite snapshot'),
        small('Open a .db, .sqlite or .sqlite3 file up to '+size+' MiB. '+how),
        actions(button('Choose database',()=>chooseSnapshot(ctx),'primary','folder'),
          button('Explore Relay Lab',()=>openDatabase(ctx,null,true),'soft','play')),
        small('A private memory copy keeps source files untouched. Results and history last until you disconnect or close this window.'),
        schemaHints().length?actions(small(schemaHints().length+' names retained for SQL autocomplete.'),
          button('Forget schema hints',()=>{hintCache.delete(ctx.space);renderIfDatabase(ctx)},'svc-link','x')):null))
    } else if(isPostgres(db)&&!db.selected&&db.view!=='console') {
      const title=db.info.tables.length?'Choose a local table':'No eligible tables in this schema'
      deck.append(box('svc-center',icon('database'),el('strong','',title),
        small('Impulse shows ordinary tables your role can read. Views, foreign tables and tables with row security are excluded.'),
        small('Filter and sort live rows, explore keys or use SQL console for read-only SELECT queries.')))
    } else deck.append(db.view==='console'?consoleView(ctx):db.view==='schema'?schemaView(ctx):db.view==='diagram'?diagramView(ctx):rowsView(ctx))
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
      const count=id==='database'?ctx.db.info?.tables.length:id==='runtime'?null:index.ready?index[id].length:null
      if(count!=null)node.append(small(count.toLocaleString()))
      bar.append(node)
    }
    bar.append(grow())
    if(ctx.tab!=='database'&&ctx.tab!=='runtime'&&index.profiles.size) {
      const profile=dropdown('Preview profile',[['','Default profile'],...Array.from(index.profiles).sort().map(name=>[name,'Profile · '+name])],
        ctx.profile,name=>{ctx.profile=name;ctx.review=ctx.audit=null;ctx.issuesOnly=false;if(ctx.configCompare?.against===name)ctx.configCompare.against=ctx.configCompare.from
          if(ctx.configCompare)ctx.configCompare.from=name
          render(ctx)})
      profile.title='Preview local configuration. The running process is unchanged.'
      bar.append(profile)
    }
    const content=ctx.tab==='database'?databaseView(ctx):ctx.tab==='runtime'&&index.ready?runtimeView(ctx):sourceView(ctx)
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

  // Keep the initial editor location separate from the dialog's navigation.
  // A background index must never steal focus after the user changes tabs.
  function anchorAtEditor(ctx,anchor) {
    if(!anchor||ctx.tab!==anchor.tab||ctx.entry||ctx.db.info||ctx.db.source||ctx.busy)return
    const {index}=ctx,{path,offset,lineEnd}=anchor
    const nearest=entries=>{
      let prior=null,first=null
      for(const item of entries)if(item.path===path) {
        if(!first||item.start<first.start)first=item
        if(item.start<=lineEnd&&(!prior||item.start>prior.start))prior=item
      }
      return prior||first
    }
    if(ctx.tab==='requests') {
      ctx.entry=index.requests.find(item=>item.path===path&&item.until>offset)||nearest(index.requests)
    } else if(ctx.tab==='database') {
      const entity=nearest(index.entities),migration=nearest(index.tables)
      ctx.db.source=migration||(entity?entityEntry(entity):null)
    } else if(ctx.tab==='routes') {
      const route=nearest(index.routes),property=nearest(index.properties),bean=nearest(index.beans)
      const method=nearest(index.beans.filter(bean=>bean.path===path&&bean.queries).flatMap(bean=>bean.queries))
      const repository=method&&index.beans.find(item=>item.path===path&&item.queries?.includes(method))
      if(repository&&method.start<=lineEnd&&(!route||route.start<method.start)&&(!bean||bean.start<method.start)) {
        ctx.tab='beans';ctx.entry=repository;ctx.repositorySelection.set(repository,repository.queries.indexOf(method))
      } else if(route)ctx.entry=route
      else if(property){ctx.tab='properties';ctx.entry=property}
      else if(bean&&(bean.role!=='SpringBootApplication'||!index.routes.length)){ctx.tab='beans';ctx.entry=bean}
    }
  }
  async function open(id,atEditor=true) {
    const space=S.space
    const frame=box('svc-frame'),status=small(),stop=button('Cancel',()=>cancel(ctx),'soft','stop')
    const ctx={space,frame,status,stop,session:uid(),index:createIndex(),tab:id==='database'?'database':id==='httpClient'?'requests':'routes',
      draft:{draft:true,verb:'ANY',name:'Scratch request',path:'',start:-1,module:''},
      entry:null,back:[],filters:{},search:new WeakMap(),repositorySelection:new WeakMap(),requests:new Map(),environments:new Map(),collections:new Map(),profile:'',busy:'',db:emptyDatabase(),
      alive:()=>S.space===space&&dialog.open&&frame.isConnected}
    const path=activePath(),source=current()?.source
    const offset=source&&atEditor?S.active.range().start:0
    const endOfLine=source?.indexOf('\n',offset)
    const anchor=path&&source&&atEditor?{tab:ctx.tab,path,offset,lineEnd:endOfLine<0?source.length:endOfLine}:null
    stop.hidden=true
    // Source navigation ordinarily closes this transient workspace. Keep
    // the live session intact until the user explicitly discards staged data.
    const close=()=>ctx.leave()
    const footer=box('modalFoot',status,grow(),stop,labButton(ctx),button('Close',close,'secondary'))
    modal('Spring Boot, HTTP & Database',frame,footer,'svc-dialog')
    const cancelClose=e=>{
      if(ctx.db.work&&(ctx.db.commits||ctx.db.pending||ctx.busy)){
        e.preventDefault()
        if(ctx.resume)ctx.resume(false)
        else ctx.leave()
      }
    }
    dialog.addEventListener('cancel',cancelClose)
    dialog.querySelector('.modalTitle button').replaceWith(ib('Close dialog','x',close))
    ctx.leave=async()=>{
      if(!ctx.alive()||ctx.resume)return false
      if(ctx.db.work&&(ctx.db.commits||ctx.db.pending||ctx.busy)) {
        const answer=await new Promise(resolve=>{
          const focus=document.activeElement
          const keep=button('Keep working',()=>ctx.resume(false),'secondary')
          const question=box('modalFoot',small('Closing discards the private copy, including pending changes.'),grow(),keep,
            button('Discard and close',()=>ctx.resume(true),'primary'))
          ctx.resume=accepted=>{
            ctx.resume=null
            frame.inert=false
            question.replaceWith(footer)
            if(!accepted&&focus?.isConnected)focus.focus({preventScroll:true})
            resolve(accepted)
          }
          frame.inert=true
          footer.replaceWith(question)
          keep.focus({preventScroll:true})
        })
        if(!answer||!ctx.alive())return false
      }
      closeDialog()
      return true
    }
    finishDialog=()=>{
      dialog.removeEventListener('cancel',cancelClose)
      ctx.resume?.(false)
      ctx.scanner?.stop()
      ctx.opening?.dispose()
      ctx.sqlSession?.dispose()
      if(ctx.nativeOpened)nativeCall(ctx,'close').catch(()=>{})
      ctx.requests.clear();ctx.collections.clear();ctx.environments.clear();ctx.runtime?.reports.clear()
      retainSchemaHints(ctx)
      ctx.db=emptyDatabase()
      frame.replaceChildren()
    }
    render(ctx)
    try {await scan(ctx)}
    catch(error) {
      ctx.error='Could not complete the source index. '+errorText(error)
      ctx.index.ready=true;ctx.index.partial=true
    }
    if(ctx.alive()) {
      anchorAtEditor(ctx,anchor)
      render(ctx)
    }
  }

  return {open,schemaHints}
})()
