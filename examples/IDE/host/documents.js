const defaults = {
  theme:'carbon',day:'light',night:'carbon',customThemes:[],font:14,spacing:1.65,indent:4,pairs:true,complete:true,highlight:true,
  minimap:false,inline:true,ligatures:false,verify:true,autoFix:true,sidebar:239,
  inspector:300,dock:205,outline:198,zoom:0.5,shortcuts:{},wrapOutput:true,reduced:false
}
const S = {
  prefs:{...defaults,...storage.get('settings',{})}, space:null, generation:0,
  panes:[], active:null, context:null, checked:null, lastGood:null,checkToken:0,
  symbols:[], problems:[], tests:[], container:null, selected:'', side:'explorer',
  trace:null, dock:null, maximizing:false, zen:false, history:[], forward:[],
  closed:[], expanded:new Set(), logs:[], usages:[], busy:false, commands:[],
  breakMode:false, debugger:null, currentLine:null, repl:[], console:[], runArgs:{},
  filter:'', git:null, result:null, secondary:null
}
const current=()=>S.active?.doc
const activePath=()=>current()?.path||''
const documents=()=>[...S.space.docs.values()]
const dirty=()=>documents().filter(d=>d.loaded&&d.dirty)
const actualFile=p=>typeof p==='string' && !p.includes('\0') && !p.includes('\\') &&
  p.split('/').every(n=>n!==''&&!n.startsWith('.')&&!['node_modules','target','vendor','__pycache__','build','out','gradle.properties','local.properties'].includes(n.toLowerCase())) &&
  /\.(?:cradle|md|json|txt|js|mjs|ts|css|html|svg|java|kt|kts|gradle|groovy|properties|toml|xml|cjs|jsx|tsx|yaml|yml|sql|http|rest|rs|swift|py|rb|sh|ps1)$/i.test(p)
