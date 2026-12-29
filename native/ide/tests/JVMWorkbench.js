// Only included in the disposable workbench fixture.
;(async()=>{
  const find=s=>document.querySelector(s)
  const log=[]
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
      await call('rename')
      if(!find('#notice')?.textContent.includes('index is incomplete')||find('dialog[open]'))throw Error('Partial rename allowed')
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
    document.title='JVM WORKBENCH FAIL '+e.message+' '+(find('#notice')?.textContent||'')+' '+log.join(' ').slice(-300)+' '+(find('#dock')?.textContent||'').slice(-200)
  }finally{
    window.cradleWorkbench=window.fixtureWorkbench||{ready:true}
  }
})()
