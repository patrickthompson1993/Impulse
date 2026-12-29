// SPDX-License-Identifier: Apache-2.0
// Offline SDK. Only Cradle code is accepted from plugin files. The worker
// sees an empty environment and runs that code through the same WASM API
// and test harness used in the editor.
'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {Worker,isMainThread,parentPort,workerData}=require('node:worker_threads')
const {makeRuntime}=require('../examples/IDE/host/bridge.js')
const {runCradlePlugin}=require('../examples/IDE/host/plugin-worker.js')
const sdk=require('../examples/IDE/host/plugin-sdk.js')
const {compileTemplate}=require('../examples/IDE/host/templates.js')
const usage=[
  'node tools/plugin.cjs new-view Name.cradle',
  'node tools/plugin.cjs preview Plugin.cradle [sample.txt] [events.json]',
  'node tools/plugin.cjs replay Plugin.cradle capture.impulse-view.json',
  'node tools/plugin.cjs check Plugin.cradle [more.cradle …]',
  'node tools/plugin.cjs pack team.impulse-plugins.json Plugin.cradle [more.cradle …]',
  'node tools/plugin.cjs verify team.impulse-plugins.json',
  'Add --json to print a machine-readable report.'
].join('\n')

function smallFile(name,limit){
  const fd=fs.openSync(name,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK)
  try{
    const stat=fs.fstatSync(fd)
    if(!stat.isFile()||stat.size>limit)throw Error('Choose a regular file up to '+limit+' bytes.')
    const bytes=Buffer.alloc(limit+1)
    let used=0,n
    while(used<=limit&&(n=fs.readSync(fd,bytes,used,limit+1-used,null))>0)used+=n
    if(used>limit)throw Error('The file grew past '+limit+' bytes while being read.')
    return new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,used))
  }finally{fs.closeSync(fd)}
}
function isolate(wasm,source,op='check',args=[]){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{module:wasm,source,op,args},
      env:{},execArgv:[],resourceLimits:{maxOldGenerationSizeMb:96,stackSizeMb:4}})
    let done=false
    const timer=setTimeout(()=>finish(Error('The plugin took too long to check.')),3500)
    function finish(error,info){
      if(done)return
      done=true;clearTimeout(timer)
      worker.terminate()
      if(error)reject(error)
      else resolve(info)
    }
    worker.once('message',m=>finish(m.error?Error(m.error):null,m.result))
    worker.once('error',e=>finish(e))
    worker.once('exit',()=>finish(Error('The plugin check exited early.')))
  })
}
function setup(){
  const root=path.resolve(__dirname,'..')
  const binary=process.env.CRADLE_RUNTIME||['compiler','dist'].map(dir=>path.join(root,dir,'compiler.wasm')).find(f=>fs.existsSync(f))
  if(!binary)throw Error('Missing compiler.wasm. Point CRADLE_RUNTIME to the Cradle runtime.')
  const wasm=new WebAssembly.Module(fs.readFileSync(binary))
  const policy=makeRuntime(wasm)
  const plugins=fs.readFileSync(path.join(root,'examples/IDE/Plugins.cradle'),'utf8')
  const compile=policy.ask({method:'compile',files:{plugins}})
  if(!compile.ok||!compile.report?.ok)throw Error(compile.error?.message||'The SDK policy did not pass its tests.')
  const invoke=(name,...args)=>{
    const result=policy.ask({method:'invoke',name,args})
    if(result.error||!result.ok)throw Error(result.error?.message||'Cannot check plugin policy.')
    return result.value
  }
  const check=async source=>sdk.checked(source,await isolate(wasm,sdk.sourceText(source)),invoke,compileTemplate)
  check.preview=async(source,input,events,options={})=>{
    const item=await check(source)
    const action=item.manifest.actions.find(a=>a.kind==='view'&&(!options.action||a.id===options.action))
    if(!action)throw Error('Choose a plugin with a visual action.')
    if(!Array.isArray(events)||events.length>16)throw Error('Provide an array of at most 16 events.')
    const language=options.language||(item.manifest.language==='*'?'Text':item.manifest.language)
    if(typeof language!=='string'||!/^[-a-zA-Z0-9.#+_]{1,48}$/.test(language))throw Error('Choose a sample language.')
    if(typeof input!=='string'||Buffer.byteLength(input)>sdk.limit||input.includes('\0'))throw Error('Choose a sample up to 64 KiB.')
    const sample=input.replace(/\r\n?/g,'\n'),lines=sample.split('\n').length
    let last
    for(const event of [{id:'',value:''},...events]){
      if(last){
        const w=last.widgets.find(w=>w.id===event?.id),v=event?.value
        const valid=w&&typeof v==='string'&&(
          (w.kind==='toggle'&&v===(w.value==='on'?'off':'on'))||
          (w.kind==='slider'&&v.trim()&&Number.isFinite(Number(v))&&Number(v)>=w.data[0]&&Number(v)<=w.data[1]&&String(Number(v))===v)||
          (!w.line&&['chart','sparkline'].includes(w.kind)&&/^(0|[1-9][0-9]*)$/.test(v)&&Number(v)<w.data.length)||
          (!w.line&&['button','node'].includes(w.kind)&&v===w.value))
        if(!valid)throw Error('Use a visible interactive widget ID and its actual event value.')
      }
      const args=[action.id,sample,language,event.id,event.value,last?.state||'']
      last=sdk.view(await isolate(wasm,source,'view',args),lines,invoke)
    }
    return last
  }
  return check
}
async function main([command,...files]){
  if(command==='--help'||command==='-h'){console.log(usage);return}
  if(command==='new-view'){
    if(files.length!==1||!files[0].endsWith('.cradle'))throw Error(usage)
    const name=path.basename(files[0],'.cradle').replace(/([a-z])([A-Z])/g,'$1 $2').replace(/[-_ ]+/g,' ').trim()
    const id=name.toLowerCase().replaceAll(' ','-')
    if(!sdk.validID.test(id))throw Error('Choose a simple plugin name of up to 40 letters, digits or dashes.')
    const starter=smallFile(path.join(__dirname,'../examples/IDE/Plugins/FlowLens.cradle'),sdk.limit)
      .replace('"flow-lens"',JSON.stringify(id)).replace('"Flow Lens"',JSON.stringify(name))
    await setup()(starter)
    fs.writeFileSync(files[0],starter,{encoding:'utf8',flag:'wx',mode:0o600})
    console.log(json?JSON.stringify({ok:true,id,output:files[0]}):'Created '+files[0])
    return
  }
  if(command==='replay'){
    if(files.length!==2)throw Error(usage)
    const f=JSON.parse(smallFile(files[1],2*1024*1024))
    if(f?.format!=='impulse.view.1'||!sdk.validID.test(f.action)||typeof f.language!=='string'||!f.language||
       typeof f.action!=='string'||!Array.isArray(f.expected?.widgets))throw Error('Choose a visual replay from Impulse.')
    const view=await setup().preview(smallFile(files[0],sdk.limit),f.sample,f.events,f)
    const equal=require('node:util').isDeepStrictEqual
    for(const key of ['title','state'])if(view[key]!==f.expected[key])throw Error('The resulting view '+key+' changed.')
    for(let i=0;i<Math.max(view.widgets.length,f.expected.widgets.length);i++){
      const actual=view.widgets[i],before=f.expected.widgets[i]
      if(!equal(actual,before)){
        const field=['id','kind','label','value','tone','line','data'].find(k=>!equal(actual?.[k],before?.[k]))
        throw Error('Widget '+(i+1)+(actual?' ('+actual.id+')':'')+' changed'+(field?' · '+field:'')+'.')
      }
    }
    console.log(json?JSON.stringify({ok:true,command,events:f.events.length,widgets:view.widgets.length}):
      'Replay passed · '+f.events.length+' events · '+view.widgets.length+' widgets')
    return
  }
  if(command==='preview'){
    if(!files.length||files.length>3)throw Error(usage)
    const input=files[1]?smallFile(files[1],sdk.limit):'// My example\nconst speed = 1'
    const events=files[2]?JSON.parse(smallFile(files[2],16384)):[]
    const view=await setup().preview(smallFile(files[0],sdk.limit),input,events)
    console.log(json?JSON.stringify({ok:true,command,view}):JSON.stringify(view,null,2))
    return
  }
  const output=command==='pack'?files.shift():null
  if(!['check','pack','verify'].includes(command)||!files.length||files.length>sdk.max||command==='verify'&&files.length!==1)throw Error(usage)
  const validate=setup()
  let items=[]
  if(command==='verify')items=await sdk.unpack(smallFile(files[0],sdk.packLimit),validate)
  else{
    for(const file of files){
      try{
        if(!file.toLowerCase().endsWith('.cradle'))throw Error('Choose a .cradle file.')
        items.push(await validate(smallFile(file,sdk.limit)))
      }catch(error){throw Error(file+' · '+error.message)}
    }
    const pack=await sdk.pack(items)
    if(output)fs.writeFileSync(output,pack,{encoding:'utf8',flag:'wx',mode:0o600})
  }
  const plugins=[]
  for(const item of items){
    const {id,manifest:{version,language},passed,access,source}=item
    plugins.push({id,version,language,passed,access,sha256:await sdk.digest(source)})
  }
  if(json)console.log(JSON.stringify({ok:true,command,output,plugins}))
  else{
    for(const p of plugins)console.log(p.id+' v'+p.version+' · '+p.passed+' passed · '+p.language+' · '+p.sha256)
    if(output)console.log('Saved '+output)
  }
}
const json=process.argv.includes('--json')
if(!isMainThread)parentPort.postMessage(runCradlePlugin(workerData,makeRuntime))
else main(process.argv.slice(2).filter(arg=>arg!=='--json')).catch(error=>{
  if(json)console.log(JSON.stringify({ok:false,message:error.message}))
  else console.error(error.message)
  process.exitCode=1
})
