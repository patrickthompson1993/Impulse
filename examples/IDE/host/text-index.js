// Negative filter for Find in Files. Positive results always
// run through the same Unicode-aware matcher as an unindexed search.
// This function also runs in the finder worker. Keep its dependencies local.
function searchGrams(text,bytes=0){
  const bits=bytes?new Uint32Array(bytes/4):null,keys=[]
  let gram=0,run=0,unicode=false
  for(let i=0;i<text.length;i++){
    let c=text.charCodeAt(i)
    if(c>=128){run=0;unicode=true;continue}
    if(c>=65&&c<=90)c+=32
    gram=(gram<<7|c)&0x1fffff
    if(++run<3)continue
    let h=Math.imul(gram^(gram>>>12),0x9e3779b1)
    h^=h>>>16
    if(bits){
      bits[(h>>>5)&(bits.length-1)]|=1<<(h&31)
      bits[(h>>>21)&(bits.length-1)]|=1<<((h>>>16)&31)
    }else if(keys.length<48)keys.push(h)
    else break
  }
  return bits?{bits,unicode}:keys
}
function searchMask(count,chars){
  const budget=Math.max(128,Math.min(4096,Math.floor(24*1024*1024/Math.max(1,count))))
  let bytes=64
  while(bytes<chars&&bytes*2<=budget)bytes*=2
  return bytes
}
function canSkipText(index,keys,exact){
  // Unicode simple folding can even equate a non-ASCII character and ASCII.
  if(!keys?.length||!index||(!exact&&index.unicode))return false
  const bits=index.bits,mask=bits.length-1
  for(const h of keys){
    if(!(bits[(h>>>5)&mask]&(1<<(h&31)))||!(bits[(h>>>21)&mask]&(1<<((h>>>16)&31))))return true
  }
  return false
}
function forgetTextIndex(state,doc){
  const old=state.grams.get(doc)
  if(old){
    state.gramBytes-=old.bits.byteLength;state.grams.delete(doc)
    if(old.restored)state.storage.restored--
    if(old.stamp)textCache.change(state,doc.path)
  }
}
function indexText(state,doc,rev,mask,stamp=null,restored=false){
  forgetTextIndex(state,doc)
  if(!mask||state.gramBytes+mask.bits.byteLength>24*1024*1024)return
  state.grams.set(doc,{...mask,rev,loaded:doc.loaded,stamp,restored})
  state.gramBytes+=mask.bits.byteLength
  if(restored)state.storage.restored++
  else if(stamp)textCache.change(state,doc.path)
  return true
}
