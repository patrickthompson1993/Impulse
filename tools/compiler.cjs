// Build-time entry point for the portable compiler. Only checked-in examples
// belong here. The editor runs the same WASM in a separate browser worker.
const {readFileSync,writeFileSync,realpathSync,statSync} = require('node:fs')
const {join,resolve,dirname,relative,isAbsolute,sep} = require('node:path')
const {makeRuntime} = require('../examples/IDE/host/bridge.js')
const [action,input,...args] = process.argv.slice(2)
const path=realpathSync(input)
const root=dirname(path)
const source=f=>{
  const p=realpathSync(resolve(root,f)), name=relative(root,p)
  if(name==='..'||name.startsWith('..'+sep)||isAbsolute(name)||!name.endsWith('.cradle')||statSync(p).size>1048576)
    throw Error('Expected a local .cradle file in the example folder.')
  return readFileSync(p,'utf8')
}
const entries=path.endsWith('.json')?JSON.parse(readFileSync(path,'utf8')).projects:{'':path}
const files=Object.fromEntries(Object.entries(entries).map(([key,f])=>[key,source(f)]))
const engine=makeRuntime(new WebAssembly.Module(readFileSync(join(__dirname,'../compiler/compiler.wasm'))))
const result=engine.ask({method:'compile',files})
if(!result.ok||!result.report?.ok){
  console.error(JSON.stringify(result.error||result.report))
  process.exitCode=1
}else if(action==='test'){
  console.log(JSON.stringify({ok:true,report:result.report}))
}else if(action==='build'&&args[0]==='--emit'&&args[1]==='wasm'&&args[2]==='-o'){
  const bytes=engine.binary()
  if(!bytes.length||!WebAssembly.validate(bytes))throw Error('Expected a numeric WebAssembly module.')
  writeFileSync(args[3],bytes,{flag:'wx'})
  console.log(JSON.stringify({ok:true,built:args[3]}))
}else if(action==='run'){
  const reply=engine.ask({method:'invoke',name:args[0],args:args.slice(1).filter(x=>x!=='--json').map(x=>JSON.parse(x))})
  if(!reply.ok)throw Error(JSON.stringify(reply.error))
  console.log(JSON.stringify(reply))
}else throw Error('Expected test, run or build --emit wasm -o PATH.')
