// Shared by the native Git conflict editor and independent Relay histories.
// Line endings stay attached to the original text, including a missing final LF.
const MergeText=(()=>{
  const lines=s=>s.match(/[^\n]*\n|[^\n]+$/g)||[]
  function edits(a,b){
    let left=0,endA=a.length,endB=b.length
    while(left<endA&&left<endB&&a[left]===b[left])left++
    while(left<endA&&left<endB&&a[endA-1]===b[endB-1]){endA--;endB--}
    const height=endA-left,width=endB-left
    if(!height&&!width)return []
    if(!height||!width||height*width>1500000)
      return [{from:left,to:endA,add:b.slice(left,endB)}]
    // The matrix is bounded. For a large unmatched region prefer a single
    // conservative choice to blocking the UI or guessing hunk boundaries.
    const stride=width+1,m=new Uint32Array((height+1)*stride)
    for(let i=height-1;i>=0;i--)for(let j=width-1;j>=0;j--){
      const n=i*stride+j
      m[n]=a[i+left]===b[j+left]?m[n+stride+1]+1:Math.max(m[n+1],m[n+stride])
    }
    let i=0,j=0
    const out=[]
    while(i<height||j<width){
      if(i<height&&j<width&&a[i+left]===b[j+left]){i++;j++;continue}
      const from=i,start=j
      do{
        if(j===width||i<height&&m[i*stride+j+stride]>=m[i*stride+j+1])i++
        else j++
      }while((i<height||j<width)&&(i===height||j===width||a[i+left]!==b[j+left]))
      out.push({from:from+left,to:i+left,add:b.slice(start+left,j+left)})
    }
    return out
  }
  function merge(base,ours,theirs,detail=false){
    if(ours===theirs)return [{text:ours}]
    if(!detail&&ours===base)return [{text:theirs}]
    if(!detail&&theirs===base)return [{text:ours}]
    if([base,ours,theirs].some(x=>x==null))return [{base,ours,theirs,line:1}]
    const a=lines(base)
    const changes=[...edits(a,lines(ours)).map(e=>({...e,side:'ours'})),
      ...edits(a,lines(theirs)).map(e=>({...e,side:'theirs'}))].sort((x,y)=>x.from-y.from||x.to-y.to)
    const pieces=[]
    let pos=0
    for(let i=0;i<changes.length;){
      const begin=i,from=changes[i].from
      let end=changes[i++].to
      while(i<changes.length&&(changes[i].from<end||
        from===end&&changes[i].from===from&&changes[i].to===end))
        end=Math.max(end,changes[i++].to)
      if(from>pos)pieces.push({text:a.slice(pos,from).join('')})
      function portion(side){
        let text='',at=from
        for(let n=begin;n<i;n++){
          const c=changes[n]
          if(c.side!==side)continue
          text+=a.slice(at,c.from).join('')+c.add.join('')
          at=c.to
        }
        return text+a.slice(at,end).join('')
      }
      const x=portion('ours'),y=portion('theirs'),was=a.slice(from,end).join('')
      if(x===y||x===was||y===was)pieces.push({text:x===was?y:x,...(detail?{left:x,right:y}: {})})
      else pieces.push({base:was,ours:x,theirs:y,line:from+1})
      pos=end
    }
    if(pos<a.length)pieces.push({text:a.slice(pos).join('')})
    return pieces
  }
  return {merge,lines,edits}
})()
if(typeof module!=='undefined'&&module.exports)module.exports=MergeText
