// The CRADLE view owns the displayed values. Input, focus and pointer capture
// stay on the same DOM nodes while the host checks a new view or source edit.
function mountControl(host,kind,send,compact){
  const make=(parent,tag,cls)=>{
    const node=document.createElement(tag);
    node.className=cls;parent.append(node);return node
  };
  const text=(node,value)=>{if(node.textContent!==value)node.textContent=value};
  const attr=(node,name,value)=>{
    if(node.getAttribute(name)!==String(value))node.setAttribute(name,String(value))
  };
  const button=(parent,cls,click)=>{
    const node=make(parent,'button',cls);
    node.type='button';node.onclick=click;return node
  };
  const paths={
    arrow:'M4 12h15m-6-6 6 6-6 6',
    check:'m4.5 12.5 4.6 4.6L19.5 6.7',
    play:'M6.5 4.7a1 1 0 0 1 1.55-.84l11.3 7.3a1 1 0 0 1 0 1.68l-11.3 7.3a1 1 0 0 1-1.55-.84Z',
    plus:'M5 12h14M12 5v14',minus:'M5 12h14',clear:'m6 6 12 12m0-12L6 18',
    heart:'M12 20.5C8.6 17.7 2.9 14 2.9 8.8A5 5 0 0 1 12 5.9a5 5 0 0 1 9.1 2.9c0 5.2-5.7 8.9-9.1 11.7Z',
    spark:'M10 3.5C11.2 11 12.1 12 19 13c-6.9 1.2-7.8 2-9 9-1.1-7-2-7.8-8-9 6-1 6.9-2 8-9.5ZM19 2v6m-3-3h6',
    star:'M11.1 3a1 1 0 0 1 1.8 0l2.35 5.1 5.6.67a1 1 0 0 1 .57 1.7l-4.18 3.89 1.12 5.56a1 1 0 0 1-1.48 1.07L12 18.2 7.12 21a1 1 0 0 1-1.48-1.07l1.12-5.56-4.18-3.9a1 1 0 0 1 .57-1.7l5.6-.67Z',
    download:'M12 3v12m-5-5 5 5 5-5M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15'
  };
  function icon(parent,name){
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    const path=document.createElementNS(svg.namespaceURI,'path');
    attr(svg,'viewBox','0 0 24 24');attr(svg,'class','ucIcon');attr(svg,'aria-hidden','true');
    svg.append(path);parent.append(svg);
    const redraw=key=>{
      attr(path,'d',Object.hasOwn(paths,key)?paths[key]:paths.arrow);
      attr(svg,'data-icon',Object.hasOwn(paths,key)?key:'arrow')
    };
    redraw(name);return redraw
  }
  const root=make(host,'div','ucControl'+(compact?' ucCompact':''));
  const result=paint=>({paint,destroy(){root.remove()}});
  const clamp=(n,max)=>Math.max(0,Math.min(n,max));
  const number=n=>Number(n.toFixed(2)).toString();

  if(kind==='Button'){
    let active=false;
    const action=button(root,'ucButton',()=>send(!active));
    const draw=icon(action,'arrow'),label=make(action,'span','ucName');
    return result((m,state)=>{
      active=typeof state==='boolean'?state:m.icon==='check';
      attr(action,'aria-pressed',active);attr(action,'aria-label',m.label||'Action');
      draw(m.icon);text(label,m.label)
    })
  }

  if(kind==='Slider'){
    const field=make(root,'label','ucSlider'),top=make(field,'span','ucCaption');
    const label=make(top,'span','ucName'),amount=make(top,'span','ucReadout');
    const input=make(field,'input','ucRange');
    input.type='range';input.min='0';input.max='100';input.step='1';
    const ticks=make(field,'span','ucTicks');attr(ticks,'aria-hidden','true');
    for(let i=0;i<=20;i++)make(ticks,'i',i%5?'ucTick':'ucTick ucMajor');
    input.oninput=()=>send(input.valueAsNumber);
    return result(m=>{
      const n=clamp(Math.round(m.value),100);
      text(label,m.label);text(amount,n+'%');attr(input,'aria-label',m.label||'Value');
      attr(input,'aria-valuetext',n+'%');
      if(input.valueAsNumber!==n)input.value=String(n);
      input.style.setProperty('--uc-ratio',String(n/100))
    })
  }

  if(kind==='Switch'){
    let on;
    const toggle=button(root,'ucSwitch',()=>send(!on));
    const name=make(toggle,'span','ucName'),rail=make(toggle,'span','ucRail');
    const knob=make(rail,'span','ucKnob');icon(knob,'check');
    attr(toggle,'role','switch');
    toggle.onkeydown=e=>{
      if(e.key==='ArrowLeft'||e.key==='ArrowRight'){
        e.preventDefault();send(e.key==='ArrowRight')
      }
    };
    return result(m=>{
      on=m.enabled;text(name,m.label);
      attr(toggle,'aria-label',m.label||'Switch');attr(toggle,'aria-checked',on)
    })
  }

  if(kind==='Stepper'){
    let value;
    const group=make(root,'div','ucStepper'),label=make(group,'span','ucName');
    const steps=make(group,'div','ucSteps');
    attr(group,'role','group');
    const move=by=>{if(by>0||value>0)send(value+by)};
    const less=button(steps,'ucAdjust',()=>move(-1));icon(less,'minus');
    const count=make(steps,'output','ucCount');
    const more=button(steps,'ucAdjust',()=>move(1));icon(more,'plus');
    group.onkeydown=e=>{
      const up=e.key==='ArrowUp'||e.key==='ArrowRight';
      if(up||e.key==='ArrowLeft'||e.key==='ArrowDown'){e.preventDefault();move(up?1:-1)}
    };
    return result((m,state)=>{
      value=Math.floor(state??m.value);
      text(label,m.label);text(count,number(m.value));
      attr(group,'aria-label',m.label||'Quantity');
      attr(less,'aria-label','Decrease '+(m.label||'value'));
      attr(more,'aria-label','Increase '+(m.label||'value'));
      // aria-disabled leaves keyboard focus in place when zero is reached.
      attr(less,'aria-disabled',value<=0)
    })
  }

  if(kind==='Input'){
    let composing=false,shown;
    const field=make(root,'div','ucField'),caption=make(field,'label','ucInputLabel');
    const name=make(caption,'span','ucName'),input=make(caption,'input','ucInput');
    input.type='text';input.autocomplete='off';input.spellcheck=false;
    const clear=button(field,'ucClear',()=>{input.focus({preventScroll:true});send('')});
    icon(clear,'clear');
    clear.onpointerdown=e=>e.preventDefault();
    // Some IMEs send a final input event as well as compositionend.
    const commit=()=>{
      if(input.value!==shown){shown=input.value;send(shown)}
    };
    input.oncompositionstart=()=>{composing=true};
    input.oncompositionend=()=>{composing=false;commit()};
    input.oninput=e=>{if(!composing&&!e.isComposing)commit()};
    return result(m=>{
      text(name,m.label);attr(input,'aria-label',m.label||'Text');
      attr(input,'placeholder',m.placeholder);attr(clear,'aria-label','Clear '+(m.label||'text'));
      if(composing)return;
      shown=m.value;
      if(input.value!==m.value){
        const start=input.selectionStart,end=input.selectionEnd,dir=input.selectionDirection;
        input.value=m.value;
        if(input===document.activeElement)input.setSelectionRange(start,end,dir)
      }
      clear.hidden=!m.value
    })
  }

  // Tabs, colors and stars all have a single keyboard stop. Retain the node
  // for each position as labels, selection or the length of the list change.
  const rating=kind==='Rating',tabs=kind==='Tabs';
  const body=make(root,'div',rating?'ucRating':tabs?'ucTabs':'ucSwatches');
  const heading=rating&&make(body,'div','ucCaption');
  const label=rating&&make(heading,'span','ucName');
  const count=rating&&make(heading,'span','ucReadout');
  const track=make(body,'div','ucTrack');
  const group=make(track,'div','ucChoices');
  attr(group,'role',tabs?'tablist':'radiogroup');
  const cursor=tabs&&make(group,'span','ucCursor');
  if(cursor)attr(cursor,'aria-hidden','true');
  const colorName=!rating&&!tabs&&make(body,'span','ucColorName');
  const empty=!rating&&make(body,'span','ucEmpty');
  if(empty)text(empty,tabs?'No tabs':'No colors');
  let selected=-1,choices=[];
  function highlight(stars){
    choices.forEach((item,i)=>item.classList.toggle('ucFilled',i<stars))
  }
  function select(index){
    if(rating)send(index===selected?0:index+1);
    else send(index)
  }
  function add(i){
    const b=button(group,rating?'ucStar':tabs?'ucTab':'ucSwatch',()=>select(i));
    attr(b,'role',tabs?'tab':'radio');
    if(rating){
      icon(b,'star');attr(b,'aria-label',(i+1)+(i?' stars':' star'));
      b.onpointerenter=e=>{if(e.pointerType==='mouse')highlight(i+1)}
    }else if(!tabs)icon(b,'check');
    choices.push(b)
  }
  if(rating){
    group.onpointerleave=()=>highlight(selected+1);
    attr(group,'aria-description','Choose the selected star again or press Home to clear.')
  }
  function reveal(i){
    const b=choices[i];
    if(!b||track.scrollWidth<=track.clientWidth)return;
    const dx=b.getBoundingClientRect().left-track.getBoundingClientRect().left;
    if(dx<3)track.scrollLeft+=dx-3;
    else if(dx+b.offsetWidth+3>track.clientWidth)track.scrollLeft+=dx+b.offsetWidth+3-track.clientWidth
  }
  group.onkeydown=e=>{
    const n=choices.length;if(!n)return;
    const i=choices.indexOf(e.target);
    if(i<0)return;
    let next;
    if(e.key==='Home'||rating&&(e.key==='Backspace'||e.key==='Delete'))next=rating?-1:0;
    else if(e.key==='End')next=n-1;
    else if(e.key==='ArrowRight'||(!tabs&&e.key===(rating?'ArrowUp':'ArrowDown')))next=rating?Math.min(n-1,selected+1):(i+1)%n;
    else if(e.key==='ArrowLeft'||(!tabs&&e.key===(rating?'ArrowDown':'ArrowUp')))next=rating?Math.max(-1,selected-1):(i+n-1)%n;
    else return;
    e.preventDefault();send(rating?next+1:next);
    const target=Math.max(0,next);
    choices[target]?.focus({preventScroll:true});reveal(target)
  };
  return result(m=>{
    const items=rating?null:tabs?m.items:m.options;
    const n=rating?5:items.length;
    if(empty){empty.hidden=n>0;track.hidden=n===0}
    const before=selected,size=choices.length;
    selected=rating?clamp(Math.round(m.stars),5)-1:Math.trunc(m.selected);
    const focused=choices.indexOf(document.activeElement);
    while(choices.length<n)add(choices.length);
    while(choices.length>n)choices.pop().remove();
    attr(group,'aria-label',rating?m.label||'Rating':tabs?'Tabs':'Color');
    if(rating){
      text(label,m.label);text(count,(selected+1)+' / 5');highlight(selected+1)
    }else if(tabs){
      cursor.hidden=selected<0||selected>=n;
      group.style.setProperty('--uc-count',String(Math.max(1,n)));
      group.style.setProperty('--uc-index',String(selected))
    }else{
      text(colorName,items[selected]||'');colorName.hidden=!items[selected]
    }
    const focusIndex=selected>=0&&selected<n?selected:0;
    choices.forEach((b,i)=>{
      const active=i===selected;
      attr(b,tabs?'aria-selected':'aria-checked',active);
      b.tabIndex=focusIndex===i?0:-1;
      if(tabs){
        text(b,items[i]);attr(b,'title',items[i])
      }else if(!rating){
        attr(b,'aria-label',items[i]);attr(b,'title',items[i]);
        b.style.setProperty('--uc-swatch',colorFor(items[i]))
      }
    });
    if(focused>=n)choices[focusIndex]?.focus({preventScroll:true});
    if(size!==n||before!==selected)reveal(focusIndex)
  })
}
