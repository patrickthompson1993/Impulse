// The Cradle frame owns the palette and system selection rules. Only these
// roles cross the file boundary. An imported theme can never install CSS.
const impulseThemes=(()=>{
  const groups=[
    ['Syntax',[['keyword','Keyword'],['type','Type'],['functionName','Function'],['method','Method'],['param','Parameter'],['string','String'],['numberLiteral','Number'],['comment','Comment'],['operator','Operator'],['punctuation','Punctuation']]],
    ['Interface',[['bg','Editor'],['panel','Panels'],['top','Toolbar'],['raised','Popovers'],['hover','Hover'],['line','Borders'],['ink','Text'],['muted','Labels'],['soft','Line numbers'],['accent','Accent'],['accentBg','Selection']]],
    ['Feedback',[['red','Error'],['gold','Warning'],['violet','Symbol'],['blue','Link']]]
  ]
  const roles=groups.flatMap(g=>g[1].map(([key])=>key))
  const properties={accentBg:'accent-bg',keyword:'kw',functionName:'fn',string:'str',numberLiteral:'num',operator:'op',punctuation:'punc'}
  const isColor=value=>typeof value==='string'&&/^#[0-9a-f]{6}$/i.test(value)
  const validName=value=>typeof value==='string'&&value.length<=34&&value.trim()===value&&/^[\p{L}\p{N}][\p{L}\p{N} ._()+-]*$/u.test(value)
  const system=matchMedia('(prefers-color-scheme: dark)')
  let presets,current,last='',scheme=''
  const limit=32
  const all=()=>[...presets,...S.prefs.customThemes]
  const find=id=>all().find(t=>t.id===id)
  function init(){
    presets=cr('frame.themes')
    const value=S.prefs.customThemes
    S.prefs.customThemes=(Array.isArray(value)?value:[]).filter(t=>/^custom-[a-f0-9-]{36}$/.test(t?.id)&&validName(t.name)&&
      typeof t.light==='boolean'&&roles.every(key=>isColor(t.colors?.[key]))).slice(0,limit)
    if(S.prefs.theme!=='system'&&!find(S.prefs.theme))S.prefs.theme='carbon'
    if(!find(S.prefs.day)?.light)S.prefs.day='light'
    if(find(S.prefs.night)?.light!==false)S.prefs.night='carbon'
    system.addEventListener('change',()=>{
      if(S.prefs.theme!=='system')return
      apply()
      for(const pane of S.panes)pane.refresh()
    })
    apply()
  }
  function apply(){
    if(!presets)return
    const {theme,day,night}=S.prefs
    const args=[theme,system.matches,day,night].join('/')
    const selection=args===scheme?current.id:cr('frame.resolveTheme',theme,system.matches,day,night)
    current=find(selection)||presets[0]
    const signature=args+current.id+current.light+roles.map(k=>current.colors[k]).join('')
    scheme=args
    if(signature===last)return
    last=signature
    const root=document.documentElement
    root.dataset.theme=current.id
    root.dataset.mode=current.light?'light':'dark'
    root.style.colorScheme=root.dataset.mode
    for(const k of roles)root.style.setProperty('--'+(properties[k]||k),current.colors[k])
    if(host)host.request('appearance',{mode:theme==='system'?'system':root.dataset.mode}).catch(()=>{})
    window.dispatchEvent(new Event('impulse-theme'))
  }
  function luma(hex){
    const parts=hex.match(/[0-9A-F]{2}/gi).map(v=>parseInt(v,16)/255).map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4)
    return .2126*parts[0]+.7152*parts[1]+.0722*parts[2]
  }
  function ratio(a,b){
    const x=luma(a)+.05,y=luma(b)+.05
    return Math.max(x,y)/Math.min(x,y)
  }
  function importData(raw){
    if(enc.encode(raw).length>16384)throw Error('Choose an Impulse theme under 16 KB.')
    let data
    try{data=JSON.parse(raw)}catch{throw Error('This file is not valid theme JSON.')}
    if(data?.format!=='impulse-theme/1'||!validName(data.name)||typeof data.light!=='boolean'||
       Object.keys(data).some(k=>!['format','name','light','colors'].includes(k))||
       Object.keys(data.colors||{}).length!==roles.length||!roles.every(key=>isColor(data.colors?.[key])))
      throw Error('Expected an Impulse theme with a name and 25 hex colors.')
    if(['bg','panel','top','raised','hover'].some(k=>ratio(data.colors.ink,data.colors[k])<3)||ratio(data.colors.accent,data.colors.bg)<2)
      throw Error('Unreadable text. Raise text contrast on the editor and panel backgrounds to 3 or higher.')
    return data
  }
  function cards(container,change,customize){
    const swatches=box('ipSwatches')
    for(const theme of all()){
      const {id,name,colors:c}=theme
      const option=button(name,()=>{change('theme',id);sync()},'ipSwatch')
      option.dataset.palette=id
      option.title=name
      const paint=box('itMini')
      paint.setAttribute('aria-hidden','true')
      paint.style.background=c.bg
      paint.style.borderColor=c.line
      const dash=(color,len)=>{const d=span('');d.style.background=color;d.style.width=len+'%';return d}
      paint.append(box('',dash(c.keyword,19),dash(c.functionName,32),dash(c.punctuation,13)),
        box('',dash(c.type,24),dash(c.numberLiteral,14),dash(c.string,30)),
        box('',dash(c.accent,20),dash(c.comment,34)))
      option.prepend(paint)
      swatches.append(option)
    }
    const follow=field('Follow system appearance','','','checkbox')
    follow.className='ipToggle';follow.setAttribute('role','switch')
    follow.checked=S.prefs.theme==='system'
    follow.onchange=()=>{change('theme',follow.checked?'system':current.id);sync()}
    const pairs=box('itPairs')
    for(const [id,label,light] of [['day','Light theme',true],['night','Dark theme',false]]){
      const choices=all().filter(t=>t.light===light).map(t=>[t.id,t.name])
      pairs.append(el('label','',label,dropdown(label,choices,S.prefs[id],v=>{change(id,v);sync()})))
    }
    function sync(){
      if(!container.isConnected)return
      follow.checked=S.prefs.theme==='system'
      pairs.hidden=!follow.checked
      for(const card of swatches.children)card.setAttribute('aria-pressed',String(card.dataset.palette===current.id))
    }
    container.append(swatches,box('itHead',el('label','itFollow',follow,'Follow system appearance'),grow(),
      button('Edit colors',customize,'textBtn','settings')),pairs)
    sync()
    window.addEventListener('impulse-theme',sync)
    return ()=>window.removeEventListener('impulse-theme',sync)
  }
  function editor(pane,update,refresh,preview){
    const selected=current
    const editable=selected.id.startsWith('custom-')
    const note=el('p','itStatus')
    note.setAttribute('role','status')
    const explain=(message,problem=true)=>{note.textContent=message;note.classList.toggle('itWarn',problem)}
    function clone({name,light,colors}){
      if(S.prefs.customThemes.length>=limit)return explain('Remove a theme before adding another.')
      const base=name.slice(0,29).trim()
      for(let n=2;all().some(t=>t.name.toLowerCase()===name.toLowerCase());n++)name=base+' '+n
      const id='custom-'+crypto.randomUUID()
      S.prefs.customThemes.push({id,name,light,colors:{...colors}})
      S.prefs.theme=id
      update();refresh()
    }
    const theme=dropdown('Palette',all().map(t=>[t.id,t.name]),selected.id,id=>{S.prefs.theme=id;update();refresh()})
    const open=field('Theme JSON','','','file')
    open.hidden=true;open.accept='.json,application/json'
    open.onchange=async()=>{
      const file=open.files?.[0]
      if(!file)return
      open.value=''
      try{
        if(file.size>16384)throw Error('Choose an Impulse theme under 16 KB.')
        const data=importData(await file.text())
        if(open.isConnected)clone(data)
      }catch(error){explain(errorText(error))}
    }
    const save=async()=>{
      const {name,light,colors}=selected
      await saveFile(name.replace(/\s+/g,'-')+'.impulse.json',JSON.stringify({format:'impulse-theme/1',name,light,colors},null,2)+'\n','application/json')
    }
    const actions=box('itTools',theme,button('Duplicate',()=>clone(selected),'secondary','copy'),grow(),
      button('Import',()=>open.click(),'textBtn'),button('Export',save,'textBtn'),open)
    pane.append(actions)
    if(editable){
      const name=field('Theme name',selected.name)
      name.maxLength=34
      name.onchange=()=>{
        const text=name.value.trim()
        if(!validName(text)||all().some(t=>t!==selected&&t.name.toLowerCase()===text.toLowerCase())){
          name.value=selected.name;return explain('Use a unique name with letters or numbers.')
        }
        selected.name=text
        theme.selectedOptions[0].textContent=text
        update();check()
      }
      const remove=button('Delete',()=>{
        if(remove.dataset.confirm!=='true'){
          remove.dataset.confirm='true';remove.textContent='Confirm delete'
          return
        }
        S.prefs.customThemes=S.prefs.customThemes.filter(t=>t!==selected)
        for(const key of ['day','night','theme'])if(S.prefs[key]===selected.id)S.prefs[key]=defaults[key]
        update();refresh()
      },'textBtn')
      pane.append(box('itTools',name,dropdown('Theme mode',[['dark','Dark'],['light','Light']],selected.light?'light':'dark',v=>{
        selected.light=v==='light'
        const invalid=selected.light?'night':'day'
        if(S.prefs[invalid]===selected.id)S.prefs[invalid]=defaults[invalid]
        update()
      }),grow(),remove))
    }
    const stack=box('itSticky',preview,note)
    pane.append(stack)
    const rows=[]
    const check=()=>{
      const {colors:c}=selected
      let count=0
      for(const [key,label] of rows){
        const contrast=ratio(c[key],c.bg)
        label.textContent=contrast.toFixed(1)+'∶1'
        label.classList.toggle('itWarn',contrast<4.5)
        if(contrast<4.5)count++
      }
      if(!editable)explain('Duplicate a built-in theme to edit its colors.',false)
      else if(count)explain(count+' low contrast '+(count===1?'color':'colors')+' against the editor background.')
      else explain('All text colors reach 4.5∶1 against the editor.',false)
    }
    for(const [title,colors] of groups){
      const grid=box('itGrid')
      for(const [key,label] of colors){
        const hex=field(label+' hex',selected.colors[key]),color=field(label+' color',selected.colors[key],'','color')
        hex.maxLength=7
        hex.readOnly=color.disabled=!editable
        function edit(value){
          if(!editable||!isColor(value))return
          // Keep controls reachable while the user is editing the workbench itself.
          const c={...selected.colors,[key]:value}
          if(['bg','panel','raised','top','hover'].some(k=>ratio(c.ink,c[k])<3)||ratio(c.accent,c.bg)<2){
            explain('The interface would become unreadable. Pick a higher contrast color.')
            color.value=hex.value=selected.colors[key];return
          }
          if(S.prefs.theme==='system')S.prefs.theme=selected.id
          selected.colors[key]=color.value=hex.value=value
          update();check()
        }
        color.oninput=()=>edit(color.value)
        hex.onchange=()=>{if(isColor(hex.value))edit(hex.value);else{hex.value=selected.colors[key];explain('Use a six-digit hex color like #90c4fe.')}}
        hex.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();hex.blur()}}
        const contrast=small('')
        if(!['bg','panel','raised','top','hover','line','accentBg'].includes(key))rows.push([key,contrast])
        grid.append(box('itRole',color,span('',label),contrast,hex))
      }
      pane.append(el('h3','itSection',title),grid)
    }
    check()
  }
  return {init,apply,cards,editor}
})()
