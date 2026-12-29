// Music views handle DOM lifetimes and gestures. The successor value always
// comes back through paint() after CRADLE accepts the requested transition.
function mountMusic(host,kind,send,compact=false){
  if(['Waveform','Transport','Volume','Equalizer'].includes(kind)){
    return mountAudioControl(host,kind,send,compact)
  }
  const icons={
    play:'M7 4.6v14.8L19 12Z',
    pause:'M6 5h4v14H6ZM14 5h4v14h-4Z',
    heart:'M20.6 5.6A5.3 5.3 0 0 0 13 5.4l-1 1-1-1a5.3 5.3 0 0 0-7.6 7.4L12 21l8.6-8.2a5.3 5.3 0 0 0 0-7.2Z',
    tick:'m4 12 5 5L20 6',plus:'M5 12h14M12 5v14',
    list:'M4 6h12M4 11h8M4 16h5M19 7v10m0-10 3-1m-3 11a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
    ticket:'M3 5h18v5a2 2 0 1 0 0 4v5H3v-5a2 2 0 0 0 0-4V5Zm12 0v2m0 3v4m0 3v2',
    up:'m6 15 6-6 6 6',down:'m6 9 6 6 6-6'
  };
  const tag=(parent,name,cls)=>{
    const item=document.createElement(name);
    if(name==='button')item.type='button';
    if(cls)item.className=cls;
    parent.append(item);return item
  };
  const glyph=name=>{
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    const path=document.createElementNS(svg.namespaceURI,'path');
    svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
    path.setAttribute('d',icons[name]);svg.append(path);return svg
  };
  const label=(node,s)=>{node.setAttribute('aria-label',s);node.title=s};
  const update=(node,text)=>{if(node.textContent!==String(text))node.textContent=text};
  const pressed=(node,on)=>node.setAttribute('aria-pressed',String(!!on));
  const root=tag(host,'div','um um'+kind+(compact?' umCompact':''));
  let model,paint;
  if(kind==='Genres'){
    root.setAttribute('role','group');label(root,'Genres');
    paint=m=>{
      while(root.children.length>m.options.length)root.lastElementChild.remove();
      m.options.forEach((name,i)=>{
        const pick=root.children[i]||tag(root,'button','umPick');
        pick.onclick=()=>send(model.options[i]);
        pressed(pick,m.selected.includes(name));
        update(pick,name);label(pick,name)
      })
    }
  }else if(kind==='Queue'){
    root.setAttribute('role','list');root.setAttribute('aria-label','Play queue');
    paint=m=>{
      while(root.children.length>m.titles.length)root.lastElementChild.remove();
      m.titles.forEach((name,i)=>{
        let row=root.children[i];
        if(!row){
          row=tag(root,'div','umQueueItem');row.setAttribute('role','listitem');
          tag(row,'span','umNum').textContent=String(i+1).padStart(2,'0');
          tag(row,'b','umCut');
          for(const direction of [-1,1]){
            const click=tag(row,'button','umOrder');
            click.append(glyph(direction<0?'up':'down'));
            click.onclick=()=>{
              const to=i+direction;
              send({from:i,to});
              const next=root.children[to]?.children[direction<0?2:3];
              if(next)(next.disabled?root.children[to].children[direction<0?3:2]:next).focus({preventScroll:true})
            }
          }
        }
        const [,title,up,down]=row.children;
        update(title,name);title.title=name;
        up.disabled=i===0;down.disabled=i===m.titles.length-1;
        label(up,'Move '+name+' up');label(down,'Move '+name+' down')
      })
    }
  }else if(kind==='Favorite'){
    const b=tag(root,'button','umLike');b.append(glyph('heart'));const count=tag(b,'span');
    b.onclick=()=>send(!model.active);
    paint=m=>{pressed(b,m.active);label(b,'Like '+m.label);update(count,m.count)}
  }else if(kind==='Artwork'){
    const b=tag(root,'button','umCover');
    tag(b,'span','umDisc');tag(b,'span','umRange');
    const title=tag(b,'b','umCut'),artist=tag(b,'span','umCredit umCut');
    b.onclick=()=>send(model.variant+1);
    paint=m=>{
      b.dataset.art=String(m.variant);update(title,m.title);update(artist,m.artist);
      label(b,m.title+' by '+m.artist+' · Next cover')
    }
  }else if(kind==='Track'){
    const b=tag(root,'button','umTrackButton'),d=tag(b,'span','umSpin');
    const copy=tag(b,'span','umCopy'),title=tag(copy,'b','umCut'),artist=tag(copy,'span','umSub umCut');
    const length=tag(b,'span','umLength');
    b.onclick=()=>send(!model.playing);
    paint=m=>{
      if(b.getAttribute('aria-pressed')!==String(m.playing))d.replaceChildren(glyph(m.playing?'pause':'play'));
      pressed(b,m.playing);label(b,(m.playing?'Pause ':'Play ')+m.title);
      update(title,m.title);update(artist,m.artist);update(length,m.length)
    }
  }else{
    const artist=kind==='Artist',playlist=kind==='Playlist';
    const field=artist?'following':playlist?'added':'attending';
    const badge=tag(root,'span',artist?'umFace':'umStamp');
    badge.setAttribute('aria-hidden','true');
    if(!artist)badge.append(glyph(playlist?'list':'ticket'));
    const copy=tag(root,'div','umCopy'),name=tag(copy,'b','umCut'),detail=tag(copy,'span','umSub umCut');
    const b=tag(root,'button',playlist?'umAdd':'umAction');
    b.onclick=()=>send(!model[field]);
    paint=m=>{
      const title=m.name??m.title,selected=m[field];
      if(artist)update(badge,title.trim().slice(0,1).toUpperCase());
      update(name,title);name.title=title;
      update(detail,artist?m.detail:playlist?m.count+(m.count===1?' track':' tracks'):m.date);
      if(playlist){
        if(b.getAttribute('aria-pressed')!==String(selected))b.replaceChildren(glyph(selected?'tick':'plus'));
        label(b,(selected?'Remove from ':'Add to ')+title)
      }else{
        const action=artist?(selected?'Following':'Follow'):(selected?'Going':'RSVP');
        update(b,action);
        label(b,(artist?(selected?'Unfollow ':'Follow '):(selected?'Cancel RSVP for ':'RSVP to '))+title)
      }
      pressed(b,selected)
    }
  }
  return {paint(next){model=next;paint(next)},destroy(){root.remove()}}
}
