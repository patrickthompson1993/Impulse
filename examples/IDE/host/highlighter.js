// Visible lines are tokenized independently. All classes are from a fixed
// vocabulary, and user input is inserted only through text nodes.
const tokenCache=new Map()
function lexLine(text) {
  if(tokenCache.has(text))return tokenCache.get(text)
  const tokens=[], count=text.length
  for(let i=0;i<count;){
    const start=i,c=text.charCodeAt(i), next=text.charCodeAt(i+1)||0
    const kind=kernel.begin(c,next)
    let color=''
    i++
    if(kind===0){
      while(i<count&&text.charCodeAt(i)<=32)i++
    } else if(kind===1 || kind===5) {
      while(i<count&&kernel.identifier(text.charCodeAt(i)))i++
      const word=text.slice(start,i)
      let k=i
      while(k<count && text.charCodeAt(k)<=32)k++
      const following=text[k]
      if(kind===5)color='tag'
      else if(text[start-1]==='.')color=following==='('?'fn':'field'
      else if(lexicon.verbs.has(word))color='method'
      else if(lexicon.types.has(word))color='type'
      else if(lexicon.literals.has(word))color='num'
      else if(lexicon.keywords.has(word))color='kw'
      else if(c>=65&&c<=90)color='type'
      else if(following==='(' || following==='='&&/^\s*\(/.test(text.slice(k+1,k+24)) || lexicon.builtins.has(word))color='fn'
      else if(following===':')color='param'
      else color='id'
    } else if(kind===2){
      while(i<count && kernel.digit(text.charCodeAt(i)))i++
      if(c!==46 && text[i]==='.'&&text[i+1]!=='.'){
        i++
        while(i<count && kernel.digit(text.charCodeAt(i)))i++
      }
      if(text[i]==='e'||text[i]==='E'){
        let k=i+1
        if(text[k]==='-'||text[k]==='+')k++
        if(kernel.digit(text.charCodeAt(k))){
          i=k+1
          while(i<count&&kernel.digit(text.charCodeAt(i)))i++
        }
      }
      color='num'
    } else if(kind===3) {
      i=count;color='comment'
    } else if(kind===4) {
      while(i<count){
        if(text[i]==='\\') { i=Math.min(count,i+2);continue }
        if(text[i++]==='"')break
      }
      color='str'
    } else {
      if((c===45||c===61)&&next===62)i++
      color=kind===7?'punc':'op'
    }
    tokens.push({start,end:i,color})
  }
  if(tokenCache.size>2000)tokenCache.delete(tokenCache.keys().next().value)
  if(count<4096)tokenCache.set(text,tokens)
  return tokens
}
function paintLine(node,text,marks=[],plain=false,doc=null,row=0) {
  if(plain||text.length>16384) {node.textContent=text;return}
  const lang=pluginLanguages.get(doc?.path)
  const tokens=lang?pluginLanguages.tokens(lang,doc,row,text):doc&&serviceSource(doc.path)?dataTokens(doc.path,text):doc&&isJvm(doc.path)?jvmIndex.rowTokens(doc,row,text):lexLine(text)
  for(const {start,end,color} of tokens) {
    const affected=marks.filter(m=>m.start<end && m.end>start)
    let left=start
    const append=(a,b,cls='')=>{
      if(a>=b)return
      const value=text.slice(a,b)
      node.append(color||cls?span((color?'tok-'+color:'')+' '+cls,value):value)
    }
    if(!affected.length) {append(start,end);continue}
    const cuts=[...new Set(affected.flatMap(m=>[Math.max(m.start,start),Math.min(m.end,end)]))].sort((a,b)=>a-b)
    for(const right of [...cuts,end]){
      append(left,right,affected.filter(m=>m.start<=left&&m.end>=right).map(m=>m.cls).join(' '))
      left=right
    }
  }
}
function highlighted(text,path='') {
  const preview=path&&(isJvm(path)||serviceSource(path)||pluginLanguages.get(path))?{path}:null
  const pre=el('pre','fragment')
  const lines=String(text).split('\n')
  lines.forEach((line,index)=>{
    if(index)pre.append('\n')
    paintLine(pre,line,[],false,preview,index)
  })
  return pre
}
function getWord(text,pos) {
  let start=pos,end=pos
  while(start>0&&kernel.identifier(text.charCodeAt(start-1)))start--
  while(end<text.length&&kernel.identifier(text.charCodeAt(end)))end++
  return {start,end,word:text.slice(start,end)}
}
function brackets(doc,row) {
  if(doc.line(row).length>16384)return []
  const pairs=[]
  const lang=pluginLanguages.get(doc.path)
  for(const t of lang?pluginLanguages.tokens(lang,doc,row,doc.line(row)):isJvm(doc.path)?jvmIndex.rowTokens(doc,row,doc.line(row)):lexLine(doc.line(row))) {
    if(t.color!=='punc')continue
    const pos=doc.starts[row]+t.start
    const kind=kernel.bracket(doc.source.charCodeAt(pos))
    if(kind)pairs.push({pos,kind})
  }
  return pairs
}
function mateOf(doc,pos,maxLines=2000) {
  const kind=kernel.bracket(doc.source.charCodeAt(pos))
  if(!kind)return -1
  const direction=kind>0?1:-1
  let balance=1
  for(let row=doc.row(pos),i=0;i<maxLines&&row>=0&&row<doc.starts.length;row+=direction,i++){
    const items=brackets(doc,row)
    for(const item of direction>0?items:items.reverse()) {
      if((item.pos-pos)*direction<=0)continue
      if(item.kind===kind)balance++
      if(item.kind===-kind&&!--balance)return item.pos
    }
  }
  return -1
}
function foldRange(doc,row) {
  const opener=brackets(doc,row).find(t=>t.kind>1)
  if(!opener)return null
  const end=mateOf(doc,opener.pos,10000)
  return end>=0&&doc.row(end)>row ? [row,doc.row(end)] : null
}
