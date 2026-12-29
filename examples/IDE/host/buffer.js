// Positions in an EditBuffer always refer to unprojected, LF-only text.
// No HTML, folded text or UTF-8 byte ranges enter the undo history.
function startsOf(text) {
  const starts=[0]
  for(let at=text.indexOf('\n');at!==-1;at=text.indexOf('\n',at+1)) starts.push(at+1)
  return starts
}
function rowOf(starts,position) {
  let a=0,b=starts.length
  while(a+1<b) {
    const mid=(a+b)>>>1
    if(starts[mid]<=position) a=mid
    else b=mid
  }
  return a
}
const rowEnd=(text,starts,row)=>row+1<starts.length?starts[row+1]-1:text.length
function changeSpan(original,next,cursor=next.length) {
  // Prefer the actual insertion point in runs of repeated characters.
  const diff=next.length-original.length
  let a=0, b=original.length
  const stop=Math.min(original.length,next.length,Math.max(0,cursor-Math.max(0,diff)))
  while(a<stop && original.charCodeAt(a)===next.charCodeAt(a)) a++
  while(b>a && b+diff>a && original.charCodeAt(b-1)===next.charCodeAt(b+diff-1)) b--
  return {start:a,end:b,text:next.slice(a,b+diff)}
}
class EditBuffer {
  constructor(path,source=null,version=null) {
    this.path=path
    this.version=version
    this.loaded=source!==null
    this.eol=source?.includes('\r\n')?'\r\n':'\n'
    this.source=this.saved=(source||'').replace(/\r\n?/g,'\n')
    this.starts=startsOf(this.source)
    this.undo=[];this.redo=[]
    this.history=[]
    this.view={start:0,end:0,scrollTop:0,scrollLeft:0}
    this.rev=0
    this.breakpoints=new Map()
    this.bookmarks=new Set()
    this.fresh=false
    this.bytes=0
  }
  get dirty(){return this.fresh||this.source!==this.saved}
  get text(){return this.eol==='\n'?this.source:this.source.replaceAll('\n','\r\n')}
  row(pos){return rowOf(this.starts,pos)}
  end(row){return rowEnd(this.source,this.starts,row)}
  line(row){return this.source.slice(this.starts[row],this.end(row))}
  range(line,col=1) {
    const row=bounded(line-1,0,this.starts.length-1)
    return Math.min(this.starts[row]+Math.max(0,col-1),this.end(row))
  }
  snapshot(title,named=false) {
    if(!named&&this.history[0]?.text===this.source)return
    this.history.unshift({title,text:this.source,time:Date.now(),named})
    this.history.length=Math.min(this.history.length,this.source.length>200000?8:40)
  }
  apply(start,end,text,before,after,mode='edit',group=null) {
    const removed=this.source.slice(start,end)
    if(text===removed) return false
    const now=performance.now(), last=this.undo.at(-1)
    const merge=mode==='typing' && last?.mode===mode && now-last.time<680 &&
      !last.removed && !removed && last.start+last.text.length===start &&
      text.length===1 && !/\s/.test(text) && last.text.length<120
    if(merge) {
      last.text+=text; last.after=after;last.time=now
    } else {
      this.undo.push({start,text,removed,before,after,mode,time:now,group})
    }
    this.bytes+=removed.length+text.length
    while(this.undo.length>1 && (this.bytes>8*1024*1024||this.undo.length>1000)){
      const old=this.undo.shift()
      this.bytes-=old.removed.length+old.text.length
    }
    this.redo=[]
    this.mutate(start,end,text)
    return true
  }
  mutate(start,end,text) {
    const first=this.row(start), last=this.row(end)
    const positions=[...this.breakpoints].map(([line,point])=>[this.starts[line-1],point])
    const bookmarks=[...this.bookmarks].map(line=>this.starts[line-1])
    const delta=text.length-(end-start),newStarts=startsOf(text)
    if(newStarts.length===1 && first===last) {
      // Common path. Only downstream offsets change, never the line count.
      if(delta)for(let i=last+1;i<this.starts.length;i++)this.starts[i]+=delta
    } else {
      const tail=this.starts.slice(last+1)
      if(delta)for(let i=0;i<tail.length;i++)tail[i]+=delta
      this.starts=this.starts.slice(0,first+1).concat(newStarts.slice(1).map(n=>n+start),tail)
    }
    this.source=this.source.slice(0,start)+text+this.source.slice(end)
    this.rev++
    markEdit(this,start,end,text.length)
    if(positions.length||bookmarks.length){
      const move=n=>this.row(kernel.move(n||0,start,end,text.length))+1
      this.breakpoints=new Map(positions.map(([n,p])=>[move(n),p]))
      this.bookmarks=new Set(bookmarks.map(move))
    }
  }
  rewind(forward=false) {
    const from=forward?this.redo:this.undo, to=forward?this.undo:this.redo
    const record=from.pop()
    if(!record)return null
    const {start,text,removed,before,after}=record
    this.mutate(start,start+(forward?removed:text).length,forward?text:removed)
    record.time=-1e5
    to.push(record)
    return forward?after:before
  }
}

// Folds project a range of complete source lines into a single line. The
// real document and compiler always see everything, including hidden text.
function projectText(doc,folds) {
  const items=[]
  let from=0, skipped=0
  const values=[]
  for(const [row,last] of [...folds].sort((a,b)=>a[0]-b[0])){
    if(row>=last||last>=doc.starts.length)continue
    const start=doc.end(row),end=doc.end(last)
    if(start<from)continue
    items.push({row,last,start,end,view:start-skipped})
    values.push(doc.source.slice(from,start))
    skipped+=end-start
    from=end
  }
  if(!items.length)return {text:doc.source,starts:doc.starts,real:n=>n,visible:n=>n,items}
  const text=values.join('')+doc.source.slice(from)
  return {
    text,starts:startsOf(text),items,
    real(n) {let offset=0;for(const item of items){if(item.view>=n) break;offset+=item.end-item.start}return n+offset},
    visible(n) {let offset=0;for(const item of items){if(item.start>=n) break;if(item.end>=n)return item.view;offset+=item.end-item.start}return n-offset}
  }
}
