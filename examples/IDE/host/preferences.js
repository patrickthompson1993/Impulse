// Preferences and the offline language guide share the live command registry.
// A changed shortcut is reflected everywhere, including in the guide.
async function syncMacShortcuts(recording=false){
  if(!host)return
  // Give WebKit first access to remapped keys and any chord being recorded.
  // AppKit continues to own native commands such as Quit, Cut and Copy.
  try{await host.request('shortcuts',{overrides:S.prefs.shortcuts||{},recording})}
  catch(error){fault(error)}
}
const impulsePreferences=(()=>{
  const shortcut=id=>commandList.find(c=>c.id===id)
  const badge=value=>el('kbd','ipKeys',value?keys(value):'Unassigned')
  const dataKey=(b,key)=>{b.dataset.item=key;return b}
  const groups=[
    ['appearance','Appearance','eye',['theme','day','night','font','spacing','reduced','ligatures']],
    ['editing','Editor','code',['indent','pairs','complete','highlight','inline','minimap','autoFix']],
    ['layout','Panels','split',['sidebar','inspector','dock','outline','zoom','wrapOutput']],
    ['shortcuts','Shortcuts','command',['shortcuts']],
    ['colors','Themes','spark',['theme','day','night']]
  ]
  const normalize=value=>apple?value:value.replace('Ctrl ','Mod ')
  const bindValue=(item,value)=>{
    const map={...S.prefs.shortcuts}
    if(value===item.keys)delete map[item.id]
    else map[item.id]=value
    S.prefs.shortcuts=map
  }
  const applyFeatures=()=>document.documentElement.classList.toggle('ipLigatures',!!S.prefs.ligatures)
  applyFeatures()

  function preferences(initial='appearance'){
    const tabs=box('ipTabs'),pane=box('ipPrefsBody'),content=box('ipPrefs',tabs,pane)
    const saved=span('ipSaved','Saved on this device')
    saved.setAttribute('role','status')
    let active,preview,capture=null,detach
    const reset=button('Restore defaults',resetCurrent,'textBtn','refresh')
    function endCapture(){
      if(!capture)return
      capture=null
      syncMacShortcuts()
    }
    function apply(){
      applyFeatures();applySizes()
      if(active==='shortcuts'&&!capture)syncMacShortcuts()
      saved.textContent=storage.set('settings',S.prefs)?'Saved on this device':'Storage unavailable · session only'
      for(const editor of S.panes)editor.refresh()
      if(preview?.isConnected)updatePreview()
      if(S.layout.bottom==='terminal'||S.layout.bottom==='repl')renderDock()
      statusBar()
    }
    function change(key,value){S.prefs[key]=value;apply()}
    function resetCurrent(){
      const group=groups.find(g=>g[0]===active)
      if(active==='shortcuts'&&Object.keys(S.prefs.shortcuts||{}).length&&reset.dataset.ask!=='yes'){
        reset.dataset.ask='yes';reset.textContent='Reset all shortcuts?'
        saved.textContent='Click again to confirm'
        return
      }
      for(const key of group[3])S.prefs[key]=key==='shortcuts'?{}:defaults[key]
      apply();switchTab(active)
    }
    function head(title,description){pane.append(el('h2','',title),el('p','ipIntro',description))}
    function row(label,control,description=''){
      const field=el('label','ipSetting',box('ipLabel',span('',label),description&&small(description)),control)
      pane.append(field)
    }
    function toggle(key,label,description=''){
      const check=el('input','ipToggle')
      check.type='checkbox';check.checked=!!S.prefs[key]
      check.setAttribute('aria-label',label);check.setAttribute('role','switch')
      check.onchange=()=>change(key,check.checked)
      row(label,check,description)
    }
    function scale(key,label,min,max,step=1,suffix=' px',factor=1){
      const input=field(label,'','','range')
      input.min=min;input.max=max;input.step=step
      input.value=(S.prefs[key]*factor).toFixed(2)
      const output=el('output')
      const update=()=>{
        output.textContent=input.value+suffix
        input.setAttribute('aria-valuetext',output.textContent)
      }
      update()
      input.oninput=()=>{update();change(key,Number(input.value)/factor)}
      row(label,box('ipRange',input,output))
    }
    function updatePreview(){
      const source='const energy = (mass: number, speed: number) -> number -> {\n'+' '.repeat(S.prefs.indent)+'return mass * speed * speed / 2\n}'
      const pre=S.prefs.highlight?highlighted(source):el('pre','fragment',source)
      pre.style.fontSize=S.prefs.font+'px'
      pre.style.lineHeight=String(S.prefs.spacing)
      preview.replaceChildren(pre)
    }
    function appearance(){
      head('Appearance','Preview the editor as you adjust its colors and type.')
      detach=impulseThemes.cards(pane,change,()=>switchTab('colors'))
      preview=box('ipPreview')
      pane.append(preview)
      updatePreview()
      scale('font','Font size',10,32)
      scale('spacing','Line height',1.2,2.2,.05,'×')
      toggle('ligatures','Font ligatures','Use joined characters when supported by the editor font.')
      toggle('reduced','Reduce motion','Disable interface transitions and animations.')
    }
    function colors(){
      head('Themes','Fine-tune each color or share a palette as JSON.')
      preview=box('ipPreview')
      impulseThemes.editor(pane,apply,()=>switchTab('colors'),preview)
      updatePreview()
    }
    function editing(){
      head('Editor','Adjust how CRADLE helps as you type.')
      row('Indentation',dropdown('Indentation',[['2','2 spaces'],['4','4 spaces'],['8','8 spaces']],S.prefs.indent,n=>change('indent',Number(n))))
      toggle('pairs','Close pairs','Insert matching brackets, braces and quotation marks.')
      toggle('complete','Automatic completion','Suggest names and calls while typing.')
      toggle('highlight','Syntax highlighting')
      toggle('inline','Inline diagnostics','Show errors at the end of a line.')
      toggle('minimap','Minimap','Available when the editor is at least 390 px wide.')
      toggle('autoFix','Apply verified fixes','Allow the compiler to repair an error in the editor when it has a checked fix.')
    }
    function layout(){
      head('Panels','These sizes are limited by the available window space.')
      scale('sidebar','Project sidebar',174,Math.max(440,S.prefs.sidebar))
      scale('inspector','Inspector',234,Math.max(540,S.prefs.inspector))
      scale('dock','Bottom panel',108,Math.max(520,S.prefs.dock))
      scale('outline','Structure panel',65,Math.max(420,S.prefs.outline))
      scale('zoom','Split editor · first pane',23,77,1,'%',100)
      toggle('wrapOutput','Wrap console output','Keep long lines visible in the terminal and REPL.')
    }
    function shortcuts(){
      const search=field('Filter shortcuts','','Find a command or shortcut')
      const category=dropdown('Shortcut filter',[['all','All commands'],['custom','Customized'],['free','Unassigned'],
        ...[...new Set(commandList.map(item=>item.group))].map(name=>[name,name])],'all',render)
      const list=box('ipKeyList'),recorder=box('ipRecorder')
      const count=span('ipCount')
      recorder.hidden=true
      pane.append(el('h2','','Keyboard shortcuts'),box('ipKeyHead',search,category,count),recorder,list)
      function render(){
        const query=search.value.toLowerCase().trim().split(/\s+/)
        const mode=category.value
        const visible=commandList.filter(item=>{
          const value=commandKey(item),custom=Object.hasOwn(S.prefs.shortcuts||{},item.id)
          return (mode==='all'||mode==='custom'&&custom||mode==='free'&&!value||mode===item.group)&&
            query.every(word=>[item.title,item.group,value,keys(value)].join(' ').toLowerCase().includes(word))
        })
        count.textContent=String(visible.length)
        list.replaceChildren()
        if(!visible.length)list.append(blank('No matching commands','Try a different shortcut or group.'))
        for(const item of visible){
          const value=commandKey(item),custom=value!==item.keys
          const set=button('',()=>record(item),'ipBinding')
          set.setAttribute('aria-label','Change shortcut for '+item.title)
          set.append(badge(value))
          const undo=ib('Restore '+item.title,'refresh',()=>record(item,item.keys))
          const clear=ib('Unassign '+item.title,'x',()=>{bindValue(item,'');apply();render()})
          undo.disabled=!custom;clear.disabled=!value
          list.append(dataKey(box('ipKeyRow',icon(item.icon),box('ipKeyName',span('',item.title),small(item.group+(custom?' · Customized':''))),set,undo,clear),item.id))
        }
      }
      function dismiss(){
        endCapture();recorder.hidden=true;recorder.replaceChildren()
        search.disabled=false;category.disabled=false;reset.disabled=false;list.inert=false
      }
      function record(item,initial){
        dismiss()
        search.disabled=true;category.disabled=true;reset.disabled=true;list.inert=true
        recorder.hidden=false
        const status=box('ipCaptureStatus')
        status.setAttribute('role','status')
        const display=button('Press a shortcut',()=>{},'ipChord')
        display.setAttribute('aria-label','Record a shortcut')
        const cancel=button('Cancel',()=>end(false),'secondary')
        const use=button('Assign',()=>end(true),'primary')
        use.disabled=true
        let value=null,others=[]
        function end(assign){
          if(assign&&value!==null){
            for(const other of others)bindValue(other,'')
            bindValue(item,value);apply()
          }
          dismiss();render()
          const next=list.querySelector('[data-item="'+item.id+'"] .ipBinding')||search
          next.focus()
        }
        function propose(key){
          value=key
          others=key?commandList.filter(c=>c.id!==item.id&&normalize(commandKey(c))===normalize(key)):[]
          display.replaceChildren(badge(key))
          status.classList.toggle('ipConflict',!!others.length)
          status.textContent=others.length?'Reassigning removes this key from '+others.map(c=>c.title).join(', ')+'.':
            key?'Ready to assign. Some keys may be reserved by your system.':'This command will be unassigned.'
          use.disabled=false;use.textContent=others.length?'Reassign':'Assign'
        }
        capture=e=>{
          if(e.key==='Escape'){e.preventDefault();e.stopPropagation();end(false);return}
          if(e.key==='Tab'&&!e.ctrlKey&&!e.altKey&&!e.metaKey)return
          if(e.target!==display)return
          e.preventDefault();e.stopPropagation()
          if(e.repeat||e.isComposing||['Alt','Control','Meta','Shift'].includes(e.key))return
          if(e.key==='Enter'&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&!e.shiftKey&&value!==null){
            if(!others.length)end(true)
            else use.focus()
            return
          }
          const primary=apple?e.metaKey||e.ctrlKey:e.ctrlKey
          const reserved=e.ctrlKey&&e.key==='Tab'||!apple&&e.metaKey
          const printable=e.key.length===1||e.key==='Dead'
          if(reserved||!primary&&!e.altKey&&!/^F\d+$/.test(e.key)&&(printable||!e.shiftKey)){
            status.classList.add('ipConflict')
            status.textContent=reserved?'This key belongs to the system or tab switcher.':'Add a modifier key so you can still type in the editor.'
            value=null;use.disabled=true;display.textContent='Try another key'
            return
          }
          propose(keyString(e))
        }
        syncMacShortcuts(true)
        recorder.append(box('row',el('strong','',item.title),grow(),small('Esc to cancel')),
          box('row',display,cancel,use),status)
        if(initial!==undefined)propose(initial)
        else status.textContent='Hold a modifier and press a key, or use a function key.'
        display.focus()
      }
      search.oninput=()=>{list.scrollTop=0;render()}
      search.onkeydown=e=>{
        if(e.key==='Enter'){e.preventDefault();list.querySelector('.ipBinding')?.click()}
        if(e.key==='ArrowDown'){e.preventDefault();list.querySelector('.ipBinding')?.focus()}
      }
      list.onkeydown=e=>{
        if(!['ArrowUp','ArrowDown'].includes(e.key))return
        const root=e.target.closest('.ipKeyRow')
        if(!root)return
        e.preventDefault()
        const target=e.key==='ArrowUp'?root.previousElementSibling:root.nextElementSibling
        if(target)target.querySelector('.ipBinding').focus()
        else if(e.key==='ArrowUp')search.focus()
      }
      render();search.focus()
    }
    function switchTab(key,focusTab=false){
      endCapture();detach?.();detach=null;active=key
      reset.disabled=false;reset.dataset.ask='';reset.textContent=key==='shortcuts'?'Reset shortcuts':'Restore section defaults'
      pane.classList.toggle('ipShortcuts',key==='shortcuts')
      for(const tab of tabs.children){
        const on=tab.dataset.item===key
        tab.setAttribute('aria-pressed',String(on))
        tab.tabIndex=on?0:-1
      }
      pane.replaceChildren();pane.scrollTop=0
      ;({appearance,editing,layout,shortcuts,colors})[key]()
      if(focusTab)tabs.querySelector('[aria-pressed=true]').focus()
    }
    for(const [key,name,symbol] of groups)
      tabs.append(dataKey(button(name,()=>switchTab(key),'ipTab',symbol),key))
    tabs.onkeydown=e=>{
      const dir=({ArrowDown:1,ArrowRight:1,ArrowUp:-1,ArrowLeft:-1})[e.key]
      if(!dir)return
      e.preventDefault()
      switchTab(groups[(groups.findIndex(g=>g[0]===active)+dir+groups.length)%groups.length][0],true)
    }
    content.addEventListener('keydown',e=>capture?.(e),true)
    modal('Preferences',content,box('modalFoot',reset,grow(),saved,button('Done',closeDialog,'primary')),'ipDialog')
    finishDialog=()=>{endCapture();detach?.()}
    switchTab(initial,initial!=='shortcuts')
  }


  const descriptions={
    Pendulum:'Follow a collision through three connected files and six tests.',
    Hello:'Run a number through two functions and expose a tool.',
    Arrows:'Double a push, match its speed and map each input to a Relay. Run main to see the table.',
    Discovery:'Filter and sort a collection of releases. Trace a row to its inputs.',
    Objects:'Compare monitors using classes, inheritance and an interface.',
    Latch:'Update a score and inspect a Latch in the REPL.',
    Parallel:'Combine the results of two independent tasks.',
    Momentum:'Explore a simulation with editable gravity, damping and collisions.',
    Decisions:'Choose a path with if and match.',
    Orbit:'Inspect the math behind a five-body orbital simulation.',
    'IDE core':'Read the CRADLE modules that power this workbench.'
  }
  const chapters=EMBED.guide.split(/^## /m).slice(1).map(chunk=>{
    const [title,...body]=chunk.trim().split('\n')
    return {id:title.toLowerCase().replace(/[^a-z0-9]+/g,'-'),title,text:body.join('\n').trim()}
  })
  const examples=Object.keys(EMBED.starters)
  const topics=[
    {id:'home',title:'Getting started',icon:'play',text:'run test debug'},
    {id:'examples',title:'Example projects',icon:'folder',text:examples.join(' ')},
    {id:'bindings',title:'Keyboard reference',icon:'command',text:'shortcuts'},
    ...chapters
  ]
  const hotkeys={
    'tests-and-diagnostics':['test','debug','quickFix'],
    'types-and-completion':['complete','quickFix','check'],
    'shared-state-with-a-latch':['eval','repl'],
    'records-and-lists':['run','debug'],
    'classes-and-interfaces':['definition','references','rename'],
    'connections':['map','trace','debug'],
    'repl-and-program-as-data':['repl','eval','terminal'],
    'live-docs':['docs','exportDocs'],
    'timing-and-simulations':['test','debug','breakpoint']
  }
  function shortcutsFor(ids){
    const list=box('ipCheats')
    for(const item of ids.map(shortcut).filter(Boolean)){
      list.append(box('ipTip',span('',item.title),badge(commandKey(item))))
    }
    return list
  }
  async function startExample(name,files,path){
    closeDialog()
    if(!await workspaceGuard())return
    const space=sampleSpace(name,files)
    space.id='local:'+name+':'+crypto.randomUUID()
    if(path&&space.docs.has(path))space.path=path
    await mountWorkspace(space)
    try{
      await storeLocal(space,[])
      notify('Opened a new local copy of '+name+'.','ok')
    }catch{
      notify('Local storage unavailable. Export this project to keep it.','bad')
    }
  }

  function showNotices(){
    const records=EMBED.notices
    if(!records)return
    const picker=el('select','ipNoticePicker'),view=el('pre','ipNoticeText')
    picker.setAttribute('aria-label','Notice file')
    view.tabIndex=0
    for(const key in records)picker.append(new Option(key,key))
    const save=button('Save copy',()=>saveFile('Impulse-'+picker.value.replaceAll('/','-')+'.txt',view.textContent),'primary')
    async function readNotice(){
      const key=picker.value
      save.disabled=true
      view.textContent='Loading…'
      try{
        const stream=new Blob([from64(records[key])]).stream().pipeThrough(new DecompressionStream('gzip'))
        const text=await new Response(stream).text()
        if(picker.value!==key)return
        view.textContent=text
        view.scrollTop=0
        save.disabled=false
      }catch{
        if(picker.value===key)view.textContent='Could not open this notice. Check the copy included in the Impulse repository.'
      }
    }
    picker.onchange=readNotice
    modal('Impulse licenses',box('modalBody stack ipNotices',picker,view),
      box('modalFoot',button('Back to guide',()=>guideView(),'soft'),grow(),save),'ipDialog')
    readNotice()
  }
  function guideView(initial='home'){
    const search=field('Search the guide','','Search topics and code')
    const menu=box('ipTopics'),article=el('article','ipArticle selectable')
    const sidebar=box('ipGuideSide',box('ipGuideSearch',icon('search'),search),menu)
    const body=box('ipGuide',sidebar,article)
    // Drafts live only for this dialog. Never add edits to project/recent history.
    const drafts=new Map()
    let currentTopic,example='Pendulum',firstAction,sculpture
    const prev=button('Previous',()=>move(-1),'textBtn','back')
    const next=button('Next',()=>move(1),'textBtn','forward')
    const counter=span('ipCount')
    const keysNote=span('ipKeyboardNote')
    const footer=box('modalFoot',button('Shortcuts',shortcutSettings,'textBtn','command'),
      keysNote,grow(),prev,counter,next)
    article.tabIndex=0
    menu.setAttribute('aria-label','Guide chapters')
    function inline(parent,text){
      // Parse the small Markdown subset used by docs/SYNTAX.md into text
      // nodes only. Links activate a bundled chapter or project, never a URL.
      const pattern=/\x60([^\x60]+)\x60|\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)]+)\)/g
      let start=0
      for(const match of text.matchAll(pattern)){
        parent.append(text.slice(start,match.index))
        const [,mono,strong,label,href]=match
        if(mono)parent.append(code(mono))
        else if(strong)parent.append(el('strong','',strong))
        else{
          const project=examples.find(name=>href.endsWith('/'+name+'.cradle')||href.endsWith('#'+name.toLowerCase()))
          const topic=href.charAt(0)==='#'&&chapters.find(t=>t.id===href.slice(1))
          if(project||topic)parent.append(button(label,()=>project?openSample(project):select(topic.id),'ipLink'))
          else parent.append(label)
        }
        start=match.index+match[0].length
      }
      parent.append(text.slice(start))
      return parent
    }
    function codeExample(type,source,file){
      const isCode=type==='cradle'
      const status=span('ipVerified')
      status.setAttribute('role','status')
      const tools=box('ipCodeTools',span('ipFilename',isCode?file:type==='web'?'app.cradle · Native web runtime':type==='sh'?'System terminal':'REPL'),grow(),status)
      const key=currentTopic.id+'/'+file+'/'+source
      let value=drafts.get(key)??source
      const copy=ib('Copy code','copy',()=>copyText(value))
      if(!isCode){
        tools.append(copy)
        return box('ipExample',tools,type==='web'?highlighted(source):el('pre','ipPlain',source))
      }
      const view=box('ipListing')
      const feedback=box('ipIssues')
      const editor=el('textarea','ipTry')
      editor.setAttribute('aria-label','Edit '+file)
      editor.spellcheck=false
      editor.autocapitalize='off'
      editor.autocomplete='off'
      editor.setAttribute('autocorrect','off')
      editor.wrap='off'
      editor.value=value
      const area=box('ipScratch',editor)
      const hint=box('ipHint',span('', 'Draft kept until you close the guide.'),grow(),span('',keys('Mod Enter')+' Test'))
      const edit=button('Edit',()=>toggle(area.hidden),'ipEdit')
      const reset=button('Reset',()=>{
        editor.value=source
        changed()
        toggle(true)
      },'ipReset')
      reset.title='Restore the original example'
      const verify=button('Test',check,'ipSmall','test')
      const open=button('Open example',()=>startExample(file.slice(0,-7),{[file]:value.endsWith('\n')?value:value+'\n'},file),'ipOpen','folderOpen')
      if(!firstAction)firstAction=open
      tools.append(edit,reset,verify,open,copy)
      const wrapper=box('ipExample',tools,view,area,hint,feedback)
      let revision=0,frame=0
      function sync(){
        const preview=area.querySelector('pre')
        if(preview){preview.scrollLeft=editor.scrollLeft;preview.scrollTop=editor.scrollTop}
      }
      function paint(){
        frame=0
        // Avoid tokenising large pasted files on the input path.
        const colored=value.length<=16384
        area.classList.toggle('colored',colored)
        area.querySelector('pre')?.remove()
        if(colored){
          const preview=highlighted(value+'\n')
          preview.setAttribute('aria-hidden','true')
          area.prepend(preview)
          sync()
        }
      }
      function toggle(writing,focus=true){
        area.hidden=hint.hidden=!writing
        view.hidden=writing
        edit.textContent=writing?'Read':'Edit'
        edit.setAttribute('aria-pressed',String(writing))
        if(writing){
          editor.rows=Math.max(4,Math.min(14,value.split('\n').length+1))
          paint()
          if(focus)editor.focus({preventScroll:true})
        }else{
          view.replaceChildren(value.length<=16384?highlighted(value):el('pre','ipPlain',value))
          if(focus)edit.focus({preventScroll:true})
        }
      }
      function changed(){
        value=editor.value
        if(value===source)drafts.delete(key)
        else drafts.set(key,value)
        revision++
        verify.disabled=false
        reset.hidden=value===source
        status.textContent=value===source?'':'Edited'
        status.dataset.kind=''
        feedback.replaceChildren()
        if(!frame)frame=requestAnimationFrame(paint)
      }
      function explain(diagnostic){
        const d=diagnostic||{}
        const line=d.line?' · '+d.line+':'+d.column:''
        const show=button((d.code||'Check')+line,()=>{
          toggle(true)
          const r=charRange(value,d.span)
          editor.setSelectionRange(r.start,r.end)
          const height=parseFloat(getComputedStyle(editor).lineHeight)
          editor.scrollTop=Math.max(0,((d.line||1)-1)*height-editor.clientHeight/3)
          editor.scrollIntoView({block:'nearest'})
          sync()
        },'ipLocate')
        show.disabled=!d.span
        const issue=box('ipIssue',show,span('',d.message||'Check failed'))
        if(d.hint)issue.append(span('ipAdvice',d.hint))
        feedback.append(issue)
      }
      async function check(){
        if(verify.disabled)return
        const version=++revision
        verify.disabled=true
        status.textContent='Checking…'
        status.dataset.kind=''
        feedback.replaceChildren()
        try{
          const result=await ask({method:'preview',files:{'':value}})
          if(revision!==version||!wrapper.isConnected)return
          const report=result.report
          status.textContent=!result.ok?'Check failed':
            report.failed?report.failed+' failed':report.passed?report.passed+' passed':'Checked'
          status.dataset.kind=result.ok&&report.ok?'ok':'bad'
          if(!result.ok)explain(result.error)
          else for(const t of report.tests.filter(t=>!t.passed).slice(0,8))explain(t.diagnostic||{message:t.reason})
        }catch(error){
          if(revision!==version)return
          status.textContent='Check failed'
          status.dataset.kind='bad'
          explain({message:errorText(error)})
        }finally{
          if(revision===version){
            verify.disabled=false
            if(document.activeElement===document.body&&verify.isConnected&&dialog.open)verify.focus({preventScroll:true})
          }
        }
      }
      editor.onfocus=()=>{keysNote.textContent=keys('Mod Enter')+' Test example'}
      editor.onblur=()=>{keysNote.textContent=guideKeys()}
      editor.oninput=changed
      editor.onscroll=sync
      editor.onkeydown=e=>{
        if(!e.isComposing&&(e.ctrlKey||e.metaKey)&&e.key==='Enter'){
          e.preventDefault()
          e.stopPropagation()
          check()
        }
      }
      reset.hidden=value===source
      status.textContent=reset.hidden?'':'Edited'
      toggle(false,false)
      return wrapper
    }
    function renderMarkdown(topic){
      const lines=topic.text.split('\n')
      article.append(el('h1','',topic.title))
      let index=0,block=0,sourceName=''
      const tableCells=raw=>raw.slice(1,-1).replace(/\\\|/g,'\u001f').split('|').map(v=>v.trim().replace(/\u001f/g,'|'))
      while(index<lines.length){
        const line=lines[index++]
        if(!line.trim())continue
        if(line.startsWith('### ')){
          article.append(el('h2','',line.slice(4)));continue
        }
        if(line.startsWith('\x60\x60\x60')){
          const type=line.slice(3).trim(),values=[]
          while(index<lines.length&&!lines[index].startsWith('\x60\x60\x60'))values.push(lines[index++])
          index++
          if(type==='cradle')block++
          const name=sourceName||topic.title.replace(/[^a-zA-Z0-9]/g,'')+(block>1?block:'')+'.cradle'
          article.append(codeExample(type,values.join('\n'),name))
          sourceName=''
          continue
        }
        if(line.startsWith('|')){
          const table=el('table')
          const append=(cells,tag)=>table.append(el('tr','',cells.map(text=>inline(el(tag),text))))
          append(tableCells(line),'th')
          if(lines[index]?.startsWith('| ---'))index++
          while(lines[index]?.startsWith('|'))append(tableCells(lines[index++]),'td')
          article.append(box('ipTable',table))
          continue
        }
        const listRE=/^(?:- |\d+\. )/
        if(listRE.test(line)){
          const list=el(line.startsWith('-')?'ul':'ol')
          list.append(inline(el('li'),line.replace(listRE,'')))
          while(listRE.test(lines[index]))list.append(inline(el('li'),lines[index++].replace(listRE,'')))
          article.append(list)
          continue
        }
        const match=/\x60([A-Za-z][A-Za-z0-9_-]*\.cradle)\x60/.exec(line)
        if(match)sourceName=match[1]
        article.append(inline(el('p'),line))
      }
      article.append(el('h3','','In the editor'),shortcutsFor(hotkeys[topic.id]||['run','test','eval']))
    }

    function openSample(name){
      example=name
      select('examples')
    }
    function renderExamples(){
      const picker=dropdown('Example project',examples,example,v=>{example=v;renderProject()})
      const summary=el('p','ipIntro'),preview=box('ipSamplePreview')
      article.append(el('h1','','Example projects'),box('ipExampleHead',picker,summary),preview)
      function renderProject(){
        const files=EMBED.starters[example],space=sampleSpace(example,files)
        const names=Object.keys(files)
        const source=box('ipSampleSource')
        let path=(hasLanguage(space.path||'')&&space.path)||names.find(hasLanguage)||names[0]
        const changeFile=p=>{
          path=p
          source.replaceChildren(hasLanguage(p)?highlighted(files[p],p):el('pre','ipPlain',files[p]))
          source.scrollTop=source.scrollLeft=0
        }
        const choose=dropdown('Preview file',names,path,changeFile)
        const open=button('Open in new project',()=>startExample(example,files,path),'ipOpen','folderOpen')
        firstAction=open
        summary.textContent=descriptions[example]||'Edit your own local copy.'
        preview.replaceChildren(box('ipExample',box('ipCodeTools',choose,grow(),open,ib('Copy file','copy',()=>copyText(files[path]))),source),
          el('p','ipMeta','Opens a local copy with all '+names.length+(names.length===1?' file.':' files.')))
        changeFile(path)
      }
      renderProject()
    }
    function start(){
      const launch=button('Open Pendulum',()=>startExample('Pendulum',EMBED.starters.Pendulum),'primary','folderOpen')
      firstAction=launch
      const art=box('ipHeroArt')
      article.append(
        box('ipHero',box('ipHeroCopy',box('ipEyebrow',mark(),'IMPULSE'),
          el('h1','','Your first run'),el('p','','Follow a value from a function call through the connected code that changes it.'),
          box('ipHeroLinks',launch,button('Browse examples',()=>select('examples'),'textBtn','layers'))),art),
        el('h2','','Try it in Pendulum'))
      if(art.clientWidth)sculpture=createSculpture(art)
      const steps=[
        ['run','Run the selected target','Choose motion.main in the toolbar. The result should be 3.84.'],
        ['eval','Experiment in the REPL','Select impulse(2, 2) in the editor and evaluate it. Type imp and press Tab to reuse the tested inputs.'],
        ['debug','Step through the collision','Start the debugger. Follow the call into steel.transfer and inspect the rebound factor.'],
        ['test','Check a change','Change the rebound in Steel.cradle, run all tests and inspect the failing expectation. Undo your edit to restore the original.']
      ]
      steps.forEach(([id,title,detail],i)=>article.append(box('ipStep',span('ipStepNo',String(i+1)),
        box('ipStepCopy',el('strong','',title),el('p','',detail)),badge(commandKey(shortcut(id))))))
      article.append(box('ipHomeLinks',button('Start with syntax',()=>select(chapters[0].id),'soft','code'),
        button('Keyboard reference',()=>select('bindings'),'soft','command')))
      if(EMBED.notices)article.querySelector('.ipHomeLinks').append(button('Licenses',showNotices,'soft','book'))
    }
    function bindings(){
      article.append(el('h1','','Keyboard reference'),el('p','','These shortcuts follow your current bindings. Press Shift twice to search everywhere.'),
        button('Edit shortcuts',shortcutSettings,'soft','command'))
      for(const name of new Set(commandList.map(c=>c.group))){
        const ids=commandList.filter(c=>c.group===name&&commandKey(c)).map(c=>c.id)
        if(ids.length)article.append(el('h2','',name),shortcutsFor(ids))
      }
    }
    function drawMenu(){
      const query=search.value.trim().toLowerCase()
      menu.replaceChildren()
      let heading=false
      for(const topic of topics){
        if(query&&!(topic.title+' '+topic.text).toLowerCase().includes(query))continue
        if(!heading&&!topic.icon){menu.append(span('ipGroup','Language'));heading=true}
        const trigger=button('',()=>select(topic.id),'ipTopic',topic.icon||'')
        trigger.append(span('',topic.title))
        trigger.setAttribute('aria-current',topic===currentTopic?'page':'false')
        menu.append(dataKey(trigger,topic.id))
      }
      if(!menu.childElementCount)menu.append(box('ipNone','No matching topics'))
    }
    function select(id){
      firstAction=null
      sculpture?.destroy();sculpture=null
      currentTopic=topics.find(t=>t.id===id)||topics[0]
      const index=topics.indexOf(currentTopic)
      const shouldFocus=body.contains(document.activeElement)
      article.replaceChildren();article.scrollTop=0
      if(id==='home')start()
      else if(id==='examples')renderExamples()
      else if(id==='bindings')bindings()
      else renderMarkdown(currentTopic)
      if(search.value)search.value=''
      drawMenu()
      const selected=menu.querySelector('[aria-current=page]')
      selected?.scrollIntoView({block:'nearest',inline:'nearest'})
      if(shouldFocus)article.focus({preventScroll:true})
      prev.disabled=index===0;next.disabled=index===topics.length-1
      prev.title=topics[index-1]?.title||''
      next.title=topics[index+1]?.title||''
      counter.textContent=(index+1)+' / '+topics.length
      keysNote.textContent=guideKeys()
    }
    function guideKeys(){
      return '/ Search · ← → Topics'+(firstAction?' · '+keys('Mod Enter')+' Open project':'')
    }
    function move(dir){
      const index=topics.indexOf(currentTopic)+dir
      if(topics[index])select(topics[index].id)
    }
    search.oninput=drawMenu
    search.onkeydown=e=>{
      if(e.key==='Enter'||e.key==='ArrowDown'){
        e.preventDefault()
        const first=menu.querySelector('button')
        if(e.key==='ArrowDown')first?.focus()
        else if(first){first.click();article.focus()}
      }else if(e.key==='Escape'&&search.value){
        e.preventDefault();search.value='';drawMenu()
      }
    }
    menu.onkeydown=e=>{
      if(e.key!=='ArrowUp'&&e.key!=='ArrowDown')return
      e.preventDefault()
      const options=[...menu.querySelectorAll('button')]
      const pos=options.indexOf(e.target)+(e.key==='ArrowDown'?1:-1)
      ;(options[pos]||search).focus()
    }
    function navigateGuide(e){
      if(e.isComposing||e.defaultPrevented||e.target.matches('textarea'))return
      if((e.ctrlKey||e.metaKey)&&e.key==='Enter'&&firstAction){e.preventDefault();firstAction.click();return}
      if(e.target.matches('input,select,textarea')||e.metaKey||e.ctrlKey||e.altKey)return
      if(e.key==='/'){e.preventDefault();search.focus();search.select()}
      if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();move(e.key==='ArrowLeft'?-1:1)}
    }
    modal('Cradle language guide',body,footer,'ipDialog ipGuideDialog')
    // Capture only while this guide is open, including the dialog's title bar.
    const onKey=e=>{
      if(!dialog.open||!body.isConnected)return
      navigateGuide(e)
    }
    window.addEventListener('keydown',onKey)
    const cleanup=()=>{
      if(body.isConnected&&dialog.open)return
      sculpture?.destroy();sculpture=null
      window.removeEventListener('keydown',onKey)
    }
    finishDialog=cleanup
    select(initial)
    article.focus({preventScroll:true})
  }
  return {preferences,guideView,first:chapters[0]?.id}
})()
function settings(){impulsePreferences.preferences()}
function shortcutSettings(){impulsePreferences.preferences('shortcuts')}
function guide(topic=''){impulsePreferences.guideView(topic||impulsePreferences.first)}
function guideAtCaret(){
  const doc=current()
  if(!doc||!isSource(doc.path))return guide()
  const pos=S.active.range().start
  const word=getWord(doc.source,pos).word
  const first=doc.line(doc.row(pos)).trim().split(/\W/,1)[0]
  guide(cr('language.topic',word)||cr('language.topic',first))
}
function help(){impulsePreferences.guideView('home')}
