// SPDX-License-Identifier: Apache-2.0
// Impulse package format v1. The editor and the command line import this
// module. Source text is the only executable input and is compiled as Cradle.
const pluginSDK=(()=>{
  const format='impulse.plugins.1',limit=65536,packLimit=3*1024*1024,max=16
  const validID=/^[a-z][a-z0-9-]{0,39}$/
  const utf8=new TextEncoder()
  const gate=(ok,message)=>{if(!ok)throw Error(message)}
  const shape=(value,fields)=>!!value&&typeof value==='object'&&!Array.isArray(value)
    &&Object.keys(value).length===fields.length&&fields.every(key=>Object.hasOwn(value,key))
  function sourceText(value){
    gate(typeof value==='string'&&value&&utf8.encode(value).length<=limit&&
      !value.includes('\0')&&!/[\uD800-\uDFFF]/u.test(value),'Use a UTF-8 Cradle file up to 64 KiB.')
    return value
  }
  async function digest(text){
    gate(globalThis.crypto?.subtle,'Open the local app or a secure browser tab to verify plugin files.')
    const bytes=await crypto.subtle.digest('SHA-256',utf8.encode(text))
    return [...new Uint8Array(bytes)].map(v=>v.toString(16).padStart(2,'0')).join('')
  }
  function textField(value,label,max){
    gate(typeof value==='string'&&value.trim()&&value.length<=max&&!/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value),
      'Give '+label+' between 1 and '+max+' printable characters.')
  }
  // Grammar contributions contain data only. Nothing in these records is
  // treated as executable code, a regular expression, markup or a CSS name.
  function checkSyntax(syntax,language,cr){
    if(!syntax)return []
    const extensions=cr('plugins.syntaxTargets',language)
    gate(extensions.length,'Choose one supported syntax language such as Python or Rust. Built-in analyzers are reserved.')
    const seen=new Set()
    for(const field of ['functions','classes','keywords','types','literals']){
      const words=syntax[field]
      gate(Array.isArray(words)&&words.length<=256,'Use up to 256 names in '+field+'.')
      for(const word of words){
        gate(typeof word==='string'&&/^[a-zA-Z_]\w{0,63}$/.test(word),'Use short identifier names in '+field+'.')
        gate(!seen.has(word),'Declare '+word+' only once across syntax lists.')
        seen.add(word)
      }
    }
    gate(seen.size&&seen.size<=512,'Declare between 1 and 512 names in your syntax lists.')
    const {comment,blockOpen,blockClose,quotes}=syntax
    gate([comment,blockOpen,blockClose].every(s=>typeof s==='string'&&/^[!#%&()*+,\-./:;<=>?@\[\\\]^_{|}~]{0,4}$/.test(s)),
      'Use up to four punctuation characters per comment marker.')
    gate(!!blockOpen===!!blockClose,'Give both the opening and closing block comment markers.')
    gate(!comment||!blockOpen||(!comment.startsWith(blockOpen)&&!blockOpen.startsWith(comment)),
      'Give line and block comments distinct opening markers.')
    gate(typeof quotes==='string'&&/^["'\x60]{0,3}$/.test(quotes)&&new Set(quotes).size===quotes.length,
      'Use a combination of single quotes, double quotes and backticks.')
    return extensions
  }
  function checked(source,info,cr,compileTemplate){
    sourceText(source)
    const {manifest:m,passed,checks,runs,snippets}=info
    const policy=cr('plugins.review',m,passed,runs,checks,snippets.length,info.panels,info.completes||info.hovers,!!info.syntax)
    gate(!policy.message,policy.message)
    gate(!m.actions.some(a=>a.kind==='view')||info.views,'Export view to handle your visual actions.')
    gate(validID.test(m.id),'Use a lowercase plugin ID starting with a letter, up to 40 letters, digits or dashes.')
    textField(m.name,'the name',55);textField(m.description,'the description',300)
    textField(m.version,'the version',28);textField(m.language,'the language',28)
    for(const action of m.actions){
      gate(validID.test(action.id),'Action IDs use lowercase letters, digits or dashes. Start with a letter.')
      textField(action.title,'the action title',72)
    }
    const extensions=checkSyntax(info.syntax,m.language,cr)
    if(!extensions.length&&(info.completes||info.hovers))gate(m.language==='*'||m.language.split('|').every(part=>/^(cradle|java|kotlin)$/i.test(part.trim())),
      'Language helpers target Cradle, Java, Kotlin or *.')
    if(snippets.length){
      gate(extensions.length||['cradle','java','kotlin','*'].includes(m.language.toLowerCase()),'Templates target Cradle, Java, Kotlin or *.')
      const labels=new Set()
      for(const t of snippets){
        gate(/^[A-Za-z_]\w{0,40}$/.test(t.label)&&!labels.has(t.label),'Each template needs a unique short identifier.')
        textField(t.detail,'the completion detail',140)
        gate(!t.body.includes('\0'),'A template contains binary data.')
        compileTemplate(t.body);labels.add(t.label)
      }
    }
    const access=cr('plugins.access',m,checks,snippets.length,info.completes,info.hovers,!!info.syntax)
    return {...info,source,id:m.id,policy,access,extensions,enabled:true}
  }

  // This function runs for every redraw, even for installed and previously
  // tested plugins. The drawings, line targets and event IDs may have changed.
  function view(result,lines,cr){
    gate(shape(result,['title','state','widgets']),'Return a View with title, state and widgets.')
    const {title,state,widgets}=result
    textField(title,'the view title',100)
    gate(typeof state==='string'&&utf8.encode(state).length<=4096&&!state.includes('\0'),'Keep view state under 4 KiB.')
    gate(Array.isArray(widgets)&&widgets.length<=128,'Use at most 128 widgets.')
    const ids=new Set(),nodes=new Set()
    let points=0
    for(const w of widgets){
      gate(shape(w,['id','kind','label','value','tone','line','data']),'Return a Widget record for each item.')
      gate(typeof w.id==='string'&&validID.test(w.id)&&!ids.has(w.id),'Choose distinct lowercase widget IDs, up to 40 letters, digits or dashes.')
      ids.add(w.id)
      textField(w.label,'the label on '+w.id,140)
      gate(typeof w.value==='string'&&w.value.length<=1000&&!/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(w.value),
        'Use one printable line of value text on '+w.id+'.')
      gate(typeof w.kind==='string'&&typeof w.tone==='string'&&Number.isSafeInteger(w.line)&&Array.isArray(w.data)&&w.data.length<=256&&
        w.data.every(v=>Number.isFinite(v)&&Math.abs(v)<=1e12),'Check the line and data on '+w.id+'. Use up to 256 finite numbers per widget.')
      points+=w.data.length
      if(w.kind==='node')nodes.add(w.id)
    }
    gate(points<=2048&&nodes.size<=48,'Limit each view to 2,048 values and 48 diagram nodes.')
    const issues=cr('plugins.checkWidgets',widgets,lines)
    for(const [i,w] of widgets.entries()){
      gate(!issues[i],w.id+' · '+issues[i])
      if(w.kind==='edge')gate(nodes.has(w.label)&&nodes.has(w.value)&&w.label!==w.value,
        w.id+' · Set label and value to two different node IDs.')
    }
    return result
  }
  function size(n){gate(n>0&&n<=max,'Choose between 1 and 16 plugins.')}
  function distinct(items){
    size(items.length)
    gate(new Set(items.map(it=>it.id)).size===items.length,'Each plugin ID can appear only once per pack.')
  }
  async function pack(items){
    distinct(items)
    const plugins=[]
    for(const item of [...items].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)){
      const {id,manifest:{version},source}=item
      plugins.push({id,version,sha256:await digest(sourceText(source)),source})
    }
    const data=JSON.stringify({format,plugins},null,2)+'\n'
    gate(utf8.encode(data).length<=packLimit,'This pack exceeds 3 MiB. Choose fewer plugins.')
    return data
  }
  async function unpack(text,validate){
    gate(typeof text==='string'&&utf8.encode(text).length<=packLimit,'Choose a plugin pack up to 3 MiB.')
    let data
    try{data=JSON.parse(text)}catch{throw Error('This plugin pack contains invalid JSON.')}
    gate(shape(data,['format','plugins'])&&data.format===format&&Array.isArray(data.plugins),'Choose an Impulse plugin pack in format impulse.plugins.1.')
    const {plugins}=data
    size(plugins.length)
    for(const entry of plugins){
      gate(shape(entry,['id','version','sha256','source'])&&typeof entry.id==='string'&&validID.test(entry.id)
        &&typeof entry.version==='string'&&typeof entry.sha256==='string'&&/^[\da-f]{64}$/.test(entry.sha256),
        'Invalid plugin record. Only the ID, version, source and SHA-256 checksum are allowed.')
      sourceText(entry.source)
    }
    distinct(plugins)
    // Verify the whole container before even compiling its first entry.
    for(const file of plugins){
      gate(await digest(file.source)===file.sha256,'Checksum mismatch for '+file.id+'. Ask for a fresh copy of this pack.')
    }
    const items=[]
    for(const {id,version,source,sha256} of plugins){
      const item=await validate(source)
      gate(item.id===id&&item.manifest.version===version,'The compiled ID or version differs from the pack entry for '+id+'.')
      items.push({...item,sha256})
    }
    return items
  }
  // Version ordering is advisory. Existing single-file plugins may use
  // nonnumeric labels. Never infer update precedence for those labels.
  function compare(before,after){
    if(before===after)return 'Same version, new source'
    const stable=/^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/
    if(!stable.test(before)||!stable.test(after))return 'Replace'
    const a=before.split('.').map(Number),b=after.split('.').map(Number)
    const first=a.findIndex((n,i)=>n!==b[i])
    return b[first]>a[first]?'Upgrade':'Downgrade'
  }
  return {validID,limit,max,packLimit,sourceText,textField,checked,view,pack,unpack,compare,digest}
})()
if(typeof module!=='undefined'&&module.exports)module.exports=pluginSDK
