// Visual authoring for ordinary .cradle files. Round-trip the delimited list
// of literal records only. Never interpret pasted source as JavaScript.
const pluginDesigner=(()=>{
  const begin='    // @impulse-layout\n',end='\n    // @end-impulse-layout'
  const kinds={metric:'target',donut:'pulse',bar:'list',chart:'layers',sparkline:'pulse',toggle:'knobs',slider:'knobs',button:'play',node:'box',edge:'branch',inline:'code',text:'file',section:'list'}
  const tones=['neutral','accent','success','warning','danger','info','violet']
  const samples={bar:[.7],donut:[.55],chart:[3,7,11,6,15,14,8],sparkline:[6,5,12,8,11,10,19,13],node:[50,80],slider:[0,100,50]}
  const display={inline:'Line note',edge:'Connector',node:'Diagram node',bar:'Progress',donut:'Ring'}
  const title=kind=>display[kind]||titleCase(kind)
  function emit(w){
    const str=JSON.stringify
    return '    Widget { id: '+str(w.id)+', kind: '+str(w.kind)+', label: '+str(w.label)+', value: '+str(w.value)+', tone: '+str(w.tone)+', line: '+w.line+', data: '+str(w.data)+' }'
  }
  function layout(source){
    const from=source.indexOf(begin),to=source.indexOf(end)
    if(from<0||to<from+begin.length||source.indexOf(begin,from+1)!==-1||source.indexOf(end,to+1)!==-1)return null
    const body=source.slice(from+begin.length,to)
    const cards=[]
    try{
      for(const line of body?body.split(',\n'):[]){
        if(!line.startsWith('    Widget { ')||!line.endsWith(' }'))return null
        const json=line.slice('    Widget '.length).replace(/("(?:[^"\\]|\\.)*")|([a-z]+): /g,(token,quoted,key)=>quoted||'"'+key+'": ')
        const w=JSON.parse(json)
        if(!w||!Object.hasOwn(kinds,w.kind)||!tones.includes(w.tone)||!Array.isArray(w.data)||!w.data.every(Number.isFinite)||
           !Number.isInteger(w.line)||![w.label,w.id,w.value].every(s=>typeof s==='string')||emit(w)!==line)return null
        cards.push(w)
      }
    }catch{return null}
    return {cards,from:from+begin.length,to}
  }
  let draft=null
  function open({source,validate,visual,create,review}){
    const starter=EMBED.plugins['FlowLens.cradle'].replace('"flow-lens"','"my-lens"').replace('"Flow Lens"','"My Lens"')
    const saved=!source&&draft?.space===S.space?draft:null
    const code=el('textarea','pdCode'),sample=el('textarea','pdSample')
    code.spellcheck=sample.spellcheck=false
    code.setAttribute('aria-label','Plugin source');sample.setAttribute('aria-label','Sample file')
    code.value=source||saved?.source||starter
    sample.value=saved?.sample??pluginViews.sample
    const language=el('select')
    language.setAttribute('aria-label','Sample language')
    for(const x of ['Cradle','Java','Kotlin','Python','Rust','Text'])language.add(new Option(x,x))
    language.value=saved?.language||'Cradle'
    const actions=el('select')
    actions.setAttribute('aria-label','Visual command')
    const ink=box('pdInk'),editor=box('pdEditor',ink,code)
    ink.setAttribute('aria-hidden','true');code.wrap='off'
    function syncInk(){
      if(ink.firstChild)ink.firstChild.style.transform='translate('+(-code.scrollLeft)+'px,'+(-code.scrollTop)+'px)'
    }
    function color(){
      if(editor.hidden)return
      const colorize=S.prefs.highlight&&code.value.length<65536
      editor.classList.toggle('pdColored',colorize)
      if(!colorize){ink.replaceChildren();return}
      const pre=highlighted(code.value+'\n','Plugin.cradle')
      pre.className='pdText';ink.replaceChildren(pre);syncInk()
    }
    code.onscroll=syncInk
    const canvas=box('pvCanvas pdCanvas'),sampleLines=box('pdSampleLines')
    const panel=box('pdPreview'),left=box('pdLeft'),right=box('pdRight')
    const outline=box('pdOutline'),inspector=box('pdInspector'),toolbar=box('pdTools')
    const status=span('pdStatus'),error=box('pdError'),log=box('pdLog'),trail=box('pdTrail')
    status.setAttribute('role','status');error.setAttribute('role','alert')
    const save=button('Download',()=>saveFile(file(),code.value),'soft','download')
    const project=button('Open as project',()=>create(code.value,file()),'soft','folder')
    const install=button('Review & install',()=>review(code.value),'primary','check')
    const content=box('pdStudio',toolbar,box('pdBody',left,panel,right),error)
    let selected=saved?.selected||0,parsed=layout(code.value),mode=parsed?'design':'code'
    let version=0,timer,controller,item=null,currentView=null,drag=null,events=[]
    let reveal='',lastChecked='',history=[code.value],position=0,sourceTimer
    const active=()=>content.isConnected&&dialog.open
    const file=()=>(item?.id||'plugin')+'.cradle'
    const prev=ib('Undo layout change','undo',()=>step(-1)),next=ib('Redo layout change','redo',()=>step(1))
    const design=button('Design',()=>tab('design'),'','layers')
    const edit=button('Source',()=>tab('code'),'','code')
    const reset=ib('Reset preview state','refresh',()=>run())
    const inputToggle=button('Sample',()=>{
      sampleLines.hidden=!sampleLines.hidden
      inputToggle.setAttribute('aria-pressed',String(!sampleLines.hidden))
    },'','file')
    const toJSON=()=>JSON.stringify(events,null,2)+'\n'
    const exportEvents=ib('Download replay with sample, events and expected view','download',()=>{
      if(!currentView||canvas.inert)return
      const replay={format:'impulse.view.1',action:actions.value,language:language.value,sample:sample.value,events,expected:currentView}
      saveFile(item.id+'.impulse-view.json',JSON.stringify(replay,null,2)+'\n','application/json')
    })
    const exportTest=button('Capture test',capture,'soft','test')
    function remember(){
      draft={space:S.space,source:code.value,sample:sample.value,language:language.value,selected}
    }
    function checkpoint(){
      clearTimeout(sourceTimer)
      if(history[position]===code.value)return
      history.splice(position+1);history.push(code.value)
      if(history.length>60)history.shift()
      position=history.length-1;historyButtons()
    }
    function historyButtons(){prev.disabled=!position;next.disabled=position===history.length-1}
    function step(count){
      checkpoint()
      if(history[position+count]===undefined)return
      position+=count;code.value=history[position];historyButtons();reparse();schedule()
    }
    function tab(value){
      mode=value
      if(mode==='design'&&!parsed)mode='code'
      design.disabled=!parsed
      design.title=parsed?'Edit the widget list':'Design mode needs the literal @impulse-layout list. Custom views remain editable in Source.'
      edit.setAttribute('aria-pressed',String(mode==='code'))
      design.setAttribute('aria-pressed',String(mode==='design'))
      content.dataset.mode=mode
      left.hidden=mode==='code';right.hidden=mode==='code';editor.hidden=mode!=='code';color()
      if(parsed&&mode==='design')paintList()
      if(currentView&&!canvas.inert)paint()
    }
    function reparse(){
      parsed=layout(code.value)
      selected=Math.min(selected,Math.max(0,(parsed?.cards.length||0)-1))
      tab(mode)
    }
    function write(cards,index=selected,keepFocus=false){
      if(!parsed)return
      const start=code.value.slice(0,parsed.from),tail=code.value.slice(parsed.to)
      code.value=start+cards.map(emit).join(',\n')+tail
      selected=index
      if(keepFocus){
        parsed=layout(code.value)
        clearTimeout(sourceTimer);sourceTimer=setTimeout(checkpoint,500)
        if(parsed)paintList(true)
        else tab('code')
      }else{checkpoint();reparse()}
      schedule()
    }
    function move(from,to){
      if(!parsed||from===to||to<0||to>=parsed.cards.length)return
      const cards=parsed.cards.slice()
      cards.splice(to,0,cards.splice(from,1)[0]);write(cards,to)
    }
    function add(kind,index=parsed?.cards.length||0){
      if(!parsed)return
      const cards=parsed.cards.slice()
      if(cards.length>=128){notify('A view can have 128 widgets.');return}
      const nodes=cards.filter(w=>w.kind==='node')
      if(kind==='edge'&&nodes.length<2){notify('Add two diagram nodes before connecting them.');return}
      let id=kind,i=1
      while(cards.some(w=>w.id===id))id=kind+'-'+(++i)
      const w={kind,id,label:title(kind),value:({toggle:'off',metric:'$lines',inline:'$event',text:'$language'})[kind]||'',
        tone:'accent',line:kind==='inline'?1:0,data:samples[kind]||[]}
      if(kind==='edge'){w.label=nodes[0].id;w.value=nodes[1].id}
      reveal=kind==='edge'?w.value:w.id
      cards.splice(index,0,w);write(cards,index)
      outline.children[index]?.scrollIntoView({block:'nearest'})
    }
    function update(index,key,value,keepFocus=false){
      if(!parsed)return
      const cards=parsed.cards.slice(),prior=cards[index]
      if(key==='id'&&(!pluginSDK.validID.test(value)||cards.some((w,i)=>i!==index&&w.id===value))){
        notify('Choose a unique lowercase ID of up to 40 letters, digits or dashes.');paintList();return
      }
      cards[index]={...prior,[key]:value}
      if(key==='id'&&prior.kind==='node')for(const w of cards)if(w.kind==='edge'){
        if(w.label===prior.id)w.label=value
        if(w.value===prior.id)w.value=value
      }
      write(cards,index,keepFocus)
    }
    function remove(){
      const w=parsed.cards[selected]
      const cards=parsed.cards.filter(card=>card!==w&&!(w.kind==='node'&&card.kind==='edge'&&[card.label,card.value].includes(w.id)))
      write(cards)
    }
    function dragFrom(el,data){
      el.draggable=true
      el.ondragstart=e=>{drag=data;e.dataTransfer.setData('text/plain',data.kind||String(data.index));e.dataTransfer.effectAllowed=data.kind?'copy':'move'}
      el.ondragend=()=>{drag=null;outline.querySelectorAll('.pdOver').forEach(n=>n.classList.remove('pdOver'))}
    }
    function accept(el,index){
      el.ondragover=e=>{if(drag){e.preventDefault();e.stopPropagation();el.classList.add('pdOver')}}
      el.ondragleave=()=>el.classList.remove('pdOver')
      el.ondrop=e=>{
        if(!drag||!parsed)return
        e.stopPropagation();e.preventDefault();el.classList.remove('pdOver')
        if(drag.kind)add(drag.kind,index)
        else move(drag.index,index??parsed.cards.length-1)
        drag=null
      }
    }
    function paintList(keepFocus=false){
      const top=outline.scrollTop
      outline.replaceChildren()
      for(const [i,w] of parsed.cards.entries()){
        const b=button('',()=>{selected=i;paintList()},'pdLayer pv-'+w.tone,kinds[w.kind])
        b.setAttribute('aria-pressed',String(i===selected));b.dataset.id=w.id
        b.append(span('',w.kind==='edge'?w.label+' → '+w.value:w.label),grow(),small(w.kind))
        b.title=w.id;dragFrom(b,{index:i});accept(b,i);outline.append(b)
      }
      outline.scrollTop=top
      if(keepFocus)return
      const w=parsed.cards[selected]
      inspector.replaceChildren()
      if(!w){inspector.append(small('Choose a widget to begin.'));return}
      const up=ib('Move up','up',()=>move(selected,selected-1)),down=ib('Move down','down',()=>move(selected,selected+1))
      up.disabled=!selected;down.disabled=selected===parsed.cards.length-1
      inspector.append(row(el('strong','',title(w.kind)),grow(),up,down,ib('Remove widget','trash',remove)))
      const input=(name,key,options=null)=>{
        const n=options?el('select'):field(name,key==='data'?w.data.join(', '):String(w[key]))
        n.setAttribute('aria-label',name)
        if(options)for(const opt of [...new Set([...options,w[key]])])n.add(new Option(opt,opt,false,w[key]===opt))
        n.oninput=()=>{
          const value=key==='line'?Number(n.value):key==='data'?n.value.trim()?n.value.split(',').map(Number):[]:n.value
          const invalid=key==='id'&&(!pluginSDK.validID.test(value)||parsed.cards.some((c,i)=>i!==selected&&c.id===value))
          const badNumber=(key==='data'&&(value.some(v=>!Number.isFinite(v))||n.value.trim()&&n.value.split(',').some(s=>!s.trim())))||
            (key==='line'&&(!Number.isSafeInteger(value)||value<0||!n.value.trim()))
          n.setCustomValidity(invalid?'Choose a unique lowercase ID of up to 40 letters, digits or dashes.':badNumber?'Enter valid numbers.':'')
          if(n.validity.valid)update(selected,key,value,true)
        }
        n.onblur=()=>{
          if(!n.validity.valid){
            notify(n.validationMessage)
            const current=parsed?.cards[selected]?.[key]
            n.value=Array.isArray(current)?current.join(', '):String(current??'')
            n.setCustomValidity('')
          }
          checkpoint()
        }
        n.onkeydown=e=>{if(e.key==='Enter'&&!options)n.blur()}
        inspector.append(el('label','pdField',small(name),n));return n
      }
      input('Widget ID','id')
      const nodes=parsed.cards.filter(c=>c.kind==='node').map(c=>c.id)
      if(w.kind==='edge'){input('From node','label',nodes);input('To node','value',nodes)}
      else{
        input('Label','label')
        const value=input('Value','value',w.kind==='toggle'?['on','off']:null)
        if(w.kind!=='toggle'&&w.kind!=='slider'){
          const tags=box('pdBindings')
          const options=['chart','sparkline'].includes(w.kind)?['$widths']:['bar','donut'].includes(w.kind)?['$density']:['$lines','$chars','$event','$language']
          for(const tag of options)tags.append(button(tag,()=>{if(value.value!==tag)update(selected,'value',tag)},''))
          inspector.append(tags)
        }
      }
      input('Color','tone',tones)
      if(!['toggle','slider','edge'].includes(w.kind))input('Jump to line · 0 for event','line')
      if(samples[w.kind])input(({node:'Position · x, y',slider:'Range · min, max, current',bar:'Fraction · 0–1',donut:'Fraction · 0–1'})[w.kind]||'Data · comma separated','data')
      if(w.kind==='node')inspector.append(small('Drag this node in the preview to reposition it.'))
      if(w.kind==='edge')inspector.append(small('Choose two nodes. Renaming a node updates its connections.'))
    }
    function paint(){
      const doc=new EditBuffer('sample.txt',sample.value)
      pluginViews.draw(canvas,currentView,{
        jump:line=>{sampleLines.hidden=false;inputToggle.setAttribute('aria-pressed','true');pluginViews.select(sample,doc,line)},
        event:(id,value)=>run(id,value),
        move:parsed&&mode==='design'?(id,data)=>{
          const i=parsed.cards.findIndex(w=>w.id===id&&w.kind==='node')
          if(i>=0)update(i,'data',data)
        }:null
      })
    }
    function busy(flag){
      canvas.inert=flag;install.disabled=flag;reset.disabled=flag
      exportEvents.disabled=flag||!events.length||events.length>16
      exportTest.disabled=flag||events.length>16||!currentView
      status.className='pdStatus'
    }
    function schedule(){
      remember();busy(true);version++;clearTimeout(timer);controller?.abort()
      status.textContent='Checking…'
      timer=setTimeout(()=>run(),210)
    }
    async function run(id='',value=''){
      clearTimeout(timer);controller?.abort()
      const turn=++version,source=code.value,input=sample.value,signal=(controller=new AbortController()).signal
      const latest=()=>turn===version&&active()
      if(!active())return
      remember();busy(true);status.textContent='Checking…'
      try{
        pluginSDK.sourceText(source)
        if(enc.encode(input).length>pluginSDK.limit)throw Error('Keep the sample within 64 KiB.')
        const checked=source===lastChecked?item:await validate(source,signal)
        if(!latest())return
        if(checked!==item){
          const old=actions.value
          const commands=checked.manifest.actions.filter(c=>c.kind==='view')
          if(!commands.length)throw Error('Declare at least one action with kind "view".')
          actions.replaceChildren(...commands.map(c=>new Option(c.title,c.id,false,c.id===old)))
          actions.hidden=commands.length<2
          item=checked;lastChecked=source
        }
        const command=item.manifest.actions.find(c=>c.kind==='view'&&c.id===actions.value)
        const doc=new EditBuffer('sample.txt',input)
        const view=await visual(item,command,doc,language.value,id,value,id?currentView.state:'',signal)
        if(!latest())return
        currentView=view
        if(!id)events=[]
        else events.push({id,value})
        busy(false);paint()
        if(reveal){
          canvas.querySelector('[data-widget="'+reveal+'"]')?.scrollIntoView({block:'nearest'})
          reveal=''
        }
        error.hidden=true;error.replaceChildren()
        status.textContent=item.passed+(item.passed===1?' test':' tests')+' passed · '+view.widgets.length+' widgets'
        status.classList.add('pdOk')
        const entry=events.at(-1)
        log.textContent=entry?events.length+' · '+entry.id+' → '+(entry.value||'clicked'):'Awaiting interaction'
        if(events.length>16)log.textContent='Reset preview to capture up to 16 events'
        log.title=toJSON()
      }catch(e){
        if(!latest()||e.name==='AbortError')return
        error.hidden=false;error.textContent=errorText(e)
        status.textContent=currentView?'Last good preview · paused':'Check failed'
        status.classList.add('pdBad')
        reset.disabled=false
      }
    }
    function capture(){
      if(!currentView||canvas.inert||events.length>16)return
      const quote=JSON.stringify
      let n=1
      while(code.value.includes('test "visual replay '+n+'"'))n++
      const rows=['','test "visual replay '+n+'" {','    let input = '+quote(sample.value)]
      const command=quote(actions.value)+', input, '+quote(language.value)
      const actionsToTest=[{id:'',value:''},...events]
      actionsToTest.forEach(({id,value},i)=>{
        const state=i?'v'+(i-1)+'.state':'""'
        rows.push('    let v'+i+' = view('+command+', '+quote(id)+', '+quote(value)+', '+state+')')
      })
      const v='v'+events.length
      const checks=[v+'.title == '+quote(currentView.title),v+'.state == '+quote(currentView.state),v+'.widgets.length == '+currentView.widgets.length]
      // Assert the full displayed values of smaller views and the final
      // interacted control even for dense dashboards.
      const last=events.at(-1)?.id
      for(const [i,w] of currentView.widgets.entries()){
        if(i>=12&&w.id!==last)continue
        const ref=v+'.widgets['+i+']'
        checks.push(ref+'.id == '+quote(w.id),ref+'.value == '+quote(w.value))
        if(w.data.length){
          checks.push(ref+'.data.length == '+w.data.length)
          for(const j of new Set([0,w.data.length-1]))checks.push(ref+'.data['+j+'] == '+w.data[j])
        }
      }
      rows.push('    return '+checks.join(' &&\n        '),'}','')
      const after=code.value.trimEnd()+'\n'+rows.join('\n')
      pluginSDK.sourceText(after)
      code.value=after;checkpoint();reparse();schedule();tab('code')
      code.focus();code.setSelectionRange(after.length,after.length);code.scrollTop=code.scrollHeight;syncInk()
    }
    const palette=box('pdPalette')
    for(const [kind,symbol] of Object.entries(kinds)){
      const b=button(title(kind),()=>add(kind),'',symbol)
      b.title='Add '+title(kind).toLowerCase();b.dataset.kind=kind;dragFrom(b,{kind});palette.append(b)
    }
    accept(outline);accept(canvas)
    const openEditor=button('From editor',()=>{
      const doc=current()
      if(!doc||!isSource(doc.path))return
      pluginSDK.sourceText(doc.source)
      code.value=doc.source;checkpoint();reparse();schedule()
    },'soft','file')
    openEditor.disabled=!current()||!isSource(activePath())
    openEditor.title='Load a copy of the active Cradle plugin. Undo restores this draft.'
    const fresh=button('Starter',()=>{code.value=starter;checkpoint();reparse();tab('design');schedule()},'soft','plus')
    fresh.title='Start from an editable dashboard. Undo restores this draft.'
    toolbar.append(box('pdTabs',design,edit),prev,next,fresh,openEditor,grow(),actions,status,reset)
    sampleLines.append(row(small('Sample file'),grow(),language),sample)
    trail.append(log,exportEvents,exportTest)
    exportTest.title='Append a test with this sample, up to 16 events, and the observed result'
    panel.append(box('pdPreviewHead',span('','Live preview'),grow(),inputToggle),canvas,sampleLines,trail)
    left.append(small('Add a widget'),palette,small('Layout · drag to arrange'),outline)
    right.append(small('Properties'),inspector)
    content.querySelector('.pdBody').prepend(editor)
    code.oninput=()=>{clearTimeout(sourceTimer);sourceTimer=setTimeout(checkpoint,500);reparse();schedule()}
    code.onkeydown=e=>{
      if(e.key==='Tab'&&!e.shiftKey){e.preventDefault();code.setRangeText('    ',code.selectionStart,code.selectionEnd,'end');code.oninput()}
      if((e.metaKey||e.ctrlKey)&&e.key==='Enter'){e.preventDefault();run()}
    }
    sample.oninput=language.onchange=actions.onchange=()=>schedule()
    inputToggle.setAttribute('aria-pressed','true')
    error.hidden=true;historyButtons()
    modal('Visual plugin studio',content,
      box('modalFoot',small('Local draft · sample input only'),grow(),save,project,install),'pdDialog')
    finishDialog=()=>{controller?.abort();clearTimeout(timer);clearTimeout(sourceTimer);remember()}
    tab(mode);run()
  }
  return {open,clear(){draft=null}}
})()
