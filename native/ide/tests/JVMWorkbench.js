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
    await until(()=>window.fixtureWorkbench?.ready,'load')
    const call=window.fixtureWorkbench.dispatch
    const active=find('.ink')
    if(active?.value.includes('onlyLarge()')){
      await call('jvm')
      await until(()=>find('#dock')?.textContent.includes('204 not indexed'),'partial status')
      const needle=active.value.indexOf('onlyLarge()')
      active.focus();active.setSelectionRange(needle+1,needle+1)
      await call('rename')
      if(!find('#notice')?.textContent.includes('index is incomplete')||find('dialog[open]'))throw Error('Partial rename allowed')
      await call('configure')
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
      document.title='LARGE GRADLE PASS · 2002 sources, omitted dependency, blocked rename and direct build'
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
