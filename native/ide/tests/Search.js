// Installed only in a throwaway bundle by Search.py. The host reads actual
// files through WKWebView and Swift, with no fake bridge or altered results.
;(async()=>{
  const find=s=>document.querySelector(s)
  const until=async(test,label)=>{
    if(test())return
    await new Promise((resolve,reject)=>{
      const done=()=>{
        if(!test())return
        observer.disconnect();clearTimeout(timer);clearInterval(poll);resolve()
      }
      const observer=new MutationObserver(done)
      observer.observe(document.body,{childList:true,subtree:true,attributes:true})
      const poll=setInterval(done,25)
      const timer=setTimeout(()=>{
        observer.disconnect();clearInterval(poll)
        reject(Error(label+' · '+(find('.searchProject>small')?.textContent||'')+' '+find('.searchProject input')?.value))
      },14500)
    })
  }
  const set=(node,value)=>{
    node.value=value
    node.dispatchEvent(new Event('input',{bubbles:true}))
    node.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))
  }
  try{
    await until(()=>window.fixtureWorkbench?.ready,'editor')
    await window.fixtureWorkbench.dispatch('search')
    await until(()=>find('.searchProject input[aria-label="Find in files"]'),'query field')
    const start=performance.now()
    set(find('.searchProject input[aria-label="Find in files"]'),'Push')
    await until(()=>find('.searchProject>small').textContent==='10000 results in 10000 files'&&
      document.querySelectorAll('.hitFile .hit').length===100,'all 10,000 matches')
    const cold=Math.round(performance.now()-start)
    const page=performance.now()
    set(find('.searchProject input[aria-label="Search results page"]'),'100')
    const end=()=>find('.hitFile .hit[title="Relay9999.txt:2"]')
    await until(end,'last page')
    const last=Math.round(performance.now()-page)
    end().click()
    await until(()=>find('.pane.focused .ink').value.endsWith('Push 9999\n'),'last file')
    const ink=find('.pane.focused .ink')
    await until(()=>ink.value.slice(ink.selectionStart,ink.selectionEnd)==='Push','selection')
    document.title='SEARCH PASS · 10,000 × 1,812 bytes · first search '+cold+' ms · last page '+last+' ms'
  }catch(error){
    document.title='SEARCH FAIL '+error.message+' '+(find('#notice')?.textContent||'')
  }finally{
    window.cradleWorkbench=window.fixtureWorkbench||{ready:true}
  }
})()
