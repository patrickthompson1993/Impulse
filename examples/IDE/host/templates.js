// Data only. A template cannot execute a script, read files or expand an
// environment variable. Offsets here and in EditBuffer are UTF-16.
const templateLang=path=>path&&isSource(path)?'cradle':/\.java$/i.test(path)?'java':/\.kts?$/i.test(path)?'kotlin':pluginLanguages.get(path)?.tag||''
const templateDefaults=new Map(),templateLists=new Map()
if(typeof window!=='undefined')window.addEventListener('storage',e=>{
  if(!e.key||e.key.startsWith('cradle.ide.templates.'))templateLists.clear()
})
function templateCatalog(lang){
  if(templateLists.has(lang))return templateLists.get(lang)
  if(!templateDefaults.has(lang))templateDefaults.set(lang,lang==='cradle'?templates:cr('language.catalog',lang))
  const mine=storage.get('templates.'+lang,[])
  const list=Array.isArray(mine)?mine.filter(t=>t&&typeof t.label==='string'&&typeof t.detail==='string'&&typeof t.body==='string').slice(0,200):[]
  const names=new Set(list.map(t=>t.label))
  const items=[...list.map(t=>({...t,custom:true})),...templateDefaults.get(lang).filter(t=>!names.has(t.label))]
  items.push(...plugins.catalog(lang,new Set(items.map(t=>t.label))))
  templateLists.set(lang,items)
  return items
}
function compileTemplate(body,indent='',selection='',tab=4){
  if(!body.trim())throw Error('Give the template some code.')
  if(body.length>16000)throw Error('A template can contain up to 16,000 characters.')
  body=body.replace(/\r\n?/g,'\n').replace(/^(?: {4})+/gm,s=>' '.repeat(s.length/4*tab))
  const markers=/\\\$|\$\{([1-9]\d?):([^}\n]*)\}|\$(\d{1,2})(?!\d)|\$SELECTION\b/g
  const defaults=new Map(),seen=new Set(),fields=[]
  for(const m of body.matchAll(markers)){
    if(!m[1])continue
    const key=Number(m[1])
    if(defaults.has(key))throw Error('Field '+key+' has two defaults. Link later uses with $'+key+'.')
    defaults.set(key,m[2])
  }
  let pos=0,text='',final=-1
  for(const m of body.matchAll(markers)){
    const part=body.slice(pos,m.index).replaceAll('\n','\n'+indent)
    text+=part;pos=m.index+m[0].length
    if(m[0]==='\\$'){text+='$';continue}
    if(m[0]==='$SELECTION'){
      const prefix=text.slice(text.lastIndexOf('\n')+1).match(/^\s*/)[0]
      text+=selection.replaceAll('\n','\n'+prefix)
      if(text.length>2000000)throw Error('Select a smaller block to surround.')
      continue
    }
    const key=Number(m[1]||m[3])
    if(!key){
      if(final!==-1)throw Error('Use $0 once to mark where editing ends.')
      final=text.length;continue
    }
    const value=defaults.get(key)||''
    fields.push({start:text.length,end:text.length+value.length,key,mirror:seen.has(key)})
    if(fields.length>256)throw Error('A template can contain up to 256 field references.')
    text+=value;seen.add(key)
  }
  text+=body.slice(pos).replaceAll('\n','\n'+indent)
  if(final===-1)final=text.length
  if(fields.length)fields.push({start:final,end:final,key:0,final:true})
  return {text,fields,final}
}
if(typeof module!=='undefined'&&module.exports)module.exports={compileTemplate}
function templateStops(fields){
  return fields.filter(f=>!f.mirror).sort((a,b)=>(a.key||Infinity)-(b.key||Infinity))
}
function insertTemplate(pane,item,start,end){
  const doc=pane.doc,line=doc.source.slice(doc.starts[doc.row(start)],start)
  const indent=line.match(/^\s*/)[0]
  const selected=doc.source.slice(start,end)
  const include=item.body.includes('$SELECTION')
  const selection=include?selected.split('\n').map((s,i)=>i&&s.startsWith(indent)?s.slice(indent.length):s).join('\n'):''
  const parsed=compileTemplate(item.body,indent,selection,S.prefs.indent)
  const fields=parsed.fields.map(f=>({...f,start:f.start+start,end:f.end+start}))
  const first=templateStops(fields)[0]||spanAt(start+parsed.final)
  pane.edit(start,end,parsed.text,spanAt(first.start,first.end))
  pane.fields=fields
  pane.select(first.start,first.end)
}
// Replace all mirrors in one buffer operation. Previous fields remain
// reachable via Shift+Tab even after variable-width or multiline edits.
function fieldChange(fields,source,start,end,text,after){
  const active=fields.find(f=>!f.mirror&&!f.final&&start>=f.start&&end<=f.end)
  if(!active)return null
  const delta=text.length-(end-start)
  const replacements=[{start,end,text,field:active}]
  if(active.key){
    const value=source.slice(active.start,start)+text+source.slice(end,active.end)
    for(const f of fields)if(f.mirror&&f.key===active.key)replacements.push({start:f.start,end:f.end,text:value,field:f})
  }
  replacements.sort((a,b)=>a.start-b.start||fields.indexOf(a.field)-fields.indexOf(b.field))
  const left=replacements[0].start,right=replacements.at(-1).end
  let pos=left,insert='',shift=0,offset=0
  const indices=new Map(fields.map((f,i)=>[f,i]))
  for(const r of replacements){
    if(r.start<pos)return null
    if(r.field===active)offset=shift
    insert+=source.slice(pos,r.start)+r.text
    shift+=r.text.length-(r.end-r.start);pos=r.end
  }
  const next=fields.map(f=>{
    let d=0
    for(const r of replacements)if(r.field!==f&&r.end<=f.start&&(r.start<f.start||indices.get(r.field)<indices.get(f)))d+=r.text.length-(r.end-r.start)
    return {...f,start:f.start+d,end:f.end+d+((f===active||f.mirror&&f.key===active.key)?delta:0)}
  })
  return {start:left,end:right,text:insert,after:spanAt(after.start+offset,after.end+offset),next,mirrored:replacements.length>1}
}
function nextTemplateStop(pane,reverse){
  const {start,end}=pane.range(),stops=templateStops(pane.fields)
  const index=stops.findIndex(f=>!f.final&&f.start<=start&&f.end>=end)
  const next=stops[reverse?Math.max(0,index-1):index+1]
  if(next&&!next.final){pane.select(next.start,next.end);return}
  let done=(next||stops.at(-1))?.end??end
  if(!next?.final&&pane.doc.source[done]===')')done++
  pane.fields=[];pane.select(done)
}
function expandAbbreviation(pane){
  const {start,end}=pane.range(),doc=pane.doc
  if(start!==end||!hasLanguage(doc.path)&&!pluginLanguages.get(doc.path))return false
  const prefix=doc.source.slice(doc.starts[doc.row(start)],start).trimStart()
  if(!prefix||prefix.length>52||/\w/.test(doc.source[start]||''))return false
  const item=templateCatalog(templateLang(doc.path)).find(t=>t.label===prefix&&!t.body.includes('$SELECTION'))
  if(!item)return false
  insertTemplate(pane,item,start-prefix.length,start)
  return true
}
function showTemplateLibrary(wrap=false){
  const pane=S.active,doc=pane?.doc,lang=templateLang(doc?.path)
  if(!lang)return notify('Open a file with template support.')
  const {start,end}=pane.range(),rev=doc.rev
  if(wrap&&start===end)return notify('Select an expression or block of code to surround.')
  const selection=doc.source.slice(start,end)
  const labelInput=field('Abbreviation','','Short name'),description=field('Description','','Description')
  const search=field('Filter templates','','Search templates')
  const body=el('textarea','tplBody')
  body.setAttribute('aria-label','Template source')
  body.spellcheck=false
  const preview=box('tplPreview'),report=small(''),list=box('tplList')
  const save=button('Save template',persist,'secondary','save')
  const remove=ib('Delete personal template','trash',forget)
  const insert=button(wrap?'Surround':'Insert',apply,'primary','code')
  const add=ib('New template','plus',()=>select(null))
  const left=box('tplLeft',row(search,add),list)
  const editor=box('tplEditor',box('tplMeta',labelInput,description),body,
    small('${1:name} adds a field. $1 repeats it. $0 places the cursor. $SELECTION wraps selected code.'),
    row(label('Preview'),grow(),report),preview)
  let chosen=null,items=[]
  function item(){return {label:labelInput.value.trim(),detail:description.value.trim(),body:body.value}}
  function select(t){
    chosen=t
    labelInput.value=t?.label||''
    description.value=t?.detail||''
    body.value=t?.body??(wrap? '${1:abs}($SELECTION)$0':(lang==='cradle'?'const ${1:answer} = ${2:42}$0':lang==='java'?'int ${1:value} = ${2:42};$0':'val ${1:value} = ${2:42}$0'))
    remove.hidden=!t?.custom
    for(const b of list.children)b.setAttribute('aria-pressed',String(b.dataset.label===t?.label))
    render()
    if(!t){labelInput.focus();labelInput.select()}
  }
  function draw(prefer){
    const q=search.value.trim().toLowerCase()
    items=templateCatalog(lang).filter(t=>t.body.includes('$SELECTION')===wrap&&(t.label+' '+t.detail).toLowerCase().includes(q))
    list.replaceChildren()
    for(const t of items){
      const b=button('',()=>select(t),'navOption')
      b.append(box('navText',span('',t.label),small(t.detail||'Personal template')))
      if(t.custom)b.append(icon('pencil'))
      b.dataset.label=t.label;list.append(b)
    }
    if(!items.length)list.append(box('navEmpty','No templates found'))
    select(items.find(t=>t.label===prefer)||items[0]||null)
  }
  function render(){
    const data=item()
    try{
      if(wrap!==data.body.includes('$SELECTION'))throw Error(wrap?'Include $SELECTION in the template.':'Use Surround with for $SELECTION templates.')
      const result=compileTemplate(data.body,'',selection,S.prefs.indent)
      preview.replaceChildren(highlighted(result.text.slice(0,5000),doc.path))
      const n=result.fields.filter(f=>!f.mirror&&!f.final).length
      report.textContent=n+' editable '+(n===1?'field':'fields')
      insert.disabled=false;save.disabled=!data.label
    }catch(error){
      report.textContent='';preview.replaceChildren(span('danger',errorText(error)))
      save.disabled=insert.disabled=true
    }
  }
  function write(values,selectName){
    if(values.length>200||!storage.set('templates.'+lang,values)){report.textContent='Template storage is full.';return}
    templateLists.delete(lang)
    search.value='';draw(selectName)
  }
  function persist(){
    const data=item()
    if(!/^[a-zA-Z_][a-zA-Z_0-9 -]{0,49}$/.test(data.label)){report.textContent='Use 1–50 letters, digits, spaces or dashes.';return}
    const personal=templateCatalog(lang).filter(t=>t.custom&&t.label!==data.label)
    write([data,...personal],data.label)
    if(chosen?.custom&&chosen.label===data.label)report.textContent='Saved on this device'
  }
  function forget(){
    const mine=templateCatalog(lang).filter(t=>t.custom&&t.label!==chosen?.label)
    write(mine,chosen?.label)
  }
  function apply(){
    if(doc!==pane.doc||rev!==doc.rev){closeDialog();notify('The file changed. Select an insertion point again.');return}
    closeDialog();insertTemplate(pane,item(),start,end)
  }
  body.oninput=labelInput.oninput=description.oninput=render
  search.oninput=()=>{draw();search.focus()}
  search.onkeydown=e=>{if(e.key==='Enter'&&items.length&&!insert.disabled){e.preventDefault();apply()}}
  const title=wrap?'Surround with':'Live templates'
  const footer=box('modalFoot',remove,small('Tab / Shift+Tab move between fields'),grow(),save,insert)
  modal(title+' · '+({java:'Java',kotlin:'Kotlin',cradle:'Cradle'})[lang],box('tplLibrary',left,editor),footer,'templateDialog')
  draw();search.focus()
}
