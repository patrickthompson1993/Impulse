// SPDX-License-Identifier: Apache-2.0
// No child frame or preview can send shell commands. Only a trusted Mac
// folder, an explicit New Shell and input from this terminal can reach the PTY.
const macTerminal=(()=>{
  const shells=new Map()
  let selected=null,next=0
  const available=()=>supportsHost('terminal')&&S.space?.kind==='native'&&!!S.space.root
  const palette=['#182023','var(--red)','var(--accent)','var(--gold)','var(--blue)','var(--violet)','#5dced4','#cecfd6',
    'var(--muted)','#ff858e','#74db9b','#edcb7a','#7ebaff','#d5a6ff','#77e5e3','#f5f9ff']
  const color=v=>{
    if(typeof v==='string')return v
    if(v<16)return palette[v]
    if(v>=232){const n=8+(v-232)*10;return 'rgb('+[n,n,n].join(',')+')'}
    const t=v-16
    return 'rgb('+[Math.floor(t/36),Math.floor(t/6)%6,t%6].map(i=>i?55+40*i:0).join(',')+')'
  }
  function style(node,s){
    const fg=s.fg!=null?color(s.fg):'',bg=s.bg!=null?color(s.bg):''
    node.style.color=s.inverse?bg||'var(--bg)':fg
    node.style.backgroundColor=s.inverse?fg||'var(--ink)':bg
    if(s.bold)node.style.fontWeight='bold'
    if(s.faint)node.style.opacity='.68'
    if(s.italic)node.style.fontStyle='italic'
    if(s.under||s.strike)node.style.textDecoration=(s.under?'underline ':'')+(s.strike?'line-through':'')
  }
  function drawLine(node,line,cursor){
    const children=[]
    let last,part='',caret=false
    const flush=()=>{
      if(!part)return
      if(!last&&!caret)children.push(part)
      else{
        const item=span(caret?'ptyCursor':'',part)
        if(last)style(item,last)
        children.push(item)
      }
      part=''
    }
    for(let i=0;i<Math.max(cursor+1,line.cells.length);i++){
      const cell=line.cells[i],now=i===cursor
      if(cell?.style!==last||now!==caret){flush();last=cell?.style;caret=now}
      part+=cell?.text??' '
    }
    flush()
    node.replaceChildren(...children,'\n')
  }
  const command=(s,command,fields={})=>host.request('shellCommand',{id:s.id,root:s.space.root,command,...fields})
  function send(s,text){
    if(!text||s.code!=null||s.space!==S.space||!s.started||s.closing)return
    s.tail=true
    command(s,'input',{text}).catch(e=>{if(s.code==null&&!s.closing)fault(e)})
  }
  function focus(){if(selected)selected.input.focus({preventScroll:true})}
  function visit(s){
    selected=s
    showPanel('bottom','terminal',true)
    if(s){s.resize();s.queue();focus()}
  }
  function paint(s){
    if(!s.root.isConnected||selected!==s)return
    const {out,strip,buf:b,nodes}=s,h=s.lineHeight
    strip.style.height=(b.length*h)+'px'
    const offset=Math.max(0,b.base-s.base)
    s.base=b.base
    if(s.tail)out.scrollTop=out.scrollHeight
    else if(offset)out.scrollTop=Math.max(0,out.scrollTop-offset*h)
    const start=Math.max(0,Math.floor(out.scrollTop/h)-4)
    const end=Math.min(b.length,start+Math.ceil(out.clientHeight/h)+10)
    for(const [i,node] of nodes)if(i<start||i>=end){node.remove();nodes.delete(i)}
    // Recycle unchanged lines. Even with thousands of lines in history the DOM
    // contains just the viewport, in text order so drag-selection copies cleanly.
    let previous=null
    for(let i=start;i<end;i++){
      let node=nodes.get(i)
      if(!node){
        node=box('ptyLine')
        strip.insertBefore(node,previous?previous.nextSibling:strip.firstChild)
        node.style.top=(i*h)+'px'
        nodes.set(i,node)
      }
      previous=node
      const line=b.at(i),x=s.code==null&&b.visible&&i===b.cursor?Math.min(b.x,b.cols-1):-1
      if(node.rev===line.rev&&x===node.x)continue
      node.rev=line.rev;node.x=x
      drawLine(node,line,x)
    }
  }
  function key(s,e){
    if(e.isComposing||e.key==='Process'||e.key==='Dead')return
    if(e.metaKey){
      if(e.key.toLowerCase()==='k'){e.preventDefault();s.buf.clearHistory();send(s,'\x0c');s.queue()}
      return
    }
    if(e.shiftKey&&e.key.startsWith('Page')&&!s.buf.alternate){
      e.preventDefault();s.out.scrollBy(0,s.out.clientHeight*(e.key==='PageUp'?-1:1));return
    }
    if(e.ctrlKey&&e.shiftKey&&['c','v'].includes(e.key.toLowerCase()))return
    if(e.ctrlKey&&e.key==='\x60'){e.preventDefault();dispatch('terminal');return}
    let data=''
    const plain={Enter:'\r',Backspace:'\x7f',Tab:'\t',Escape:'\x1b'}
    if(e.ctrlKey&&e.key.length===1){
      const cp=e.key.toUpperCase().charCodeAt(0)
      if(cp>=64&&cp<=95)data=String.fromCharCode(cp-64)
      else if(e.key===' ')data='\0'
      else if(e.key==='?')data='\x7f'
    }else if(e.key==='Tab'&&e.shiftKey)data='\x1b[Z'
    else if(Object.hasOwn(plain,e.key))data=plain[e.key]
    else if(e.key.length===1){
      // Printable input is delivered once through the native text input,
      // including accents, non-US layouts, dead keys and IME composition.
      if(e.altKey&&e.key.charCodeAt(0)<128)data='\x1b'+e.key
      else return
    }else if(/^(Arrow\w+|F\d+|Home|End|PageUp|PageDown|Delete|Insert)$/.test(e.key)){
      const seq=cr('terminal.sequence',e.key,s.buf.application)
      if(seq){
        data='\x1b'+seq
        const mod=1+Number(e.shiftKey)+Number(e.altKey)*2+Number(e.ctrlKey)*4
        if(mod>1&&/^[O[][\w]$/.test(seq))data='\x1b[1;'+mod+seq.slice(-1)
      }
    }
    if(!data)return
    e.preventDefault();e.stopPropagation();send(s,data)
  }
  async function paste(s,text){
    if(s!==selected||s.code!=null||!text)return
    if(new TextEncoder().encode(text).length>65000)throw Error('Paste up to 65 KB at a time.')
    if(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text))throw Error('This paste contains terminal control characters. Paste plain text instead.')
    if((cr('terminal.paste',text)==='review'||text.includes('\t'))&&
       !await confirmDialog('Paste into '+s.label+'?', 'This text contains line breaks or tabs and could run commands.\n\n'+text.slice(0,450)+(text.length>450?'…':''),'Paste'))return
    if(s!==selected||s.space!==S.space||s.code!=null)return
    const value=text.replace(/\r\n?|\n/g,'\r')
    send(s,s.buf.bracketed?'\x1b[200~'+value+'\x1b[201~':value)
    focus()
  }
  function navigation(s){
    const tools=s.tools
    const tabs=box('ptyTabs')
    for(const item of shells.values()){
      const b=button(item.label+(item.code==null?'':' · '+item.code),()=>visit(item),'ccAction')
      b.setAttribute('aria-pressed',String(s===item));tabs.append(b)
    }
    tools.replaceChildren(button('Cradle',()=>visit(null),'ccAction','cradle'),tabs,grow(),
      ib('New shell','plus',()=>open().catch(fault)),ib('Copy terminal output','copy',()=>copyText(s.buf.text().trimEnd())),
      ib('Clear scrollback','trash',()=>{s.buf.clearHistory();s.queue();focus()}),
      ib('Close shell','x',()=>close(s).catch(fault)))
  }
  function mount(){
    const out=box('ptyView'),strip=box('ptyStrip'),ruler=span('ptyMeasure','MMMMMMMMMM')
    out.setAttribute('role','log');out.setAttribute('aria-label','Terminal output');out.setAttribute('aria-live','off')
    out.append(strip)
    const input=el('textarea','ptyInput')
    input.setAttribute('aria-label','Shell input');input.setAttribute('autocapitalize','off')
    input.spellcheck=false;input.autocomplete='off';input.wrap='off'
    const tools=box('ccTools'),status=span('ptyStatus','Opening…'),dimensions=span('ptyDims')
    const bar=box('ptyFooter',status,grow(),dimensions)
    const root=box('ccConsole ptyRoot',tools,out,bar,ruler,input)
    const s={root,tools,bar,out,strip,ruler,input,status,dimensions,id:crypto.randomUUID(),label:'zsh '+(++next),
      space:S.space,buf:new TerminalBuffer(),nodes:new Map(),decoder:new TextDecoder(),tail:true,base:0,lineHeight:18}
    s.queue=()=>{
      if(s.repaint||s!==selected||!s.root.isConnected)return
      // An occluded desktop view can receive PTY bytes with animation frames
      // suspended. Keep one pending paint and cap the wait for a hidden view.
      function flush(){
        if(s.repaint!==flush)return
        s.repaint=null
        cancelAnimationFrame(s.frame)
        clearTimeout(s.fallback)
        paint(s)
      }
      s.repaint=flush
      s.frame=requestAnimationFrame(flush)
      s.fallback=setTimeout(flush,200)
    }
    s.resize=()=>{
      if(!root.isConnected||!out.clientWidth||!out.clientHeight)return
      const unit=ruler.getBoundingClientRect()
      if(!unit.width)return
      s.lineHeight=unit.height
      const {cols,rows}=cr('terminal.viewport',Math.floor((out.clientWidth-18)*10/unit.width),Math.floor(out.clientHeight/unit.height))
      dimensions.textContent=cols+' × '+rows
      if(s.buf.rows!==rows||s.buf.cols!==cols){
        s.buf.resize(cols,rows)
        if(s.started&&s.code==null)command(s,'resize',{cols,rows}).catch(e=>{if(!s.closing&&s.code==null)fault(e)})
      }
      s.queue()
    }
    s.observer=new ResizeObserver(s.resize);s.observer.observe(out)
    out.onscroll=()=>{s.tail=out.scrollHeight-out.clientHeight-out.scrollTop<2;s.queue()}
    out.onmouseup=()=>{if(window.getSelection().isCollapsed)focus()}
    out.onwheel=e=>{
      if(s.buf.alternate&&e.deltaY){
        e.preventDefault()
        send(s,('\x1b'+cr('terminal.sequence',e.deltaY<0?'ArrowUp':'ArrowDown',s.buf.application)).repeat(Math.min(5,Math.ceil(Math.abs(e.deltaY)/40))))
      }
    }
    input.onkeydown=e=>key(s,e)
    input.oninput=e=>{if(!e.isComposing){send(s,input.value);input.value=''}}
    input.oncompositionend=()=>queueMicrotask(()=>{send(s,input.value);input.value=''})
    input.onpaste=e=>{e.preventDefault();paste(s,e.clipboardData?.getData('text/plain')||'').catch(fault)}
    return s
  }
  function discard(s){
    shells.delete(s.id);s.observer.disconnect()
    s.repaint=null
    cancelAnimationFrame(s.frame)
    clearTimeout(s.fallback)
    if(selected===s)selected=[...shells.values()].pop()||null
    s.closing=true
  }
  async function open(){
    const message=cr('terminal.permit',available(),shells.size)
    if(message)throw Error(message)
    const s=mount()
    shells.set(s.id,s)
    visit(s)
    const {cols,rows}=s.buf
    try{
      await host.request('shellStart',{root:s.space.root,id:s.id,cols,rows})
      if(s.closing||S.space!==s.space){
        await command(s,'close').catch(()=>{});return
      }
      s.started=true
      if(s.code==null){
        s.status.textContent='Local shell · '+s.space.name
        if(s.buf.cols!==cols||s.buf.rows!==rows)await command(s,'resize',{cols:s.buf.cols,rows:s.buf.rows})
      }
      if(selected===s)focus()
    }catch(e){
      const active=selected===s
      discard(s)
      if(active)visit(selected)
      throw e
    }
  }
  async function close(s){
    if(!shells.has(s.id))return
    if(s.code==null&&s.started){
      if(!await confirmDialog('Close '+s.label+'?','This will stop the local shell and its foreground command.','Close shell'))return
      if(s.code==null)await command(s,'close')
    }
    discard(s);visit(selected)
  }
  async function unmount(){
    const old=[...shells.values()]
    old.forEach(discard);next=0
    await Promise.all(old.filter(s=>s.started&&s.code==null).map(s=>command(s,'close').catch(()=>{})))
  }
  window.addEventListener('impulse-shell',({detail:d})=>{
    const s=shells.get(d?.id)
    if(!s||s.space!==S.space||s.closing)return
    if(d.event==='data'){
      const bytes=Uint8Array.from(atob(d.bytes),ch=>ch.charCodeAt(0))
      s.buf.write(s.decoder.decode(bytes,{stream:true}))
    }else if(d.event==='end'){
      s.buf.write(s.decoder.decode())
      s.code=d.code;s.status.textContent='Process exited with code '+d.code
      if(selected)navigation(selected)
    }
    s.queue()
  })
  function panel(){
    if(!selected)return null
    navigation(selected)
    requestAnimationFrame(()=>{if(selected){selected.resize();selected.queue()}})
    return selected.root
  }
  function decorate(tools){
    tools.querySelectorAll('.ptyLaunch').forEach(x=>x.remove())
    if(!available())return
    if(shells.size)tools.prepend(button('Shells ('+shells.size+')',()=>visit([...shells.values()].pop()),'ccAction ptyLaunch'))
    tools.prepend(button('New shell',()=>open().catch(fault),'ccAction ptyLaunch','terminal'))
  }
  return {open,panel,decorate,unmount}
})()