const isSource=p=>p.endsWith('.cradle')
const disk=()=>!!S.space && ['native','folder','file'].includes(S.space.kind)
function safeName(path) {
  return !!path&&actualFile(path)&&path.length<512&&cr('projects.pathAllowed',path)
}
function sampleSpace(name='Pendulum',inputs=EMBED.starters[name]) {
  const docs=new Map()
  for(const [path,text] of Object.entries(inputs)) docs.set(path,new EditBuffer(path,text))
  const primary=name==='Live UI'?'Deck.cradle':name==='Website'?'views/index.html':name==='Pendulum'?'app/Motion.cradle':name==='IDE core'?'Frame.cradle':name==='Maven'?'app/src/main/java/dev/example/App.java':name==='Gradle'?'build.gradle.kts':[...docs.keys()].find(isSource)||[...docs.keys()].find(p=>/\/Main\.(java|kt)$/.test(p))
  return {name,kind:'local',docs,path:primary,root:'',id:'local:'+name}
}
// The overwhelming majority of files in a large workspace are unopened.
// Allocate editing state on first use, including optional navigation markers.
class PendingDocument {
  constructor(path,size=0,diskStamp=null){
    this.path=path;this.size=size;this.diskStamp=diskStamp
    this.rev=0;this.loaded=false
  }
  get breakpoints(){return this._breakpoints??=new Map()}
  get bookmarks(){return this._bookmarks??=new Set()}
}
function nativeSpace(data,previous) {
  if(!data?.root)return null
  const docs=new Map()
  for(const {path,size,diskStamp} of data.files) {
    const old=previous?.get(path)
    if(old)docs.set(path,old)
    else if(actualFile(path))docs.set(path,new PendingDocument(path,size,diskStamp))
  }
  if(data.truncated)notify('This folder exceeded the file limit. Open a smaller subfolder for complete results.')
  return {id:(windows?'windows:':'mac:')+data.root,kind:'native',name:data.name,path:data.path,root:data.root,docs,truncated:!!data.truncated,folders:new Set(data.folders||[])}
}
const stamp=f=>f.lastModified+':'+f.size
async function readDisk(space,path) {
  if(space.kind==='native')return nativeRequest(space,'read',{path})
  const item=space.handles.get(path)
  if(!item)throw Error('Missing file '+path)
  const file=typeof item.getFile==='function'?await item.getFile():item
  if(file.size>4*1024*1024)throw Error('Open a text file smaller than 4 MB.')
  const text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer())
  if(text.includes('\0'))throw Error('Binary data is not editable here.')
  return {text,version:stamp(file)}
}
// Each desktop call returns an ordered prefix. The native reader checks
// every file independently and stops at a byte budget, including on rescan.
async function readGroup(space,paths) {
  if(space.kind!=='native'||space.singleReads||paths.length<2)
    return Promise.allSettled(paths.map(path=>readDisk(space,path)))
  const out=[]
  while(out.length<paths.length) {
    const part=paths.slice(out.length,out.length+64)
    try {
      const {files}=await nativeRequest(space,'readBatch',{paths:part})
      if(!Array.isArray(files)||!files.length||files.length>part.length||
        files.some((file,i)=>file?.path!==part[i]||(!file.error&&(typeof file.text!=='string'||typeof file.version!=='string'))))
        throw Error('The project returned an invalid file batch.')
      for(const value of files)out.push(value.error?{status:'rejected',reason:Error(value.error)}:{status:'fulfilled',value})
    }catch(reason){
      if(/unknown.*operation|unsupported.*operation|unexpected.*readBatch/i.test(errorText(reason))){
        space.singleReads=true
        return out.concat(await Promise.allSettled(paths.slice(out.length).map(path=>readDisk(space,path))))
      }
      for(const path of part)out.push({status:'rejected',reason})
    }
  }
  return out
}
function beginLoad(space,path,buffer,promise) {
  buffer.loading=promise.then(({text,version,diskStamp,size})=>{
    if(space.docs.get(path)!==buffer||buffer.path!==path)throw Error(path+' changed during loading. Try again.')
    const doc=new EditBuffer(path,text,version)
    doc.size=size??buffer.size;doc.diskStamp=diskStamp||null
    if(buffer.loaded||buffer._breakpoints)doc.breakpoints=buffer.breakpoints
    if(buffer.loaded||buffer._bookmarks)doc.bookmarks=buffer.bookmarks
    space.docs.set(path,doc)
    if(typeof fileSearchState!=='undefined'&&fileSearchState?.space===space)releaseSearchBuffer(fileSearchState,buffer,doc)
    return doc
  }).finally(()=>{buffer.loading=null})
  return buffer.loading
}
async function loadDoc(path,space=S.space) {
  const buffer=space?.docs.get(path)
  if(!buffer)throw Error('Cannot find '+path)
  if(buffer.loaded)return buffer
  return buffer.loading||beginLoad(space,path,buffer,readDisk(space,path))
}
// Coalesce disk reads with foreground opens. Results keep the original order,
// including repeated paths and individual failures, without replacing edits.
async function loadDocs(paths,space=S.space) {
  const result=[]
  const stride=space?.kind==='native'?64:16
  for(let start=0;start<paths.length;start+=stride){
    const chunk=paths.slice(start,start+stride)
    const missing=[...new Set(chunk)].filter(path=>{
      const buffer=space?.docs.get(path)
      return buffer&&!buffer.loaded&&!buffer.loading
    })
    if(missing.length){
      const group=readGroup(space,missing)
      missing.forEach((path,i)=>beginLoad(space,path,space.docs.get(path),group.then(items=>{
        if(items[i].status==='rejected')throw items[i].reason
        return items[i].value
      })))
    }
    result.push(...await Promise.allSettled(chunk.map(path=>loadDoc(path,space))))
  }
  return result
}
async function allSources(space=S.space,limit=16*1024*1024) {
  const items=[...space.docs.keys()],out=Object.create(null)
  let total=0
  // Enforce a total even if the disk file grew after enumeration.
  for(const path of items){
    const d=await loadDoc(path,space)
    if((total+=enc.encode(d.source).length)>limit)throw Error('Over 16 MB of text. Choose a smaller folder for a whole-project operation.')
    out[path]=d.source
  }
  return out
}
async function readContext(path,space=S.space) {
  if(!path)return null
  const doc=await loadDoc(path,space)
  if(!isSource(path)&&fileName(path)!=='cradle.json')return null
  let folder=dirname(path)
  for(;;) {
    const manifest=folder+'cradle.json'
    if(space.docs.has(manifest)) {
      const raw=await loadDoc(manifest,space)
      let spec
      try {spec=JSON.parse(raw.source)} catch(e){throw Error(manifest+' · '+errorText(e))}
      if(!spec.projects||typeof spec.projects!=='object'||Array.isArray(spec.projects))throw Error('Expected a projects object in '+manifest)
      const pairs=Object.entries(spec.projects)
      if(!pairs.length||pairs.length>64)throw Error('Choose between 1 and 64 connected files in '+manifest)
      const byName=Object.create(null),byPath=Object.create(null)
      for(const [name,rel] of pairs) {
        if(!/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(name)||typeof rel!=='string'||!actualFile(rel)||!isSource(rel))throw Error('Invalid module or relative file path in '+manifest)
        const target=folder+rel
        if(Object.hasOwn(byPath,target))throw Error('Each module needs a different path in '+manifest)
        byName[name]=target;byPath[target]=name
      }
      if(path===manifest||byPath[path]){
        await Promise.all(Object.values(byName).map(item=>loadDoc(item,space)))
        return contextFor(manifest,byName,byPath,space)
      }
    }
    if(!folder)break
    folder=dirname(folder.slice(0,-1))
  }
  return contextFor(path,{'':path},{[path]:''},space)
}
function contextFor(path,byName,byPath,space) {
  const files=Object.create(null),sources=Object.create(null)
  for(const [name,p] of Object.entries(byName)) files[name]=sources[p]=space.docs.get(p).source
  const key=space.id+'|'+path
  return {path,key,byName,byPath,files,sources,generation:S.generation,
    revision:key+'|'+Object.values(byName).map(p=>p+':'+space.docs.get(p).rev).join('|')+
     '|'+(space.docs.get(path)?.rev||0)}
}
function initialPath(w) {
  if(w.path&&w.docs.has(w.path))return w.path
  const paths=[...w.docs.keys()]
  return paths.find(p=>/^(?:src\/|app\/)?main\.cradle$/i.test(p))||
    paths.find(p=>p==='cradle.json')||paths.find(isSource)||paths.find(p=>/(^|\/)Main\.(java|kt)$/.test(p))||paths.find(isJvm)||paths[0]||''
}

