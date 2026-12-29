
// Native resources are versioned relative to the folder the user opened.
// All changes to native structure go through the desktop bridge. Browser
// projects imported by file handle keep their filesystem permissions.
const nativeRequest=(space,op,args={})=>host.request(op,{root:space.root,...args})
const withinPath=(base,path)=>base===path||path.startsWith(base+'/')
const foldersOf=space=>space.folders||(space.folders=new Set())
function folderKnown(space,path){
  if(!path||foldersOf(space).has(path))return true
  for(const p of space.docs.keys())if(p.startsWith(path+'/'))return true
  for(const p of foldersOf(space))if(p.startsWith(path+'/'))return true
  return false
}
function openParents(path){
  for(let p=dirname(path);p;p=dirname(p.slice(0,-1)))S.expanded.add(p)
  S.expanded.add('')
}
function validatePath(space,path,folder){
  if(!safeName(path+(folder?'/check.txt':'')))throw Error('Use a relative '+(folder?'folder':'file')+' path without hidden names.')
  if(space.docs.has(path)||folderKnown(space,path))throw Error('There is already a file or folder at '+path+'.')
  for(let p=dirname(path);p;p=dirname(p.slice(0,-1)))if(space.docs.has(p.slice(0,-1)))throw Error('The path contains a file where a folder is needed.')
}
function structureOptions(){
  const list=[['New folder…','folder',()=>addFolder()]]
  if(S.space.archives?.length)list.push(['Restore last removal','clock',()=>restoreFile()])
  if(disk())list.push(['Refresh from disk','refresh',()=>checkDisk(null,true)])
  if(S.space.kind==='native')list.push(['Close folder','x',()=>leaveNative()])
  return list
}
function fileMenu(e,path,dir=false){
  const base=dir?path.slice(0,-1):path,prefix=dir?path:dirname(path)
  const editable=['local','native'].includes(S.space.kind),doc=S.space.docs.get(path)
  const entries=dir?[]:[['Open','file',()=>openDoc(path)],['Open in split','split',()=>splitView(path)],null]
  entries.push(['New file here','addFile',()=>addFile(prefix)])
  if(S.space.kind!=='file')entries.push(['New folder here','folder',()=>addFolder(prefix)])
  entries.push(['Copy relative path','copy',()=>copyText(base)])
  if(!dir){
    entries.push(['Duplicate…','copy',()=>duplicateFile(path)],['Save a copy','download',async()=>saveFile(fileName(path),(await loadDoc(path)).text)])
    if(!doc.fresh&&disk())entries.push(['Compare with disk','code',async()=>compareDisk(await loadDoc(path))])
  }
  if(editable)entries.push(null,['Move or rename…','edit',()=>moveFile(base,dir)],[S.space.kind==='native'?(windows?'Move to Recovery…':'Move to Trash…'):'Remove from project…','trash',()=>trashFile(base,dir)])
  menu(e,entries)
}
async function leaveNative(){
  if(!await workspaceGuard())return
  const space=sampleSpace()
  space.id+=':'+crypto.randomUUID()
  await mountWorkspace(space)
}
async function duplicateFile(path){
  const space=S.space,doc=await loadDoc(path,space)
  const next=await promptDialog('Duplicate file','New path',path.replace(/(\.[^./]+)$/,'Copy$1'),'Duplicate')
  if(!next||space!==S.space)return
  validatePath(space,next,false)
  const copy=new EditBuffer(next,doc.text)
  copy.fresh=true;space.docs.set(next,copy)
  await openDoc(next)
}
async function addFolder(prefix=''){
  const space=S.space
  if(space.kind==='file')return notify('Open a folder before adding subfolders.')
  const path=await promptDialog('New folder','Relative path',prefix+'src','Create')
  if(!path||space!==S.space)return
  validatePath(space,path,true)
  if(space.kind==='native')await nativeRequest(space,'mkdir',{path})
  if(space.kind==='folder'){
    let parent=space.dir
    for(const name of path.split('/'))parent=await parent.getDirectoryHandle(name,{create:true})
  }
  if(space!==S.space)return
  foldersOf(space).add(path);openParents(path+'/');renderSide()
  if(space.kind==='local')await storeLocal(space,[])
}
function remapPaths(space,rename){
  const docs=new Map()
  for(const [path,doc] of space.docs){
    const name=rename(path)
    if(name){
      doc.path=name
      docs.set(name,doc)
    }
  }
  space.docs=docs
  space.folders=new Set([...foldersOf(space)].map(rename).filter(Boolean))
  space.path=rename(space.path||'')||''
  for(const pane of S.panes){
    pane.tabs=pane.tabs.map(rename).filter(Boolean)
    pane.pins=new Set([...pane.pins].map(rename).filter(Boolean))
    pane.views=new Map([...pane.views].map(([k,v])=>[rename(k),v]).filter(([k])=>k))
    if(pane.doc&&!space.docs.has(pane.doc.path))pane.mount(null)
    if(pane.doc)pane.ink.setAttribute('aria-label','Edit '+pane.doc.path)
  }
  for(const key of ['history','forward'])S[key]=S[key].map(loc=>({...loc,path:rename(loc.path)})).filter(l=>l.path)
  S.closed=S.closed.map(rename).filter(Boolean)
  S.expanded=new Set(['',...[...S.expanded].filter(Boolean).map(p=>rename(p.slice(0,-1))).filter(Boolean).map(p=>p+'/')])
}
async function afterStructure(space,payload){
  if(space!==S.space)return
  if(payload)await mergeListing(space,payload)
  jvm.refreshListing()
  S.generation++;S.usages=[];S.context=null;S.lastGood=null;S.git=null
  if(S.debugger?.active)S.debugger.stop()
  if(space.kind==='local')await storeLocal(space,[])
  const active=S.active
  for(const pane of S.panes){
    if(!pane.doc){
      const path=pane.tabs.at(-1)||initialPath(space)
      if(path)await openDoc(path,pane,false)
    }
  }
  S.active=active
  renderTabs();renderSide();await checkProject()
}
async function operationVersion(space,base,folder) {
  const docs=documents().filter(d=>withinPath(base,d.path))
  if(docs.some(d=>d.dirty))throw Error('Save changes in '+base+' before moving or removing it.')
  if(space.kind!=='native')return null
  if(!folder)return (await loadDoc(base,space)).version
  return (await nativeRequest(space,'stat',{path:base})).version
}
// Preserve existing module aliases. Only touch string values in projects,
// leaving unrelated config and hand-written formatting intact.
async function manifestChanges(space,rename,base){
  const changes=[]
  for(const path of space.docs.keys()){
    if(fileName(path)!=='cradle.json')continue
    const parent=dirname(path)
    if(!base.startsWith(parent)&&!withinPath(base,path))continue
    const doc=await loadDoc(path,space)
    let modules
    try{modules=JSON.parse(doc.source).projects}catch{continue}
    if(!modules||typeof modules!=='object')continue
    const folder=dirname(rename(path))
    const next=doc.source.replace(/"projects"\s*:\s*\{[^{}]*\}/,chunk=>chunk.replace(/("([A-Za-z][\w]*)"\s*:\s*)"([^"\\]+)"/g,(original,head,key,rel)=>{
      if(modules[key]!==rel||!isSource(rel))return original
      const target=rename(parent+rel)
      if(!target.startsWith(folder)||!isSource(target))throw Error('Moving outside this manifest would disconnect '+key+'. Update '+path+' first.')
      return head+JSON.stringify(target.slice(folder.length))
    }))
    if(next!==doc.source)changes.push({doc,before:doc.source,after:next})
  }
  return changes
}
async function moveFile(base,folder){
  const space=S.space,version=await operationVersion(space,base,folder)
  const to=await promptDialog('Move or rename','New project-relative path',base,'Move')
  if(!to||to===base||space!==S.space)return
  validatePath(space,to,folder)
  if(folder&&withinPath(base,to))throw Error('Choose a location outside this folder.')
  if(!folderKnown(space,dirname(to).slice(0,-1)))throw Error('Create the destination folder first.')
  const rename=p=>withinPath(base,p)?to+p.slice(base.length):p
  const changes=await manifestChanges(space,rename,base)
  if(changes.length&&!await confirmDialog('Update connected modules?','The move will also edit '+changes.map(p=>p.doc.path).join(', ')+' in the editor. Save those changes to keep the project connected on disk.','Move and update'))return
  if(space!==S.space||changes.some(p=>p.before!==p.doc.source))throw Error('The project changed. Try the move again.')
  await structuralEdit(space,async()=>{
    const payload=space.kind==='native'?await nativeRequest(space,'move',{path:base,to,version}):null
    if(space!==S.space)return
    remapPaths(space,rename);openParents(to)
    if(changes.length)applyBatch(changes.map(p=>({...p,path:p.doc.path})),'Update project paths')
    await afterStructure(space,payload)
    if(changes.length&&space.kind==='local')await saveDocs(changes.map(p=>p.doc),true)
    notify('Moved to '+to+(changes.length&&space.kind==='native'?' · Save the updated manifest.':''),'ok')
  })
}
async function structuralEdit(space,fn){
  if(space!==S.space||space.editing||S.saving)throw Error('Finish the current file operation first.')
  space.editing=true
  try{await fn()}finally{
    space.editing=false
    if(space.rescan)queueDisk(space)
  }
}
async function trashFile(base,folder){
  const space=S.space,version=await operationVersion(space,base,folder)
  const local=space.kind==='local'
  const files=documents().filter(d=>withinPath(base,d.path))
  const dirs=[...foldersOf(space)].filter(d=>withinPath(base,d))
  const title=local?'Remove from project':windows?'Move to Recovery':'Move to Trash'
  if(!await confirmDialog(title+'?',base+' · '+files.length+' file(s). '+(windows&&!local?'Moves to %LOCALAPPDATA%\\Impulse\\Recovery. ':'')+'Use Project options → Restore last removal while this project is open.',title))return
  await structuralEdit(space,async()=>{
    const payload=local?null:await nativeRequest(space,'trash',{path:base,version})
    if(space!==S.space)return
    space.archives??=[]
    space.archives.unshift({base,files,dirs,token:payload?.undoToken})
    remapPaths(space,p=>withinPath(base,p)?null:p)
    await afterStructure(space,payload)
    notify('Removed '+base+' · Restore from Project options.')
  })
}
async function restoreFile(){
  const space=S.space,entry=space.archives?.[0]
  if(!entry)return notify('No files to restore in this project.')
  if(space.docs.has(entry.base)||folderKnown(space,entry.base))throw Error('A new item already occupies '+entry.base+'.')
  await structuralEdit(space,async()=>{
    const payload=entry.token?await nativeRequest(space,'restore',{token:entry.token}):null
    if(space!==S.space)return
    for(const doc of entry.files)space.docs.set(doc.path,doc)
    for(const path of entry.dirs)foldersOf(space).add(path)
    space.archives.shift();openParents(entry.base)
    await afterStructure(space,payload)
    notify('Restored '+entry.base,'ok')
  })
}

