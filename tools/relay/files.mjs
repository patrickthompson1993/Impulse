// Only a user-selected set of source files is readable. Project manifests
// are suggestions at connect time, never an authority to expand access later.
import fs from 'node:fs'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {join, resolve, relative, isAbsolute, sep, dirname} from 'node:path'
import {execFileSync} from 'node:child_process'

export const hash = data => createHash('sha256').update(data).digest('hex')
export const bytes = s => Buffer.byteLength(s,'utf8')
export const unique = values => [...new Set(values)]
export const maxFile=1024*1024, maxBytes=16*maxFile, maxPaths=1024
export const isId = text => typeof text==='string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(text) &&
  !['__proto__','prototype','constructor'].includes(text)
export function expect(ok,message) { if (!ok) throw Error(message) }
// The watcher and the isolated checker must identify the same compiler.
// Probe file metadata on idle ticks. Hash bytes only on an actual change.
const local=name=>fileURLToPath(new URL(name,import.meta.url))
export const bundled=fs.existsSync(local('./bridge.cjs'))
const publicBuild=!bundled&&fs.existsSync(local('../../compiler'))
const wasm=local(bundled?'../compiler.wasm':publicBuild?'../../compiler/compiler.wasm':'../../dist/compiler.wasm')
const sums=local(bundled?'../Notices/compiler/SHA256SUMS':'../../compiler/SHA256SUMS')
let cached
export function compilerStamp(){
  return [wasm,sums].map(path=>{
    const entry=fs.statSync(path,{bigint:true,throwIfNoEntry:false})
    return entry?[entry.dev,entry.ino,entry.ctimeNs,entry.size].join('.'):'missing'
  }).join('/')
}
export function readCompiler(){
  const data=fs.readFileSync(wasm),digest=hash(data)
  if(publicBuild||fs.existsSync(sums))
    expect(fs.readFileSync(sums,'utf8').split(/\r?\n/).includes(digest+'  compiler.wasm'),'Restore the verified compiler.')
  return {data,digest}
}
export function compilerIdentity(){
  const stamp=compilerStamp()
  if(cached?.stamp===stamp)return cached.digest
  const {digest}=readCompiler()
  expect(stamp===compilerStamp(),'The compiler changed during the scan. Retry the check.')
  cached={stamp,digest}
  return digest
}
export function outside(root,other) {
  const path=relative(root,other)
  return path==='..'||path.startsWith('..'+sep)||isAbsolute(path)
}
const textSource=/\.(?:cradle|js|ts|mts|cts|jsx|tsx|mjs|cjs|kt|kts|java|gradle|groovy|rb|py|go|rs|swift|c|cc|cpp|h|cs|scala|clj|cljs|sql|graphql|html|css|vue|svelte|proto|md)$/i
export function checkPath(path) {
  expect(typeof path==='string'&&path.length<=512&&!/[\\:\u0000-\u001f\u007f]/.test(path)&&
    path.split('/').every(x=>x&&!x.startsWith('.')&&!['node_modules','vendor','build','target','dist','out'].includes(x.toLowerCase()))&&
    (textSource.test(path)||path==='cradle.json')&&!/(^|[/. _-])(credentials?|secrets?|passwords?|private[-_]?keys?|tokens?)([/. _-]|$)/i.test(path),
    'Choose a relative source file. Hidden files, credentials, output directories and links are excluded.')
  return path
}
const decode = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
export function utf8(data,path) {
  expect(data.length<=maxFile&&!data.includes(0), 'Expected at most 1 MiB of text in '+path)
  const value=decode.decode(data)
  expect(!/-----BEGIN (?:ENCRYPTED |RSA |DSA |EC |OPENSSH )?PRIVATE KEY-----|(?:github_pat_|gh[pousr]_|sk_live_|AKIA)[a-zA-Z0-9_]{16,}/.test(value),
    'A credential-like value was detected. Exclude or sanitize '+path+' before connecting.')
  return value
}
export function diskSource(root,path,retry=true) {
  const full=join(root,checkPath(path))
  let fd
  try {
    expect(fs.realpathSync.native(full)===full,'Cannot snapshot a link in '+path)
    fd=fs.openSync(full,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    const before=fs.fstatSync(fd,{bigint:true})
    expect(before.isFile()&&before.size<=maxFile&&before.nlink===1n, 'Choose a regular, unlinked source file under 1 MiB for '+path)
    const data=Buffer.alloc(Number(before.size)+1)
    let size=0
    while(size<data.length){
      const n=fs.readSync(fd,data,size,data.length-size,null)
      if(!n)break
      size+=n
    }
    const info=fs.lstatSync(full,{bigint:true})
    // A Files On-Demand provider may hydrate the inode during the first
    // read. Reopen once and require an internally consistent second read.
    if(retry&&info.ino===before.ino&&(info.ctimeNs!==before.ctimeNs||size!==Number(before.size)))
      return diskSource(root,path,false)
    expect(info.ino===before.ino&&info.dev===before.dev&&info.ctimeNs===before.ctimeNs&&
      size===Number(before.size)&&fs.realpathSync.native(full)===full,'A file changed while it was read. Try again.')
    return utf8(data.subarray(0,size),path)
  } catch(err) {
    if(err.code==='ENOENT')return null
    throw err
  } finally {
    if(fd!=null)fs.closeSync(fd)
  }
}
export function selection(id,folder,chosen=[],store) {
  expect(isId(id),'Use a short project name starting with a letter.')
  const root=fs.realpathSync.native(resolve(folder))
  expect(fs.statSync(root).isDirectory()&&root!==dirname(root)&&outside(root,store)&&outside(store,root),
    'Choose a project folder separate from the private Relay database.')
  let manifest=null
  if(!chosen.length||chosen.includes('cradle.json')){
    const source=diskSource(root,'cradle.json')
    if(source!=null)manifest=JSON.parse(source).projects
  }
  if(!chosen.length){
    expect(manifest&&typeof manifest==='object'&&!Array.isArray(manifest)&&Object.keys(manifest).length,
      'Select source files explicitly or choose a project with cradle.json and a projects map.')
    chosen=['cradle.json',...Object.values(manifest)]
  }
  const paths=unique(chosen.map(checkPath)).sort()
  expect(paths.length<=maxPaths&&new Set(paths.map(x=>x.toLowerCase())).size===paths.length,'Choose up to 1,024 distinct source paths.')
  let total=0
  for(const path of paths) {
    const value=diskSource(root,path)
    expect(value!==null,'Missing selected source '+path)
    expect((total+=bytes(value))<=maxBytes,'Choose at most 16 MiB of source.')
  }
  const stat=fs.statSync(root,{bigint:true})
  return {id,root,identity:stat.dev+':'+stat.ino,paths}
}
export function verifyRoot(project) {
  const {root,identity}=project
  const stat=fs.statSync(root,{bigint:true})
  expect(fs.realpathSync.native(root)===root&&stat.dev+':'+stat.ino===identity,'A connected directory was replaced. Reconnect it explicitly.')
}
function git(root,args,{input,env={}}={}) {
  return execFileSync('git',['--no-pager','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',
    '-c','gc.auto=0','-c','maintenance.auto=false','-c','protocol.allow=never','-c','log.showSignature=false',
    '-c','commit.gpgSign=false','-c','tag.gpgSign=false',...args],{
    cwd:root,input,timeout:5000,maxBuffer:maxBytes+8192,stdio:['pipe','pipe','pipe'],
    env:{PATH:process.platform==='win32'?process.env.PATH:'/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin',
      LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
      GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',GIT_LITERAL_PATHSPECS:'1',GIT_NO_LAZY_FETCH:'1',
      GIT_ALLOW_PROTOCOL:'',GIT_NO_REPLACE_OBJECTS:'1',GIT_CEILING_DIRECTORIES:dirname(root),...env}
  })
}
export function gitHead(root) {
  // No subprocess on the hot watch path. Handle loose refs, packed refs,
  // detached and unborn HEAD. Fall back for linked worktrees and reftable.
  const folder=join(root,'.git')
  if(!fs.existsSync(folder))return null
  const read=(path,limit=1024)=>{
    const name=join(folder,path)
    if(!fs.existsSync(name))return ''
    const st=fs.lstatSync(name)
    if(!st.isFile()||st.size>limit||fs.realpathSync.native(name)!==name)return ''
    return fs.readFileSync(name,'utf8').trim()
  }
  const valid=x=>/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(x)
  const head=read('HEAD')
  if(valid(head))return {oid:head,branch:null}
  const ref=head.startsWith('ref: ')?head.slice(5):''
  if(/^refs\/heads\/[a-zA-Z0-9_.\/-]+$/.test(ref)&&!ref.includes('..')&&!ref.includes('//')){
    const oid=read(ref)||read('packed-refs',4*1024*1024).split('\n').find(s=>s.endsWith(' '+ref))?.split(' ')[0]
    if(valid(oid))return {branch:ref.slice(11),oid}
    if(!oid&&!fs.existsSync(join(folder,'reftable')))return {branch:ref.slice(11),oid:null}
  }
  try {
    const oid=git(root,['rev-parse','--verify','HEAD^{commit}']).toString().trim()
    return valid(oid)?{branch:null,oid}:null
  } catch{return null}
}
export function gitVersion(project,revision,{allowEmpty=false}={}) {
  expect(typeof revision==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,253}$/.test(revision)&&!revision.includes('..'),'Use a branch, tag or full commit ID.')
  const {root,paths}=project
  expect(fs.existsSync(join(root,'.git')),'Import from a Git repository root.')
  const oid=git(root,['rev-parse','--verify','--end-of-options',revision+'^{commit}']).toString().trim()
  const files=new Map()
  let total=0
  for(const line of git(root,['ls-tree','-rz',oid,'--',...paths]).toString().split('\0').filter(Boolean)){
    const [details,path]=line.split('\t'),[mode,kind,blob]=details.split(' ')
    expect(paths.includes(path)&&kind==='blob'&&['100644','100755'].includes(mode),'Only pinned plain files can be imported.')
    const data=git(root,['cat-file','blob',blob])
    expect((total+=data.length)<=maxBytes,'Imported Git tree is too large.')
    files.set(path,utf8(data,path))
  }
  expect(allowEmpty||files.size,'None of the selected sources exist at this commit.')
  return {git:{branch:null,oid},files}
}
// Inspect immutable trees. Only count the paths outside the project selection.
// No checkout, content filters, local hooks or remote access are involved.
export function outgoingTrees(project,base,head){
  const at=oid=>{
    expect(typeof oid==='string'&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid),'Preview the push first. Use a full Git commit ID.')
    const version=gitVersion(project,oid,{allowEmpty:true})
    expect(oid===version.git.oid,'Expected an exact commit ID.')
    return version
  }
  const before=base==='new'?null:at(base),after=at(head)
  const args=before?['diff','--no-ext-diff','--no-textconv','--no-renames','--name-only','-z',base,head,'--']:
    ['ls-tree','-rz','--name-only',head,'--']
  const selected=new Set(project.paths)
  const unselected=git(project.root,args).toString().split('\0').filter(x=>x&&!selected.has(x)).length
  return {before,after,unselected}
}
export function createGit(root,id){
  // Never point git at a live checkout. Exports always start in a new folder.
  git(root,['init','--template=','-q','-b','main'])
  git(root,['add','--','.'])
  const author={'GIT_AUTHOR_NAME':'Impulse Relay','GIT_AUTHOR_EMAIL':'relay@localhost','GIT_COMMITTER_NAME':'Impulse Relay','GIT_COMMITTER_EMAIL':'relay@localhost'}
  git(root,['commit','--allow-empty','--quiet','-m','Relay checkpoint '+id],{env:author})
  return gitHead(root)?.oid
}

export function createWorktree(base,folder,name,oid){
  const branch='agent/'+name
  git(base,['worktree','add','--quiet','--no-track','-b',branch,folder,oid])
  expect(gitHead(folder)?.oid===oid,'The worktree did not start from the reviewed Git commit.')
  return {name,branch,folder,oid}
}