// Only virtual projects store source in IndexedDB. A disk project stays on
// disk. Layout preferences contain no source, command arguments or tokens.
let openedDatabase
async function database() {
  if(openedDatabase)return openedDatabase
  return openedDatabase=new Promise((resolve,reject)=>{
    const r=indexedDB.open('impulse-workspaces',1)
    r.onupgradeneeded=()=>r.result.createObjectStore('projects',{keyPath:'id'})
    r.onsuccess=()=>resolve(r.result)
    r.onerror=()=>reject(r.error)
  })
}
async function savedProjects(op='getAll',key) {
  const db=await database()
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('projects',op==='put'?'readwrite':'readonly')
    const req=tx.objectStore('projects')[op](...(key==null?[]:[key]))
    tx.oncomplete=()=>resolve(req.result)
    tx.onabort=()=>reject(tx.error)
    tx.onerror=()=>reject(tx.error)
  })
}
async function storeLocal(space,pairs,announce=true) {
  const labels=space.changedLabels
  const changes=new Map(pairs.map(([d,text])=>[d.path,text]))
  const files=Object.fromEntries([...space.docs].filter(([path,d])=>d.loaded&&(!d.fresh||changes.has(path)))
    .map(([path,d])=>[path,changes.get(path)??d.saved]))
  const history=Object.fromEntries([...space.docs].filter(([path])=>files[path]!=null)
    .map(([path,d])=>{
      // Include the exact bytes being saved, even if editing continues while
      // IndexedDB writes the project. Do not label a failed save in memory.
      let snapshots=d.history
      if(changes.has(path)&&snapshots[0]?.text!==changes.get(path))
        snapshots=[{title:'Saved',text:changes.get(path),time:Date.now()},...snapshots]
      return [path,snapshots.slice(0,d.source.length>200000?8:10)]
    }))
  await savedProjects('put',{id:space.id,name:space.name,path:space===S.space?activePath():initialPath(space),folders:[...foldersOf(space)],files,history,at:Date.now()})
  space.persisted=true
  storage.set('recent',space.id)
  if(labels===space.changedLabels)space.changedLabels=null
  if(announce&&typeof browserRelay!=='undefined')browserRelay.saved(space.id)
}
function restoreProject(data) {
  const next=sampleSpace(data.name,data.files)
  next.id=data.id;next.persisted=true;next.folders=new Set(data.folders||[])
  if(next.docs.has(data.path))next.path=data.path
  for(const [p,d] of next.docs)d.history=data.history?.[p]||[]
  return next
}
async function workspaceGuard() {
  const count=dirty().length
  if(!count)return true
  return confirmDialog('Leave this project?',count+' unsaved '+(count===1?'file has':'files have')+' changes. Save before leaving to keep your edits.','Discard and leave','Keep editing')
}
async function saveBrowser(space,doc,text) {
  let handle=space.handles.get(doc.path)
  if(handle) {
    const now=await readDisk(space,doc.path)
    if(now.version!==doc.version||now.text.replace(/\r\n?/g,'\n')!==doc.saved)throw Error('This file changed outside Impulse. Review the disk comparison before saving.')
  } else {
    if(!space.dir)throw Error('Use Save a copy to choose a destination.')
    let folder=space.dir
    const segs=doc.path.split('/'),name=segs.pop()
    for(const segment of segs)folder=await folder.getDirectoryHandle(segment,{create:true})
    try {await folder.getFileHandle(name);throw Error('A file already exists at '+doc.path)}
    catch(err){if(err.name!=='NotFoundError')throw err}
    handle=await folder.getFileHandle(name,{create:true})
    space.handles.set(doc.path,handle)
  }
  const stream=await handle.createWritable()
  try {await stream.write(text);await stream.close()}catch(err){await stream.abort().catch(()=>{});throw err}
  return stamp(await handle.getFile())
}
async function saveDocs(list,quiet=false) {
  const space=S.space,selected=list.filter(d=>d?.loaded&&d.dirty)
  if(!selected.length){
    if(space.kind==='local'&&(space.changedLabels||!space.persisted)){
      const first=!space.persisted
      await storeLocal(space,[],first)
      if(!quiet)notify(first?'Project saved on this device':'Snapshot history saved','ok')
    }else if(!quiet)notify('Already saved')
    return true
  }
  if(space.editing&&space.kind==='native')throw Error('A folder operation is in progress.')
  if(S.saving){notify('Saving changes…');return false}
  S.saving=true
  const pairs=selected.map(doc=>[doc,doc.source,doc.text])
  try {
    if(space.kind==='local')await storeLocal(space,pairs)
    for(const [doc,source,text] of pairs) {
      if(space.kind==='native') {
        const saved=await nativeRequest(space,'save',{path:doc.path,text,version:doc.version})
        doc.version=saved.version;doc.diskStamp=saved.diskStamp||null;doc.size=saved.size??doc.size
      }else if(space.kind==='folder'||space.kind==='file') {
        doc.version=await saveBrowser(space,doc,text)
      }
      doc.saved=source;doc.fresh=false;doc.external=false
      if(source===doc.source)doc.snapshot('Saved')
    }
    if(space===S.space&&space.kind==='native'&&typeof jvm!=='undefined')jvm.saved?.(selected)
    if(!quiet)notify('Saved '+(pairs.length===1?fileName(pairs[0][0].path):pairs.length+' files')+
      (space.kind==='local'?' in this workspace':''),'ok')
    return true
  }catch(err) {
    fault(err)
    const candidate=selected.find(d=>d.dirty&&!d.fresh)
    if(disk()&&candidate)await compareDisk(candidate).catch(()=>{})
    return false
  }finally{
    S.saving=false
    renderTabs();renderSide();statusBar()
  }
}
async function saveFile(name,content,mime='text/plain') {
  const data=typeof content==='string'?enc.encode(content):content
  if(host) {
    let raw=''
    for(let i=0;i<data.length;i+=16384)raw+=String.fromCharCode(...data.subarray(i,i+16384))
    return host.request('export',{name:fileName(name),base64:btoa(raw)})
  }
  const anchor=el('a')
  anchor.download=fileName(name)
  const url=URL.createObjectURL(new Blob([data],{type:mime}))
  anchor.href=url;anchor.click()
  setTimeout(()=>URL.revokeObjectURL(url),3000)
  return true
}
async function exportProject() {
  const space=S.space
  const sources=await allSources(space)
  if(!Object.keys(sources).length)throw Error('Create a file first.')
  await saveFile(space.name+'.zip',cradleZip(Object.entries(sources)),'application/zip')
}
async function addFile(prefix='') {
  const path=await promptDialog('New file','Relative path',prefix+(isJvm(activePath())?activePath().endsWith('.kt')?'Main.kt':'Main.java':'Main.cradle'),'Create')
  if(!path)return
  validatePath(S.space,path,false)
  const doc=new EditBuffer(path,isJvm(path)?cr('jvm.newFile',jvmIndex.language(path),fileName(path).split('.')[0]):cr('projects.newSource',path))
  doc.fresh=true
  S.space.docs.set(path,doc)
  await openDoc(path)
  if(current()?.source&&isSource(path)){
    const n=current().source.indexOf('42')
    if(n>=0)S.active.select(n,n+2)
  }
}
async function newProject() {
  const name=await promptDialog('New Cradle project','Workspace name','Untitled','Create')
  if(!name||!name.trim())return
  if(!/^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,63}$/.test(name))throw Error('Choose a name with letters, digits, spaces, dots, dashes or underscores.')
  if(!await workspaceGuard())return
  const space=sampleSpace(name,{'Main.cradle':cr('projects.newSource','Main.cradle')})
  space.id='local:'+name+':'+crypto.randomUUID()
  await storeLocal(space,[])
  await mountWorkspace(space)
}