// Outside saves are adopted only in clean buffers. A dirty buffer keeps both
// versions until explicitly resolved. A second disk edit invalidates review.
function attachDisk(doc,data,adopt=false){
  const text=data.text.replace(/\r\n?/g,'\n')
  if(adopt&&doc.source!==text){
    const selections=S.panes.filter(p=>p.doc===doc).map(p=>[p,p.range()])
    applyBatch([{doc,path:doc.path,before:doc.source,after:text}],'Reload from disk')
    for(const [pane,pos] of selections)pane.sync(pos,true)
  }
  doc.saved=text;doc.eol=data.text.includes('\r\n')?'\r\n':'\n';doc.external=false;doc.fresh=false
  doc.version=data.version;doc.diskStamp=data.diskStamp||null;doc.size=data.size??doc.size
  if(doc.source===text)doc.snapshot('Disk version')
  renderTabs();renderSide();statusBar()
}
async function compareDisk(doc){
  const space=S.space,rev=doc.rev
  if(!disk()||doc.fresh)return
  const data=await readDisk(space,doc.path)
  if(space!==S.space||rev!==doc.rev)return
  const text=data.text.replace(/\r\n?/g,'\n')
  if(doc.source===text){attachDisk(doc,data);notify('The editor matches the file on disk.');return}
  const view=diffView([{path:doc.path,before:doc.source,after:text}])
  const resolve=async adopt=>{
    const latest=await readDisk(space,doc.path)
    if(space!==S.space||rev!==doc.rev||latest.version!==data.version||latest.text!==data.text){
      closeDialog();return notify('File changed again. Reopen the comparison.','bad')
    }
    closeDialog();attachDisk(doc,data,adopt)
    notify(adopt?'Loaded disk version. Undo to recover your edits.':'Kept your editor text. Save when ready.')
  }
  modal('Compare · editor → disk',view,box('modalFoot',small('Neither choice writes to disk.'),grow(),
    button('Cancel',closeDialog,'secondary'),button('Keep editor',()=>resolve(false),'secondary'),button('Load disk version',()=>resolve(true),'primary')),'compareDialog')
}
async function mergeListing(space,payload){
  if(!payload||space!==S.space||space.root!==payload.root)return false
  if(payload.truncated){
    if(!space.truncated){space.truncated=true;jvm.refreshListing();S.generation++;if(isJvm(activePath()))await checkProject()}
    return false
  }
  const next=nativeSpace(payload,space.docs),invalid=[]
  const open=new Set(S.panes.flatMap(p=>p.tabs))
  let changed=!!space.truncated
  space.truncated=false
  for(const item of payload.files){
    const doc=next.docs.get(item.path)
    if(!doc)continue
    if(!space.docs.has(item.path)||!doc.diskStamp||doc.diskStamp!==item.diskStamp||doc.size!==item.size)invalid.push(item.path)
    if(!doc.loaded){
      if(doc.diskStamp&&doc.diskStamp!==item.diskStamp&&isJvm(item.path))changed=true
      doc.diskStamp=item.diskStamp||null;doc.size=item.size
    }
    doc.listedStamp=item.diskStamp||null
  }
  for(const [p,doc] of space.docs){
    if(next.docs.has(p))continue
    invalid.push(p)
    if(doc.fresh)next.docs.set(p,doc)
    else if(doc.loaded&&(open.has(p)||doc.dirty)){
      doc.external=true;doc.fresh=true;doc.version=null
      next.docs.set(p,doc);changed=true
      notify('Removed externally · '+p+'. Save to recreate the file.','bad')
    }else changed=true
  }
  for(const p of next.docs.keys())if(!space.docs.has(p))changed=true
  // Forget removed entries while the previous document is still addressable.
  if(invalid.length)invalidateFileSearch(space,invalid,true)
  if(changed)space.docs=next.docs
  if(space.folders.size!==next.folders.size||[...next.folders].some(p=>!space.folders.has(p)))space.folders=next.folders
  if(changed){jvm.refreshListing();S.generation++}
  renderSide();renderTabs()
  return changed
}
async function checkDisk(paths=null,rescan=false){
  const space=S.space
  if(!disk())return
  if(space.editing||space.reading||S.saving){space.rescan=true;queueDisk(space);return}
  space.reading=true
  if(space.kind!=='native'&&rescan)invalidateFileSearch(space)
  else if(paths?.length)invalidateFileSearch(space,paths)
  try{
    let dirtyStructure=false,completeListing=false
    if(space.kind==='native'&&rescan){
      try{
        const listing=await nativeRequest(space,'workspace')
        dirtyStructure=await mergeListing(space,listing)
        completeListing=!!listing&&!listing.truncated&&listing.root===space.root
      }finally{
        if(!completeListing)invalidateFileSearch(space)
      }
    }
    if(space!==S.space)return
    const visible=new Set([...S.panes.flatMap(p=>p.tabs),...Object.values(S.context?.byName||{}),...dirty().map(d=>d.path)])
    let any=false
    const candidates=documents().filter(doc=>doc.loaded&&!doc.fresh&&
      !(completeListing&&doc.diskStamp&&doc.diskStamp===doc.listedStamp&&!doc.external)&&
      (rescan||
      (paths?paths.some(p=>withinPath(p,doc.path)):visible.has(doc.path)||fileName(doc.path)==='cradle.json')))
    const stride=space.kind==='native'?64:16
    for(let start=0;start<candidates.length;start+=stride) {
      const chunk=candidates.slice(start,start+stride)
      const versions=chunk.map(d=>d.version)
      const items=await readGroup(space,chunk.map(d=>d.path))
      if(space!==S.space)return
      for(const [i,doc] of chunk.entries()){
        if(items[i].status==='rejected')continue
        const data=items[i].value,version=versions[i]
        if(space.editing||S.saving||version!==doc.version||space.docs.get(doc.path)!==doc)continue
        const text=data.text.replace(/\r\n?/g,'\n')
        if(data.version===version&&doc.saved===text){doc.diskStamp=data.diskStamp||null;doc.size=data.size??doc.size;continue}
        if(text===doc.saved||text===doc.source){attachDisk(doc,data);continue}
        if(doc.dirty){
          if(!doc.external)notify('External changes in '+doc.path+'. Compare from the file menu before saving.','bad')
          doc.external=true;renderTabs();renderSide()
        }else{attachDisk(doc,data,true);any=true}
      }
    }
    if(space!==S.space)return
    if(dirtyStructure||any)await checkProject(true)
    if(any)notify('Reloaded changed files. Undo to recover earlier text.','ok')
    if(S.layout.side==='git')await refreshGit()
  }finally{space.reading=false}
}
function queueDisk(space,paths=[],rescan=false){
  if(!space||space!==S.space||!disk())return
  space.changedPaths??=new Set()
  for(const p of paths)space.changedPaths.add(p)
  space.rescan=!!(space.rescan||rescan)
  clearTimeout(space.diskTimer)
  space.diskTimer=setTimeout(()=>{
    if(space!==S.space)return
    const all=space.rescan,changes=[...space.changedPaths]
    space.rescan=false;space.changedPaths.clear()
    checkDisk(changes,all).catch(fault)
  },125)
}
window.addEventListener('cradle-change',e=>{
  if(S.space?.kind==='native'&&e.detail?.root===S.space.root)queueDisk(S.space,e.detail.changes,e.detail.rescan)
})
