// An independent, local version store. Git is optional. A SQLite transaction
// moves the history tip, test report and event cursor together. Identical
// source bytes are kept once, including across unrelated Git repositories.
import fs from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {randomBytes} from 'node:crypto'
import {join,resolve,dirname} from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {bytes,hash,utf8,maxBytes,maxPaths,expect,isId,selection,verifyRoot,diskSource,gitHead,gitVersion,outgoingTrees,checkPath,createGit,createWorktree,outside,compilerIdentity} from './files.mjs'
import {createRequire} from 'node:module'
import {summary,changed,impact,comparison} from './impact.mjs'

const worker=fileURLToPath(new URL('./check.mjs',import.meta.url))
const {merge}=createRequire(import.meta.url)(fs.existsSync(fileURLToPath(new URL('./merge.cjs',import.meta.url)))?'./merge.cjs':'../../examples/IDE/host/merge.js')
const stringify=JSON.stringify
const uniquePaths=p=>[...new Set([...Object.keys(p.files),...p.missing])].sort()
const validLabel=x=>typeof x==='string'&&/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(x)&&!['live','head','HEAD'].includes(x)&&!/^[0-9a-f]{64}$/.test(x)
const lookup=s=>s==='live'||s==='head'||s==null
function inspect(projects) {
  const {stdout,status}=spawnSync(process.execPath,['--max-old-space-size=256',worker],{
    input:stringify(projects),encoding:'utf8',maxBuffer:12*1024*1024,timeout:10000,killSignal:'SIGKILL',
    env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot}})
  if(status===0)return JSON.parse(stdout)
  return {compiler:null,checks:[{projects:projects.map(p=>p.id),state:'error',error:{code:'RELAY_CHECK',message:'The compiler could not finish within the local limit. Check the compiler and project size.'}}]}
}
function compact(entry) {
  if(!entry)return null
  const {id,seq,parent,kind,created,label,otherParent}=entry
  return {id,seq,parent,kind,created,label,...otherParent?{otherParent}:{}}
}
function copyKey(root){
  const st=fs.statSync(root,{bigint:true})
  expect(st.isDirectory(),'Choose an exported project folder.')
  return hash([root,st.dev,st.ino,st.birthtimeNs].join('\0'))
}
function decode(row){
  if(!row)return null
  const {data,...fields}=row
  return {...fields,...JSON.parse(data)}
}
export class Store {
  constructor(directory){
    expect(directory,'Select a private store with --store or IMPULSE_RELAY_HOME.')
    this.directory=resolve(directory)
    fs.mkdirSync(this.directory,{mode:0o700,recursive:true})
    const st=fs.lstatSync(this.directory)
    expect(st.isDirectory()&&(!process.getuid||st.uid===process.getuid()&&!(st.mode&0o077)),'Choose an owner-only Relay folder (mode 700).')
    this.directory=fs.realpathSync.native(this.directory)
    const file=join(this.directory,'history.sqlite')
    for(const p of [file,file+'-shm',file+'-wal']){
      const info=fs.lstatSync(p,{throwIfNoEntry:false})
      if(info)expect(info.isFile()&&info.nlink===1&&(!process.getuid||info.uid===process.getuid()),'Invalid store file.')
    }
    this.db=new DatabaseSync(file)
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;')
    this.db.exec(`CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS copies (location TEXT PRIMARY KEY, version TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS objects (digest TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS history (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, epoch INTEGER NOT NULL, id TEXT NOT NULL UNIQUE,
        parent TEXT, kind TEXT NOT NULL, created TEXT NOT NULL, label TEXT,
        data TEXT NOT NULL, fingerprint TEXT NOT NULL, live INTEGER NOT NULL, UNIQUE(epoch,label));
      CREATE INDEX IF NOT EXISTS live_tip ON history(epoch,live,seq);`)
    this.db.prepare('INSERT OR IGNORE INTO config VALUES(?,?)').run('scope',stringify({epoch:1,version:1,projects:[],connections:[]}))
    this.db.prepare('INSERT OR IGNORE INTO config VALUES(?,?)').run('key',randomBytes(32).toString('hex'))
  }
  close(){this.db.close()}
  config(){return JSON.parse(this.db.prepare("SELECT v FROM config WHERE k='scope'").get().v)}
  key(){return this.db.prepare("SELECT v FROM config WHERE k='key'").get().v}
  tokenFile(){
    const dest=join(this.directory,'access')
    const tmp=join(this.directory,'access-'+randomBytes(8).toString('hex'))
    fs.writeFileSync(tmp,this.key(),{mode:0o600,flag:'wx'})
    fs.renameSync(tmp,dest)
    return dest
  }
  write(fn){
    if(this.writing)return fn()
    this.db.exec('BEGIN IMMEDIATE')
    this.writing=true
    try{const result=fn();this.db.exec('COMMIT');return result}
    catch(e){this.db.exec('ROLLBACK');throw e}
    finally{this.writing=false}
  }
  update(fn,revoking=false){
    const entry=this.write(()=>{
      const scope=this.config()
      const narrow=fn(scope)
      if(narrow){
        scope.epoch++
        this.db.prepare("UPDATE config SET v=? WHERE k='key'").run(randomBytes(32).toString('hex'))
      }
      scope.version++
      scope.projects.sort((a,b)=>a.id.localeCompare(b.id))
      this.db.prepare("UPDATE config SET v=? WHERE k='scope'").run(stringify(scope))
      // Adding access and saving its first complete snapshot are atomic.
      // Revocation survives unreadable files in the remaining projects.
      return revoking?null:this.scan()
    })
    return entry||this.scan()
  }
  connect(id,root,paths) {
    const project=selection(id,root,paths,this.directory)
    return this.update(scope=>{
      const old=scope.projects.find(p=>p.id===id)
      expect(!old||old.root===project.root,'Use a different project name or disconnect the old project first.')
      const rest=scope.projects.filter(p=>p.id!==id)
      expect(!rest.some(p=>p.root===project.root),'This folder is already connected.')
      expect(rest.length<64&&rest.reduce((n,p)=>n+p.paths.length,project.paths.length)<=maxPaths,'Select up to 64 projects and 1,024 files in total.')
      scope.projects=[...rest,project]
      return old&&(old.identity!==project.identity||old.paths.some(path=>!project.paths.includes(path)))
    })
  }
  disconnect(id) {
    return this.update(scope=>{
      expect(scope.projects.some(p=>p.id===id),'Unknown project.')
      scope.projects=scope.projects.filter(p=>p.id!==id)
      scope.connections=scope.connections.filter(c=>c.from!==id&&c.to!==id)
      return true
    },true)
  }
  link(from,to,remove=false){
    return this.update(scope=>{
      expect(from!==to&&[from,to].every(id=>scope.projects.some(p=>p.id===id)),'Choose a connected caller and a different dependency.')
      scope.connections=scope.connections.filter(c=>c.from!==from||c.to!==to)
      if(!remove)scope.connections.push({from,to})
      return false
    })
  }
  read(ref='live',scope=this.config()) {
    if(lookup(ref))return decode(this.db.prepare('SELECT * FROM history WHERE epoch=? AND live=1 ORDER BY seq DESC LIMIT 1').get(scope.epoch))
    expect(typeof ref==='string'&&(validLabel(ref)||/^[a-f0-9]{64}$/.test(ref)),'Use a checkpoint name or full revision ID.')
    const row=this.db.prepare('SELECT * FROM history WHERE epoch=? AND (label=? OR id=?)').get(scope.epoch,ref,ref)
    expect(row,'Unknown checkpoint in this connection scope.')
    return decode(row)
  }
  object(digest){
    const row=this.db.prepare('SELECT body FROM objects WHERE digest=?').get(digest)
    expect(row&&hash(row.body)===digest,'Missing or damaged source object.')
    return row.body
  }
  scan({label=null,imported=null,recheck=false}={}){
    if(label!==null)expect(validLabel(label),'Start a checkpoint with a letter. Use up to 64 letters, digits, dots, dashes and underscores.')
    const scope=this.config(),prev=this.read('live',scope)
    if(imported)expect(scope.projects.some(p=>p.id===imported.id)&&label,'Import into a named checkpoint of a connected project.')
    const blobs=new Map(),projects=[],raw=[]
    let total=0
    for(const p of scope.projects){
      verifyRoot(p)
      const past=imported?.id===p.id?gitVersion(p,imported.ref):null
      const git=past?past.git:gitHead(p.root)
      const files={},sources={},missing=[]
      for(const path of p.paths){
        const text=past?(past.files.get(path)??null):diskSource(p.root,path)
        if(text===null){missing.push(path);continue}
        expect((total+=bytes(text))<=maxBytes,'Relay currently supports 16 MiB of selected source per workspace.')
        const digest=hash(text)
        sources[path]=text
        files[path]=digest
        blobs.set(digest,text)
      }
      if(!past)expect(stringify(git)===stringify(gitHead(p.root)),'A repository moved during the read. Rescan before pinning.')
      projects.push({id:p.id,git,files,missing})
      raw.push({id:p.id,files:sources})
    }
    const toolchain=compilerIdentity()
    const fingerprint=hash(stringify([projects,scope.connections,toolchain]))
    if(!label&&!recheck&&prev?.fingerprint===fingerprint)return prev
    const sameSources=prev&&stringify(prev.projects.map(p=>[p.id,p.files,p.missing]))===stringify(projects.map(p=>[p.id,p.files,p.missing]))
    const {compiler,checks}=sameSources&&!recheck&&prev.compiler===toolchain?prev:inspect(raw)
    expect(!compiler||compiler===toolchain,'The compiler changed during the check. Try again.')
    const state={projects,connections:scope.connections,compiler,checks}
    const changes=changed(prev,state)
    const committed=prev&&changes.some(c=>c.after?.oid&&c.after.oid!==c.before?.oid)
    const kind=imported?'import':label?'checkpoint':!prev?'connected':committed?'commit':changes.some(c=>c.files.length)?'save':recheck||compiler!==prev.compiler?'checked':'connection'
    // A checkpoint is rejected if an editor or a Git client raced the checks.
    if(label)for(const p of scope.projects){
      if(imported?.id===p.id)continue
      verifyRoot(p)
      const project=projects.find(x=>x.id===p.id)
      expect(stringify(gitHead(p.root))===stringify(project.git)&&p.paths.every(path=>{
        const text=diskSource(p.root,path)
        return text==null?project.missing.includes(path):hash(text)===project.files[path]
      }),'Saved files moved during the check. Try the checkpoint again.')
    }
    return this.write(()=>{
      expect(this.config().version===scope.version,'Connections changed. Refresh and try again.')
      const latest=this.read('live',scope)
      if(latest?.id!==prev?.id){
        if(!label&&latest?.fingerprint===fingerprint)return latest
        throw Error('Another writer moved the history tip. Refresh and try again.')
      }
      if(label)expect(!this.db.prepare('SELECT 1 FROM history WHERE epoch=? AND label=?').get(scope.epoch,label),'That checkpoint already exists. Choose another name.')
      const put=this.db.prepare('INSERT OR IGNORE INTO objects VALUES(?,?)')
      for(const [digest,text] of blobs)put.run(digest,text)
      const created=new Date().toISOString(),parent=prev?.id||null
      const data=stringify(state)
      const id=hash(stringify([scope.epoch,parent,kind,created,label,data]))
      this.db.prepare('INSERT INTO history(epoch,id,parent,kind,created,label,data,fingerprint,live) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(scope.epoch,id,parent,kind,created,label,data,fingerprint,imported?0:1)
      return this.read(id,scope)
    })
  }
  history(limit=50,after=null) {
    expect(Number.isSafeInteger(limit)&&limit>=1&&limit<=200,'Limit must be between 1 and 200.')
    expect(after===null||Number.isSafeInteger(after)&&after>=0,'Invalid event cursor.')
    const {epoch}=this.config()
    const query=after===null?'ORDER BY seq DESC LIMIT ?':'AND seq>? ORDER BY seq ASC LIMIT ?'
    return this.db.prepare("SELECT id,seq,parent,kind,created,label,json_extract(data,'$.otherParent') AS otherParent FROM history WHERE epoch=? "+query).all(epoch,...after===null?[limit]:[after,limit])
  }
  status(entry=this.read()){
    expect(entry,'Connect a project before reading Relay history.')
    return {...compact(entry),...summary(entry),compiler:entry.compiler,bytes:entry.projects.reduce((n,p)=>
      n+Object.values(p.files).reduce((s,x)=>s+bytes(this.object(x)),0),0)}
  }
  context({revision='live',since,project,path,known={},cursor=0,budget=maxBytes}={}) {
    const entry=this.read(revision)
    expect(entry,'Connect a project first.')
    expect(!project||entry.projects.some(p=>p.id===project),'Unknown project.')
    expect(!path||project&&entry.projects.find(p=>p.id===project)?.files[path],'Choose a connected project and file.')
    expect(Number.isSafeInteger(cursor)&&cursor>=0&&(!cursor||!lookup(revision)),'For subsequent pages pass the exact revision ID.')
    expect(Number.isSafeInteger(budget)&&budget>0&&budget<=maxBytes,'Choose a source byte budget from 1 to 16777216.')
    const previous=since?this.read(since):null
    const changes=previous?changed(previous,entry):null
    const files=[]
    let size=0,skipped=0,position=0,next=null
    outer:for(const p of entry.projects){
      if(project&&p.id!==project)continue
      for(const [name,digest] of Object.entries(p.files)){
        if(path&&name!==path)continue
        if(position++<cursor)continue
        if(known?.[p.id+'/'+name]===digest||previous?.projects.find(x=>x.id===p.id)?.files[name]===digest){skipped++;continue}
        const text=this.object(digest),length=bytes(text)
        if(size+length>budget){
          expect(files.length,'Increase the budget to at least '+length+' bytes to include the next complete file.')
          next=position-1;break outer
        }
        files.push({project:p.id,path:name,digest,bytes:length,source:text})
        size+=length
      }
    }
    return {...compact(entry),compiler:entry.compiler,projects:entry.projects,connections:entry.connections,checks:entry.checks,files,bytes:size,skipped,changes,next}
  }
  // Pin the other projects once. The two Git candidates stay in memory only,
  // so the watcher never advertises an unpushed tree as a saved version.
  outgoing(root,base,head){
    const scope=this.config(),folder=fs.realpathSync.native(root)
    const selected=scope.projects.find(p=>p.root===folder)
    expect(selected,'Open Git → Impulse Relay and connect this repository before checking a push.')
    const live=this.scan()
    expect(this.config().version===scope.version,'Connections changed. Try the preview again.')
    verifyRoot(selected)
    const {before,after,unselected}=outgoingTrees(selected,base,head)
    const id=selected.id,toolchain=compilerIdentity()
    const local=live.projects.find(p=>p.id===id)
    const snapshot=tree=>{
      const files=Object.fromEntries([...tree.files].map(([name,text])=>[name,hash(text)]))
      const missing=selected.paths.filter(path=>!tree.files.has(path))
      const projects=live.projects.map(p=>p.id===id?{id,git:tree.git,files,missing}:p)
      let total=0
      const raw=projects.map(p=>({id:p.id,files:Object.fromEntries(Object.entries(p.files).map(([path,digest])=>{
        const text=p.id===id?tree.files.get(path):this.object(digest)
        expect((total+=bytes(text))<=maxBytes,'Selected files at this commit exceed 16 MiB.')
        return [path,text]
      }))}))
      const result=inspect(raw)
      expect(result.compiler===toolchain,'The connected compiler changed or could not run. Check the source size and try again.')
      return {projects,connections:live.connections,...result}
    }
    const next=snapshot(after)
    const prev=before?snapshot(before):{projects:next.projects.filter(p=>p.id!==id),connections:[],checks:[]}
    const delta=comparison(prev,next)
    if(!before)delta.testChanges=[]
    // A removal or compile failure can erase the very dependency we need to
    // report. Keep the previous paths separate from current evidence.
    const previous=before?delta.changes.flatMap(c=>c.files.length>32?[impact(prev,{project:id})]:
      c.files.map(f=>impact(prev,{project:id,path:f.path}))):[]
    const brief=({symbols,...rest})=>rest
    const candidate=next.projects.find(p=>p.id===id)
    const differentFromLive=selected.paths.filter(path=>local.files[path]!==candidate.files[path])
    verifyRoot(selected)
    expect(this.config().version===scope.version&&this.read()?.id===live.id&&compilerIdentity()===toolchain,
      'The workspace changed while checking. Run the preview again.')
    return {...delta,affected:delta.affected.map(brief),previous:previous.map(brief),
      revision:live.id,compiler:toolchain,project:id,base,head,unselected,differentFromLive,
      projects:summary(next).projects.map(({id,git,missing})=>({id,git,missing}))}
  }
  compare(from,to='live'){
    const before=this.read(from),after=this.read(to)
    expect(before&&after,'Select two snapshots.')
    return {from:compact(before),to:compact(after),...comparison(before,after)}
  }
  affected({revision='live',project,path,symbol}) {
    const entry=this.read(revision)
    expect(entry?.projects.some(p=>p.id===project),'Choose a connected project.')
    return {...compact(entry),...impact(entry,{project,path,symbol})}
  }
  event(item) {
    const entry=this.read(item.id)
    const prev=item.parent?this.read(item.parent):null
    const projects=changed(prev,entry).map(p=>({project:p.project,git:p.after,files:p.files.map(f=>f.path)}))
    return {...compact(item),projects,checks:entry.checks.map(c=>({projects:c.projects,state:c.state}))}
  }
  // Detached versions are separate from live saves. Agents can edit an
  // exported tree in parallel. The only way out is another new directory.
  detached(parent,label,raw,other=null){
    expect(validLabel(label),'Use a unique version name starting with a letter.')
    const blobs=new Map()
    let count=0
    const projects=raw.map(({id,files})=>{
      const p=parent.projects.find(x=>x.id===id)
      const paths=uniquePaths(p)
      const names=Object.keys(files).sort()
      expect(names.every(x=>paths.includes(x)),'Only selected source paths may enter a detached version.')
      return {id,git:p.git,missing:paths.filter(x=>!names.includes(x)),files:Object.fromEntries(names.map(path=>{
        const data=files[path]
        // Individually safe chunks may combine into a secret or exceed a file limit.
        expect(typeof data==='string'&&utf8(Buffer.from(data),path)===data,'Invalid source text in '+path)
        const digest=hash(data)
        expect((count+=bytes(data))<=maxBytes,'The detached version is too large.')
        blobs.set(digest,data)
        return [path,digest]
      }))}
    })
    const toolchain=compilerIdentity()
    const fingerprint=hash(stringify([projects,parent.connections,toolchain]))
    const checked=inspect(raw)
    expect(!checked.compiler||checked.compiler===toolchain,'The compiler changed during the check. Try again.')
    const data=stringify({projects,connections:parent.connections,...checked,...other?{otherParent:other.id}:{}})
    return this.write(()=>{
      const {epoch}=this.config()
      expect(parent.epoch===epoch,'Project access changed. Create a new fork.')
      expect(!this.db.prepare('SELECT 1 FROM history WHERE epoch=? AND label=?').get(epoch,label),'Choose a new version name.')
      const put=this.db.prepare('INSERT OR IGNORE INTO objects VALUES(?,?)')
      for(const [digest,text] of blobs)put.run(digest,text)
      const created=new Date().toISOString(),kind=other?'merge':'branch'
      const id=hash(stringify([epoch,parent.id,kind,created,label,data]))
      this.db.prepare('INSERT INTO history(epoch,id,parent,kind,created,label,data,fingerprint,live) VALUES(?,?,?,?,?,?,?,?,0)')
        .run(epoch,id,parent.id,kind,created,label,data,fingerprint)
      return this.read(id)
    })
  }
  record(from,folder,label){
    const parent=this.read(from)
    const root=fs.realpathSync.native(resolve(folder))
    expect(parent&&outside(this.directory,root)&&this.config().projects.every(p=>outside(p.root,root)),
      'Record an exported copy, separate from the live folders.')
    const pinned=this.db.prepare('SELECT version FROM copies WHERE location=?').get(copyKey(root))
    expect(!pinned||pinned.version===parent.id,'Choose the base version that was used to create this copy.')
    const raw=parent.projects.map(p=>{
      expect(isId(p.id),'Invalid project name.')
      const files={}
      for(const path of uniquePaths(p)){
        const text=diskSource(join(root,p.id),path)
        if(text!==null)files[path]=text
      }
      return {id:p.id,files}
    })
    expect(raw.some(p=>Object.keys(p.files).length),'Select the individual agent folder containing your projects. No selected files were found.')
    return this.detached(parent,label,raw)
  }
  resolve(label,review){
    expect(review&&['base','left','right'].every(k=>typeof review[k]==='string'&&/^[0-9a-f]{64}$/.test(review[k]))&&
      Array.isArray(review.files),'Use the three revision IDs and the reviewed conflict list.')
    return this.merge(review.left,review.right,label,review)
  }
  merge(left,right,label,review=null){
    const a=this.read(left),b=this.read(right)
    expect(a&&b&&a.id!==b.id,'Choose two different versions.')
    const ancestors=start=>{
      const seen=new Map([[start.id,start.seq]])
      for(const [id] of seen){
        expect(seen.size<=4096,'Choose a more recent common checkpoint.')
        const row=this.db.prepare("SELECT parent,json_extract(data,'$.otherParent') AS other FROM history WHERE id=? AND epoch=?").get(id,start.epoch)
        for(const p of [row.parent,row.other])if(p&&!seen.has(p))seen.set(p,this.db.prepare('SELECT seq FROM history WHERE id=?').get(p).seq)
      }
      return seen
    }
    const one=ancestors(a),two=ancestors(b)
    const shared=[...one].filter(([id])=>two.has(id)).sort((x,y)=>y[1]-x[1])
    expect(shared.length,'These versions have no shared history.')
    const base=this.read(shared[0][0])
    const older=ancestors(base)
    expect(shared.every(([id])=>older.has(id)),'These histories have multiple merge bases. Choose a single common checkpoint and record both copies again.')
    const layout=e=>stringify([e.projects.map(p=>[p.id,uniquePaths(p)]),e.connections])
    expect(layout(base)===layout(a)&&layout(base)===layout(b),'Reconcile the connected project map before merging versions.')
    if(review)expect(review.base===base.id&&review.left===a.id&&review.right===b.id,
      'The reviewed versions have changed. Open the conflicts again.')
    const conflicts=[],raw=[],probes=[]
    for(const p of a.projects){
      const files={}
      for(const path of uniquePaths(p)){
        const source=e=>{
          const digest=e.projects.find(x=>x.id===p.id).files[path]
          return digest?this.object(digest):null
        }
        const from=source(base),ours=source(a),theirs=source(b)
        const detailed=!review&&path.endsWith('.cradle')&&ours!==from&&theirs!==from&&
          ![from,ours,theirs].includes(null)&&probes.length<32
        const parts=merge(from,ours,theirs,detailed)
        const overlap=parts.filter(x=>!Object.hasOwn(x,'text'))
        if(overlap.length&&detailed){
          // Spans are byte offsets, not JS character counts. Include earlier
          // non-overlapping edits on each side when locating this definition.
          let x=0,y=0
          for(const part of parts){
            const endX=x+bytes(part.left??part.text??part.ours)
            const endY=y+bytes(part.right??part.text??part.theirs)
            if(part.line&&probes.length<32&&endX>x&&endY>y)
              probes.push({part,project:p.id,path,ours:{start:x,end:endX},theirs:{start:y,end:endY}})
            x=endX;y=endY
          }
        }
        if(overlap.length){
          const file=review?.files[conflicts.length]
          conflicts.push({project:p.id,path,regions:overlap})
          if(!review)continue
          // Replay against pinned sources. Only the overlapping chunks are editable.
          expect(file?.project===p.id&&file.path===path&&Array.isArray(file.regions)&&
            file.regions.length===overlap.length,'Provide one decision per conflict in the original order.')
          for(const [i,part] of overlap.entries()){
            const choice=file.regions[i]
            expect(typeof choice==='string'||(choice===null&&parts.length===1&&
              (part.ours===null||part.theirs===null)),'Choose the result of every conflict before merging.')
            part.text=choice
          }
        }
        if(parts[0]?.text!==null)files[path]=parts.map(x=>x.text).join('')
      }
      raw.push({id:p.id,files})
    }
    if(review)expect(conflicts.length&&review.files.length===conflicts.length,'The review does not match these conflicts.')
    if(!review&&conflicts.length){
      if(probes.length){
        const sources=version=>version.checks.filter(c=>c.report&&c.modules?.some(m=>
          probes.some(x=>m.id===x.project&&m.path===x.path))).slice(0,4).map(c=>c.modules.map(m=>
          ({...m,source:this.object(version.projects.find(p=>p.id===m.id).files[m.path])})))
        const result=inspect({left:sources(a),right:sources(b),probes:probes.map(({part,...location})=>location)})
        for(const [i,example] of (result.examples||[]).entries())if(example)probes[i].part.example=example
      }
      return {created:false,base:base.id,left:a.id,right:b.id,conflicts}
    }
    const {created:createdAt,...saved}=this.status(this.detached(a,label,raw,b))
    return {...saved,createdAt,created:true,base:base.id}
  }
  newFolder(folder) {
    expect(typeof folder==='string'&&folder.trim(),'Choose a new folder.')
    const dest=resolve(folder)
    expect(outside(this.directory,dest)&&!fs.existsSync(dest),'Choose a new folder outside the Relay store.')
    const parent=fs.realpathSync.native(dirname(dest))
    const target=join(parent,dest.slice(dirname(dest).length))
    const scope=this.config()
    expect(outside(this.directory,target)&&scope.projects.every(p=>outside(p.root,target)),'Export to a new folder outside the original projects.')
    fs.mkdirSync(target,{mode:0o700})
    return target
  }
  worktrees(ref,folder,agents) {
    const entry=this.read(ref)
    expect(entry,'Choose a starting version.')
    expect(Array.isArray(agents)&&agents.length>=2&&agents.length<=10&&agents.every(isId),
      'Choose 2 to 10 agent names. Start with a letter and use only letters, digits, underscores or hyphens.')
    const names=new Set(agents.map(name=>name.toLowerCase()))
    expect(!names.has('base')&&names.size===agents.length,'Choose distinct agent names. The base folder is reserved.')
    const root=this.newFolder(folder)
    const base=this.export(entry.id,join(root,'base'),true)
    const worktrees=agents.map(name=>{
      const item=createWorktree(base.folder,join(root,name),name,base.git)
      this.rememberCopy(item.folder,entry.id)
      return item
    })
    return {id:entry.id,folder:root,base:base.folder,git:base.git,worktrees}
  }
  rememberCopy(folder,id){
    this.db.prepare('INSERT OR REPLACE INTO copies VALUES(?,?)').run(copyKey(folder),id)
  }
  export(ref,folder,git=false) {
    const entry=this.read(ref)
    expect(entry,'Choose a version to export.')
    const target=this.newFolder(folder)
    for(const p of entry.projects){
      expect(isId(p.id),'Invalid project name.')
      for(const [path,digest] of Object.entries(p.files)){
        const out=join(target,p.id,checkPath(path))
        fs.mkdirSync(dirname(out),{recursive:true,mode:0o700})
        fs.writeFileSync(out,this.object(digest),{flag:'wx',mode:0o600})
      }
    }
    const oid=git?createGit(target,entry.id):null
    this.rememberCopy(target,entry.id)
    return {id:entry.id,folder:target,git:oid}
  }
}
