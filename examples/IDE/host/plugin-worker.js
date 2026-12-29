// One invocation, one fresh compiler instance, no imports or native bridge.
// Only the interpreted Cradle program sees the bounded arguments of its entry point.
function runCradlePlugin({module,source,op,args},makeRuntime){
  try{
    const engine=makeRuntime(module)
    const compiled=engine.ask({method:'compile',files:{extension:source}})
    const {report,records=[],dataDefinitions=[],definitions=[]}=compiled
    if(!compiled.ok||!report?.ok){
      const fail=report?.tests?.find(test=>!test.passed)
      const diagnostic=compiled.error||fail?.diagnostic
      throw Error([fail?.name?.split('test:').pop(),diagnostic?.line&&'Line '+diagnostic.line,
        diagnostic?.message||fail?.reason||'Plugin tests did not pass.',diagnostic?.hint].filter(Boolean).join(' · '))
    }
    if(!report.passed)throw Error('Add a passing Cradle test to this plugin.')
    const symbols=[...dataDefinitions,...definitions]
    if(symbols.some(d=>d.kind==='tool'||d.effects?.length))
      throw Error('Plugins must be pure. Remove tool exports and stateful functions.')
    const fields={
      Plugin:{api:'number',id:'text',name:'text',version:'text',description:'text',language:'text',actions:'extension.Action[]'},
      Action:{id:'text',title:'text',kind:'text'},
      Finding:{line:'number',message:'text',before:'text',after:'text'},
      Widget:{id:'text',kind:'text',label:'text',value:'text',tone:'text',line:'number',data:'number[]'},
      View:{title:'text',state:'text',widgets:'extension.Widget[]'},
      PanelRow:{label:'text',value:'text',line:'number',progress:'number'},
      Template:{label:'text',detail:'text',body:'text'},
      Syntax:{keywords:'text[]',types:'text[]',literals:'text[]',functions:'text[]',classes:'text[]',
        comment:'text',blockOpen:'text',blockClose:'text',quotes:'text'}
    }
    function record(type){
      const r=records.find(d=>d.name==='extension.'+type)
      const shape=Object.entries(fields[type])
      if(!r||r.fields.length!==shape.length||shape.some(([key,kind])=>!r.fields.some(f=>f.name===key&&f.type===kind)))
        throw Error('Expected record '+type+' { '+shape.map(([k,v])=>k+': '+v.replace('extension.','')).join(', ')+' }')
    }
    const signatures={manifest:[0,'extension.Plugin'],run:[3,'text'],panel:[3,'extension.PanelRow[]'],view:[6,'extension.View'],inspect:[2,'extension.Finding[]'],snippets:[0,'extension.Template[]'],complete:[4,'extension.Template[]'],hover:[2,'text'],syntax:[0,'extension.Syntax']}
    const exported=[]
    for(const [name,[count,type]] of Object.entries(signatures)){
      const fn=symbols.find(d=>d.name==='extension.'+name&&d.kind==='pub')
      if(!fn&&name!=='manifest')continue
      if(!fn||fn.inputs.length!==count||fn.inputs.some(p=>p[1]!=='text')||fn.type!==type){
        throw Error('Export '+name+'('+Array(count).fill('text').join(', ')+') -> '+type.replace('extension.','')+'.')
      }
      exported.push(name)
    }
    record('Action');record('Plugin')
    if(exported.includes('inspect'))record('Finding')
    if(exported.includes('view')){record('View');record('Widget')}
    if(exported.includes('panel'))record('PanelRow')
    if(exported.includes('syntax'))record('Syntax')
    if(exported.includes('snippets')||exported.includes('complete'))record('Template')
    function invoke(name,values=[]){
      if(!exported.includes(name))throw Error('Missing exported '+name+' handler.')
      const result=engine.ask({method:'invoke',name:'extension.'+name,args:values})
      if(!result.ok)throw Error(result.error?.message||'Cannot run '+name+'.')
      return result.value
    }
    let result
    if(op==='check'){
      result={manifest:invoke('manifest'),snippets:exported.includes('snippets')?invoke('snippets'):[],
        passed:report.passed,checks:exported.includes('inspect'),runs:exported.includes('run'),views:exported.includes('view'),panels:exported.includes('panel'),
        completes:exported.includes('complete'),hovers:exported.includes('hover'),
        syntax:exported.includes('syntax')?invoke('syntax'):null}
    }else if(op==='batch'){
      if(args.length>32)throw Error('Return a smaller inspection batch.')
      let size=0
      result=args.map(input=>{
        try{
          const issues=invoke('inspect',input)
          if(!Array.isArray(issues)||issues.length>100)throw Error('Return at most 100 findings per file.')
          const bytes=JSON.stringify(issues).length
          if(bytes>196608)throw Error('Too many findings. Reduce the inspection output.')
          size+=bytes
          // Have the host retry smaller groups instead of skipping large results.
          if(size>393216)return {retry:true}
          return {issues}
        }catch(e){return {error:String(e.message||e).slice(0,260)}}
      })
    }else if(['run','inspect','panel','view','complete','hover'].includes(op)){
      result=invoke(op,args)
      if(op==='complete'&&(!Array.isArray(result)||result.length>16))throw Error('Return at most 16 completions per request.')
      if(op==='hover'&&(typeof result!=='string'||result.length>1600))throw Error('Keep hover help under 1,600 characters.')
      if(op==='view'&&(!result||!Array.isArray(result.widgets)||result.widgets.length>128))throw Error('Return a view with up to 128 widgets.')
      if(op==='panel'&&(!Array.isArray(result)||result.length>200))throw Error('Return at most 200 panel rows.')
      if(op==='inspect'&&(!Array.isArray(result)||result.length>100))throw Error('Return at most 100 findings per file.')
    }else throw Error('Unknown plugin operation.')
    if(JSON.stringify(result).length>(op==='batch'?524288:196608))throw Error('Plugin output exceeds 192 KiB.')
    return {result}
  }catch(error){return {error:String(error.message||error).slice(0,600)}}
}
if(typeof module!=='undefined'&&module.exports)module.exports={runCradlePlugin}
else self.onmessage=({data})=>self.postMessage(runCradlePlugin(data,makeRuntime))
