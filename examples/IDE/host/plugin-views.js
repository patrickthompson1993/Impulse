// A declarative view is an inert result. The host owns every DOM node,
// source link and interaction. Only widget IDs and their values go back.
const pluginViews=(()=>{
  const sample='const impulse = (speed: number) -> number -> speed * 0.998\n    const gain = 0.96\n    // Trace each Relay when it passes the measured impulse to its neighbor in the chain\nconst next = (x: number) -> number -> impulse(x) * gain\n\nexport { impulse, next }'
  const svg=(tag,attrs)=>{
    const n=document.createElementNS('http://www.w3.org/2000/svg',tag)
    for(const [name,value] of Object.entries(attrs))n.setAttribute(name,String(value))
    return n
  }
  function badge(w){
    const b=span('pvBadge pv-'+w.tone,w.label+(w.value?'  '+w.value:''))
    b.title=b.textContent
    return b
  }
  function plot(w,hit,disabled){
    const spark=w.kind==='sparkline',n=w.data.length
    const low=Math.min(0,...w.data),high=Math.max(0,...w.data),scale=high-low||1
    const y=v=>4+92*((high-v)/scale)
    const x=i=>100*(i+.5)/n
    const readout=span('pvReadout',w.value)
    const graph=box('pvPlot'+(spark?' pvSpark':''))
    graph.setAttribute('role','group')
    graph.setAttribute('aria-label',w.label)
    const path=svg('svg',{viewBox:'0 0 100 100',preserveAspectRatio:'none','aria-hidden':true})
    path.append(svg('line',{x1:0,x2:100,y1:y(0),y2:y(0),class:'pvZero'}))
    if(spark){
      const points=w.data.map((v,i)=>x(i)+','+y(v)).join(' ')
      path.append(svg('polyline',{points,fill:'none',stroke:'currentColor','stroke-width':1.8,'vector-effect':'non-scaling-stroke'}))
    }
    graph.append(path)
    const cols=w.data.map((v,i)=>{
      const label=(w.line?'Line '+(w.line+i):'Point '+(i+1))+' · '+v
      const b=button('',()=>hit(w,i),'pvPoint')
      b.disabled=disabled;b.tabIndex=i?-1:0;b.title=label
      b.setAttribute('aria-label',label)
      b.dataset.point=String(i)
      const mark=span('pvMark')
      mark.style.top=(spark?y(v):Math.min(y(v),y(0)))+'%'
      if(!spark)mark.style.height=Math.abs(y(0)-y(v))+'%'
      b.append(mark)
      b.onfocus=b.onpointerenter=()=>{readout.textContent=label}
      b.onblur=b.onpointerleave=()=>{if(!graph.contains(document.activeElement))readout.textContent=w.value}
      b.onkeydown=e=>{
        const next={ArrowLeft:i-1,ArrowRight:i+1,Home:0,End:n-1}[e.key]
        if(typeof next!=='number')return
        e.preventDefault();e.stopPropagation()
        const dest=cols[Math.min(n-1,Math.max(next,0))]
        b.tabIndex=-1;dest.tabIndex=0;dest.focus()
      }
      b.onclick=ev=>{ev.stopPropagation();return Promise.resolve(hit(w,i)).catch(fault)}
      return b
    })
    graph.append(...cols)
    return box('pvPlotBox',row(span('pvLabel',w.label),grow(),readout),graph)
  }
  function diagram(widgets,hit,disabled,move){
    const canvas=box('pvMap')
    const nodes=new Map(widgets.filter(w=>w.kind==='node').map(w=>[w.id,w]))
    const edges=widgets.filter(w=>w.kind==='edge')
    const layer=svg('svg',{viewBox:'0 0 100 100',preserveAspectRatio:'none','aria-hidden':true})
    const incoming=new Map(),outgoing=new Map()
    canvas.setAttribute('role','group');canvas.setAttribute('aria-label','Plugin diagram')
    canvas.append(layer)
    const wires=edges.map(w=>{
      const a=nodes.get(w.label),b=nodes.get(w.value)
      const wire=svg('path',{class:'pvWire pv-'+w.tone,'vector-effect':'non-scaling-stroke'})
      const pulse=svg('path',{class:'pvSignal pv-'+w.tone,pathLength:100,'vector-effect':'non-scaling-stroke'})
      layer.append(wire,pulse)
      incoming.set(b,[...incoming.get(b)||[],a.label])
      outgoing.set(a,[...outgoing.get(a)||[],b.label])
      return {a,b,wire,pulse}
    })
    const positions=new Map(Array.from(nodes.values(),w=>[w,w.data]))
    function connect(){
      for(const {a,b,wire,pulse} of wires){
        const [x,y]=positions.get(a),[u,v]=positions.get(b)
        const c=(x+u)/2
        const path='M'+x+' '+y+' C'+c+' '+y+' '+c+' '+v+' '+u+' '+v
        wire.setAttribute('d',path);pulse.setAttribute('d',path)
      }
    }
    connect()
    for(const w of nodes.values()){
      const b=button('',()=>hit(w),'pvNode pv-'+w.tone)
      const summary=[w.label,w.value,w.line?'Line '+w.line:'',incoming.has(w)?'From '+incoming.get(w).join(', '):'',
        outgoing.has(w)?'To '+outgoing.get(w).join(', '):''].filter(Boolean).join(' · ')
      b.dataset.widget=w.id;b.disabled=disabled;b.title=summary
      b.setAttribute('aria-label',summary)
      b.append(span('',w.label))
      if(w.value)b.append(small(w.value))
      const position=([x,y])=>{b.style.left=x+'%';b.style.top=y+'%'}
      position(w.data)
      if(move){
        b.classList.add('pvDraggable')
        let drag=null,skip=false
        const click=b.onclick
        b.onclick=e=>{if(!skip||!e.detail)click(e);skip=false}
        b.onpointerdown=e=>{
          if(e.button||!e.isPrimary)return
          skip=false;drag=[e.clientX,e.clientY];b.setPointerCapture(e.pointerId)
        }
        b.onpointermove=e=>{
          if(!drag||!b.hasPointerCapture(e.pointerId))return
          if(!skip&&Math.hypot(e.clientX-drag[0],e.clientY-drag[1])<4)return
          skip=true
          const r=canvas.getBoundingClientRect()
          const pct=v=>Math.min(100,Math.max(0,Math.round(v*100)))
          const p=[pct((e.clientX-r.x)/r.width),pct((e.clientY-r.y)/r.height)]
          positions.set(w,p);position(p);connect()
        }
        b.onpointerup=()=>{if(drag&&skip)move(w.id,positions.get(w));drag=null}
        b.onlostpointercapture=()=>{if(drag){drag=null;positions.set(w,w.data);position(w.data);connect()}}
      }
      canvas.append(b)
    }
    return box('pvDiagram',canvas)
  }
  function draw(target,view,{jump,event,disabled=false,move,focus=true}){
    const scrolled=target.scrollTop,prior=target.contains(document.activeElement)?document.activeElement:null
    const id=prior?.closest('[data-widget]')?.dataset.widget,index=prior?.dataset.point
    const grid=box('pvGrid')
    let widest=1,count=0,hasMap=false
    for(const w of view.widgets){
      if(w.kind==='edge'||(w.kind==='node'&&hasMap))continue
      if(w.kind==='node')hasMap=true
      if(['node','text','chart','sparkline','section'].includes(w.kind))count=0
      else widest=Math.max(widest,++count)
    }
    grid.style.setProperty('--pv-max',Math.min(widest,5))
    function hit(w,index){
      if(disabled||!grid.isConnected||target.inert)return
      if(w.line)return jump(w.line+(index||0))
      return event(w.id,index!==undefined?String(index):w.value)
    }
    const root=box('pvRoot',box('pvHeading',span('',view.title)),grid)
    let mapped=false
    for(const w of view.widgets){
      if(w.kind==='edge')continue
      if(w.kind==='node'){
        if(!mapped)grid.append(diagram(view.widgets,hit,disabled,move))
        mapped=true;continue
      }
      const cls='pvCard pv-'+w.kind+' pv-'+w.tone
      let cell=box(cls)
      const text=span('pvLabel',w.label),number=span('pvNumber',w.value)
      if(w.kind==='chart'||w.kind==='sparkline')cell.append(plot(w,hit,disabled))
      else if(w.kind==='toggle'){
        const on=w.value==='on'
        cell=button('',()=>event(w.id,on?'off':'on'),cls)
        cell.disabled=disabled;cell.setAttribute('role','switch')
        cell.setAttribute('aria-checked',String(on))
        cell.append(text,grow(),span('pvKnob'))
      }else if(w.kind==='slider'){
        const r=el('input')
        r.type='range';r.min=String(w.data[0]);r.max=String(w.data[1]);r.step='any'
        r.value=String(w.data[2]);r.disabled=disabled
        r.setAttribute('aria-label',w.label)
        const fmt=()=>String(Math.min(w.data[1],Math.max(w.data[0],+Number(r.value).toPrecision(6))))
        const out=span('pvReadout',w.value||fmt())
        r.oninput=()=>{out.textContent=fmt()}
        r.onchange=()=>Promise.resolve(event(w.id,fmt())).catch(fault)
        cell.append(row(text,grow(),out),r)
      }else{
        const active=w.line||w.kind==='button'
        if(active){
          cell=button('',()=>hit(w),cls)
          cell.disabled=disabled
          if(w.line)cell.title='Go to line '+w.line
        }
        if(w.kind==='donut'){
          const ring=span('pvRing')
          ring.style.setProperty('--pv-ratio',w.data[0]*100+'%')
          ring.title=Math.round(w.data[0]*100)+'%'
          ring.setAttribute('role','img');ring.setAttribute('aria-label',ring.title)
          cell.append(ring,box('',text,number))
        }else if(w.kind==='inline')cell.append(small('L'+w.line),badge(w))
        else if(w.kind==='bar'){
          const p=el('progress');p.max=1;p.value=w.data[0];p.setAttribute('aria-label',w.label)
          cell.append(row(text,grow(),number),p)
        }else cell.append(text,w.value&&number)
      }
      cell.dataset.widget=w.id;grid.append(cell)
    }
    if(!view.widgets.length)grid.append(small('No widgets to display.'))
    target.replaceChildren(root);target.scrollTop=scrolled
    if(id&&focus){
      const cell=[...grid.querySelectorAll('[data-widget]')].find(n=>n.dataset.widget===id)
      const next=index!==undefined?cell?.querySelector('[data-point="'+index+'"]'):cell?.querySelector('input')||cell
      if(next?.dataset.point!==undefined){
        cell.querySelectorAll('[data-point]').forEach(b=>{b.tabIndex=b===next?0:-1})
      }
      next?.focus({preventScroll:true})
    }
  }
  function select(input,doc,line){
    input.focus();input.setSelectionRange(doc.starts[line-1],doc.end(line-1))
    input.scrollTop=Math.max(0,(line-2)*parseFloat(getComputedStyle(input).lineHeight))
  }
  return {sample,draw,select,badge}
})()
