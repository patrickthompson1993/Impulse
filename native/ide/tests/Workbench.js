// Injected in a temporary bundle only. Exercise the same HTML, WebAssembly,
// tree menu, editor, event stream and Swift bridge as the installed app.
;(async()=>{
  const find=s=>document.querySelector(s)
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const button=(selector,name)=>[...document.querySelectorAll(selector+' button')].find(b=>b.textContent.trim()===name)
  const expect=(ok,message)=>{if(!ok)throw Error(message)}
  const until=async(test,label)=>{
    const deadline=Date.now()+4500
    while(!test()){
      if(Date.now()>deadline)throw Error('Timeout waiting for '+label)
      await wait(35)
    }
  }
  const command=id=>window.dispatchEvent(new CustomEvent('cradle-command',{detail:id}))
  const ink=()=>find('.ink')
  const active=()=>find('.treeEntry.fileRow.selected')
  const workspace=()=>window.cradleIDE.request('workspace')
  try{
    await until(()=>window.fixtureWorkbench?.ready,'editor')
    expect(ink().value.includes('x * 2')&&active()?.title==='Demo.cradle','Selected file must be open')
    const bindings=()=>window.fixtureBindings.at(-1)
    expect(bindings()?.recording===false,'Initial menu configuration')
    command('keys')
    const record=()=>find('.ipKeyRow[data-item="run"] .ipBinding')
    await until(record,'shortcut list')
    record().click()
    await until(()=>bindings().recording,'recording')
    find('.ipChord').dispatchEvent(new KeyboardEvent('keydown',{key:'F9',code:'F9',bubbles:true,cancelable:true}))
    button('.ipRecorder','Reassign').click()
    await until(()=>!bindings().recording&&bindings().overrides.run==='F9'&&
      bindings().overrides.breakpoint==='','reassigned keys')
    record().click()
    await until(()=>bindings().recording,'second capture')
    button('.ipTabs','Editor').click()
    await until(()=>!bindings().recording,'menu restored on tab switch')
    button('.ipTabs','Shortcuts').click()
    button('.modalFoot','Reset shortcuts').click()
    button('.modalFoot','Reset all shortcuts?').click()
    await until(()=>Object.keys(bindings().overrides).length===0,'reset shortcuts')
    record().click()
    await until(()=>bindings().recording,'last capture')
    button('.modalFoot','Done').click()
    await until(()=>!bindings().recording&&!find('dialog[open]'),'menu restored on close')
    command('git')
    await until(()=>find('.vc[aria-busy="false"]'),'Git panel')
    expect(document.activeElement===find('.vc'),'Git panel lost keyboard focus during initial status')
    command('explorer')
    await until(active,'active file in tree')
    active().dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:132,clientY:122}))
    button('#menus','Move or rename…').click()
    await until(()=>find('dialog[open] input'),'move dialog')
    const field=find('dialog[open] input')
    field.value='Shifted.cradle'
    field.dispatchEvent(new Event('input',{bubbles:true}))
    button('.modalFoot','Move').click()
    await until(()=>active()?.title==='Shifted.cradle'&&document.title.includes('Shifted.cradle'),'renamed tree selection and title')
    expect(ink().getAttribute('aria-label')==='Edit Shifted.cradle','Editor label after move')
    const state=await workspace()
    expect(state.path==='Shifted.cradle','Native selection did not follow rename')
    await until(()=>ink().value.includes('x * 3'),'external clean reload')
    expect(!active().classList.contains('dirty'),'Reload must preserve clean state')
    ink().focus()
    ink().value+='// retained edit\n'
    ink().dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:'// retained edit\n'}))
    await until(()=>active()?.classList.contains('dirty'),'dirty open editor')
    expect(!window.dispatchEvent(new Event('cradle-before-leave',{cancelable:true})),'Leaving must be blocked while editing')
    await window.cradleIDE.request('save',{root:state.root,path:'editing.txt',text:'ready',version:null})
    const conflict=()=>find('button[aria-label="Compare external changes"]')
    await until(conflict,'conflict indicator')
    expect(ink().value.includes('x * 3')&&ink().value.includes('retained edit'),'External edit clobbered unsaved text')
    conflict().click()
    await until(()=>button('.modalFoot','Keep editor'),'disk comparison')
    expect(find('dialog').textContent.includes('x * 4'),'Comparison is missing the external text')
    button('.modalFoot','Keep editor').click()
    await until(()=>!conflict()&&!find('dialog[open]'),'resolved comparison')
    expect(ink().value.includes('retained edit')&&active()?.classList.contains('dirty'),'Comparison discarded dirty text')
    document.title='WORKBENCH PASS'
  }catch(error){
    document.title='WORKBENCH FAIL '+error.message+' '+(find('#notice')?.textContent||'')+' '+(error.stack||'').slice(0,340)
  }finally{
    window.cradleWorkbench=window.fixtureWorkbench||{ready:true}
  }
})()
