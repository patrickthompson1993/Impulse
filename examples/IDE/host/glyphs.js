// SPDX-License-Identifier: Apache-2.0
// The Projects module picks a mark. Only these fixed paths can reach SVG.
// Cache by project path so tab focus and virtual list redraws stay inexpensive.
const fileGlyphs=new Map()
function fileGlyph(path){
  const name=path.toLowerCase()
  let value=fileGlyphs.get(name)
  if(value)return value
  value='lang-'+cr('projects.fileIcon',name)
  if(fileGlyphs.size>=1024)fileGlyphs.clear()
  fileGlyphs.set(name,value)
  return value
}

// The build embeds the selected MIT Material Icon Theme SVGs offline.
// Load as images, keeping SVG namespaces and gradients isolated per icon.
const fileImages=new Map()
function drawFileMark(root,path,name){
  const key=name.slice(5).replace(/-test$/,'')
  root.classList.add('fileMark')
  root.dataset.fileIcon=key
  root.setAttribute('stroke','none')
  root.style.stroke='none'
  const solid=(d,color='currentColor')=>{
    const piece=document.createElementNS(root.namespaceURI,'path')
    piece.setAttribute('fill',color)
    piece.setAttribute('d',d)
    root.append(piece)
  }
  if(key==='cradle'||key==='manifest'){
    // Three relays at rest and a fourth caught mid-swing. The gaps between
    // spheres and the raised ball stay legible at the 14 px status-bar size.
    path.setAttribute('stroke','var(--suspension)')
    path.setAttribute('stroke-width','1.4')
    path.setAttribute('d','M3.5 4v11M9 4v11m5.5-11v11m0-11 6 5.5')
    root.append(path)
    solid('M1.7 2.4h14a1.2 1.2 0 0 1 0 2.4h-14a1.2 1.2 0 0 1 0-2.4','var(--suspension)')
    function ball(x,y,r,color){
      const orb=document.createElementNS(root.namespaceURI,'circle')
      for(const [k,v] of Object.entries({cx:x,cy:y,r,fill:color}))orb.setAttribute(k,v)
      root.append(orb)
    }
    for(const [x,y,color] of [[3.5,17.1,'--relayA'],[9,17.1,'--relayB'],[14.5,17.1,'--relayC'],[20.5,10,'--relayD']]){
      ball(x,y,2.58,'var('+color+')')
      ball(x-.7,y-.9,.7,'#ffffffba')
    }
    if(key==='manifest'){
      solid('M18 16l2-1.2 2 1.2v1.2l-2-1-2 1v1.6l2 1 2-1v1.6l-2 1-2-1Z','var(--relayD)')
    }
  }else{
    if(!fileImages.has(key))fileImages.set(key,'data:image/svg+xml;base64,'+btoa(EMBED.fileIcons[key]||EMBED.fileIcons.text))
    const image=document.createElementNS(root.namespaceURI,'image')
    const margin=key==='readme'||key==='java'||key==='gradle'?-1:0
    image.setAttribute('x',margin)
    image.setAttribute('y',margin)
    image.setAttribute('width',24-2*margin)
    image.setAttribute('height',24-2*margin)
    image.setAttribute('href',fileImages.get(key))
    root.append(image)
  }
  if(name.endsWith('-test')){
    const group=document.createElementNS(root.namespaceURI,'g')
    group.setAttribute('transform','scale(.81)')
    group.append(...root.childNodes)
    root.append(group)
    solid('M24 18.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 1 1 11 0','var(--accent)')
    solid('M17 15.5v6l5-3Z','var(--bg)')
  }
  return root
}
