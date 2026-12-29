const $ = selector => document.querySelector(selector)
const host = window.cradleIDE?.request ? window.cradleIDE : null
const windows = host?.platform === 'windows'
const supportsHost = feature => !!host && (!host.capabilities || host.capabilities.includes(feature))
const apple = host ? !windows : /Mac|iPhone|iPad/.test(navigator.platform)
const fileName = path => path.split('/').at(-1)
const dirname = path => path.includes('/') ? path.slice(0,path.lastIndexOf('/')+1) : ''
const titleCase = text => text.charAt(0).toUpperCase()+text.slice(1)
const bounded = (n,a,b) => Math.min(b,Math.max(a,n))
const lineAt = (src,pos) => src.slice(0,pos).split('\n').length
const fmt = data => typeof data === 'string' ? data : JSON.stringify(data,null,2)
const humanSize = n => n<1024 ? n+' B' : n<1048576 ? (n/1024).toFixed(1)+' KB' : (n/1048576).toFixed(1)+' MB'
const errorText = e => e?.message || String(e)
const storage = {
  get(key, fallback=null) { try { return JSON.parse(localStorage.getItem('cradle.ide.'+key)) ?? fallback } catch {return fallback} },
  set(key,value){ try { localStorage.setItem('cradle.ide.'+key,JSON.stringify(value));return true } catch {return false} }
}
function el(tag, cls='', ...children) {
  const n=document.createElement(tag)
  if(cls) n.className=cls
  n.append(...children.flat().filter(it=>it!==false && it!=null))
  return n
}
const span=(cls,...body)=>el('span',cls,...body)
const box=(cls,...body)=>el('div',cls,...body)
const grow=()=>span('grow')
const small=(...body)=>el('small','',...body)
const code=(...body)=>el('code','',...body)
const paths = {
  undo:'M9 5 4 10l5 5M4 10h10a6 6 0 0 1 6 6v3',
  redo:'M15 5l5 5-5 5m5-5H10a6 6 0 0 0-6 6v3',
  pause:'M8 4H6v16h2ZM18 4h-2v16h2Z',
  list:'M4 5h.1M4 12h.1M4 19h.1M9 5h12M9 12h12M9 19h12',
  compare:'M3 8h15l-4-4m7 12H6l4 4',
  diff:'M5 2v20h14V8l-6-6ZM13 2v7h6M9 11h5m-2.5-2.5v5M9 17h5',
  logo:'M3 5h18M5 5v9m5-9v9m5-9v9m5-9-1 9M5 14a2 2 0 1 0 .01 0M10 14a2 2 0 1 0 .01 0M15 14a2 2 0 1 0 .01 0M20 14a2 2 0 1 0 .01 0',
  menu:'M3 6h18M3 12h18M3 18h18', more:'M5 12h.1M12 12h.1M19 12h.1',
  files:'M14 2H6v16h14V8l-6-6Zm0 1v6h5M2 7v15h13',
  folder:'M2 5h8l2 2h10v13H2ZM2 10h20', folderOpen:'M2 19V5h7l3 3h9v3M2 19l3-8h17l-3 8Z',
  file:'M5 2v20h14V8l-6-6ZM13 2v7h6', addFile:'M12 2H4v20h16V9l-7-7v7h6M8 15h8m-4-4v8',
  search:'M18 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5', target:'M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0ZM12 1v5m0 12v5M1 12h5m12 0h5M12 12h.01',
  branch:'M6 2v13m3 3a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm12-12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm-3 3q0 8-9 9',
  commit:'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM2 12h6m8 0h6',
  clock:'M3 5v5h5M3 10a9 9 0 1 1 1 7M12 7v5l3 2', refresh:'M3 4v6h6M21 20v-6h-6M3 10a9 9 0 0 1 17-2M21 14a9 9 0 0 1-17 2',
  plus:'M4 12h16M12 4v16', minus:'M4 12h16', x:'M6 6l12 12M6 18L18 6', check:'m4 12 5 5L20 6',
  right:'m9 6 6 6-6 6', left:'m15 6-6 6 6 6', down:'m6 9 6 6 6-6', up:'m6 15 6-6 6 6',
  forward:'M4 12h16m-6-6 6 6-6 6', back:'M20 12H4m6-6-6 6 6 6',
  triangle:'M7 4v16l13-8Z', play:'M6 3.5 20 12 6 20.5Z', stop:'M5 5h14v14H5Z',
  bug:'M8 7V6a4 4 0 0 1 8 0v1M6 8h12v7a6 6 0 0 1-12 0ZM12 13v8M6 10 3 7m3 6H2m4 3-3 3m15-9 3-3m-3 6h4m-4 3 3 3',
  test:'M8 3h8m-6 0v7L4 20q-.3 1 1 1h14q1.3 0 1-1l-6-10V3M7 15h10',
  warning:'M12 3 2 21h20ZM12 9v5m0 3h.01', error:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM9 9l6 6m0-6-6 6',
  info:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 11v5m0-9v.5', dot:'M18 12a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z',
  pulse:'M2 12h5l3-9 4 18 3-9h5', wave:'M2 10v4m4-8v12m4-16v20m4-17v14m4-11v8m4-6v4',
  terminal:'M2 4h20v16H2ZM6 9l3 3-3 3m6 0h5', hash:'M10 3 6 21m12-18-4 18M3 9h18M2 15h18',
  function:'M18 4c-7-5-7 4-8 10s-2 8-6 6M6 10h10m0 4 6 6m0-6-6 6',
  code:'M8 6 2 12l6 6m8-12 6 6-6 6M14 4l-4 16', braces:'M9 3c-6 0 0 9-6 9 6 0 0 9 6 9M15 3c6 0 0 9 6 9-6 0 0 9-6 9',
  text:'M5 7V4h14v3m-7-3v16M8 20h8',type:'M3 20 10 4l7 16M6 14h8m3-5h5m-2 0v11',
  lines:'M4 5h16M4 10h10M4 15h16M4 20h10', outline:'M9 5h12M9 12h9M9 19h12M3 5h.1M3 12h.1M3 19h.1',
  nodes:'M9 2h6v6H9ZM2 16h6v6H2Zm14 0h6v6h-6ZM12 8v4m-7 4v-4h14v4',
  book:'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5Q17 3 12 6Zm0 0v14',
  box:'M2.5 7 12 2l9.5 5v11L12 23l-9.5-5ZM3 7l9 5 9-5m-9 5v10M7 4.5l9 5.3',
  layers:'M2 7 12 2l10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5',
  link:'m9 15 6-6m-3-3 2-2a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-5 0m2-4a4 4 0 0 0-5 0l-4 4a4 4 0 0 0 6 6l2-2',
  bookmark:'M5 3h14v18l-7-5-7 5Z', edit:'M14 6 18 2l4 4-4 4ZM14 6 3 17l-1 5 5-1 11-11',
  download:'M12 2v13m-6-6 6 6 6-6M3 15v6h18v-6', save:'M3 3h14l4 4v14H3ZM7 3v6h9V3M7 21v-8h10v8',
  pin:'M15 3l6 6-2.5 1.5-3.5 4 1 4-4-2-4.5-4.5L6 8l4 1 4-3.5L15 3ZM9.7 14.3 3 21',
  splitDown:'M2 4h20v16H2Zm0 8h20', pencil:'m4 16 13-13 4 4-13 13-5 1zM14 6l4 4',
  split:'M2 4h20v16H2Zm10 0v16', sidebar:'M2 4h20v16H2ZM8 4v16', bottom:'M2 4h20v16H2ZM2 14h20',
  expand:'M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6', collapse:'M3 9h6V3m6 0v6h6m0 6h-6v6m-6 0v-6H3',
  copy:'M8 8h13v13H8ZM16 8V3H3v13h5', eye:'M2 12Q12-4 22 12 12 28 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  swap:'M3 8h18l-5-5M21 16H3l5 5', command:'M9 9H6a3 3 0 1 1 3-3v12a3 3 0 1 1-3-3h12a3 3 0 1 1-3 3V6a3 3 0 1 1 3 3Z',
  knobs:'M4 6h4m5 0h7M4 12h9m5 0h2M4 18h2m5 0h9M8 4h5v4H8Zm5 6h5v4h-5Zm-7 6h5v4H6Z',
  plugin:'M9 3v5m6-5v5M6 8h12v4a6 6 0 0 1-12 0zM4 8h16M12 18v3',
  database:'M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0M4 6v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0',
  settings:'M9 3 10 1.8h4L15 5l3-1 3 4-2 2v4l2 2-3 4-3-1-1 3h-4l-1-3-3 1-3-4 2-2v-4L3 8l3-4 3 1ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0',
  spark:'m10 4 2.6 6.4L19 13l-6.4 2.6L10 22l-2.6-6.4L1 13l6.4-2.6ZM19 2v6m-3-3h6',
  bulb:'M9 18h6m-5 3h4M8 15a7 7 0 1 1 8 0v1H8Z',
  trash:'M3 6h18M5 6l1 15h12l1-15M9 6V3h6v3M10 10v7m4-7v7',
  fold:'M5 2l7 6 7-6M5 22l7-6 7 6M4 12h16', unfold:'M6 8l6-6 6 6M6 16l6 6 6-6M4 12h16',
  display:'M3 4h18v13H3Zm9 13v4m-4 0h8m-9-9 3-4 4 4 3-3',
  globe:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM2 12h20M12 2C6 6 6 18 12 22 18 18 18 6 12 2',
  cradle:'m3 17 4-10 5 10 5-10 4 10M7 7h10'
}
function icon(name) {
  const ns='http://www.w3.org/2000/svg'
  const root=document.createElementNS(ns,'svg'), path=document.createElementNS(ns,'path')
  root.setAttribute('viewBox','0 0 24 24')
  root.setAttribute('class','ico i-'+name)
  root.setAttribute('aria-hidden','true')
  if(name?.startsWith('lang-'))return drawFileMark(root,path,name)
  path.setAttribute('d',paths[name]||paths.dot)
  root.append(path)
  return root
}
function mark() {
  const logo = span('mark')
  for(let i=0;i<5;i++) logo.append(el('i'))
  logo.setAttribute('aria-hidden','true')
  return logo
}
function bind(n,fn) {
  n.onclick=e=>{try{Promise.resolve(fn(e)).catch(fault)}catch(err){fault(err)}}
  return n
}
function button(label,fn,cls='',symbol='') {
  const n=el('button',cls,symbol&&icon(symbol),label)
  n.type='button'
  return bind(n,fn)
}
function ib(label,symbol,fn,cls='') {
  const n=button('',fn,'ib '+cls,symbol)
  n.setAttribute('aria-label',label)
  n.title=label
  return n
}
function keys(key) {
  const map={Mod:apple?'⌘':'Ctrl',Alt:apple?'⌥':'Alt',Ctrl:apple?'⌃':'Ctrl',Shift:apple?'⇧':'Shift',ArrowDown:'↓',ArrowUp:'↑',Backquote:'\u0060',Backslash:'\\',Space:'Space'}
  return key.split(' ').map(k=>map[k]||k).join(apple?'':'+')
}
function field(label,value='',hint='',type='text') {
  const n=el('input')
  n.type=type
  n.value=value
  n.placeholder=hint
  n.autocomplete='off'
  n.spellcheck=false
  n.setAttribute('aria-label',label)
  return n
}
function dropdown(label,pairs,initial,fn) {
  const n=el('select'); n.setAttribute('aria-label',label); n.title=label
  for(const p of pairs) {
    const [key,name] = typeof p==='string'?[p,p]:p
    n.append(new Option(name,key))
  }
  n.value=String(initial)
  n.onchange=()=>fn(n.value)
  return n
}
function blank(title,text='',...actions) {
  return box('blank',el('strong','',title),text&&el('p','',text),actions.length?box('row',...actions):null)
}
let noteTimer
function notify(message,kind='') {
  const n=$('#notice')
  n.replaceChildren(icon(kind==='bad'?'error':kind==='ok'?'check':'info'),span('',message))
  n.className='shown '+kind
  clearTimeout(noteTimer)
  noteTimer=setTimeout(()=>n.className='',kind==='bad'?6200:3200)
}
function fault(error) {
  if(error?.name==='AbortError'||error?.message==='Workspace changed') return
  notify(errorText(error),'bad')
}
function hideMenu(){ $('#menus').hidden=true; $('#menus').replaceChildren() }
function positionPopup(n,x,y,top=y) {
  n.style.left=n.style.top='0px'
  const rect=n.getBoundingClientRect()
  n.style.left=bounded(x,6,innerWidth-rect.width-6)+'px'
  n.style.top=bounded(y+rect.height>innerHeight-5 && top>=rect.height+6?top-rect.height-4:y,6,innerHeight-rect.height-6)+'px'
}
function menu(anchor,items) {
  hideMenu()
  const m=$('#menus')
  let focus=0
  for(const item of items) {
    if(!item){m.append(el('hr'));continue}
    const [name,sym,fn,key,cls]=typeof item==='string'?actionItem(item):item
    const b=button(name,()=>{hideMenu();return fn()},'row menuitem '+(cls||''),sym)
    if(key)b.append(grow(),el('kbd','',keys(key)))
    b.setAttribute('role','menuitem');m.append(b)
  }
  m.hidden=false;m.setAttribute('role','menu')
  const rect=anchor.getBoundingClientRect?.()
  if(rect) positionPopup(m,rect.left,rect.bottom+5,rect.top)
  else positionPopup(m,anchor.x,anchor.y)
  const options=[...m.querySelectorAll('button')]
  m.onkeydown=e=>{
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();hideMenu();anchor.focus?.();return}
    if(['ArrowDown','ArrowUp'].includes(e.key)){
      e.preventDefault()
      focus=(focus+(e.key==='ArrowDown'?1:-1)+options.length)%options.length
      options[focus].focus()
    }
  }
  options[0]?.focus({preventScroll:true})
}
document.addEventListener('pointerdown',e=>{if(!$('#menus').contains(e.target))hideMenu()},{capture:true})
const dialog=$('#dialog')
// A native close event arrives on a later task. Finish the old presentation
// synchronously so a queued event cannot dismiss the next prompt.
let finishDialog=null
function dialogClosed(){
  if(dialog.open)return
  const finish=finishDialog
  finishDialog=null
  finish?.()
}
dialog.addEventListener('close',dialogClosed)
function closeDialog(){
  if(dialog.open)dialog.close()
  dialogClosed()
}
function modal(title,content,footer,cls='') {
  closeDialog()
  dialog.className=cls
  dialog.setAttribute('aria-label',title)
  dialog.replaceChildren(box('modalTitle',el('strong','',title),grow(),ib('Close dialog','x',closeDialog)),content)
  if(footer)dialog.append(footer)
  dialog.showModal()
}
function confirmDialog(title,message,yes='Continue',negative='Cancel') {
  return new Promise(resolve=>{
    const ok=button(yes,()=>{resolve(true);closeDialog()},'primary')
    modal(title,box('modalBody',el('p','',message)),box('modalFoot',button(negative,closeDialog,'secondary'),ok))
    finishDialog=()=>resolve(false)
  })
}
function promptDialog(title,label,value='',cta='Continue',hint='') {
  return new Promise(resolve=>{
    const input=field(label,value,hint)
    const ok=button(cta,()=>{resolve(input.value);closeDialog()},'primary')
    modal(title,box('modalBody',el('label','field',label,input)),box('modalFoot',button('Cancel',closeDialog,'secondary'),ok))
    input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();ok.click()}}
    finishDialog=()=>resolve(null)
    input.focus();input.select()
  })
}
