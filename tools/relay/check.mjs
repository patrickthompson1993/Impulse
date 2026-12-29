// Compiler isolation boundary. Only saved UTF-8 strings enter WebAssembly.
// A failed program still has a history entry and a useful diagnostic.
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {analyze} from './analyze.mjs'
import {bundled,readCompiler} from './files.mjs'

const {makeRuntime}=createRequire(import.meta.url)(bundled?'./bridge.cjs':'../../examples/IDE/host/bridge.js')
const {data:bytes,digest}=readCompiler()
const module=new WebAssembly.Module(bytes)
// Compare pure, compatible numeric definitions in the two exact edited spans.
// Use the compiler, never an expression parser or an executable from a project.
// The parent limits both time and memory, including for pathological programs.
function examples({left,right,probes}){
  function compile(groups){
    const cache=new Map()
    return (key,span)=>{
      const group=groups.find(list=>list.some(m=>m.id===key.project&&m.path===key.path))
      if(!group)return
      const owner=group.find(m=>m.id===key.project&&m.path===key.path)
      if(!cache.has(group)){
        if(cache.size>=4)return
        const runtime=makeRuntime(module)
        const reply=runtime.ask({method:'compile',files:Object.fromEntries(group.map(m=>[m.name,m.source]))})
        cache.set(group,reply.ok?{runtime,defs:reply.definitions||[]}:null)
      }
      const entry=cache.get(group)
      if(!entry)return
      const defs=entry.defs.filter(d=>d.project===owner.name&&d.effects?.length===0&&
        d.span?.start<span.end&&d.span?.end>span.start&&d.type==='f64'&&
        d.inputs?.length<=6&&d.inputs.every(([,t])=>t==='f64'))
      return {runtime:entry.runtime,defs}
    }
  }
  function* inputs(n){
    if(n===0){yield [];return}
    for(const value of [0,1,-1,2,0.5,10])yield Array(n).fill(value)
    if(n>1)for(let i=0;i<n;i++)yield Array.from({length:n},(_,j)=>i===j?2:1)
  }
  const getLeft=compile(left),getRight=compile(right)
  let budget=192
  return probes.map(probe=>{
    if(budget<=0)return null
    const a=getLeft(probe,probe.ours),b=getRight(probe,probe.theirs)
    if(!a||!b)return null
    for(const def of a.defs){
      const symbol=def.name
      if(!b.defs.some(d=>d.name===symbol&&d.inputs.length===def.inputs.length))continue
      for(const args of inputs(def.inputs.length)){
        if(--budget<0)return null
        const request={method:'run',symbol,args}
        const x=a.runtime.ask(request).result,y=b.runtime.ask(request).result
        if(Number.isFinite(x)&&Number.isFinite(y)&&x!==y)return {symbol,args,left:x,right:y}
      }
    }
    return null
  })
}
const data=JSON.parse(readFileSync(0,'utf8'))
if(Array.isArray(data)){
  const checks=analyze(data,request=>makeRuntime(module).ask(request))
  console.log(JSON.stringify({compiler:digest,checks}))
}else{
  console.log(JSON.stringify({compiler:digest,examples:examples(data)}))
}
