// Dynamics.cradle supplies forces, impulses, spring motion and light response.
// The renderer caches one ray-shaded glass sphere per pigment and projects
// the pendulums in world space. Each position is constrained to a circular arc.
function kineticRenderer(host,kind,physics,compact){
  const media=matchMedia('(prefers-reduced-motion: reduce)');
  let frame=0,last,shown=false,dead=false,model,paused=media.matches;
  const spring=kind==='Spring';
  const canvas=document.createElement('canvas');
  const stage=el('button','kineticStage');
  stage.type='button';
  if(!spring){
    stage.setAttribute('aria-label','Swing the cradle. Drag either end or press an arrow key.');
    canvas.setAttribute('aria-hidden','true');stage.append(canvas)
  }
  host.replaceChildren(stage);
  const ctx=canvas.getContext('2d');
  let pos=0,velocity=0,target=0,thumb,track,readout;
  if(spring){
    stage.classList.add('springStage');
    track=el('span','springTrack');thumb=el('span','springNode');track.append(thumb);
    readout=el('span','springLabel');stage.append(track,readout)
  }
  const impulse=physics.impulse,gravity=physics.acceleration;
  let a=[],v=[],flash=[],ball,tint,n,L=5.15,carry=0,w=0,h=0,r=0,start=0,bar=0;
  let drag=-1,origin=0,moved=false,age=0;
  function reset(side=-1){
    a=Array(n).fill(0);v=Array(n).fill(0);flash=Array(n).fill(0);
    a[side<0?0:n-1]=side*.73;drag=-1;last=null;age=0;carry=0;schedule()
  }
  function step(dt){
    for(let i=0;i<n;i++){
      if(i!==drag){v[i]+=gravity(a[i],v[i])*dt;a[i]+=v[i]*dt}
      flash[i]*=1-dt*4.2
    }
    // Resolve contact along the line of centers, projected onto both tangents.
    // Multiple passes let an impulse cross a row of touching spheres.
    for(let pass=0;pass<n;pass++){
      let changes=0;
      for(let left=0;left<n-1;left++){
        const i=pass%2?n-left-2:left,j=i+1;
        const si=Math.sin(a[i]),ci=Math.cos(a[i]),sj=Math.sin(a[j]),cj=Math.cos(a[j]);
        const x=2+L*(sj-si),y=L*(cj-ci),square=x*x+y*y;
        if(square>4.00000001||square<.000001)continue;
        const d=Math.sqrt(square),ti=i===drag?0:(x*ci-y*si)/d,tj=j===drag?0:(x*cj-y*sj)/d;
        const mass=ti*ti+tj*tj;if(mass<1e-6)continue;
        const closing=ti*v[i]-tj*v[j],hit=impulse(closing,model.bounce,mass);
        if(hit>0){
          v[i]-=hit*ti;v[j]+=hit*tj;
          flash[i]=flash[j]=Math.max(flash[j],flash[i],physics.glow(hit));changes++
        }
        if(d<1.999999){
          const push=(2-d)/(L*mass);
          a[i]-=ti*push;a[j]+=tj*push;changes++
        }
      }
      if(!changes)break
    }
  }
  function sphere(color){
    const image=document.createElement('canvas'),size=256;
    image.width=image.height=size;
    const c=image.getContext('2d'),data=c.createImageData(size,size),dst=data.data;
    const rgb=[1,3,5].map(i=>parseInt(color.slice(i,i+2),16)/255);
    const sq=x=>x*x,glint=(a,b)=>Math.exp(-a*a-b*b);
    for(let j=0,at=0;j<size;j++)for(let i=0;i<size;i++,at+=4){
      const x=(i+.5)/128-1,y=(j+.5)/128-1,u=x*x+y*y;
      if(u>=1)continue;
      const z=Math.sqrt(1-u),nx=x*2*z,ny=y*2*z,nz=2*z*z-1;
      const rim=Math.pow(1-z,2.6);
      const stripe=0.23*glint(3.6*(ny+.72+.14*nx),.92*(nx+.14));
      const white=1.16*glint(16*(ny+.75+.21*nx),2.4*(nx+.30))*Math.max(0,nz+.4)
        +.85*glint(21*(ny+.88-.15*nx),4.2*(nx-.46))+.8*glint(27*(x+.44),20*(y+.54));
      const window=.43*glint(13*(nx+.81),1.7*(ny+.05))*Math.max(0,nz+.4);
      const lens=.54*glint(13*(y-.73+.45*sq(x-.15)),1.65*(x-.18))+.52*glint(3.4*(y-.76),1.6*x);
      const glow=.26+.17*ny+.36*stripe+.54*rim+lens+.52*glint(16*(z-.28),1.7*(y+.5));
      const edge=1.3*glint(23*(z-.17),1.3*(y-.25));
      const core=.038+.08*Math.max(0,-ny)+stripe+white+window+.34*rim+.13*lens;
      for(let k=0;k<3;k++){
        const tone=rgb[k],s=core+tone*tone*(glow+edge)+.11*tone*rim;
        dst[at+k]=Math.round(255*Math.min(1,s))
      }
      dst[at+3]=Math.min(255,(1-u)*18000)
    }
    c.putImageData(data,0,0);return image
  }
  function line(x,y,X,Y,width,ink){
    ctx.strokeStyle=ink;ctx.lineWidth=width;ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(X,Y);ctx.stroke()
  }
  function halo(x,y,width,height,color,opacity){
    ctx.save();ctx.translate(x,y);ctx.scale(width,height);
    const glare=ctx.createRadialGradient(0,0,0,0,0,1);
    glare.addColorStop(0,color);glare.addColorStop(.4,color+'70');glare.addColorStop(1,color+'00');
    ctx.fillStyle=glare;ctx.globalAlpha=opacity;ctx.fillRect(-1,-1,2,2);ctx.restore()
  }
  function draw(){
    if(!model||!ball||!r)return;
    ctx.clearRect(0,0,w,h);
    const p=Math.max(.8,r/32),floor=bar+(L+1.18)*r,light=document.body.classList.contains('light');
    halo(w/2,bar+L*r,w*.54,h*.58,tint,light?.1:.14);
    halo(w/2,floor,w*.43,16*p,tint,light?.14:.18);
    const metal=ctx.createLinearGradient(0,bar-4*p,0,bar+4*p);
    ['#9eafb8','#414c56','#15212a','#536467'].forEach((s,i)=>metal.addColorStop(i/3,s));
    const end=r*(n+.16);
    line(w/2-end,bar,w/2+end,bar,5*p,metal);
    line(w/2-end,bar-2*p,w/2+end,bar-2*p,.8*p,tint+'94');
    const coords=[];
    for(let i=0;i<n;i++){
      const pivot=start+i*r*2,x=pivot+r*L*Math.sin(a[i]),y=bar+r*L*Math.cos(a[i]);
      const glow=flash[i]*.9+physics.glow(v[i])*.15;
      coords.push({x,y,glow});
      halo(x,floor,1.47*r,.23*r,'#03070d',.6);
      halo(x,floor,1.1*r,.1*r,tint,.33+.36*glow);
      ctx.save();ctx.translate(x,2*floor-y);ctx.scale(1,-.74);ctx.globalAlpha=.13;
      ctx.drawImage(ball,-r,-r*1.34,r*2,r*2);ctx.restore();
      for(const side of [-1,1]){
        const px=pivot+side*r*.62;
        line(px,bar+1,x+side*r*.077,y-r*.94,.95*p,side<0?(light?'#556466':'#9caeb2'):(light?'#879492':'#5b7474'));
        ctx.fillStyle='#607378';ctx.fillRect(px-2*p,bar,4*p,5*p);
        ctx.fillStyle='#bedaeb';ctx.fillRect(px-p,bar,1.1*p,4*p)
      }
      ctx.fillStyle='#97bbae';ctx.fillRect(x-r*.077,y-r-2.6*p,r*.154,4*p);
      if(glow>.05)halo(x,y,r*2.4,r*2.4,tint,glow*.36)
    }
    for(const {x,y,glow} of coords){
      ctx.drawImage(ball,x-r,y-r,r*2,r*2);
      if(glow>.03)halo(x,y+r*.46,r*.93,r*.57,tint,glow*.22)
    }
  }
  function layout(){
    if(spring||!model||dead)return;
    const scale=Math.min(2,devicePixelRatio||1);
    w=stage.clientWidth;h=stage.clientHeight;
    if(!w||!h)return;
    canvas.width=Math.round(w*scale);canvas.height=Math.round(h*scale);
    ctx.setTransform(scale,0,0,scale,0,0);
    r=Math.min(w/(n*2+8.1),h/(L+2.3));start=(w/2)-(n-1)*r;
    bar=(h-(L+1)*r)*.43;draw()
  }
  function tick(time){
    frame=0;
    if(dead||!shown||document.hidden||!model)return;
    const dt=last?Math.min(.05,Math.max(0,(time-last)/1000)):0;last=time;
    if(spring){
      if(media.matches){pos=target;velocity=0}
      else{
        for(let t=0;t<dt;t+=1/240){
          const d=Math.min(1/240,dt-t);
          velocity+=physics.spring(pos,target,velocity,model.tension,model.drag)*d;
          pos+=velocity*d
        }
      }
      thumb.style.left=(50+pos*34)+'%';
      if(Math.abs(pos-target)>.0005||Math.abs(velocity)>.0005)schedule();
      return
    }
    if(paused&&drag<0){draw();return}
    age+=dt;
    if(age>.45&&drag<0){
      carry+=dt;
      while(carry>=1/480){step(1/480);carry-=1/480}
    }
    draw();if(!paused&&drag<0)schedule()
  }
  function schedule(){if(!frame&&shown&&!dead&&!document.hidden)frame=requestAnimationFrame(tick)}
  const resize=new ResizeObserver(layout);resize.observe(stage);
  const io=new IntersectionObserver(entries=>{shown=entries.at(-1).isIntersecting;last=null;if(shown)schedule()});
  io.observe(host);
  function visibility(){last=null;schedule()}
  function motion(){paused=media.matches;visibility()}
  document.addEventListener('visibilitychange',visibility);
  media.addEventListener('change',motion);
  if(spring){
    stage.onclick=()=>{target=target<=0?1:-1;last=null;schedule()}
  }else{
    const pull=e=>{
      if(drag<0||r<=0)return;
      const x=e.clientX-stage.getBoundingClientRect().left;
      const distance=(x-start-2*drag*r)/(L*r);
      a[drag]=Math.asin(drag?Math.max(0,Math.min(.84,distance)):Math.min(0,Math.max(-.84,distance)));draw()
    };
    stage.onpointerdown=e=>{
      if(e.button!==0||!r)return;
      const side=e.clientX-stage.getBoundingClientRect().left<w/2?-1:1;
      reset(side);drag=side<0?0:n-1;origin=e.clientX;moved=false;
      stage.setPointerCapture(e.pointerId);pull(e)
    };
    stage.onpointermove=e=>{if(drag>=0){if(Math.abs(origin-e.clientX)>3)moved=true;pull(e)}};
    stage.onlostpointercapture=()=>{if(drag>=0){if(!moved)a[drag]=drag?.71:-.71;age=1;drag=-1;last=null;paused=false;schedule();host.dispatchEvent(new Event('playing'))}};
    stage.onkeydown=e=>{
      if(['ArrowLeft','ArrowRight','Enter',' '].includes(e.key)){e.preventDefault();reset(e.key==='ArrowRight'?1:-1);paused=false;schedule();host.dispatchEvent(new Event('playing'))}
    }
  }
  return {
    paint(next){
      model=next;
      if(spring){
        readout.textContent=model.label;stage.setAttribute('aria-label',model.label+' spring');schedule();return
      }
      const color=colorFor(model.color);
      if(tint!==color){tint=color;ball=sphere(color)}
      if(n!==model.relays){n=model.relays;reset()}
      layout();schedule()
    },
    play(){paused=!paused;last=null;schedule()},
    restart(){if(spring){pos=target=velocity=0;schedule()}else{reset();draw()}},
    get paused(){return paused},
    destroy(){
      dead=true;cancelAnimationFrame(frame);resize.disconnect();io.disconnect();
      media.removeEventListener('change',motion);document.removeEventListener('visibilitychange',visibility)
    }
  }
}
