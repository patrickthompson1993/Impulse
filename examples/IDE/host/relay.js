// A tabletop Newton's cradle. Wasm owns the contact law and integrator.
// The host arranges five identical instances, projects the scene and
// samples pointer and keyboard gestures. No images or external resources.
function createSculpture(container) {
  const physics=new WebAssembly.Instance(new WebAssembly.Module(from64(EMBED.relay)),{math:Math}).exports
  const screen=document.createElement('canvas')
  screen.className='relay-sculpture'
  screen.tabIndex=0
  screen.title='Drag an end Relay and release. Space launches, arrows choose a side, Escape stops.'
  screen.setAttribute('role','button')
  screen.setAttribute('aria-label','Newton’s cradle. '+screen.title)
  container.append(screen)
  const motion=matchMedia('(prefers-reduced-motion: reduce)')
  const n=5,dt=1/360,radius=14,pivotY=16,restY=pivotY+5.9*radius
  const pivotX=i=>150+2*radius*(i-2)
  const angles=new Float64Array(n),rates=new Float64Array(n),glow=new Float64Array(n)
  const pi=Math.PI
  let running=false,visible=true,dead=false,drag=null,tick=0,last=0,remaining=0
  let backdrop,foreframe,scale,accent

  // Velocity Verlet integration with alternating neighbour sweeps. The
  // reverse sweep treats launches from either end the same way. Resolve
  // residual overlap without applying a second impulse to a departing pair.
  function advance(){
    for(let i=0;i<n;i++){
      rates[i]=physics.kick(angles[i],rates[i],dt)
      angles[i]=physics.drift(angles[i],rates[i],dt)
      glow[i]=physics.flash(glow[i],0,dt)
    }
    for(let pass=0;pass<8;pass++){
      let changed=false
      for(let k=0;k<n-1;k++){
        const i=pass%2?n-2-k:k,j=i+1
        const a=angles[i],b=angles[j]
        const d=physics.spacing(a,b)
        if(d>=2)continue
        const left=physics.arm(a,b,a,d),right=physics.arm(a,b,b,d)
        const shift=physics.separate(d,left,right)
        const hit=physics.impulse(rates[i],rates[j],left,right)
        angles[i]=physics.adjust(a,-left,shift)
        angles[j]=physics.adjust(b,right,shift)
        rates[i]=physics.adjust(rates[i],-left,hit)
        rates[j]=physics.adjust(rates[j],right,hit)
        if(hit>0.02){
          glow[i]=physics.flash(glow[i],hit,0)
          glow[j]=physics.flash(glow[j],hit,0)
        }
        if(shift>0.00001||hit>0.0001)changed=true
      }
      if(!changed)break
    }
    let energy=0
    for(let i=0;i<n;i++){
      rates[i]=physics.kick(angles[i],rates[i],dt)
      energy+=physics.energy(angles[i],rates[i])
    }
    return energy
  }

  // A static, curved studio reflection sampled along a ray reflected by
  // each point on the sphere. Pre-bake the steel once, then layer live
  // contact light over it. Caustics move with the pendulum, not the page.
  function polish(){
    const sprite=document.createElement('canvas')
    const size=sprite.width=sprite.height=128
    const g=sprite.getContext('2d'),image=g.createImageData(size,size)
    const band=(d,w)=>Math.exp(-d*d/(w*w))
    for(let y=0;y<size;y++)for(let x=0;x<size;x++){
      const u=(x+.5)*2/size-1,v=(y+.5)*2/size-1
      const square=1-u*u-v*v
      if(square<=0)continue
      const z=Math.sqrt(square),rx=2*z*u,ry=2*z*v,rz=2*square-1
      const h=ry-.13*rx+.085*rz
      const roof=band(h+.89,.32)*(.42-.3*rx)+band(h+.52,.2)*.32
      const strip=band(h+.65,.046)*Math.max(0,-rx+.1)
      const windowLight=band(rx+.46,.47)*band(h+.44,.33)*Math.min(1,Math.max(0,rz*6))
      const softbox=band(rx+.57,.09)*band(ry+.44,.27)*Math.max(0,rz)
      const horizon=band(h+.04,.029)*.21
      const floor=band(h-.56,.48)*(.21-.17*rx)+band(h-.94,.05)*.07
      const rim=(1-z)**4
      const edge=band(z-.32,.05)*.19
      const sidePanel=band(rx+.77,.19)*band(ry+.02,.61)*Math.max(0,rz)
      const shade=.024+roof+strip+floor+horizon+.86*rim+edge+windowLight*.8+softbox*.95+sidePanel*.45
      const light=band(h-.73,.09)*Math.max(0,-rz)*1.2+band(u-.61+v*.3,.056)*band(v+.22,.47)*.7+band(u-.66,.29)*.22
      const offset=(y*size+x)*4
      image.data[offset]=shade*219+light*70
      image.data[offset+1]=shade*241+light*220+5
      image.data[offset+2]=shade*264+light*198+9
      image.data[offset+3]=Math.min(1,square*size*.29)*255
    }
    g.putImageData(image,0,0)
    return sprite
  }
  const steel=polish()

  // A shallow perspective with two rails, separated suspension points
  // and a narrow contact shadow. Logical coordinates are 300 × 150.
  function project(x,y,z=0){
    const depth=1+z*.00145-(x-150)*.00014
    return {x:150+(x-150)*depth+z*.25,y:78+(y-78)*depth+z*.24-(x-150)*.019,k:depth}
  }
  const center=(i,a)=>project(pivotX(i)+radius*physics.offset(a),restY-radius*physics.rise(a))
  const gradient=(paint,colors)=>{
    for(let i=0;i<colors.length;i++)paint.addColorStop(i/(colors.length-1),colors[i])
    return paint
  }
  function oval(g,x,y,w,h,color) {
    g.fillStyle=color
    g.beginPath()
    g.ellipse(x,y,w,h,0,0,2*pi)
    g.fill()
  }
  function halo(g,x,y,w,h,color,opacity){
    if(opacity<=0)return
    g.save()
    g.globalAlpha*=opacity
    g.translate(x,y)
    g.scale(w,h)
    const paint=g.createRadialGradient(0,0,0,0,0,1)
    paint.addColorStop(0,color)
    paint.addColorStop(1,'transparent')
    oval(g,0,0,1,1,paint)
    g.restore()
  }
  function segment(g,a,b,width,color){
    g.beginPath()
    g.lineCap='round'
    g.moveTo(a.x,a.y)
    g.lineTo(b.x,b.y)
    g.lineWidth=width
    g.strokeStyle=color
    g.stroke()
  }
  const titanium=['#1d242d','#8896a0','#3b4955','#202833','#11171e','#35414b']
  const chrome=['#273441','#e0eff9','#879aa7','#28323e','#141a21','#607785']
  function metal(g,a,b,w,colors=titanium){
    const length=Math.hypot(b.x-a.x,b.y-a.y)
    const dx=(a.y-b.y)/length*w/2,dy=(b.x-a.x)/length*w/2
    const fill=gradient(g.createLinearGradient(a.x-dx,a.y-dy,a.x+dx,a.y+dy),colors)
    segment(g,a,b,w+.9,'#080d11')
    segment(g,a,b,w,fill)
  }
  function bevel(g,x,y,w,h,r,colors){
    g.fillStyle=gradient(g.createLinearGradient(x,y,x,y+h),colors)
    g.beginPath()
    g.roundRect(x,y,w,h,r)
    g.fill()
  }
  function frame(g,front){
    const z=front?18:-18
    const a=project(26,pivotY,z),b=project(274,pivotY,z)
    for(const side of [-1,1]){
      const foot=project(150+side*133,127,z)
      const shoulder=project(150+side*131,27,z)
      const joint=project(150+side*129,20,z)
      metal(g,shoulder,foot,4.5)
      metal(g,joint,shoulder,4.5)
      metal(g,side===-1?a:b,joint,4.5)
      bevel(g,foot.x-5.2,foot.y-4,10.4,5,1,chrome)
      bevel(g,foot.x-6,foot.y,12,2,1,titanium)
      if(front)segment(g,{x:foot.x,y:foot.y-13},{x:foot.x,y:foot.y-7},1,accent)
    }
    metal(g,a,b,4.5)
    for(let i=0;i<n;i++){
      const p=project(pivotX(i),pivotY,z)
      bevel(g,p.x-3,p.y-2.9,6,6.5,.85,chrome)
      oval(g,p.x,p.y+2.9,1.6,1.4,'#090d13')
      oval(g,p.x,p.y+2.5,.75,.6,'#d3dfed')
    }
  }
  function environment(g,bg){
    g.fillStyle=bg
    g.fillRect(0,0,300,150)
    halo(g,148,51,182,122,'#3a5059',.34)
    halo(g,152,124,139,73,accent,.23)
    halo(g,150,138,159,14,'#000',.92)
    for(const x of [19,269])bevel(g,x,137,12,4,1,titanium)
    bevel(g,5,123,290,15,4,['#3b4a55','#202832','#10141a','#06090c','#2b3541'])
    bevel(g,7,118,286,14,4,['#141b20','#41505d','#192027','#485864','#202534'])
    segment(g,{x:17,y:132.5},{x:284,y:132.5},.65,'#7f96a2')
    segment(g,{x:97,y:134.5},{x:203,y:134.5},1.15,'#060c11')
    segment(g,{x:119,y:134.5},{x:181,y:134.5},.7,accent)
    frame(g,false)
    for(const x of [26,274])metal(g,project(x,pivotY,-18),project(x,pivotY,18),3.4)
  }

  const context=screen.getContext('2d')
  function resize(){
    if(dead)return
    const rect=screen.getBoundingClientRect()
    if(!rect.width||!rect.height)return
    const density=Math.min(3,Math.max(1.5,devicePixelRatio||1))
    const width=Math.round(rect.width*density),height=Math.round(rect.height*density)
    const style=getComputedStyle(screen)
    const bg=style.getPropertyValue('--bg').trim()||'#101216'
    accent=style.getPropertyValue('--accent').trim()||'#61e5be'
    screen.width=width
    screen.height=height
    scale=Math.min(width/300,height/150)
    const configure=g=>g.setTransform(scale,0,0,scale,(width-scale*300)/2,(height-scale*150)/2)
    const layer=paint=>{
      const canvas=document.createElement('canvas')
      canvas.width=width
      canvas.height=height
      const g=canvas.getContext('2d')
      configure(g)
      paint(g)
      return canvas
    }
    backdrop=layer(g=>environment(g,bg))
    foreframe=layer(g=>frame(g,true))
    configure(context)
    draw()
  }


  function draw(){
    if(!backdrop)return
    const g=context
    const x0=(300-screen.width/scale)/2,y0=(150-screen.height/scale)/2
    const composite=layer=>g.drawImage(layer,x0,y0,screen.width/scale,screen.height/scale)
    composite(backdrop)
    // The ground shadow grows wider and softer as a Relay rises.
    for(let i=0;i<n;i++){
      const p=center(i,angles[i]),height=physics.rise(angles[i])
      halo(g,p.x,124,23+height*6,5+height,'#030608',.95-height*.48)
      g.save()
      g.globalAlpha=.24-height*.11
      g.drawImage(steel,p.x-14,118.6,28,10)
      g.restore()
      halo(g,p.x,123,16,3,accent,.16+glow[i]*.5)
    }
    if(drag){
      const {i}=drag
      g.beginPath()
      for(let t=0;t<=40;t++){
        const point=center(i,(i===0?-1:1)*.019*t)
        if(!t)g.moveTo(point.x,point.y)
        else g.lineTo(point.x,point.y)
      }
      g.strokeStyle=accent
      g.globalAlpha=.6
      g.lineWidth=.9
      g.setLineDash([1,3])
      g.stroke()
      g.setLineDash([])
      g.globalAlpha=1
    }
    for(let i=n-1;i>=0;i--){
      const p=center(i,angles[i]),r=radius*p.k
      const light=glow[i]
      for(const side of [-1,1]){
        const pin=project(pivotX(i),pivotY+2.5,side*18)
        const hook={x:p.x-r*physics.offset(angles[i])/5.9,y:p.y-r+r*physics.rise(angles[i])/5.9}
        segment(g,pin,hook,1.34,'#081116')
        segment(g,pin,hook,.66,side>0?'#a2b6bf':'#516572')
        if(light>.01){
          g.globalAlpha=light
          segment(g,pin,hook,.8,accent)
          g.globalAlpha=1
        }
      }
      halo(g,p.x,p.y,2.25*r,2.25*r,accent,.14+.69*light)
      g.save()
      g.translate(p.x,p.y)
      g.rotate(-angles[i])
      bevel(g,-2,-r-2.6,4,4,1,chrome)
      g.restore()
      g.drawImage(steel,p.x-r,p.y-r,2*r,2*r)
      g.save()
      g.translate(p.x,p.y)
      g.globalCompositeOperation='lighter'
      g.globalAlpha=.18+.62*light
      g.strokeStyle=accent
      g.beginPath()
      g.arc(0,0,r-.74,.13*pi,.91*pi)
      g.lineWidth=.83
      g.stroke()
      halo(g,0,r*.67,r*.84,r*.26,accent,.51)
      if(light>.015)halo(g,-r*.12,r*.1,r*1.23,r*1.23,accent,light*.53)
      g.restore()
    }
    composite(foreframe)
    for(let i=0;i<n;i++){
      const pin=project(pivotX(i),pivotY,18)
      oval(g,pin.x,pin.y,.84,.84,glow[i]>.1?accent:'#8c9d9f')
      if(glow[i]>.01)halo(g,pin.x,pin.y,7,7,accent,glow[i])
    }
  }
  function cancel(){
    cancelAnimationFrame(tick)
    tick=0
    last=0
    remaining=0
  }
  function schedule(){
    if(!tick&&!dead&&running&&visible&&!document.hidden&&!motion.matches)tick=requestAnimationFrame(render)
  }
  function render(now){
    tick=0
    if(!running||dead)return
    if(last)remaining+=Math.min(.05,(now-last)*.001)
    last=now
    while(remaining>=dt){
      remaining-=dt
      if(advance()<.007){
        reset()
        break
      }
    }
    draw()
    schedule()
  }
  function reset(){
    running=false
    cancel()
    angles.fill(0)
    rates.fill(0)
    glow.fill(0)
  }
  function release(i,angle){
    reset()
    // With reduced motion show the receiving Relay at its apex in a
    // single redraw. No ambient animation or loop runs behind the IDE.
    const receiver=motion.matches?n-1-i:i
    angles[receiver]=motion.matches?-angle:angle
    glow[receiver]=Math.abs(angle)
    running=!motion.matches&&Math.abs(angle)>.005
    draw()
    schedule()
  }
  function strike(value=4){
    if(dead||drag)return
    const angle=physics.preload(Number.isFinite(value)?value:0)
    release(angle>0?n-1:0,angle)
  }
  function point(e){
    const rect=screen.getBoundingClientRect()
    const ratio=Math.min(rect.width/300,rect.height/150)
    return {x:150+(e.clientX-rect.left-rect.width/2)/ratio,y:75+(e.clientY-rect.top-rect.height/2)/ratio}
  }
  screen.onpointerdown=e=>{
    if(drag||e.button!==0)return
    e.preventDefault()
    const p=point(e),i=p.x<150?0:n-1
    const current=angles[i]
    screen.setPointerCapture(e.pointerId)
    drag={id:e.pointerId,i,p,moved:false}
    reset()
    angles[i]=current
    glow[i]=.86
    draw()
  }
  screen.onpointermove=e=>{
    if(!drag||drag.id!==e.pointerId)return
    const p=point(e),{i}=drag
    if(!drag.moved&&Math.hypot(p.x-drag.p.x,p.y-drag.p.y)<2)return
    drag.moved=true
    const pin=project(pivotX(i),pivotY)
    const angle=physics.pull(Math.atan2(p.x-pin.x,Math.max(1,p.y-pin.y)))
    angles[i]=i===0?Math.min(0,angle):Math.max(0,angle)
    draw()
  }
  function finish(e){
    if(!drag||drag.id!==e.pointerId)return
    const {i,moved}=drag
    drag=null
    release(i,moved?angles[i]:physics.preload(i===0?4:-4))
  }
  screen.onpointerup=finish
  screen.onlostpointercapture=finish
  screen.onpointercancel=()=>{drag=null;reset();draw()}
  screen.onkeydown=e=>{
    if(!['ArrowLeft','ArrowRight','Enter',' ','Escape'].includes(e.key))return
    e.stopPropagation()
    e.preventDefault()
    if(e.repeat)return
    drag=null
    strike(e.key==='Escape'?0:e.key==='ArrowRight'?-4:4)
  }
  const preference=()=>{
    if(motion.matches&&running){reset();draw()}
  }
  const visibility=()=>{
    if(document.hidden||!visible)cancel()
    else schedule()
  }
  const observer=new IntersectionObserver(([entry])=>{
    visible=entry.isIntersecting
    visibility()
  })
  const size=new ResizeObserver(resize)
  observer.observe(screen)
  size.observe(screen)
  window.addEventListener('impulse-theme',resize)
  document.addEventListener('visibilitychange',visibility)
  motion.addEventListener('change',preference)
  angles[0]=physics.preload(6)
  glow[0]=.55
  resize()
  return {
    strike,
    destroy(){
      dead=true
      reset()
      size.disconnect()
      window.removeEventListener('impulse-theme',resize)
      observer.disconnect()
      document.removeEventListener('visibilitychange',visibility)
      motion.removeEventListener('change',preference)
      screen.remove()
      backdrop=foreframe=null
    }
  }
}
