const startedAt = performance.now()
const timing = {preview:[],gesture:[],live:[],checks:[],completion:[],paint:[],frame:[],startup:0}
const measure = (key, ms) => {
  const list = timing[key]
  if(list.length >= 250) list.shift()
  list.push(ms)
}
const enc = new TextEncoder(), dec = new TextDecoder('utf-8',{ignoreBOM:true})
const from64 = value => typeof Uint8Array.fromBase64 === 'function'
    ? Uint8Array.fromBase64(value) : Uint8Array.from(atob(value), char => char.charCodeAt(0))
const byteOffset = (str,index) => enc.encode(str.slice(0,index)).length
function charRange(source, span) {
  if(!span) return {start:0,end:0}
  const data = enc.encode(source)
  const start = dec.decode(data.subarray(0,span.start)).length
  return {start,end:start + dec.decode(data.subarray(span.start,span.end)).length}
}

let kernel, program, toolProgram, compiler, wasmEngine, commandList, lexicon, templates
// Keep the initial editor independent of less frequently used subsystems.
// Both groups use the same compiler module. Their Cradle sources stay
// separately editable and the tool instance is created on first use.
const startupModules=new Set(['workbench','language','frame','projects'])
function loadProgram(core){
  const files=Object.fromEntries(Object.entries(EMBED.modules).filter(([name])=>startupModules.has(name)===core))
  const runtime=makeRuntime(wasmEngine)
  const info=runtime.ask({method:'compile',files})
  if(!info.report?.ok)throw Error(info.error?.message||'The IDE modules failed their self-tests.')
  return runtime
}
function cr(name,...args) {
  const runtime=startupModules.has(name.slice(0,name.indexOf('.')))?program:(toolProgram??=loadProgram(false))
  const result = runtime.ask({method:'invoke',name,args})
  if(result.error || result.ok===false) throw Error(name+' · '+(result.error?.message || 'Call failed'))
  return result.value
}

// Only one worker belongs to the workspace. Compilations and queries are
// ordered. Each caller checks the document generation before presenting data.
class Compiler {
  constructor(module) {
    this.id = 0
    this.jobs = new Map()
    const url = URL.createObjectURL(new Blob([EMBED.worker], {type:'text/javascript'}))
    this.thread = new Worker(url,{name:'CRADLE language service'})
    URL.revokeObjectURL(url)
    this.thread.onmessage = ({data:{id,data,error,ms}})=>{
      const job = this.jobs.get(id)
      if(!job) return
      this.jobs.delete(id)
      clearTimeout(job.timer)
      if(error) job.reject(Error(error))
      else {
        if(data && ms!=null) data.ms=ms
        job.resolve(data)
      }
    }
    this.thread.onerror = e=>this.dispose(e.message || 'The compiler worker stopped.')
    this.ready = this.call({},module)
  }
  call(request,module) {
    if(this.stopped) return Promise.reject(Error(this.stopped))
    return new Promise((resolve,reject)=>{
      const id = ++this.id
      const timer = setTimeout(()=>this.dispose('Compiler timeout. Restart the compiler from Find Action.'),20000)
      this.jobs.set(id,{resolve,reject,timer})
      try {this.thread.postMessage({id,request,module})}
      catch(err){this.jobs.delete(id);clearTimeout(timer);reject(err)}
    })
  }
  dispose(message='Workspace changed') {
    this.stopped=message
    this.thread.terminate()
    for(const {reject,timer} of this.jobs.values()){clearTimeout(timer);reject(Error(message))}
    this.jobs.clear()
  }
}
const ask = request => compiler.call(request)

async function loadEngine() {
  kernel = new WebAssembly.Instance(new WebAssembly.Module(from64(EMBED.kernel)),{math:Math}).exports
  const stream = new Blob([from64(EMBED.compiler)]).stream().pipeThrough(new DecompressionStream('gzip'))
  const response=new Response(stream,{headers:{'Content-Type':'application/wasm'}})
  wasmEngine=typeof WebAssembly.compileStreaming==='function'
    ?await WebAssembly.compileStreaming(response)
    :await WebAssembly.compile(await response.arrayBuffer())
  compiler = new Compiler(wasmEngine)
  program = loadProgram(true)
  commandList=cr('workbench.menu','')
  lexicon=Object.fromEntries(Object.entries(cr('language.words')).map(([k,v])=>[k,new Set(v)]))
  templates=cr('language.snippets')
  await compiler.ready
}
