// The Cradle console dispatches a fixed set of IDE operations. No shell, path resolution
// outside the workspace, arbitrary bridge calls or dynamic JS evaluation.
const cradleConsole=(()=>{
  const terminals=new WeakMap()
  const verbs=['check','test','run','build','repl','open','ls','pwd','help','clear','history']
  const help=[
    'ls [folder]        List workspace files     ·    open <path>    Open a file',
    'check [path]       Check connected files   ·    test [path]    Run tests',
    'run [path] [name] [args]    Example: run motion.impulse 2 2',
    'build [path]       Build WebAssembly       ·    repl [path]    Enter a live session',
    'Use JSON for text, records or lists. Quote paths with spaces. Optional prefix: cradle',
    'pwd   history   clear   help      ↑ ↓ Recall commands    Tab Complete'
  ].join('\n')
  const checkedError=()=>{
    const d=S.problems[0]
    return Error(d?[d.code,d.path+(d.line?':'+d.line:''),d.message,d.hint].filter(Boolean).join(' · '):
      S.pending?'The file changed during the check. Try again.':'Open a .cradle file or cradle.json first.')
  }
  async function verifyWorkspace(path){
    const space=S.space
    if(path&&path!==activePath())await openDoc(path)
    if(space!==S.space||path&&path!==activePath())throw Error('Workspace changed. Try again.')
    if(!await checkProject(true))throw checkedError()
    if(space!==S.space||S.pending||!S.context)throw checkedError()
    return S.context
  }
  async function build(path){
    const ctx=await verifyWorkspace(path)
    if(supportsHost('build')&&S.space.kind==='native'){
      if(dirty().some(d=>d.path===ctx.path||Object.hasOwn(ctx.byPath,d.path)))
        throw Error('Save the project files before building the on-disk Mac copy.')
      const root=S.space.root
      const result=await host.request('build',root?{root,path:ctx.path}:{path:ctx.path})
      if(result.code!==0||!result.artifact)throw Error(result.stderr||result.stdout||'No WebAssembly artifact was produced.')
      return 'Built '+result.artifact
    }
    const {ok,bytes}=await ask({method:'binary'})
    if(ctx!==S.context||ctx.generation!==S.generation||S.pending)throw Error('Source changed mid-build. Build again for the latest code.')
    if(!ok||!bytes?.length||!WebAssembly.validate(bytes))
      throw Error('This project has no WebAssembly output. Open a project with numeric calculations.')
    const stem=fileName(ctx.path)==='cradle.json'?S.space.name:fileName(ctx.path).replace(/\.cradle$/i,'')
    const name=(stem||'cradle').replace(/[^\w .-]/g,'_')+'.wasm'
    const saved=await saveFile(name,bytes,'application/wasm')
    return saved===false?'Export cancelled.':'Built '+name+' · '+humanSize(bytes.length)
  }
  async function buildAction(){
    const t=performance.now(),space=S.space
    try{
      const message=await build()
      if(space===S.space)pushOutput('Build WebAssembly',message,'ok',performance.now()-t)
    }catch(e){
      if(space===S.space)pushOutput('Build WebAssembly',errorText(e),'error',performance.now()-t)
    }
    if(space===S.space)showPanel('bottom','output',true)
  }
  function fileArg(raw){
    const match=/^(?:"([^"]+)"|'([^']+)'|([^\s]+))(?:\s+|$)/.exec(raw)
    if(!match)return {path:'',rest:raw}
    const path=(match[1]||match[2]||match[3]).replace(/^\.\/+/,'')
    if(!actualFile(path)||!S.space.docs.has(path))throw Error('Unknown workspace file. Type ls to see available paths.')
    return {path,rest:raw.slice(match[0].length)}
  }
  function runArgs(text,params){
    if(!text)return []
    // Whitespace-separated simple arguments, or full JSON for nested data.
    if(/^\[/.test(text)){
      try{
        const list=JSON.parse(text)
        return params.length===1&&params[0].type.endsWith('[]')&&!Array.isArray(list[0])?[list]:list
      }catch{}
    }
    try{return JSON.parse('['+text+']')}catch{}
    const tokens=text.match(/"(?:\\.|[^"\\])*"|[^\s]+/g)||[]
    try{return tokens.map(v=>JSON.parse(v))}
    catch{throw Error('Use JSON arguments, for example 2 2, "hello" or [{"name":"Io"}].')}
  }
  const reportText=r=>r.passed+' passed · '+r.failed+' failed'+(r.reused?' · '+r.reused+' cached':'')
  async function terminal(session,command){
    const print=session.print
    const [,verb,tail='']=/^(?:cradle\s+)?(\S+)(?:\s+([\s\S]*))?$/.exec(command)
    if(verb==='help'||verb==='cradle'&&!tail)return print(help)
    if(verb==='pwd')return print(S.space.name+' / '+(activePath()||''))
    if(verb==='ls'){
      const directory=tail.replace(/^["']|["']$/g,'').replace(/^\.\/?/,'').replace(/\/$/,'')
      const paths=[...S.space.docs.keys()].filter(p=>!directory||p.startsWith(directory+'/')).sort()
      return print(paths.join('\n')||'No files here. Type ls to list the workspace.')
    }
    if(!['check','test','run','build','repl','open'].includes(verb))
      throw Error('Unknown CRADLE command. Type help to see local tools. System shell commands are disabled.')
    const usePath=verb!=='run'||/^(?:["']|[^\s]+\.(?:cradle|json)(?:\s|$)|\.?\/)/i.test(tail)
    const {path,rest}=usePath?fileArg(tail):{path:'',rest:tail}
    if(rest&&verb!=='run')throw Error('Expected one workspace path. Quote a path containing spaces.')
    if(verb==='open'){
      if(!path)throw Error('Enter a path after open. Type ls to list workspace files.')
      await openDoc(path)
      return print('Opened '+path,'ok')
    }
    if(verb==='repl'){
      if(path)await openDoc(path)
      if(session.live())showPanel('bottom','repl',true)
      return
    }
    if(verb==='build')return print(await build(path),'ok')
    const start=performance.now()
    const ctx=await verifyWorkspace(path)
    if(!session.live())return
    const elapsed=()=>(performance.now()-start).toFixed(1)+' ms'
    if(verb==='check')return print('Checked '+ctx.path+' · '+Object.keys(ctx.files).length+' files · '+elapsed(),'ok')
    if(verb==='test'){
      for(const t of S.tests)print((t.passed?'✓ ':'× ')+(t.project?t.project+' / ':'')+t.name+(t.message?' · '+t.message:''),t.passed?'':'bad')
      const r=S.checked.report
      return print(reportText(r)+' · '+elapsed(),r.ok?'ok':'bad')
    }
    const parts=/^([a-zA-Z_]\w*(?:\.\w+)*)(?:\(([\s\S]*)\)|\s+([\s\S]*))?$/.exec(rest||S.selected)
    if(!parts)throw Error('Choose a run target. Example: run motion.impulse 2 2')
    const name=parts[1]
    const matches=S.symbols.filter(s=>s.runnable&&shortName(s.name)===name)
    const entry=symbolNamed(name)||symbolNamed(ctx.byPath[activePath()]+'.'+name)||(matches.length===1?matches[0]:null)
    if(!entry?.runnable)throw Error('No unique target named '+name+'. Choose '+(matches.length?matches.map(s=>s.name):S.targets).slice(0,6).join(', ')+'.')
    const args=!rest&&S.runArgs[entry.name]||runArgs(parts[2]||parts[3],entry.params)
    if(args.length!==entry.params.length)throw Error('Expected '+entry.signature)
    const previous=S.result
    await runTarget(entry.name,args,false)
    if(previous===S.result||!S.result)throw Error('Source changed during execution. Run again.')
    print(fmt(S.result.value),'ok',S.result.elapsed.toFixed(2)+' ms')
  }


  const replEval=(command,allowIncomplete=false)=>ask({method:'replEval',command,allowIncomplete})
  const responseText=r=>r.text||r.error?.message||r.error||'The REPL could not evaluate this input.'
  function checkedResponse(r){
    if(!r.ok)throw Error(responseText(r))
    return r
  }
  function editorNamespace(ctx=S.context){
    if(!ctx)return 'user'
    return ctx.byPath[activePath()]||symbolNamed(S.selected)?.project||Object.keys(ctx.files)[0]||'user'
  }
  async function ensureRepl(s,mode=''){
    const ctx=await readContext(activePath())||{key:'scratch',revision:'scratch',files:{'':''},byPath:{}}
    if(!s.live())return false
    const fresh=S.replKey!==ctx.key||s.worker!==compiler||mode==='restart'
    const force=mode===':reload'
    const changed=s.rev!==ctx.revision
    if(!fresh&&!force&&changed&&s.edited){
      if(s.warned!==ctx.revision)s.print('Editor changed. Your session definitions are still active. Use :reload to replace them with editor code.','note')
      s.warned=ctx.revision
    }else if(fresh||changed||force){
      const result=await ask({method:'replOpen',files:ctx.files})
      if(!s.live())return false
      if(!result.ok&&!fresh&&!force){
        if(s.warned!==ctx.revision)s.print('Keeping the last working session. '+responseText(result),'note')
        s.warned=ctx.revision
        return true
      }
      checkedResponse(result)
      s.ns=result.namespace
      if(fresh){
        // replOpen retains compatible latches, values and watches. A different
        // project (even one with identical names) must never inherit any of them.
        s.ns=checkedResponse(await replEval(':reset')).namespace
        if(!s.live())return false
      }
      s.worker=compiler;S.replKey=ctx.key;s.rev=ctx.revision;s.edited=false;s.warned=''
      if(!fresh||force)s.print('Reloaded editor code. Compatible latches, watches and recent results retained.','ok')
    }
    const next=editorNamespace(ctx)
    if((fresh||mode==='selection')&&next!==s.ns&&Object.hasOwn(ctx.files,next))
      s.ns=checkedResponse(await replEval(':ns '+next)).namespace
    return s.live()
  }
  async function evaluate(s,command,selected){
    if(command===':quit')return showPanel('bottom','terminal',true)
    if(!await ensureRepl(s,selected&&command!==':reload'?'selection':command))return
    if(command===':reload')return
    const previous=s.ns
    const result=await replEval(command,true)
    if(!s.live())return
    if(result.kind==='incomplete'){
      s.partial=command+'\n'
      return
    }
    s.partial=''
    s.ns=result.namespace||s.ns
    if(result.kind==='reset'){
      s.edited=false
      if(previous!==s.ns)s.ns=checkedResponse(await replEval(':ns '+previous)).namespace
    }
    if(result.ok&&(result.changed?.length||result.kind==='definition'||/^:(replace|fill)\b/.test(command)))s.edited=true
    if(result.report){
      for(const t of result.report.tests)if(!t.passed)s.print(t.name+' · '+(t.message||'failed'),'bad')
      s.print(reportText(result.report),result.report.ok?'ok':'bad')
    }else if(result.kind==='namespace'&&result.ok){
      s.print(s.ns+' · '+result.value.join('   '),'ok')
    }else s.print(responseText(result),result.ok?'ok':'bad',result.type)
  }

  function firstCompletion(list,text){
    const options=list.filter(value=>value.toLowerCase().startsWith(text.toLowerCase()))
    return options.find(value=>value===text)||options[0]
  }
  async function complete(s){
    const input=s.input
    const text=input.value,at=input.selectionStart
    if(s.fields.length){
      const next=s.fields.shift()
      input.setSelectionRange(next.start,next.end)
      return
    }
    if(!s.repl){
      const variant=text.slice(0,at).replace(/^cradle\s+/,'')
      const prefix=variant.match(/(?:^|\s)(["']?[^\s]*)$/)?.[1]||''
      const path=variant.includes(' ')
      const items=!path?verbs:/^run\s/.test(variant)?[...S.targets,...S.space.docs.keys()]:[...S.space.docs.keys()]
      let value=firstCompletion(items,prefix.replace(/^['"]/,''))
      if(!value)return
      if(value.includes(' '))value='"'+value+'"'
      input.setRangeText(value+(path?'':' '),at-prefix.length,at,'end')
      return
    }
    if(!await ensureRepl(s))return
    const source=s.partial+text
    const result=await ask({method:'complete',repl:true,source,offset:byteOffset(source,s.partial.length+at)})
    if(!s.live()||text!==input.value||at!==input.selectionStart)return
    const item=result.items?.[0]
    if(!item)return
    const range=charRange(source,result.span),start=range.start-s.partial.length,end=range.end-s.partial.length
    if(start<0||end>text.length)return
    input.setRangeText(item.insert,start,end,'end')
    const positions=item.fields?.length?item.fields:item.selection?[item.selection]:[]
    s.fields=positions.map(span=>{
      const f=charRange(item.insert,span)
      return {start:start+f.start,end:start+f.end}
    })
    if(s.fields.length)await complete(s)
    s.hint.textContent=item.example?.test?'From '+item.example.test:item.detail||''
  }

  function create(key,history){
    const repl=key==='repl'
    const input=field(repl?'REPL expression':'Terminal command','',repl?'Expression, declaration or :help':'Type a CRADLE command or help')
    const prompt=span('ccPrompt')
    const log=box('ccLog')
    log.setAttribute('role','log')
    log.setAttribute('aria-label',repl?'REPL transcript':'Terminal transcript')
    const title=span('ccTitle'),hint=span('ccHint')
    const tools=box('ccTools',span('ccLamp'),title,hint,grow())
    const send=ib(repl?'Evaluate':'Execute command','play',()=>submit())
    const root=box('ccConsole',tools,log,box('ccLine',prompt,input,send))
    const s={root,repl,input,history,hint,ns:'',partial:'',fields:[],edited:false,worker:null,
      live:()=>history===S[key==='terminal'?'console':'repl'],print,submit,refresh}
    let busy=false,cursor=history.length,draft=''
    function print(text,kind='',type=''){
      const node=box('ccEntry '+kind,el('pre','',String(text)),type&&span('ccType',type))
      log.append(node)
      while(log.childElementCount>350)log.firstChild.remove()
      log.scrollTop=log.scrollHeight
    }
    function refresh(){
      root.classList.toggle('ccWrap',S.prefs.wrapOutput)
      root.classList.toggle('ccBusy',busy)
      title.textContent=repl?'REPL · '+(s.ns||editorNamespace()):S.space.name
      prompt.textContent=repl?(s.partial?'…':(s.ns||editorNamespace())+' ›'):'cradle ›'
      input.placeholder=s.partial?'Continue the expression · Esc to cancel':repl?'Expression, declaration or :help':'Type a CRADLE command or help'
      for(const b of root.querySelectorAll('button'))b.disabled=busy
      input.readOnly=busy
      root.setAttribute('aria-busy',String(busy))
    }
    async function locked(fn){
      if(busy)return
      if(!s.live()){
        if(root.isConnected)showPanel('bottom',key,true)
        return
      }
      busy=true;refresh()
      try{await fn()}
      catch(e){print(errorText(e),'bad')}
      finally{
        busy=false;refresh()
        if(root.isConnected){
          if(!s.live())showPanel('bottom',key,true)
          else input.focus({preventScroll:true})
        }
      }
    }
    function rememberCommand(command){
      if(command&&command!==history.at(-1))history.push(command)
      if(history.length>250)history.shift()
      cursor=history.length;draft=''
    }
    async function submit(value=input.value,selected=false){
      if(busy)return
      if(!s.live()){
        // A quiet background check swapped project histories. Reattach the
        // new panel while keeping the current line typed into this prompt.
        if(!root.isConnected)return
        showPanel('bottom',key,true)
        return session(key).submit(value,selected)
      }
      const line=value.trim(),command=selected?line:(s.partial+line).trim()
      if(!command)return
      return locked(async()=>{
        input.value='';s.fields=[];hint.textContent=''
        if(!s.partial&&command===(repl?':clear':'clear')){log.replaceChildren();return}
        if(!s.partial&&command===(repl?':history':'history')){
          print(history.map((c,i)=>(i+1)+'  '+c).join('\n')||'No commands yet.')
          return
        }
        print((selected?'Editor':s.partial?'…':repl?s.ns||editorNamespace():'cradle')+' › '+line,'request')
        s.partial=''
        if(repl)await evaluate(s,command,selected)
        else await terminal(s,command)
        if(!s.partial)rememberCommand(command)
      })
    }
    s.restart=()=>locked(async()=>{
      s.partial='';s.fields=[];input.value='';hint.textContent=''
      if(await ensureRepl(s,'restart')){
        log.replaceChildren()
        print('Restarted '+s.ns+'. Latches and recent values are reset.','ok')
      }
    })
    input.oninput=()=>{s.fields=[];cursor=history.length;hint.textContent=''}
    input.addEventListener('keydown',e=>{
      if(e.isComposing)return
      const k=e.key
      if(k==='Enter'){e.preventDefault();submit();return}
      if(k==='Tab'&&!e.shiftKey&&!e.ctrlKey&&input.value.trim()){
        e.preventDefault();locked(()=>complete(s));return
      }
      if(busy)return
      if((e.ctrlKey||e.metaKey)&&k.toLowerCase()==='l'){e.preventDefault();log.replaceChildren();return}
      if(k==='Escape'||e.ctrlKey&&k.toLowerCase()==='c'&&input.selectionStart===input.selectionEnd){
        e.preventDefault();e.stopPropagation()
        if(s.partial)print('Input cancelled.','note')
        input.value='';s.partial='';s.fields=[];cursor=history.length;hint.textContent='';refresh();return
      }
      if(k!=='ArrowUp'&&k!=='ArrowDown')return
      e.preventDefault()
      if(cursor===history.length)draft=input.value
      cursor=bounded(cursor+(k==='ArrowUp'?-1:1),0,history.length)
      input.value=cursor===history.length?draft:history[cursor].replace(/\n/g,' ')
      input.setSelectionRange(input.value.length,input.value.length)
      s.fields=[]
    })
    if(repl)input.addEventListener('paste',e=>{
      const text=e.clipboardData?.getData('text/plain')
      if(text?.includes('\n')&&!busy){
        // Pasting must not execute code. Keep the original line breaks, including
        // those ending comments, until the user explicitly presses Enter.
        e.preventDefault()
        const pasted=input.value.slice(0,input.selectionStart)+text+input.value.slice(input.selectionEnd)
        const cut=pasted.lastIndexOf('\n')+1
        print('… '+pasted.slice(0,cut-1),'request')
        s.partial+=pasted.slice(0,cut)
        input.value=pasted.slice(cut);s.fields=[];refresh()
      }
    })
    for(const [label,cmd] of repl?[['Names',':dir'],['Tests',':test'],['Latches',':latches'],['Reload',':reload']]:
      [['Check','check'],['Test','test'],['Run','run'],['REPL','repl']]){
      const b=button(label,()=>submit(cmd),'ccAction')
      b.title=cmd===':reload'?'Replace session definitions with editor code and keep compatible state':cmd
      tools.append(b)
    }
    tools.append(button('Help',()=>submit(repl?':help':'help'),'ccAction'),ib('Clear transcript','trash',()=>{log.replaceChildren();input.focus()}))
    print(repl?'Tab completes with tested inputs.  *1 recalls a result.  :help lists live commands.':'Local CRADLE tools · check, test, run or build. Type help for paths and arguments.','intro')
    refresh()
    return s
  }
  function session(key){
    const history=key==='terminal'?S.console:S.repl
    if(!terminals.has(history))terminals.set(history,create(key,history))
    return terminals.get(history)
  }
  function panel(key='terminal'){
    const pty=key==='terminal'&&typeof macTerminal!=='undefined'?macTerminal:null
    const current=pty?.panel()
    if(current)return current
    const s=session(key)
    pty?.decorate(s.root.querySelector('.ccTools'))
    s.refresh()
    return s.root
  }
  async function selection(){
    const doc=current()
    if(!doc||!isSource(doc.path))throw Error('Select code in a .cradle file to evaluate it.')
    const {start,end}=S.active.range()
    const source=start===end?doc.line(doc.row(start)):doc.source.slice(start,end)
    if(!source.trim())throw Error('Select an expression or declaration first.')
    showPanel('bottom','repl',true)
    return session('repl').submit(source,true)
  }
  async function restart(){
    // The same action recovers a timed-out worker. Bring up its replacement
    // before retiring the old session, then recheck the active editor buffers.
    const replacement=new Compiler(wasmEngine)
    await replacement.ready
    compiler.dispose('Compiler restarted')
    compiler=replacement
    S.replKey=null
    await checkProject(true)
    showPanel('bottom','repl',true)
    return session('repl').restart()
  }
  return {panel,selection,restart,buildAction}
})()
function consolePanel(key='terminal'){return cradleConsole.panel(key)}
function evaluateSelection(){return cradleConsole.selection()}
function restartRepl(){return cradleConsole.restart()}
function buildTarget(){return cradleConsole.buildAction()}
