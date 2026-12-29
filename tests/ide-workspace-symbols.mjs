// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

const path=resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))
const marker='window.cradleWorkbench=Object.freeze('
const html=(await readFile(path,'utf8')).replace(marker,
  'window.fixture={S,workspaceSymbols,palette,openDoc,invalidateFileSearch,projectSearchState};'+marker)
assert.ok(html.includes('window.fixture='))
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
const count=10000
try{
  const p=await browser.newPage({viewport:{width:1370,height:840},reducedMotion:'reduce'})
  p.setDefaultTimeout(9000)
  const errors=[]
  p.on('pageerror',e=>errors.push(e.message))
  await p.route('**/*',r=>r.fulfill({contentType:'text/html',body:html}))
  await p.addInitScript(count=>{
    const sample={
      'START.txt':'Open symbol search',
      'Monitor.cradle':'// 🚀 class SkipMe {\nrecord Shape { time: number }\nclass Gauge(private tick: number) {\n  healthy = () -> bool -> {\n    let privateLocal = "}}//"\n    return true\n  }\n}\n@p 4 * 2 -> force\ntest "running 🚀" { true }',
      'Stack.java':'class JavaReport { static int headline(int n){return n + 1;} }',
      'Nest.kt':'class KotlinReport { fun lineCount(): Int = 1 }',
      'data.py':'# def Fake():\ndef nearbyList():\n  return 4\n'
    }
    const docs=Array.from({length:count},(_,i)=>({path:'lib/unit'+i+'.cradle',size:47,diskStamp:'old'}))
    const files=[...Object.entries(sample).map(([path,s])=>({path,size:s.length,diskStamp:'old'})),...docs,
      {path:'giant.cradle',size:2097152,diskStamp:'old'}]
    window.disk={reads:[],hold:true,edited:false,started:0}
    const read=path=>{
      disk.reads.push(path)
      const i=Number(path.match(/unit(\d+)/)?.[1])
      const name=path==='lib/unit71.cradle'&&disk.edited?'NewMotion':'Motion'+i
      return {path,text:sample[path]||'const '+name+' = (x: number) -> number -> x + 1\n',version:name,diskStamp:'old'}
    }
    window.cradleIDE={platform:'windows',capabilities:['files'],async request(op,args={}){
      if(op==='workspace')return {root:'C:\\Search',name:'Search',path:files[0].path,files,folders:['lib']}
      if(op==='read')return read(args.path)
      if(op==='readBatch'){
        disk.started++
        while(disk.hold)await new Promise(r=>setTimeout(r,8))
        return {files:args.paths.map(read)}
      }
      throw Error('Unexpected operation '+op)
    }}
  },count)
  await p.goto('http://localhost/IDE.html')
  await p.waitForFunction(()=>window.cradleWorkbench?.ready)
  const modal=p.locator('#dialog')
  const term=modal.locator('.lookup input')
  const status=modal.locator('.symbolIndex')
  const press=k=>p.keyboard.press(k)
  const matches=modal.locator('.match')
  const scan=async()=>{await p.evaluate(()=>fixture.palette('symbol'));await term.waitFor()}
  const settle=async()=>{await status.getByText(/indexed/).waitFor()}
  const expect=async(q,path)=>{
    await term.fill('@'+q)
    await matches.first().waitFor()
    assert.ok((await matches.first().innerText()).includes(path),await matches.first().innerText())
  }
  const txt=async()=>p.locator('.pane.focused .ink').evaluate(d=>d.value.slice(d.selectionStart,d.selectionEnd))
  await p.evaluate(()=>fixture.palette('quick'))
  await term.fill('unit443')
  await matches.first().waitFor()
  assert.equal(await p.evaluate(()=>disk.started),0)
  await term.fill('@Motion9999')
  await p.waitForFunction(()=>disk.started>0)
  await status.getByText('Pause').click()
  await p.evaluate(()=>disk.hold=false)
  const t=Date.now()
  await status.getByText('Resume').click()
  await settle()
  const cold=Date.now()-t
  assert.match(await status.innerText(),/10003 indexed · 1 skipped/)
  await expect('Motion9999','unit9999.cradle')
  assert.equal(await p.evaluate(()=>[...fixture.S.space.docs.values()].filter(d=>d.loaded).length),1)
  assert.equal(await p.evaluate(()=>disk.reads.includes('giant.cradle')),false)
  for(const q of ['Shape','healthy','force','running 🚀'])await expect(q,'Monitor.cradle')
  await expect('headline','Stack.java')
  await expect('lineCount','Nest.kt')
  for(const q of ['SkipMe','privateLocal','nearbyList']){
    await term.fill('@'+q)
    assert.equal(await matches.count(),0)
  }
  await expect('healthy','Monitor.cradle')
  await press('Enter')
  await p.waitForFunction(()=>fixture.S.active.doc.path==='Monitor.cradle')
  assert.equal(await txt(),'healthy')
  await p.evaluate(()=>{disk.reads.length=0;fixture.projectSearchState().recent.clear()})
  const t2=Date.now()
  await scan();await settle()
  const warm=Date.now()-t2
  assert.deepEqual(await p.evaluate(()=>disk.reads),[])
  await press('Escape')
  await p.evaluate(()=>{
    disk.edited=true
    fixture.invalidateFileSearch(fixture.S.space,['lib/unit71.cradle'],true)
  })
  await scan();await settle()
  assert.deepEqual(await p.evaluate(()=>disk.reads),['lib/unit71.cradle'])
  await expect('NewMotion','unit71.cradle')
  await press('Escape')
  await p.evaluate(()=>cradleWorkbench.dispatch('plugins'))
  await modal.locator('.plLink').filter({hasText:'Python Lens'}).first().click()
  await modal.getByRole('button',{name:'Review & install'}).click()
  await modal.getByRole('button',{name:'Install plugin'}).click()
  await modal.getByRole('button',{name:'Disable',exact:true}).waitFor()
  await press('Escape')
  await scan();await settle()
  await expect('nearbyList','data.py')
  await press('Enter')
  await p.waitForFunction(()=>fixture.S.active.doc.path==='data.py')
  assert.equal(await txt(),'nearbyList')
  assert.deepEqual(errors,[])
  console.log('Workspace symbols PASS',{count,cold,warm,changedReads:1})
}finally{await browser.close()}
