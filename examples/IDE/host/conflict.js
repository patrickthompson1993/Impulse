// Three columns in one scroll container keep line groups together, even when
// the edited result grows. Choosing one region never resets another.
function renderGitConflict(ctx,model){
  const {main,row,head,cmd,note,request,refresh,hold,stage,tab,info}=ctx
  const {path,seal,base,ours,theirs,disk,operation}=model
  const rebase=operation==='rebase'
  const leftName=rebase?'Upstream + replayed commits':'Ours'
  const rightName=rebase?'Commit being replayed':'Theirs'
  const parts=MergeText.merge(base,ours,theirs,true)
  const broken=parts.filter(p=>'line'in p)
  const mark=/^(?:<{7,}|>{7,}|={7,}|\|{7,})(?: |\r?$)/m
  let restoring=false,fullMode=false,focus=0
  const eol=disk.includes('\r\n')?'\r\n':'\n'
  const useEOL=text=>text.replace(/\r\n?|\n/g,eol)
  const result=()=>fullMode?useEOL(whole.value):parts.map(p=>p.value).join('')
  const pending=()=>fullMode?0:broken.filter(p=>!p.choice).length
  const touched=()=>restoring||parts.some(p=>p.choice)
  const uncommitted=()=>dirty().some(d=>d.path===path)
  const area=(label,text)=>{
    const a=el('textarea','gr-result')
    a.setAttribute('aria-label',label)
    a.spellcheck=false;a.value=text;a.autocomplete='off';a.wrap='off'
    a.setAttribute('autocorrect','off');a.setAttribute('autocapitalize','off')
    return a
  }
  function pane(text,name){
    const pre=el('pre','gr-side',text==null?'File deleted':text)
    pre.setAttribute('aria-label',name)
    if(text==null)pre.classList.add('absent')
    return pre
  }
  const whole=area('Full merge result',disk)
  const grid=box('gr-merge')
  const meter=span('rl-pill'),position=span('gr-count')
  meter.setAttribute('aria-live','polite')
  const full=box('gr-triplet gr-full',pane(ours,leftName),whole,pane(theirs,rightName))
  const save=cmd('Save and stage',async()=>{
    const message=reason()
    if(message)throw Error(message)
    await request('gitResolve',{path,seal,text:result()})
    hold(null)
    await stage(true)
    await refresh('Conflicts')
    note('Resolved and staged '+path+'.')
  },'primary','check')
  function reason(){
    return cr('repository.stageBlock',pending(),mark.test(result()),uncommitted())
  }
  function update(){
    const waiting=pending()
    meter.textContent=waiting?waiting+' unresolved':'All resolved'
    meter.className='rl-pill '+(waiting?'warn':'success')
    position.textContent=broken.length?(focus+1)+' / '+broken.length:''
    const problem=reason()
    save.disabled=!!problem;save.title=problem
    if(problem&&(!waiting||uncommitted()))note(problem,true)
    else note(waiting?'Choose a side or edit the middle column.':'Review your result, then save and stage.')
    hold(touched()?()=>window.confirm('Discard this unsaved merge result?'):null)
  }
  function jump(n){
    focus=(n+broken.length)%broken.length
    broken[focus].node.scrollIntoView({block:'center'})
    broken[focus].area.focus({preventScroll:true})
    update()
  }
  function select(p,choice){
    p.choice=choice
    if(choice!=='manual'){
      p.value=cr('repository.resolve',choice,p.ours??'',p.theirs??'',p.base??'')
      if(choice==='both'||choice==='reverse'){
        const [a,b]=choice==='both'?[p.ours,p.theirs]:[p.theirs,p.ours]
        if(a&&b&&!a.endsWith('\n'))p.value=a+eol+b
      }
      p.area.value=p.value
    }
    p.node.classList.toggle('chosen',!!choice)
    p.state.textContent=choice?choice==='manual'?'Edited':'Resolved':'Choose a result'
    for(const [id,button] of p.options)button.setAttribute('aria-pressed',String(id===choice))
    focus=p.number-1
    size(p)
    update()
  }
  const lines=text=>(text||'').split('\n').length
  function size(p){
    p.area.rows=Math.min(90,Math.max(2,lines(p.area.value),p.height))
  }
  let seq=0
  for(const p of parts){
    const separate='line'in p
    const x=separate?p.ours:p.left??p.text,y=separate?p.theirs:p.right??p.text
    p.value=(separate?p.base:p.text)??''
    p.height=Math.max(lines(x),lines(y))
    p.number=separate?++seq:0
    p.node=box('gr-region'+(separate?' contested':''))
    p.area=area(separate?'Result for change '+seq:'Merged lines '+(grid.children.length+1),p.value)
    size(p)
    p.area.oninput=()=>{
      p.value=useEOL(p.area.value)
      if(separate)select(p,'manual')
      else{size(p);restoring=true;update()}
    }
    if(separate){
      p.options=new Map()
      p.state=span('gr-state','Choose a result')
      const controls=row(el('strong','','Change '+seq),small('Base line '+p.line),p.state,grow())
      for(const [key,label] of [['ours','Take left'],['theirs','Take right'],['both','Both'],['reverse','Right first'],['base','Use base']]){
        const target=key==='ours'?p.ours:key==='theirs'?p.theirs:key==='base'?p.base:''
        if(target==null||(['both','reverse'].includes(key)&&(!x||!y)))continue
        const b=button(label,()=>select(p,key),'secondary')
        b.setAttribute('aria-pressed','false')
        p.options.set(key,b);controls.append(b)
      }
      controls.append(button('Keep edit',()=>select(p,'manual'),'soft'))
      p.node.append(controls)
      p.area.onfocus=()=>{focus=p.number-1;position.textContent=p.number+' / '+broken.length}
    }
    p.node.append(box('gr-triplet',pane(x,leftName),p.area,pane(y,rightName)))
    if(separate&&p.base!=null)p.node.append(el('details','gr-original',el('summary','','Common ancestor'),el('pre','rl-source',p.base)))
    grid.append(p.node)
  }
  const scroll=box('gr-scroll',grid)
  const jumps=row(button('Previous',()=>jump(focus-1),'secondary'),position,button('Next',()=>jump(focus+1),'secondary'))
  const mode=button('Edit whole file',()=>{
    if(!fullMode){
      if(pending()&&!window.confirm('The whole file view starts with the common ancestor for every unresolved change. Check these lines before staging. Continue?'))return
      whole.value=result()
      fullMode=true;restoring=true
    }else{
      if(!window.confirm('Return to the per-change result and discard whole-file edits?'))return
      fullMode=false
    }
    redraw()
  },'secondary')
  const fromDisk=button('Use saved file',()=>{
    if(!window.confirm('Edit the current disk version, including any remaining conflict markers?'))return
    whole.value=disk;fullMode=true;restoring=true;redraw()
  },'secondary')
  function redraw(){
    mode.textContent=fullMode?'Back to changes':'Edit whole file'
    jumps.hidden=fullMode||!broken.length
    scroll.replaceChildren(fullMode?full:grid)
    scroll.scrollTop=0
    update()
  }
  whole.oninput=update
  const title=head(path,meter,jumps)
  const actions=row(cmd('All conflicts',()=>refresh('Conflicts')),mode,fromDisk,grow(),save)
  const captions=box('gr-triplet gr-captions',span('',leftName),span('','Result · editable'),span('',rightName))
  main.replaceChildren(title,actions,captions,scroll)
  main.classList.add('merging')
  redraw()
}
