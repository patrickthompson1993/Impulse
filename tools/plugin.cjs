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
function isolate(wasm,source){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{module:wasm,source,op:'check',args:[]},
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
  return async source=>sdk.checked(source,await isolate(wasm,sdk.sourceText(source)),invoke,compileTemplate)
}
async function main([command,...files]){
  if(command==='--help'||command==='-h'){console.log(usage);return}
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
