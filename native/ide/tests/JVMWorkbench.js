// Only included in the disposable workbench fixture.
;(async()=>{
  const find=s=>document.querySelector(s)
  const log=[]
  window.addEventListener('error',e=>log.push('script error: '+e.message))
  window.addEventListener('unhandledrejection',e=>log.push('promise error: '+e.reason?.message))
  window.addEventListener('impulse-jvm',({detail:e})=>log.push(e.event==='output'?e.text:e.event+':'+(e.code??e.message??'')))
  const until=async(test,label,timeout=4000)=>{
    const end=Date.now()+timeout
    while(!test()){
      if(Date.now()>end)throw Error('Timeout waiting for '+label)
      await new Promise(resolve=>setTimeout(resolve,40))
    }
  }
  const sample=s=>[...document.querySelectorAll('.liveSample')].some(x=>x.textContent.includes(s))
  try{
    await until(()=>window.fixtureWorkbench?.ready,'load',18000)
    const call=window.fixtureWorkbench.dispatch
    const active=find('.ink')
    if(active?.value.includes('// debug-attach ')){
      const port=active.value.split('// debug-attach ')[1].trim()
      const line='button[aria-label="Set breakpoint on line 4"]'
      await until(()=>find(line),'gutter')
      find(line).click()
      await call('jvmAttach')
      const input=find('dialog [aria-label="Local JDWP port"]')
      input.value='127.0.0.1:'+port
      find('dialog .modalFoot .primary').click()
      if(!find('dialog .danger')?.textContent.includes('65535'))throw Error('Accepted an arbitrary address')
      input.value=port
      find('dialog .modalFoot .primary').click()
      await until(()=>log.includes('attached:')&&sample('offset = 7'),'attached frame',18000)
      if(find('input[aria-label="Program input"]'))throw Error('Program input exposed')
      await call('jvmEvaluate')
      const field=find('.jvmEval input')
      field.value='offset * 3'
      field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))
      await until(()=>find('.jvmOnce')?.textContent.includes('int21'),'evaluate attached frame')
      find('.jvmDetach').click()
      await until(()=>log.includes('end:0'),'detach')
      document.title='ATTACH PASS · local port, breakpoint, evaluate and detach'
      return
    }
    if(active?.value.includes('// debug-threads')){
      const picker=()=>find('select[aria-label="Pause on exceptions"]')
      const threads=()=>find('select[aria-label="Suspended thread"]')
      const reason=()=>find('.jvmReason')?.textContent||''
      await call('configure')
      await until(()=>picker(),'configuration')
      picker().value='caught'
      find('dialog .modalFoot .primary').click()
      await call('debug')
      await until(()=>threads()&&reason()==='Breakpoint','main',16000)
      await call('debug')
      await until(()=>reason().includes('IllegalStateException · check me')&&find('.jvmCatch'),'exception')
      find('.jvmCatch').click()
      await until(()=>active.value.slice(0,active.selectionStart).split('\n').length===20,'catch location')
      const index=[...threads().options].findIndex(o=>o.textContent.startsWith('my-worker · '))
      if(index<0)throw Error('No worker thread')
      threads().selectedIndex=index
      threads().dispatchEvent(new Event('change'))
      await until(()=>find('.jvmLocals')?.textContent.includes('Main.work'),'worker frames')
      const field=find('.jvmEval input')
      field.value='sample * 2'
      field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))
      await until(()=>find('.jvmOnce')?.textContent.includes('int42'),'evaluate worker frame')
      picker().value='off'
      picker().dispatchEvent(new Event('change'))
      await until(()=>!picker().disabled,'exception filter')
      await call('debug')
      await until(()=>log.join('').includes('[ready]')&&find('.jvmPause'),'resume')
      find('.jvmPause').click()
      await until(()=>reason()==='Paused by user'&&threads()?.selectedOptions[0]?.textContent.includes('main · '),'manual pause')
      const input=find('input[aria-label="Program input"]')
      input.value='continue'
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))
      await call('debug')
      await until(()=>log.includes('end:0')&&log.join('').includes('finished'),'exit')
      if(log.filter(s=>s==='paused:').length!==4)throw Error('Unexpected stop')
      document.title='THREADS PASS · exception filter, catch jump, worker evaluation, pause and resume'
      return
    }
    if(active?.value.includes('// debug-evaluator')){
      const point=(line,title,fields)=>{
        const mark=find('button[aria-label="Set breakpoint on line '+line+'"]')
        mark.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))
        const item=[...document.querySelectorAll('#menus button')].find(b=>b.textContent===title)
        if(!item)throw Error('Missing '+title)
        item.click()
        for(const [name,value] of Object.entries(fields))find('dialog input[aria-label="'+name+'"]').value=value
        find('dialog .modalFoot .primary').click()
      }
      await until(()=>find('button[aria-label="Set breakpoint on line 10"]'),'gutter')
      point(10,'Log message…',{'Condition':'i >= 2','Log message':'visit {i} gives {i+bias}','Every N hits':'2'})
      await until(()=>find('.point.set.jvmLogpoint'),'log marker')
      point(11,'Edit condition…',{'Condition':'i == 2 && next > 0'})
      await call('debug')
      await until(()=>find('.jvmLocals')&&sample('bias = 7'),'conditional pause',16000)
      const input=()=>find('.jvmEval input')
      const evaluate=(value,pin=false)=>{
        input().value=value
        input().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',shiftKey:pin,bubbles:true,cancelable:true}))
      }
      const watch=()=>find('.jvmWatchList')?.textContent||''
      await call('jvmEvaluate')
      if(document.activeElement!==input())throw Error('No evaluation focus')
      evaluate('next * 2 + values[0]')
      await until(()=>find('.jvmOnce')?.textContent.includes('int20'),'eval')
      evaluate('next++')
      await until(()=>find('.jvmOnce .danger')?.textContent.includes('decrement'),'guard')
      evaluate('next + 3',true)
      await until(()=>watch().includes('int12'),'watch')
      find('.jvmFrames button:nth-child(2)').click()
      await until(()=>watch().includes('No visible variable'),'different frame')
      evaluate('offset * 3')
      await until(()=>find('.jvmOnce')?.textContent.includes('int21'),'caller')
      find('.jvmFrames button').click()
      await until(()=>watch().includes('int12'),'frame restore')
      await call('debug')
      await until(()=>log.includes('end:0'),'process exit')
      if(log.filter(s=>s==='paused:').length!==1||!log.join('').includes('visit 2 gives 9')||!log.join('').includes('visit 4 gives 11'))
        throw Error('Logpoint stopped or missed visits')
      document.title='DEBUG PASS · conditions, logpoints, counters, expressions, watches, frames and mutation guards'
      return
    }
    if(active?.value.includes('// analyze-live')){
      const kotlin=active.value.includes('repeatTitle')
      const member=kotlin?'repeatTitle':'strip'
      const live=()=>window.fixtureAnalysis()?.current
      await call('jvmSync')
      await until(()=>log.includes('end:0'),'sync',18000)
      await call('jvmAnalyze')
      await until(live,'live compiler',14000)
      if(!window.fixtureProblems().some(d=>d.jvmCode==='unused.import'))
        throw Error('No unused imports '+JSON.stringify(window.fixtureProblems()).slice(-180))
      const pos=active.value.lastIndexOf(member)
      const suggestion=await window.fixtureComplete(pos+3)
      if(!suggestion.items.some(i=>i.label===member&&!i.fields?.length)||!suggestion.hover?.label)
        throw Error('No typed completion '+JSON.stringify(suggestion).slice(-180))
      const {signature}=await window.fixtureComplete(pos+member.length+1)
      if(signature?.name!==member||signature?.type!=='String'||signature.active!==0||
          (kotlin?signature.parameters[0]?.name!=='times':signature.parameters.length!==0)||
          !signature.documentation.includes(kotlin?'K2':'javac'))
        throw Error('No compiler signature '+JSON.stringify(signature))
      if(!kotlin){
        active.focus();active.setSelectionRange(pos+1,pos+1)
        await call('definition')
        await until(()=>find('dialog.jvmLibraryDialog .jvmLibrary')?.textContent.includes('strip('),'JDK source')
        find('dialog.jvmLibraryDialog .primary').click()
      }
      const preview=async text=>{
        await until(()=>find('dialog.compareDialog .primary:not(:disabled)'),text+' preview',16000)
        find('dialog.compareDialog .primary').click()
        await until(()=>!find('dialog[open]'),text+' apply')
      }
      await call('jvmImports')
      await preview('Optimize imports')
      if(active.value.includes('import java.time'))throw Error('Did not remove import')
      window.fixtureEdit(kotlin?'box.repeatTitle(3)':'"ok".strip()','Utility.count()')
      const issue=()=>window.fixtureProblems().find(d=>d.fixes?.some(f=>f.title==='Import other.Utility'))
      await until(()=>live()&&issue(),'unsaved import',14000)
      const seq=window.fixtureAnalysis().sequence
      await window.fixtureFix(issue())
      await preview('Add project import')
      await until(()=>active.value.includes('import other.Utility')&&live()&&window.fixtureAnalysis().sequence>seq,'fixed source',12000)
      if(window.fixtureProblems().some(d=>d.jvmLive))throw Error('Stale diagnostics')
      await window.fixtureUndo()
      await until(()=>!active.value.includes('import other.Utility')&&live()&&issue(),'undo import',12000)
      await call('jvmAnalyze')
      if(window.fixtureAnalysis()||window.fixtureProblems().some(d=>d.jvmLive))throw Error('Stale live state')
      document.title='JVM ANALYSIS PASS · '+(kotlin?'K2':'javac')
      return
    }
    if(active?.value.includes('<module>core</module>')){
      const main='app/src/main/java/dev/example/App.java',core='core/src/main/java/dev/example/Core.java'
      const test='app/src/test/java/dev/example/AppTest.java'
      const complete=async(id,timeout=22000)=>{
        log.length=0
        await call(id)
        await until(()=>log.some(s=>s.startsWith('end:')),id+' process',timeout)
        if(!log.includes('end:0'))throw Error('Failed Maven '+id)
      }
      await call('configure')
      if(find('dialog [aria-label="Build system"]')?.value!=='maven')throw Error('POM did not select Maven')
      find('dialog [aria-label="Program arguments"]').value='["Impulse"]'
      find('dialog [aria-label="Test filter"]').value='AppTest#greets'
      find('dialog .modalFoot .primary').click()
      await complete('jvmSync',78000)
      const dock=()=>find('#dock')?.textContent||''
      if(!dock().includes('app → dev.example:core')||!dock().includes('app/src/test/java')||
        !dock().includes('methods linked')||!dock().includes('commons-lang3-'))throw Error('Maven model panel '+dock().slice(0,400))
      await complete('jvmTasks')
      const pkg=[...document.querySelectorAll('.jvmTask button')].find(b=>b.textContent.startsWith('package'))
      if(!pkg||!dock().includes('6 Maven phases'))throw Error('Missing Maven phases')
      log.length=0
      pkg.click()
      await until(()=>log.includes('end:0')&&log.includes('test:'),'package and preview reports',46000)
      await complete('test')
      await until(()=>find('.jvmTests .testRow.passed')?.textContent.includes('greets'),'Surefire row')
      await complete('run')
      if(!log.join('').includes('Welcome, IMPULSE'))throw Error('Wrong program classpath or arguments')
      await window.fixtureOpen(main)
      const clickSymbol=()=>{
        const offset=active.value.indexOf('greet(')+1
        if(!offset)throw Error('Expected greet symbol')
        active.focus();active.setSelectionRange(offset,offset)
      }
      clickSymbol()
      await call('definition')
      await until(()=>active.value.includes('class Core'),'core declaration')
      const point='button[aria-label="Set breakpoint on line 6"]'
      await until(()=>find(point),'core gutter')
      find(point).click()
      log.length=0
      await call('debug')
      await until(()=>find('.jvmLocals')?.textContent.includes('Core.greet')&&sample('IMPULSE'),'JDI in core',20000)
      await call('debug')
      await until(()=>log.includes('end:0'),'debug completion',12000)
      clickSymbol()
      const before=[main,core,test].map(window.fixtureRead),pending=call('rename')
      await until(()=>find('dialog[open] input')&&find('dialog').textContent.includes('javac locations'),'Maven rename')
      find('dialog input').value='salute'
      find('dialog .modalFoot .primary').click()
      await pending
      await until(()=>find('dialog.compareDialog .primary:not(:disabled)'),'Maven rename preview',18000)
      if([main,core,test].some((p,i)=>window.fixtureRead(p)!==before[i]))throw Error('Changed before approval')
      find('dialog.compareDialog .primary').click()
      await until(()=>[main,core,test].every(p=>window.fixtureRead(p).includes('salute(')),'main and test updates')
      await window.fixtureUndo()
      if([main,core,test].some((p,i)=>window.fixtureRead(p)!==before[i]))throw Error('Maven grouped undo')
      document.title='MAVEN WORKBENCH PASS · POM, modules, phases, package, Surefire, run, JDI, rename and undo'
      return
    }
    if(active?.value.includes('// mixed-types')){
      const gauge='core/src/main/java/relay/Gauge.java',meter='logic/src/main/kotlin/motion/Meter.kt',app='app/src/main/java/app/App.java'
      await call('jvmSync')
      await until(()=>log.includes('end:0')||log.includes('end:1'),'Gradle sync',100000)
      if(!log.includes('end:0'))throw Error('Gradle failed '+log.join(' ').slice(-1200))
      const select=async(path,offset)=>{
        await window.fixtureOpen(path)
        const editor=find('.ink')
        editor.focus()
        editor.setSelectionRange(offset+1,offset+1)
      }
      for(const [name,path,use] of [['Gauge',gauge,meter],['Meter',meter,app]]){
        const positions=p=>[...window.fixtureRead(p).matchAll(new RegExp('(?<!other\\.)\\b'+name+'\\b','g'))].map(m=>m.index)
        const decl=positions(path),refs=positions(use)
        const expected=[...decl.map(i=>path+'@'+i),...refs.map(i=>use+'@'+i)].sort()
        if(refs.length!==4)throw Error('Invalid fixture '+name)
        for(const [p,i] of [[path,decl[0]],[use,refs[2]]]){
          await select(p,i)
          await call('references')
          const actual=window.fixtureUsages().map(s=>s.path+'@'+s.start).sort()
          if(actual.join()!==expected.join())throw Error(name+' references at '+i+' '+actual.join()+' expected '+expected.join())
        }
        for(const index of refs){
          await select(use,index)
          await call('definition')
          await until(()=>find('.ink').value===window.fixtureRead(path)&&find('.ink').selectionStart===decl[0],name+' declaration from '+index)
        }
      }
      for(const [id,query,path,word] of [['jvmClasses','relay.Gauge',gauge,'Gauge'],
        ['jvmMethods','motion.Meter#make()',meter,'make'],['jvmMethods','Meter#rA logic',meter,'readAll']]){
        await call(id)
        const input=find('dialog.jvmSymbols input')
        input.value=query
        input.dispatchEvent(new Event('input'))
        await until(()=>find('dialog.jvmSymbols .selected')?.textContent.includes(path),query+' search')
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))
        await until(()=>find('.ink').value===window.fixtureRead(path)&&
          find('.ink').selectionStart===window.fixtureRead(path).indexOf(word),query+' declaration')
      }
      document.title='TYPES PASS · Java → Kotlin → Java, Gradle classes, imports, constructors, generics and symbol search'
      return
    }
    if(active?.value.includes('// hierarchy-')){
      const source=active.value,mode=source.split('// hierarchy-')[1].trim()
      const ext=mode.startsWith('java')?'.java':'.kt',other=mode.endsWith('-base')?(ext==='.java'?'.kt':'.java'):ext
      const base='Base'+other,bright='Bright'+ext,reader='Reader'+ext
      const select=word=>{
        const pos=active.value.indexOf(word)
        if(pos<0)throw Error('Missing '+word)
        active.focus();active.setSelectionRange(pos+1,pos+1)
      }
      select('Lens')
      const syncing=call('jvmHierarchy')
      await until(()=>find('dialog[open] .primary')?.textContent.includes('Sync and continue'),'resolve hierarchy')
      find('dialog .primary').click()
      await syncing
      const content=()=>find('dialog[open].jvmHierarchy .jvmHierarchyList')?.textContent||''
      await until(()=>content(),'project hierarchy',48000)
      if(!content().includes(base)||!content().includes(bright)||!content().includes('2 levels')||
        !content().includes('Declared methods'))throw Error('Incomplete class graph '+content())
      const filter=find('dialog input')
      filter.value='bright'
      filter.dispatchEvent(new Event('input'))
      if(!content().includes(bright)||content().includes(base))throw Error('Filter '+content())
      find('dialog .modalFoot button:last-child').click()
      if(!content().includes(bright)||content().includes(base))throw Error('Concrete types '+content())
      find('dialog .modalTitle button').click()
      select('scale(')
      await call('jvmImplementations')
      await until(()=>content(),'method hierarchy')
      if(!content().includes('Base.scale')||!content().includes('Bright.scale')||
        find('dialog .jvmHierarchyList').querySelectorAll('button').length!==2)throw Error('Unexpected methods '+content())
      find('dialog .modalTitle button').click()
      const originals=new Map([base,bright,reader].map(path=>[path,window.fixtureRead(path)]))
      if(source.includes('// signature-family')){
        originals.set('Lens'+ext,source)
        select('scale(')
        await call('changeSignature')
        await until(()=>find('dialog[open] .jvmSignatureRow'),'family signature')
        if(!find('dialog').textContent.includes('3 related declarations · 4 calls')||
          !find('dialog [aria-label="Remove value"]')?.disabled)throw Error('Lost implementation context '+find('dialog').textContent)
        find('dialog .jvmSignatureBody button.secondary').click()
        find('dialog [aria-label="New parameter name 1"]').value='boost'
        find('dialog [aria-label="Value at every call 1"]').value='3'
        find('dialog [aria-label="Move value down"]').click()
        find('dialog .modalFoot .primary').click()
        const issue=find('dialog .jvmSignatureBody .danger')?.textContent
        if(issue)throw Error(issue)
        await until(()=>find('dialog.compareDialog .primary:not(:disabled)'),'override signature',48000)
        if(!find('dialog').textContent.includes('verified 4 calls and their argument order')||
          [...originals].some(([path,body])=>window.fixtureRead(path)!==body))throw Error('Unverified signature or premature edit')
        find('dialog.compareDialog .primary').click()
        await until(()=>window.fixtureRead(reader)?.includes('boost = 3')||window.fixtureRead(reader)?.includes('scale(3,'),'apply signature')
        for(const [path,body] of originals){
          const expected=body.replace('scale(int value)','scale(int boost, int value)')
            .replace('scale(value: Int)','scale(boost: Int, value: Int)')
            .replace(/scale\((value|1|2|5)\)/g,(_,item)=>{
              const kotlin=ext==='.kt'&&(item!=='value'||other==='.kt')
              return kotlin?'scale(value = '+item+', boost = 3)':'scale(3, '+item+')'
            })
          if(window.fixtureRead(path)!==expected)throw Error('Wrong override or call '+path+' '+window.fixtureRead(path))
        }
        await window.fixtureUndo()
        if([...originals].some(([path,body])=>window.fixtureRead(path)!==body))throw Error('Undo did not restore all signatures')
        document.title=mode+' FAMILY PASS · override signature, argument order, overloads and grouped undo'
        return
      }
      await window.fixtureOpen(bright)
      await until(()=>active.value===originals.get(bright),'open implementation')
      select('run()')
      await call('rename')
      if(find('dialog[open]')||!find('#notice')?.textContent.match(/outside the indexed|cannot be safely|may be inherited/))
        throw Error('Allowed external Runnable contract')
      select('scale(')
      const renaming=call('rename')
      await until(()=>find('dialog[open] input'),'override rename')
      if(!find('dialog').textContent.includes('3 related declarations'))throw Error('Not a family '+find('dialog').textContent)
      find('dialog input').value='amplify'
      find('dialog .modalFoot .primary').click()
      await renaming
      await until(()=>find('dialog.compareDialog .primary:not(:disabled)'),'family preview',48000)
      if(!find('dialog').textContent.includes('overrides verified')||
        [...originals].some(([path,body])=>window.fixtureRead(path)!==body))throw Error('Missing proof or premature edit')
      find('dialog.compareDialog .primary').click()
      await until(()=>window.fixtureRead(reader)?.includes('amplify(1)'),'family apply')
      originals.set('Lens'+ext,source)
      for(const [path,body] of originals){
        const expected=body.replace(/scale\((?!String|text|"scale")/g,'amplify(')
        if(window.fixtureRead(path)!==expected)throw Error('Changed wrong overload '+path+' '+window.fixtureRead(path))
      }
      await window.fixtureUndo()
      if([...originals].some(([path,body])=>window.fixtureRead(path)!==body))throw Error('Undo did not restore every file')
      document.title=mode+' HIERARCHY PASS · transitive types, implementations, family rename, overloads and grouped undo'
      return
    }
    if(active?.value.includes('// structure-')){
      const before=active.value,kt=before.includes('fun drive'),ext=kt?'.kt':'.java'
      const action=before.split('// structure-')[1].trim(),path='Signals'+ext
      const select=(text,whole=false)=>{
        const pos=before.indexOf(text)
        if(pos<0)throw Error('Missing source '+text)
        active.focus();active.setSelectionRange(whole?pos:pos+1,whole?pos+text.length:pos+1)
      }
      const start=async id=>{
        const pending=call(id)
        await until(()=>find('dialog[open] .modalFoot .primary')?.textContent.includes('Sync and continue'),'automatic sync')
        find('dialog .modalFoot .primary').click()
        await pending
      }
      if(action==='delete'){
        select('old(2.5)')
        await start('jvmSafeDelete')
        await until(()=>find('#notice')?.textContent.includes('Other code uses old'),'refuse referenced function',30000)
        if(find('dialog[open]')||active.value!==before)throw Error('Allowed deletion of a referenced function')
        select(kt?'old(value: Int)':'old(int value)')
        await call('jvmSafeDelete')
      }else if(action==='move'){
        select('gain(2, 5)')
        await start('jvmMove')
        await until(()=>find('dialog .jvmDestinations button'),'move destinations',30000)
        if(!find('dialog .jvmDestinations').textContent.includes(path))throw Error('Wrong destination file')
        find('dialog .jvmDestinations button').click()
      }else if(action==='inline'){
        select('scale + scale')
        await start('inlineConstant')
      }else if(action==='method'){
        select('unsafe(')
        await start('jvmInline')
        await until(()=>find('#notice')?.textContent.includes('side effects'),'block side effects',16000)
        if(find('dialog[open]')||active.value!==before)throw Error('An effectful call was inlined')
        select('square(value)')
        await call('jvmInline')
      }else if(action==='local'){
        select(kt?'value * factor + 1':'value * factor',true)
        await start('extractVariable')
        await until(()=>find('dialog[open] input'),'local name',30000)
        if(!find('dialog').textContent.includes(kt?'Immutable local · Int':'Immutable local · int'))throw Error('No type')
        find('dialog input').value='subtotal'
        find('dialog .modalFoot .primary').click()
      }else if(action==='extract'){
        select('value * factor',true)
        await start('extractFunction')
        await until(()=>find('dialog[open] input'),'helper name',30000)
        if(!find('dialog').textContent.includes(kt?'value: Int, factor: Int':'int value, int factor'))
          throw Error('Could not infer parameters '+find('dialog').textContent)
        find('dialog input').value='calculateGain'
        find('dialog .modalFoot .primary').click()
      }
      const other=window.fixtureRead(path)
      await until(()=>find('dialog.compareDialog .primary:not(:disabled)'),action+' preview',30000)
      if(!find('dialog').textContent.includes((kt?'K2':'javac')+' · compiled')||before!==active.value)
        throw Error('Missing evidence or premature edits')
      find('dialog.compareDialog .primary').click()
      await until(()=>before!==active.value,action+' apply')
      if(action==='delete'){
        const expected=before.split('\n').filter(line=>!line.includes('retired')&&!line.includes('* 3')).join('\n')
        if(active.value!==expected||window.fixtureRead(path)!==other)throw Error('Deleted wrong text '+active.value)
      }else if(action==='move'){
        const result=window.fixtureRead(path),method=before.split('\n').find(line=>line.includes('value * factor'))
        if(!result.includes(method)||active.value.includes(method)||!active.value.includes((kt?'':'relay.Signals.')+'gain(2, 5)')||
          !result.includes((kt?'':'relay.Signals.')+'gain(2, 3)'))throw Error('Incorrect transfer '+active.value+' '+result)
      }else if(action==='inline'){
        const literal=kt?'(3).toInt()':'(3)'
        if(!active.value.includes('value * '+literal+' + '+literal)||active.value.includes('scale')||
          window.fixtureRead(path)!==other)throw Error('Incorrect inline '+active.value)
      }else if(action==='method'){
        const expected=kt?'((value) * (value)).toInt() * factor + ((3) * (3)).toInt()':
          '(((int) value) * ((int) value)) * factor + (((int) 3) * ((int) 3))'
        if(!active.value.includes(expected)||!active.value.includes('a + 7')||active.value.includes('a * a')||
          !active.value.includes('a + 5')||window.fixtureRead(path)!==other)throw Error('Incorrect method inline '+active.value)
      }else if(action==='local'){
        const local=kt?'val subtotal: Int = value * factor + 1\n    return subtotal':
          'final int subtotal = value * factor; return subtotal + 1;'
        if(!active.value.includes(local)||window.fixtureRead(path)!==other)throw Error('Incorrect local '+active.value)
      }else if(action==='extract'){
        const helper=kt?'private fun calculateGain(value: Int, factor: Int): Int = value * factor':
          'private static int calculateGain(int value, int factor) { return value * factor; }'
        if(!active.value.includes('calculateGain(value, factor) + 1')||!active.value.includes(helper)||
          window.fixtureRead(path)!==other)throw Error('Incorrect extraction '+active.value)
      }
      await window.fixtureUndo()
      if(active.value!==before||window.fixtureRead(path)!==other)throw Error('Undo did not restore both files')
      document.title=(kt?'K2':'javac')+' '+action.toUpperCase()+' PASS · compiler checks, review and grouped undo'
      return
    }
    if(active?.value.includes('typeExample(')){
      const before=active.value,kt=before.includes('fun typeExample'),ext=kt?'.kt':'.java'
      const old='Motion'+ext,next='Velocity'+ext,pos=before.indexOf('Motion(2)')
      active.focus();active.setSelectionRange(pos+1,pos+1)
      const pending=call('rename')
      await until(()=>find('dialog[open] .modalFoot .primary')?.textContent.includes('Sync and continue'),'type sync offer')
      find('dialog .modalFoot .primary').click()
      await pending
      await until(()=>find('dialog[open] input'),'rename type',12000)
      const motion=window.fixtureRead(old)
      find('dialog input').value='Velocity'
      find('dialog .modalFoot .primary').click()
      await until(()=>find('dialog.compareDialog .primary:not(:disabled)'),'type preview',12000)
      if(!find('dialog').textContent.includes(next)||active.value!==before||window.fixtureRead(old)!==motion||
        window.fixtureRead(next)!==undefined)throw Error('Type preview moved a file early or missed the file name.')
      const check=async forward=>{
        const path=forward?next:old
        await until(()=>!window.fixtureMoving()&&window.fixtureRead(path)!==undefined,'grouped rename '+path)
        const disk=await window.fixtureDisk(path)
        const text=motion.replaceAll('Motion','Velocity').replace('"Velocity"','"Motion"')
        if(disk.version!==window.fixtureVersion(path)||disk.text.replaceAll('\r\n','\n')!==motion||
          active.value!==(forward?before.replaceAll('Motion','Velocity'):before)||
          window.fixtureRead(path)!==(forward?text:motion)||window.fixtureRead(forward?old:next)!==undefined)
          throw Error('Type move lost source, reference or disk version: '+path+' '+active.value)
      }
      find('dialog.compareDialog .primary').click()
      await check(true)
      await window.fixtureUndo();await check(false)
      await window.fixtureUndo(true);await check(true)
      await window.fixtureUndo();await check(false)
      document.title=(kt?'K2':'javac')+' TYPE PASS · uses, constructors, guarded file move, CRLF, undo and redo'
      return
    }
    if(active?.value.includes('// mixed-')){
      const before=active.value,action=before.split('// mixed-')[1].trim()
      const kt=before.includes('fun callJava()'),path=kt?'Motion.java':'Physics.kt'
      const name=kt?'shift':'scale',offset=before.indexOf(name+'(2, 3)')
      active.focus();active.setSelectionRange(offset+1,offset+1)
      const pending=call(action)
      await until(()=>find('dialog[open] .modalFoot .primary')?.textContent.includes('Sync and continue'),'automatic sync offer')
      find('dialog .modalFoot .primary').click()
      await pending
      const rename=action==='rename'
      await until(()=>find(rename?'dialog[open] input':'dialog[open] .jvmSignatureRow'),'cross-language controls',16000)
      const original=window.fixtureRead(path)
      if(rename)find('dialog input').value='propel'
      else find('dialog [aria-label="Move x down"]').click()
      find('dialog .modalFoot .primary').click()
      await until(()=>find('dialog.compareDialog .primary:not(:disabled)'),'linked preview',16000)
      if(!find('dialog').textContent.includes('javac + K2 · compiled and confirmed 5 locations'))
        throw Error('Missing interop compiler evidence')
      if(active.value!==before||window.fixtureRead(path)!==original)throw Error('Changed before approval')
      find('dialog.compareDialog .primary').click()
      await until(()=>active.value!==before,'linked apply')
      const changed=window.fixtureRead(path)
      const expected=rename?'propel(2, 3) + propel(4, 5)':name+'(3, 2) + '+name+'(5, 4)'
      const declaration=kt?(rename?'propel(int x, int gain)':'shift(int gain, int x)'):
        (rename?'propel(x: Int, gain: Int)':'scale(gain: Int, x: Int)')
      const local=kt?(rename?'propel(8, 9)':'shift(9, 8)'):
        (rename?'propel(step(), step())':'scale(x = step(), gain = step())')
      const imports=kt?'import relay.Motion.propel\nimport relay.Motion.shift':
        'import static relay.PhysicsKt.propel;\nimport static relay.PhysicsKt.scale;'
      if(!active.value.includes(expected)||!changed.includes(declaration)||!changed.includes(local)||
        !active.value.includes(kt?'shift(1.0, 2.0)':'scale("test")')||rename&&!active.value.includes(imports))
        throw Error('Incorrect mixed edits '+active.value+' '+changed)
      window.fixtureUndo()
      if(active.value!==before||window.fixtureRead(path)!==original)throw Error('Undo did not restore both languages')
      document.title='MIXED PASS · '+(kt?'Kotlin → Java':'Java → Kotlin')+' · '+action+' · cross-language overloads and undo'
      return
    }
    if(active?.value.includes('signatureExample()')){
      const usage=active.value,kt=usage.includes('fun bump'),path=kt?'Motion.kt':'Motion.java'
      const compiler=kt?'K2':'javac'
      const select=text=>{
        const point=usage.indexOf(text)
        if(point<0)throw Error('Missing selection '+text)
        active.focus();active.setSelectionRange(point+1,point+1)
      }
      const click=label=>{
        const item=find('dialog [aria-label="'+label+'"]')
        if(!item||item.disabled)throw Error('Missing action '+label+' in '+find('dialog')?.textContent)
        item.click()
      }
      const open=()=>until(()=>find('dialog[open] .jvmSignatureRow'),'signature controls',12000)
      select(kt?'scale(bump':'combine(++')
      const pending=call('changeSignature')
      await until(()=>find('dialog[open] .modalFoot .primary')?.textContent.includes('Sync and continue'),'automatic sync offer')
      find('dialog .modalFoot .primary').click()
      await pending
      await open()
      const motion=window.fixtureRead(path)
      if(!kt){
        click('Move left down')
        find('dialog .modalFoot .primary').click()
        if(!find('.jvmSignatureBody .danger').textContent.includes('evaluation order')||
          active.value!==usage||window.fixtureRead(path)!==motion)throw Error('Unsafe Java reorder allowed')
        find('dialog .modalFoot .secondary').click()
        select('scale(2')
        await call('changeSignature')
        await open()
      }
      if(!find('dialog [aria-label="Remove gain"]')?.disabled)throw Error('Allowed dropping a live parameter')
      click('Move x down')
      click('Remove ignored')
      find('dialog .jvmSignatureBody button.secondary').click()
      const name=find('dialog [aria-label="New parameter name 1"]')
      const initial=find('dialog [aria-label="Value at every call 1"]')
      name.value='bias'
      initial.value='sideEffects()'
      find('dialog .modalFoot .primary').click()
      if(!find('.jvmSignatureBody .danger').textContent.includes('literal'))throw Error('Accepted a nonliteral argument')
      initial.value='7'
      find('dialog .modalFoot .primary').click()
      await until(()=>find('dialog.compareDialog .primary:not(:disabled)'),'checked signature',12000)
      if(!find('dialog').textContent.includes(compiler+' · compiled and confirmed'))throw Error('Missing signature compiler evidence')
      if(active.value!==usage||window.fixtureRead(path)!==motion)throw Error('Changed editor before applying')
      find('dialog.compareDialog .primary').click()
      await until(()=>active.value!==usage,'apply signature')
      const header=kt?'scale(gain: Int, x: Int, bias: Int)':'scale(int gain, int x, int bias)'
      const updated=kt?'scale(x = bump(2), gain = bump(3), bias = 7) + scale(gain = bump(4), x = bump(5), bias = 7)':
        'scale(3, 2, 7) + scale(5, 4, 7)'
      if(!window.fixtureRead(path).includes(header)||!active.value.includes(updated)||!active.value.includes('scale("test")')||
        kt&&!active.value.includes('scale(x = scale(x = 6, gain = 7, bias = 7), gain = bump(9), bias = 7)')||
        kt&&!active.value.includes('${scale(x = 1, gain = 2, bias = 7)}'))throw Error('Incorrect signature edits '+active.value)
      window.fixtureUndo()
      if(active.value!==usage||window.fixtureRead(path)!==motion)throw Error('Undo did not restore both sources')
      document.title=compiler+' SIGNATURE PASS · checked add, remove, reorder, effects, overloads and grouped undo'
      return
    }
    if(active?.value.includes('kotlinRelease()')){
      const usage=active.value,offset=usage.indexOf('tap(1.5)')
      active.focus();active.setSelectionRange(offset+1,offset+1)
      const pending=call('rename')
      await until(()=>find('dialog[open] .modalFoot .primary')?.textContent.includes('Sync and continue'),'automatic sync offer')
      find('dialog .modalFoot .primary').click()
      await pending
      await until(()=>find('dialog[open] input')&&find('dialog').textContent.includes('5 K2 locations'),'K2 linked preview',12000)
      const motion=window.fixtureRead('Motion.kt')
      find('dialog input').value='bounce'
      find('dialog .modalFoot .primary').click()
      await until(()=>find('dialog.compareDialog .primary:not(:disabled)'),'K2 verified rename',12000)
      if(!find('dialog').textContent.includes('K2 · compiled and confirmed 5 locations'))throw Error('Missing compiler evidence')
      if(active.value!==usage||window.fixtureRead('Motion.kt')!==motion)throw Error('Changed editor before applying')
      find('dialog.compareDialog .primary').click()
      await until(()=>active.value.includes('bounce(1.5)'),'K2 apply')
      if(!active.value.includes('import relay.bounce\nimport relay.tap')||
        !active.value.includes('tap = ${bounce(n = 3.5)}')||!active.value.includes('::bounce')||
        !active.value.includes('tap(1)')||!window.fixtureRead('Motion.kt').includes('fun bounce(n: Double)')||
        !window.fixtureRead('Motion.kt').includes('fun tap(n: Int)'))throw Error('Incorrect K2 import, template or overload edits')
      window.fixtureUndo()
      if(active.value!==usage||window.fixtureRead('Motion.kt')!==motion)throw Error('Undo did not restore both sources')
      document.title='K2 RENAME PASS · imports, overloads, template expressions, callable references and grouped undo'
      return
    }
    if(active?.value.includes('onlyLarge()')){
      await call('jvm')
      await until(()=>find('#dock')?.textContent.includes('2004 files'),'large index')
      if(find('#dock')?.textContent.includes('Partial index'))throw Error('A complete listing was treated as partial')
      await call('configure')
      find('dialog [aria-label="Build system"]').value='direct'
      find('dialog .modalFoot .primary').click()
      await call('check')
      await until(()=>log.includes('end:0'),'large direct compiler run',17000)
      if(!log.join('').includes('Compiled 2002 files.'))throw Error('Direct compiler missed a source')
      log.length=0
      await window.fixtureTruncate()
      await until(()=>find('#dock')?.textContent.includes('Partial index'),'partial status')
      const needle=active.value.indexOf('onlyLarge()')
      active.focus();active.setSelectionRange(needle+1,needle+1)
      for(const id of ['rename','changeSignature','jvmMove','jvmSafeDelete','extractFunction']){
        await call(id)
        if(!find('#notice')?.textContent.includes('index is incomplete')||find('dialog[open]'))throw Error('Partial '+id+' allowed')
      }
      await call('configure')
      find('dialog [aria-label="Build system"]').value='gradle'
      find('dialog [aria-label="Offline"]').checked=true
      find('dialog .modalFoot .primary').click()
      await call('run')
      await until(()=>log.includes('end:0'),'whole Gradle run',18000)
      if(!log.join('').includes('Whole build 2002')||!log.join('').includes('Partial index.'))throw Error('Missed a source')
      await call('configure')
      find('dialog [aria-label="Build system"]').value='direct'
      find('dialog .modalFoot .primary').click()
      await call('check')
      if(!find('#notice')?.textContent.includes('complete index'))throw Error('Direct compiler used partial sources')
      document.title='LARGE GRADLE PASS · 2002 direct sources, whole Gradle run, blocked partial rename and direct build'
      return
    }
    const point='button[aria-label="Set breakpoint on line 7"]'
    await until(()=>find(point),'gutter')
    find(point).click()
    await until(()=>find('.point.set'),'breakpoint')
    await call('debug')
    await until(()=>find('.jvmLocals')&&sample('speed = 12.0'),'transfer and inline values',11000)
    const editor=find('.ink')
    editor.setSelectionRange(editor.value.indexOf('return impulse'),editor.value.indexOf('return impulse'))
    await call('runToCursor')
    await until(()=>log.includes('cursorRunning:')&&sample('impulse = 11'),'next executable line')
    await call('stepOut')
    await until(()=>find('.jvmLocals')?.textContent.includes('main')&&sample('incoming = 12'),'caller')
    await call('debug')
    await until(()=>log.includes('end:0')&&log.join('').includes('Outgoing speed: 11'),'process exit')
    await call('test')
    await until(()=>find('.jvmTests .testRow.passed'),'test result')
    await call('jvmSync')
    await until(()=>log.includes('symbols:')&&find('#dock')?.textContent.includes('methods linked'), 'javac index',12000)
    const main=find('.ink'),offset=main.value.indexOf('transfer(incoming')
    if(offset<0)throw Error('Expected Main.java after Step Out')
    main.focus();main.setSelectionRange(offset+2,offset+2)
    await call('definition')
    await until(()=>find('.ink')?.value.includes('integerUse()'),'double overload definition')
    if(!find('.ink').value.slice(find('.ink').selectionStart).startsWith('transfer(double'))throw Error('Wrong overload')
    const pending=call('rename')
    await until(()=>find('dialog[open] input')&&find('dialog').textContent.includes('javac locations'),'semantic rename')
    find('dialog input').value='propagate'
    find('dialog .modalFoot .primary').click()
    await pending
    await until(()=>find('dialog.compareDialog .primary:not(:disabled)'),'rename preview')
    find('dialog.compareDialog .primary').click()
    await until(()=>find('.ink').value.includes('propagate(double'),'apply method rename')
    if(!find('.ink').value.includes('transfer(int')||!find('.ink').value.includes('transfer(1, 2)'))throw Error('Renamed the integer overload')
    await call('newShell')
    const tty=()=>find('.ptyView')?.textContent||''
    const input=()=>find('.ptyInput')
    const press=(key,props={})=>input().dispatchEvent(new KeyboardEvent('keydown',{key,...props,bubbles:true,cancelable:true}))
    const command=text=>{
      input().value=text
      input().dispatchEvent(new InputEvent('input',{data:text,inputType:'insertText',bubbles:true}))
      press('Enter')
    }
    await until(()=>input()&&tty().includes('Demo'),'project prompt')
    command("printf '\\033[32m%s%s\\033[0m\\n' 'local' '✓'; command -v cradle")
    await until(()=>tty().includes('local✓')&&tty().replace(/\s/g,'').includes('Helpers/cradle'),'colored output and bundled tool')
    await call('newShell')
    await until(()=>find('.ptyTabs')?.children.length===2&&tty().includes('Demo'),'second shell')
    if(tty().includes('local✓'))throw Error('Shell output crossed sessions')
    command('exit 5')
    await until(()=>find('.ptyStatus')?.textContent.includes('code 5'),'exit status')
    find('.ptyTabs button').click()
    await until(()=>tty().includes('local✓'),'initial shell')
    command('exit 0')
    await until(()=>find('.ptyStatus')?.textContent.includes('code 0'),'shell close')
    document.title='JVM WORKBENCH PASS · PTY PASS'
  }catch(e){
    document.title='JVM WORKBENCH FAIL '+e.message+' '+(find('#notice')?.textContent||'')+' '+log.join(' ').slice(-300)+' '+
      (find('dialog[open]')?.textContent||'').slice(-200)+' '+(find('#dock')?.textContent||'').slice(-200)
  }finally{
    window.cradleWorkbench=window.fixtureWorkbench||{ready:true}
  }
})()