async function pickWorkspace(folder=false) {
  if(!await workspaceGuard())return
  if(host){
    const payload=await host.request(folder?'openFolder':'openFile')
    if(payload)await mountWorkspace(nativeSpace(payload))
    return
  }
  const handles=new Map(), docs=new Map()
  const folders=new Set()
  let dir,name,kind='local'
  function include(path,handle) {
    if(!actualFile(path))return
    if(docs.size>=50000)throw Error('This workspace contains over 50,000 text files. Open a smaller folder.')
    handles.set(path,handle)
    docs.set(path,new PendingDocument(path))
  }
  if(folder&&window.showDirectoryPicker){
    dir=await window.showDirectoryPicker()
    name=dir.name;kind='folder'
    async function walk(f,prefix,depth) {
      if(depth>14)return
      if(prefix)folders.add(prefix.slice(0,-1))
      for await(const [key,item] of f){
        if(item.kind==='file')include(prefix+key,item)
        else if(actualFile(prefix+key+'/a.txt')&&!['build','dist','coverage','output'].includes(key))
          await walk(item,prefix+key+'/',depth+1)
      }
    }
    await walk(dir,'',0)
  }else if(!folder&&window.showOpenFilePicker){
    const picked=await window.showOpenFilePicker({multiple:true})
    for(const f of picked)include(f.name,f)
    name=picked[0]?.name||'Files';kind='file'
  }else{
    const picker=el('input')
    picker.type='file';picker.multiple=true;picker.webkitdirectory=folder
    const picked=await new Promise(resolve=>{
      picker.onchange=()=>resolve([...picker.files]);picker.oncancel=()=>resolve([]);picker.click()
    })
    if(!picked.length)return
    name=folder?picked[0].webkitRelativePath.split('/')[0]:picked[0].name
    for(const file of picked)include(folder?file.webkitRelativePath.split('/').slice(1).join('/'):file.name,file)
    notify('Opened a local copy. Export the project to download changes.')
  }
  if(!docs.size&&!dir)throw Error('Choose a folder with Cradle, JVM, plain text or web files.')
  const space={id:kind+':'+crypto.randomUUID(),name,kind,docs,handles,dir,folders}
  if(kind==='local')await allSources(space)
  await mountWorkspace(space)
}
async function switchWorkspace() {
  const recent=await savedProjects().catch(()=>[])
  const list=box('stack projectChooser')
  const load=async fn=>{
    closeDialog()
    if(await workspaceGuard())await mountWorkspace(fn())
  }
  const options=box('row wrap',
    button('Open folder',()=>{closeDialog();dispatch('openFolder')},'primary','folderOpen'),
    button('Open files',()=>{closeDialog();dispatch('openFile')},'soft','file'),
    button('New project',()=>{closeDialog();dispatch('newProject')},'soft','plus'))
  list.append(options)
  if(recent.length){
    list.append(el('h4','','Saved on this device'))
    for(const prior of recent.sort((a,b)=>b.at-a.at)){
      const entry=button(prior.name,()=>load(()=>restoreProject(prior)),'choice','folder')
      entry.append(grow(),small(new Date(prior.at).toLocaleString()))
      list.append(entry)
    }
  }
  list.append(el('h4','','Examples'))
  for(const name of Object.keys(EMBED.starters)){
    const b=button(name,()=>load(()=>{
      const space=sampleSpace(name)
      if(recent.some(s=>s.id===space.id))space.id+=':'+crypto.randomUUID()
      return space
    }),'choice','cradle')
    b.append(grow(),small(name==='IDE core'?'Explore Impulse itself':Object.keys(EMBED.starters[name]).filter(hasLanguage).length+' source file(s)'))
    list.append(b)
  }
  modal('Open a project',list)
}
function locationNow() {
  if(!current())return null
  return {path:activePath(),...S.active.range(),x:S.active.ink.scrollLeft,y:S.active.ink.scrollTop}
}
function remember() {
  trackVisit(S.active)
  const loc=locationNow(),prior=S.history.at(-1)
  if(!loc||loc.path===prior?.path&&loc.start===prior.start)return
  S.history.push(loc);if(S.history.length>180)S.history.shift()
  S.forward.length=0
}
async function travel(back) {
  const stack=back?S.history:S.forward, loc=stack.pop()
  if(!loc)return
  const now=locationNow()
  if(now)(back?S.forward:S.history).push(now)
  await navigate(loc,false)
  S.active.ink.scrollTop=loc.y;S.active.ink.scrollLeft=loc.x
}
async function navigate(location,memorize=true) {
  if(!location)return
  const {path,line,column,start,end}=location
  const target=path||activePath()
  if(!S.space.docs.has(target))return
  if(memorize)remember()
  const pane=S.panes.find(p=>p.doc?.path===target)||S.active
  await openDoc(target,pane,false)
  if(pane.doc?.path!==target)return
  const from=start??pane.doc.range(line||1,column||1)
  pane.select(from,end??from,true)
  trackVisit(pane)
  if(innerWidth<740&&S.layout.side)showPanel('left','')
}
async function openDoc(path,pane=S.active,memorize=true) {
  if(!pane)return
  const space=S.space,ticket=pane.ticket=Symbol()
  const doc=path?await loadDoc(path):null
  if(ticket!==pane.ticket||space!==S.space||!S.panes.includes(pane))return
  if(memorize&&current()?.path!==path)remember()
  const changed=doc!==pane.doc || S.active!==pane
  if(changed)trackVisit(S.active)
  S.active=pane
  if(doc) {
    pane.tabs=cr('workbench.open',pane.tabs,path).paths
    if(changed)S.expanded.add('')
    for(let folder=dirname(path);folder;folder=dirname(folder.slice(0,-1)))S.expanded.add(folder)
    if(!doc.history.length)doc.snapshot('Opened')
  }
  if(changed){pane.mount(doc);trackVisit(pane)}
  else if(doc)pane.ink.focus({preventScroll:true})
  renderTabs();renderSide();statusBar()
  if(changed)await checkProject()
}
async function closeTab(pane,path,record=true) {
  if(!path)return
  const doc=S.space.docs.get(path)
  const elsewhere=S.panes.some(other=>other!==pane&&other.tabs.includes(path))
  if(doc?.dirty&&!elsewhere){
    if(!await confirmDialog('Save changes to '+fileName(path)+'?','Your edits will stay open if saving fails.','Save and close','Keep open'))return
    if(!await saveDocs([doc])||doc.dirty)return
  }
  const next=cr('workbench.close',pane.tabs,pane.doc?.path||'',path)
  pane.tabs=next.paths
  pane.pins.delete(path)
  if(record)S.closed.unshift(path)
  if(!pane.tabs.length&&S.panes.length===2){removeSplit(pane);return true}
  if(pane.doc?.path===path)await openDoc(next.active||'',pane,false)
  else renderTabs()
  return true
}
async function mountWorkspace(space,first=false){
  if(!space)return
  const initial=initialPath(space)
  if(initial)await loadDoc(initial,space)
  profiler.unmount()
  resetFileSearch()
  plugins.unmount()
  await jvm.unmount()
  await macTerminal.unmount()
  if(host&&S.space?.kind==='native'&&space.kind!=='native')await nativeRequest(S.space,'forgetWorkspace')
  if(S.space)clearTimeout(S.space.diskTimer)
  hideMenu();clearAssist();S.debugger?.destroy()
  for(const pane of S.panes)pane.destroy()
  pinnedRun=null
  S.generation++;S.checkToken++
  Object.assign(S,{space,history:[],forward:[],closed:[],expanded:new Set(['']),symbols:[],tests:[],problems:[],repl:[],console:[],logs:[],context:null,checked:null,lastGood:null,selected:'',trace:null,currentLine:null,usages:[],pending:null,git:null,runArgs:{},result:null,debugger:null,secondary:null,maximizing:false,zen:false,replKey:null,filter:'',changes:[],selectedTest:null})
  resetVisits()
  $('#editors').classList.remove('stacked')
  $('#editors').replaceChildren()
  S.layout=cr('frame.initial',innerWidth,innerHeight)
  S.active=new Pane()
  S.panes=[S.active]
  if(space.name==='Pendulum'&&space.docs.has('lib/Steel.cradle')) {
    S.expanded=new Set(['','app/','lib/','tests/'])
    S.active.tabs=['app/Motion.cradle','lib/Steel.cradle'].filter(p=>space.docs.has(p))
  }
  S.debugHost=box('debugSurface')
  S.debugger=createDebugger({host:S.debugHost,ask,cr,navigate,breakpoints,toggleBreakpoint,onLocation:site=>{S.currentLine=site;for(const pane of S.panes)pane.refresh()}})
  renderLayout()
  await openDoc(initial,S.active,false)
  if(!initial)S.active.mount(null)
  if(space.kind==='local'&&space.name==='Website')showPanel('right','site',true)
  if(space.kind==='local'&&space.name==='Live UI'){
    S.layout.bottom=''
    showPanel('right','preview',true)
  }
  if(first&&space.name==='Pendulum'&&S.selected&&S.checked?.ok)await runTarget(S.selected,[],false)
}
