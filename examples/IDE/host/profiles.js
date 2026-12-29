// Stored only on this device. Never read configurations from project files,
// export them with source, or run anything just because a preset was selected.
function runProfileKey(){
  return 'profiles.'+JSON.stringify([S.space.id,isJvm(activePath())?'jvm':'cradle'])
}
function runProfiles(key=runProfileKey()){
  const stored=storage.get(key,[])
  return Array.isArray(stored)?stored.filter(p=>p&&typeof p.name==='string'&&p.name.length<=64&&
    typeof p.target==='string'&&Array.isArray(p.args)).slice(0,32):[]
}
async function chooseRunProfile(profile){
  if(isJvm(activePath()))return jvm.configure(profile)
  if(!await checked())return
  const entry=S.targets.includes(profile.target)&&symbolNamed(profile.target)
  if(!entry||entry.signature!==profile.signature)throw Error('This function changed. Open Run Configuration and save new inputs for its current signature.')
  showArguments(entry,false,profile)
}
function profileControls(initial,read,load){
  const key=runProfileKey(),name=field('Configuration name',initial?.name||'','Name this configuration')
  name.maxLength=64
  let current=initial
  const picker=el('select')
  picker.setAttribute('aria-label','Saved configurations')
  const status=span('muted')
  status.setAttribute('aria-live','polite')
  const save=button('Save locally',store,'secondary','save')
  const remove=ib('Delete saved configuration','trash',forget)
  const note=small('Saved on this device in plain text, including arguments. Leave secrets out.')
  const panel=box('profileControls',picker,box('row',name,save,remove),note,status)
  function message(text,bad=false){
    status.className=bad?'danger':'success'
    status.textContent=text
    remove.setAttribute('aria-label','Delete saved configuration')
    remove.title='Delete saved configuration'
    remove.classList.remove('danger')
  }
  function update(){
    const list=runProfiles(key)
    picker.replaceChildren(new Option('Current settings',''))
    for(const p of list)picker.append(new Option(p.name,p.name))
    picker.value=current?.name||''
    remove.disabled=!current
    describe()
  }
  function describe(){
    const label=!current?'Save locally':current.name===name.value.trim()?'Update locally':'Save as copy'
    save.lastChild.textContent=label
    message('')
  }
  function fresh(list){
    if(!current||list.some(p=>p.name===current.name&&JSON.stringify(p)===JSON.stringify(current)))return true
    message('This configuration changed in another window. Reopen it to continue.',true)
    return false
  }
  function store(){
    if(key!==runProfileKey())return
    const list=runProfiles(key)
    if(!fresh(list))return
    const title=name.value.trim()
    const err=cr('workbench.configurationError',title,current?.name||'',list.map(p=>p.name))
    if(err){message(err,true);name.focus();return}
    try{
      const entry={...read(),name:title}
      if(JSON.stringify(entry).length>65536)throw Error('Use smaller inputs to save this configuration.')
      const next=[entry,...list.filter(p=>p.name!==title)]
      if(!storage.set(key,next))throw Error('Local storage is full. The configuration was not saved.')
      current=entry;name.value=title;update()
      const hint=S.space.kind==='local'&&!S.space.persisted?' Save the project before leaving so you can reopen it.':''
      message('Saved “'+title+'” on this device.'+hint)
    }catch(e){message(errorText(e),true)}
  }
  function forget(){
    if(!current||key!==runProfileKey())return
    if(!remove.classList.contains('danger')){
      message('Click the trash icon again to delete “'+current.name+'”.',true)
      remove.setAttribute('aria-label','Confirm delete configuration')
      remove.title='Confirm delete configuration'
      remove.classList.add('danger')
      return
    }
    const list=runProfiles(key)
    if(!fresh(list))return
    if(!storage.set(key,list.filter(p=>p.name!==current.name)))return message('Could not remove this configuration.',true)
    current=null;name.value='';update();message('Deleted. The current inputs are unchanged.')
  }
  picker.onchange=()=>{
    const item=runProfiles(key).find(p=>p.name===picker.value)
    try{load(item)}catch(e){message(errorText(e),true);picker.value=current?.name||''}
  }
  name.oninput=describe
  update()
  return panel
}
