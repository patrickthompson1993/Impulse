// SPDX-License-Identifier: Apache-2.0
// A checked Cradle Syntax is a small table of literal words and delimiters.
// All matching, navigation and completion are local to this editor. No project
// text goes back into the plugin, even during a multiline scan.
const pluginLanguages=(()=>{
  let byExtension=new Map(),documents=new WeakMap()
  function language(item){
    const spec=item.syntax,words=new Map(),heads=new Map()
    for(const [kind,color] of [['keywords','kw'],['types','type'],['literals','num'],['classes','kw'],['functions','kw']]){
      for(const name of spec[kind]){
        words.set(name,color)
        if(kind==='classes'||kind==='functions')heads.set(name,kind==='classes'?'class':'function')
      }
    }
    const name=item.manifest.language
    return {id:item.id,name,tag:name.toLowerCase(),spec,words,heads}
  }
  function plan(items){
    const next=new Map()
    for(const item of items){
      if(!item.enabled||item.error||!item.syntax)continue
      const lang=language(item)
      for(const ext of item.extensions){
        const before=next.get(ext)
        if(before)throw Error('Only one syntax provider can handle .'+ext+'. Disable '+before.id+' or '+item.id+' first.')
        next.set(ext,lang)
      }
    }
    return next
  }
  function install(next){
    if(!next.size&&!byExtension.size)return false
    byExtension=next;documents=new WeakMap()
    return true
  }
  function get(path){
    if(!byExtension.size||!path)return null
    const off=path.lastIndexOf('.')
    return off<0?null:byExtension.get(path.slice(off+1).toLowerCase())||null
  }
  const letter=c=>c>=65&&c<=90||c>=97&&c<=122||c===95
  const digit=c=>c>=48&&c<=57
  function scan(lang,text,state=''){
    const {words,heads,spec:{comment,blockOpen,blockClose,quotes}}=lang
    const tokens=[],size=text.length
    let head='',i=0
    // State is a comment depth, a multiline quote delimiter or empty.
    while(i<size){
      const start=i,c=text.charCodeAt(i),ch=text[i]
      let color='',declaration=''
      if(typeof state==='number'||!state&&blockOpen&&text.startsWith(blockOpen,i)){
        if(!state){state=1;i+=blockOpen.length}
        color='comment'
        if(lang.tag==='rust'){
          while(i<size){
            if(text.startsWith(blockClose,i)){
              i+=blockClose.length
              if(!--state){state='';break}
            }else if(text.startsWith(blockOpen,i)){state++;i+=blockOpen.length}
            else i++
          }
        }else{
          const end=text.indexOf(blockClose,i)
          if(end<0)i=size
          else{state='';i=end+blockClose.length}
        }
      }else if(!state&&comment&&text.startsWith(comment,i)){
        i=size;color='comment'
      }else if(!state&&lang.tag==='rust'&&ch==="'"&&letter(text.charCodeAt(i+1))&&text[i+2]!=="'"){
        // A lifetime such as 'a is not the start of a character literal.
        ++i;color='tag'
        while(i<size&&(letter(text.charCodeAt(i))||digit(text.charCodeAt(i))))i++
      }else if(state||quotes.includes(ch)){
        let delimiter=state
        if(!state){
          delimiter=lang.tag==='python'&&text.startsWith(ch.repeat(3),i)?ch.repeat(3):ch
          if(delimiter.length>1||ch.charCodeAt(0)===96)state=delimiter
          i+=delimiter.length
        }
        color='str';head=''
        while(i<size){
          if(text[i]==='\\'){i=Math.min(size,i+2);continue}
          if(text.startsWith(delimiter,i)){i+=delimiter.length;state='';break}
          i++
        }
      }else if(c<=32){
        do{i++}while(i<size&&text.charCodeAt(i)<=32)
      }else if(letter(c)){
        do{i++}while(i<size&&(letter(text.charCodeAt(i))||digit(text.charCodeAt(i))))
        const word=text.slice(start,i)
        if(head){declaration=head;color=head==='class'?'type':'fn';head=''}
        else if(words.has(word)){color=words.get(word);head=heads.get(word)||''}
        else color=text[i]==='('?'fn':text[start-1]==='.'?'field':c>=65&&c<=90?'type':'id'
      }else if(digit(c)){
        do{i++}while(i<size&&(digit(text.charCodeAt(i))||text[i]==='_'||text[i]==='.'&&digit(text.charCodeAt(i+1))))
        head='';color='num'
      }else{
        color='()[]{}.,;:'.includes(ch)?'punc':'op'
        head='';i++
      }
      tokens.push({start,end:i,color,declaration})
    }
    return {tokens,state}
  }
  // Keep cheap boundary states and declarations per line, tokens for just
  // the viewport. A single edit propagates only while it changes the next
  // line's input state. Batched edits coalesce into one dirty interval.
  function cache(lang,doc){
    let data=documents.get(doc)
    if(!data||data.lang!==lang||data.rev!==doc.rev){
      data={lang,rev:doc.rev,rows:[],size:doc.starts.length,dirty:0,last:-1,recent:new Map(),definitions:null}
      documents.set(doc,data)
    }
    return data
  }
  function changed(doc,first,last){
    const data=documents.get(doc)
    if(!data)return
    if(data.rev!==doc.rev-1){documents.delete(doc);return}
    if(data.dirty<data.rows.length)data.last=Math.max(data.last,data.dirty)
    const delta=doc.starts.length-data.size
    data.rev=doc.rev;data.size=doc.starts.length;data.definitions=null
    // Align the old end-of-edit state with the new last line. Retaining
    // this one boundary lets a newline converge without rescanning the tail.
    if(first<data.rows.length){
      const prev=last-delta
      if(prev>=data.rows.length)data.rows.length=first
      else if(delta>0)data.rows=data.rows.slice(0,first).concat(new Array(delta),data.rows.slice(first))
      else if(delta<0)data.rows.splice(first,-delta)
    }
    data.dirty=Math.min(data.dirty,first)
    data.last=Math.max(last,data.last+(data.last>=first?delta:0))
    for(const row of data.recent.keys())if(row>=first)data.recent.delete(row)
  }
  function ensure(data,doc,row){
    const {rows,lang}=data
    let tokens
    while(data.dirty<=row){
      const n=data.dirty++,text=doc.line(n),prev=rows[n]
      const result=scan(lang,text,n?rows[n-1].state:'')
      let decls=null
      for(const t of result.tokens)if(t.declaration){
        if(!decls)decls=[]
        decls.push({name:text.slice(t.start,t.end),at:t.start,kind:t.declaration,signature:text.trim().slice(0,240)})
      }
      rows[n]={state:result.state,decls}
      if(n===row)tokens=result.tokens
      if(n>=data.last&&prev&&prev.state===result.state)data.dirty=rows.length
    }
    if(data.dirty>=rows.length)data.last=-1
    return tokens
  }
  function line(data,doc,row){
    const {lang,rows,recent}=data
    if(recent.has(row))return recent.get(row)
    const result=ensure(data,doc,row)||scan(lang,doc.line(row),row?rows[row-1].state:'').tokens
    if(recent.size>=192)recent.delete(recent.keys().next().value)
    if(result.length<=1024)recent.set(row,result)
    return result
  }
  function tokens(lang,doc,row,text){
    return doc.starts&&doc.line(row)===text?line(cache(lang,doc),doc,row):scan(lang,text).tokens
  }
  function definitions(doc){
    const lang=get(doc?.path)
    if(!lang)return []
    const data=cache(lang,doc)
    if(data.definitions)return data.definitions
    ensure(data,doc,doc.starts.length-1)
    const list=[]
    for(let row=0;row<data.rows.length;row++){
      const decls=data.rows[row].decls
      if(!decls)continue
      for(const {name,at,kind,signature} of decls){
        const start=doc.starts[row]+at
        list.push({name,start,end:start+name.length,line:row+1,path:doc.path,kind,signature})
      }
    }
    return data.definitions=list
  }
  function wordAt(doc,pos){
    const lang=get(doc.path),word=getWord(doc.source,pos),row=doc.row(pos)
    const offset=word.start-doc.starts[row]
    const token=line(cache(lang,doc),doc,row).find(t=>t.start<=offset&&offset<t.end)
    if(token&&(token.color==='str'||token.color==='comment'))return null
    return word
  }
  function complete(doc,pos){
    const lang=get(doc.path),range=wordAt(doc,pos)
    if(!range)return {items:[],suppress:true}
    const prefix=doc.source.slice(range.start,pos),needle=prefix.toLowerCase()
    const items=[],seen=new Set()
    let hover=null
    const add=(label,kind,detail)=>{
      if(seen.has(label)||!label.toLowerCase().startsWith(needle))return
      seen.add(label)
      const option={label,insert:label,kind,detail,documentation:lang.name+' · '+lang.id+' · active file'}
      if(label===range.word)hover=option
      if(items.length<110)items.push(option)
    }
    for(const symbol of definitions(doc))add(symbol.name,symbol.kind==='class'?'type':'function',symbol.signature)
    for(const [name,color] of lang.words)add(name,color==='kw'?'keyword':color==='type'?'type':'literal',lang.name+' · '+name)
    return {items,prefix,range,hover}
  }
  function symbol(doc,position,id){
    const name=wordAt(doc,position)?.word
    if(!name)return notify('Select an identifier outside comments and strings.')
    const lang=get(doc.path),data=cache(lang,doc)
    if(id==='references'){
      const sites=[]
      for(let row=0;row<doc.starts.length;row++){
        const text=doc.line(row)
        for(const t of line(data,doc,row)){
          if(!['id','field','type','fn'].includes(t.color)||text.slice(t.start,t.end)!==name)continue
          const start=doc.starts[row]+t.start
          sites.push({path:doc.path,line:row+1,start,end:start+name.length})
        }
      }
      S.usages=sites
      showPanel('bottom','usages',true)
      notify(sites.length+' name matches in the active file, including declarations. Scope and types are unchecked.')
      return
    }
    const defs=definitions(doc).filter(s=>s.name===name)
    if(!defs.length)return notify('No declaration of '+name+' in this '+lang.name+' file.')
    if(id==='definition'&&defs.length===1)return navigate(defs[0])
    const list=box('modalBody stack symbolView',small(lang.name+' · '+doc.path+' · file declarations'))
    for(const def of defs)list.append(button(def.line+'   '+def.signature,()=>{closeDialog();navigate(def)},'soft','link'))
    modal(name,list,box('modalFoot',small('Matches names in this file. Scope and types are unchecked.'),grow(),button('Close',closeDialog,'primary')))
  }
  function preview(item,source,output){
    const lang=language(item)
    output.replaceChildren()
    let state=''
    const lines=source.split('\n')
    for(const [index,text] of lines.entries()){
      const result=scan(lang,text,state)
      state=result.state
      if(index)output.append('\n')
      for(const {start,end,color} of result.tokens){
        const word=text.slice(start,end)
        output.append(color?span('tok-'+color,word):word)
      }
    }
  }
  return {get,plan,install,tokens,definitions,changed,complete,symbol,preview}
})()
