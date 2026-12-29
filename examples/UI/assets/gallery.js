// The DOM is an adapter. The catalog, example state transitions, records,
// tests and numerical model all come from the projects in examples/UI.
function el(tag,cls='',text=''){
  const node=document.createElement(tag);
  if(cls)node.className=cls;
  if(text)node.textContent=text;
  return node
}
const palette={mint:'#79f3c8',sky:'#76c9ff',violet:'#b59aff',rose:'#ff85ad',coral:'#ff845f',amber:'#ffc26b'};
function colorFor(key){
  if(Object.hasOwn(palette,key))return palette[key];
  return /^#[0-9a-f]{6}$/i.test(key)?key:palette.mint
}
function icon(name){
  const s=document.createElementNS('http://www.w3.org/2000/svg','svg');
  const u=document.createElementNS(s.namespaceURI,'use');
  s.setAttribute('class','glyph');s.setAttribute('aria-hidden','true');
  u.setAttribute('href','#i-'+name);s.append(u);
  return s
}
function call(checker,name,args=[]){
  const response=checker.query({method:'invoke',name,args});
  if(!response.ok)throw response.error||Error('Could not call '+name);
  return response.value
}
function ensure(test,message,hint,field){
  if(!test)throw {message,hint,field}
}
function validate(kind,m){
  const whole=(x,min,max)=>Number.isInteger(x)&&x>=min&&x<=max;
  function color(key){
    ensure(Object.hasOwn(palette,key)||/^#[a-f0-9]{6}$/i.test(key),
      'Unknown color “'+key.slice(0,36)+'”.','Use '+Object.keys(palette).join(', ')+' or a hex color like "#6ec1fe".',kind==='Swatches'?'options':'color')
  }
  if(m.color!==undefined)color(m.color);
  if(kind==='Cradle'){
    ensure(whole(m.relays,2,9),'A cradle holds 2 to 9 Relays.','Set relays to a whole number, such as 5.','relays');
    ensure(m.bounce>=0&&m.bounce<=1,'Bounce must be between 0 and 1.','Try 0.98 for a slow loss of energy.','bounce')
  }
  if(kind==='Spring'){
    ensure(m.tension>=1&&m.tension<=500,'Tension must be between 1 and 500.','Try 170.','tension');
    ensure(m.drag>=.5&&m.drag<=60,'Drag must be between 0.5 and 60.','Try 14.','drag')
  }
  if(kind==='Button')ensure(['arrow','check','heart','play','clear','plus','minus','spark'].includes(m.icon),
    'Choose a button icon.','Use arrow, check, heart, play, clear, plus, minus or spark.','icon');
  if(kind==='Chart'||kind==='Bars'){
    const max=kind==='Chart'?128:16;
    ensure(whole(m.values.length,2,max),'This chart needs 2 to '+max+' values.','Edit the values list.','values');
    if(kind==='Bars')ensure(m.values.length===m.labels.length,'Each bar needs one label.','Keep labels and values the same length.','labels')
  }
  if(['Slider','Meter','Progress'].includes(kind))ensure(m.value>=0&&m.value<=100,'A percentage must fall between 0 and 100.','Change the starting value or limit update with min and max.','value');
  if(kind==='Rating')ensure(whole(m.stars,0,5),'Rating takes 0 to 5 stars.','Use a whole number.','stars');
  if(kind==='Tabs'||kind==='Swatches'){
    const values=m.items||m.options,max=m.items?5:8;
    ensure(whole(values.length,2,max),'Use 2 to '+max+' choices.','Edit the choices in the list.',m.items?'items':'options');
    ensure(whole(m.selected,0,values.length-1),'That selection is outside the list.','The first item is 0. Try an earlier index in initial().','selected');
    if(kind==='Swatches')values.forEach(color)
  }
  if(kind==='Waveform'){
    ensure(m.duration>0&&m.duration<=86400,'Choose a duration between 0 and 86,400 seconds.','Use the track length in seconds.','duration');
    ensure(m.position>=0&&m.position<=m.duration,'The playhead lies outside this track.','Try setting initial() to 0.','position');
    ensure(whole(m.levels.length,2,1024),'Use between 2 and 1,024 waveform peaks.','Edit levels to include the amplitude samples.','levels')
  }
  if(kind==='Volume')ensure(m.value>=0&&m.value<=100,'Volume runs from 0 to 100.','Try returning 75.','value');
  if(kind==='Equalizer'){
    ensure(whole(m.bands.length,2,8)&&m.labels.length===m.bands.length,'Name each equalizer band.','Use 2 to 8 bands with a label for each.','labels');
    ensure(m.bands.every(value=>value>=-12&&value<=12),'Keep the equalizer between −12 and +12 dB.','Try zero gain for a flat response.','bands')
  }
  if(kind==='Genres')ensure(whole(m.options.length,1,32)&&m.selected.every(g=>m.options.includes(g)),
    'Choose from the available styles.','Check the list in initial().','options');
  if(kind==='Queue')ensure(whole(m.titles.length,1,64),'Use 1 to 64 titles.','Edit the initial play queue.','initial');
  if(kind==='Artwork')ensure(whole(m.variant,0,3),'Choose a cover from 0 to 3.','Start with variant 0.','variant');
  return m
}
