// SPDX-License-Identifier: Apache-2.0
// The screen is data. It has no access to the host, clipboard or DOM.
// Write-only escape sequences (including OSC 52) are consumed as inert text.
// Bounds on lines, columns and control parameters also apply to inactive tabs.
class TerminalBuffer {
  constructor(cols=80,rows=24){
    this.cols=cols;this.rows=rows;this.serial=0;this.history=[];this.base=0
    this.reset()
  }
  reset(){
    this.x=this.y=0;this.top=0;this.bottom=this.rows-1
    this.page=Array.from({length:this.rows},()=>this.line())
    this.mode='';this.params='';this.saved=[0,0];this.style={}
    this.alternate=null;this.bracketed=false;this.application=false
    this.wrap=true;this.visible=true;this.origin=false;this.insert=false
  }
  line(){return {cells:[],rev:++this.serial}}
  get length(){return this.history.length+this.rows}
  get cursor(){return this.history.length+this.y}
  at(row){return row<this.history.length?this.history[row]:this.page[row-this.history.length]}
  resize(cols,rows){
    if(this.cols===cols&&this.rows===rows)return
    // Preserve the cursor and its most recent context when resizing the dock.
    const adapt=(s,primary)=>{
      while(s.page.length>rows){
        if(s.y<rows)s.page.pop()
        else{
          const removed=s.page.shift()
          if(primary)this.remember(removed)
          s.y--
        }
      }
      while(s.page.length<rows)s.page.push(this.line())
      if(cols<this.cols)for(const l of s.page)if(l.cells.length>cols){
        l.cells.length=cols;l.rev=++this.serial
      }
      s.x=Math.min(cols-1,s.x)
    }
    adapt(this,!this.alternate)
    if(this.alternate)adapt(this.alternate,true)
    this.cols=cols;this.rows=rows;this.top=0;this.bottom=rows-1
  }
  remember(row){
    const target=this.alternate?.history||this.history
    target.push(row)
    // Bound the cost even on a 500-column display.
    if(target.length>2400){
      target.splice(0,200)
      if(this.alternate)this.alternate.base+=200
      else this.base+=200
    }
  }
  clearHistory(){this.base+=this.history.length;this.history.length=0}
  scroll(amount){
    const n=Math.min(this.bottom-this.top+1,Math.abs(amount))
    if(amount>0){
      const lines=this.page.splice(this.top,n)
      if(!this.alternate&&this.top===0&&this.bottom===this.rows-1)for(const l of lines)this.remember(l)
      this.page.splice(this.bottom-n+1,0,...Array.from({length:n},()=>this.line()))
    }else{
      this.page.splice(this.bottom-n+1,n)
      this.page.splice(this.top,0,...Array.from({length:n},()=>this.line()))
    }
  }
  move(x,y){
    this.x=Math.max(0,Math.min(x,this.cols-1))
    this.y=Math.max(this.origin?this.top:0,Math.min(y,this.origin?this.bottom:this.rows-1))
  }
  linefeed(){
    if(this.y===this.bottom)this.scroll(1)
    else this.y=Math.min(this.rows-1,this.y+1)
  }
  erase(y,a,b){
    const line=this.page[y]
    if(!line)return
    const last=Math.min(b,this.cols)
    if(last===this.cols&&this.style.bg==null)line.cells.length=Math.min(a,line.cells.length)
    else for(let i=a;i<last;i++)line.cells[i]=this.style.bg==null?undefined:{text:' ',style:this.style}
    line.rev=++this.serial
  }
  character(char){
    const cp=char.codePointAt(0)
    if(cp>=768&&(/\p{Mark}/u.test(char)||cp===0x200d)){
      const l=this.page[this.y]
      let at=this.x-1
      if(l.cells[at]?.tail)at--
      const cell=l.cells[at]
      if(cell&&cell.text.length<32){cell.text+=char;l.rev=++this.serial}
      return
    }
    const wide=cp>=0x1100&&(cp<=0x115f||cp>=0x2e80&&cp<=0xa4cf||cp>=0xac00&&cp<=0xd7a3||
      cp>=0xf900&&cp<=0xfaff||cp>=0xff01&&cp<=0xff60||cp>=0x1f300&&cp<=0x1faff||cp>=0x20000&&cp<=0x3fffd)
    const width=wide?2:1
    if(this.x+width>this.cols){
      if(this.wrap){this.x=0;this.linefeed()}
      else this.x=this.cols-width
    }
    const l=this.page[this.y],c=l.cells
    if(this.insert){c.splice(this.x,0,...Array(width));if(c.length>this.cols)c.length=this.cols}
    if(c[this.x]?.tail)c[this.x-1]=undefined
    if(c[this.x+width]?.tail)c[this.x+width]=undefined
    c[this.x++]={text:char,style:this.style}
    if(wide)c[this.x++]={tail:true,text:'',style:this.style}
    l.rev=++this.serial
  }
  write(string){
    for(const c of string){
      if(this.mode==='string'||this.mode==='endString'){
        if(c==='\x07'||c==='\x9c'||c==='\\'&&this.mode==='endString')this.mode=''
        else this.mode=c==='\x1b'?'endString':'string'
        continue
      }
      if(c==='\x1b'){this.mode='esc';continue}
      if(c==='\x18'||c==='\x1a'){this.mode='';continue}
      if(this.mode==='esc'){
        this.mode=''
        if(c==='['){this.mode='csi';this.params=''}
        else if(']P^_X'.includes(c))this.mode='string'
        else if('()*+%#'.includes(c))this.mode='charset'
        else if(c==='7')this.saved=[this.x,this.y]
        else if(c==='8')this.move(...this.saved)
        else if(c==='c')this.reset()
        else if(c==='D')this.linefeed()
        else if(c==='E'){this.x=0;this.linefeed()}
        else if(c==='M'){if(this.y===this.top)this.scroll(-1);else this.move(this.x,this.y-1)}
        else if(c==='='||c==='>')this.application=c==='='
        continue
      }
      if(this.mode==='charset'){this.mode='';continue}
      if(this.mode==='csi'||this.mode==='skip'){
        if(c>='@'&&c<='~'){
          if(this.mode==='csi')this.control(c,this.params)
          this.mode=''
        }else if(this.params.length<96)this.params+=c
        else this.mode='skip'
        continue
      }
      if(c==='\n'||c==='\v'||c==='\f')this.linefeed()
      else if(c==='\r')this.x=0
      else if(c==='\b')this.x=Math.max(0,this.x-1)
      else if(c==='\t')this.x=Math.min(this.cols-1,this.x+8-this.x%8)
      else if(c>=' '&&(c<'\x7f'||c>='\xa0'))this.character(c)
    }
  }
  control(code,raw){
    const special=raw.startsWith('?')
    if(!/^\??[\d;:]*$/.test(raw))return
    const p=raw.slice(special?1:0).split(/[;:]/).map(v=>Math.min(65535,Number(v)||0))
    const a=p[0],n=a||1,x=Math.min(this.x,this.cols-1),y=this.y
    const home=this.origin?this.top:0
    if(special&&code!=='h'&&code!=='l')return
    switch(code){
      case 'A':this.move(x,y-n);break
      case 'B':case 'e':this.move(x,y+n);break
      case 'C':case 'a':this.move(x+n,y);break
      case 'D':this.move(x-n,y);break
      case 'E':this.move(0,y+n);break
      case 'F':this.move(0,y-n);break
      case 'G':case '\x60':this.move(n-1,y);break
      case 'H':case 'f':this.move((p[1]||1)-1,home+n-1);break
      case 'd':this.move(x,home+n-1);break
      case 's':this.saved=[x,y];break
      case 'u':this.move(...this.saved);break
      case 'J':
        if(a===3)this.clearHistory()
        else if(a<=2){
          for(let i=a===0?y:0;i<(a===1?y+1:this.rows);i++)
            this.erase(i,(a===0&&i===y)?x:0,(a===1&&i===y)?x+1:this.cols)
        }
        break
      case 'K':this.erase(y,a===0?x:0,a===1?x+1:this.cols);break
      case 'X':this.erase(y,x,x+n);break
      case 'P':case '@':{
        const line=this.page[y],cells=line.cells
        if(code==='P')cells.splice(x,n)
        else{
          while(cells.length<x)cells.push(undefined)
          cells.splice(x,0,...Array(Math.min(n,this.cols-x)))
          if(cells.length>this.cols)cells.length=this.cols
        }
        line.rev=++this.serial;break
      }
      case 'L':case 'M':
        if(y>=this.top&&y<=this.bottom){
          const old=this.top;this.top=y;this.scroll(code==='L'?-n:n);this.top=old
        }
        break
      case 'S':case 'T':this.scroll(code==='S'?n:-n);break
      case 'r':{
        const last=p[1]||this.rows
        if(n<last&&last<=this.rows){this.top=n-1;this.bottom=last-1;this.move(0,this.origin?this.top:0)}
        break
      }
      case 'm':this.attributes(p);break
      case 'h':case 'l':
        for(const v of p){
          const enabled=code==='h'
          if(!special){if(v===4)this.insert=enabled;continue}
          if(v===1)this.application=enabled
          if(v===6){this.origin=enabled;this.move(0,enabled?this.top:0)}
          if(v===7)this.wrap=enabled
          if(v===25)this.visible=enabled
          if(v===2004)this.bracketed=enabled
          if(v===47||v===1047||v===1049)this.swapScreen(enabled)
        }
        break
    }
  }
  swapScreen(active){
    if(!!this.alternate===active)return
    if(active){
      const {page,history,x,y,style,base,saved}=this
      this.alternate={page,history,x,y,style,base,saved}
      this.page=Array.from({length:this.rows},()=>this.line())
      this.history=[];this.saved=[0,0];this.style={};this.base=this.x=this.y=0
    }else{
      Object.assign(this,this.alternate)
      this.alternate=null
    }
    this.top=0;this.bottom=this.rows-1
  }
  attributes(p){
    let s={...this.style}
    for(let i=0;i<p.length;i++){
      const a=p[i]
      if(a===0)s={}
      else if(a===1||a===2||a===22){s.bold=a===1;s.faint=a===2}
      else if(a===3||a===23)s.italic=a===3
      else if(a===4||a===24)s.under=a===4
      else if(a===7||a===27)s.inverse=a===7
      else if(a===9||a===29)s.strike=a===9
      else if(a===39||a===49)delete s[a===39?'fg':'bg']
      else if(a>=30&&a<=37||a>=90&&a<=97)s.fg=a>=90?a-82:a-30
      else if(a>=40&&a<=47||a>=100&&a<=107)s.bg=a>=100?a-92:a-40
      else if(a===38||a===48){
        const key=a===38?'fg':'bg',spec=p[++i]
        if(spec===5&&i+1<p.length)s[key]=Math.min(255,p[++i])
        else if(spec===2&&i+3<p.length){
          s[key]='rgb('+p.slice(i+1,i+4).map(n=>Math.min(255,n)).join(',')+')'
          i+=3
        }
      }
    }
    this.style=s
  }
  text(){return this.history.concat(this.page).map(l=>Array.from(l.cells,c=>c?.text??' ').join('')).join('\n')}
}
if(typeof module!=='undefined'&&module.exports)module.exports=TerminalBuffer
