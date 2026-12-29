// SPDX-License-Identifier: Apache-2.0
// Exercise the actual packaged JavaScript bridge, Cradle compiler and Rust file
// engine in Chromium. Only the WebView2 transport and native dialogs are stand-ins.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {chromium} from 'playwright'

const read=path=>readFileSync(path,'utf8')
const root=realpathSync.native(mkdtempSync(join(tmpdir(),'impulse-windows-test-')))
const project=join(root,'Project Space')
mkdirSync(project)
const sample=join(project,'Hello.cradle')
const original=read('examples/Arrows.cradle').replace(/\r\n?/g,'\n')
writeFileSync(sample,original.replace(/\n/g,'\r\n'))
const checkJvm=process.env.IMPULSE_WINDOWS_TEST_JVM==='1'
const marks={
  'Hello.cradle':'cradle','RelayTest.cradle':'cradle','Latest.cradle':'cradle',
  'Helper.java':'java','Start.kt':'kotlin','build.gradle.kts':'gradle',
  'cradle.json':'manifest','package.json':'package','App.tsx':'tsx','README.md':'readme',
  'test.ps1':'powershell','theme.css':'css','notes.txt':'text'
}
if(checkJvm){delete marks['Start.kt'];delete marks['build.gradle.kts']}
for(const name of Object.keys(marks))if(name!=='Hello.cradle'){
  const text=name==='cradle.json'?JSON.stringify({projects:{hello:'Hello.cradle'}})
    :name.endsWith('.json')?'{}':name==='Helper.java'?'public class Helper {public static void main(String[] args){System.out.println("Windows host score: "+6*7);}}':''
  writeFileSync(join(project,name),text)
}
const fixture=spawn('cargo',['run','--quiet','--locked','--manifest-path','native/windows/Cargo.toml',
  '--example','fixture','--',root],{stdio:['pipe','pipe','inherit']})
const ended=once(fixture,'close')
const url='https://impulse.invalid/index.html'
const html=read(process.env.CRADLE_IDE||'dist/IDE.html').replace('</head>',()=>'<script>'+read('native/windows/bridge.js')+'</script></head>')
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
const errors=[], sent=[], confirms=[], pending=new Map()
const p=await browser.newPage({viewport:{width:1450,height:900},reducedMotion:'reduce'})
p.setDefaultTimeout(9000)
p.on('pageerror',e=>errors.push(e.message))
p.on('console',e=>{if(e.type()==='error')errors.push(e.text().slice(0,220))})
let deliveries=Promise.resolve()
const deliver=data=>deliveries=deliveries.then(()=>p.evaluate(data=>window.receiveFromHost({data}),data))
createInterface({input:fixture.stdout}).on('line',line=>{
  const msg=JSON.parse(line)
  if(msg.event)return void deliver(msg).catch(err=>errors.push(err.message))
  const reply=pending.get(msg.id)
  if(!reply)return errors.push('Unknown request id '+msg.id)
  pending.delete(msg.id)
  reply(msg)
})
let failOpening=false
const ask=async input=>{
  sent.push(input)
  if(failOpening&&input.op==='workspace'&&!input.args.root)
    return deliver({id:input.id,error:'The selected folder has moved.'})
  if(input.op==='confirmClose'){confirms.push(input.args.clean);return}
  const data=await new Promise(resolve=>{
    pending.set(input.id,resolve)
    fixture.stdin.write(JSON.stringify(input)+'\n')
  })
  await deliver(data)
}
const K=k=>p.keyboard.press(k)
const ink=p.locator('.ink').first()
const sourceIs=text=>p.waitForFunction(expected=>document.querySelector('.ink')?.value===expected,text)
const ready=()=>p.waitForFunction(()=>window.cradleWorkbench?.ready,null,{timeout:45000})
try{
  await p.exposeFunction('postToHost',ask)
  await p.addInitScript(()=>{
    window.seen=[]
    addEventListener('impulse-jvm',e=>window.seen.push(e.detail))
    window.chrome??={}
    window.chrome.webview={
      postMessage:message=>{window.postToHost(message)},
      addEventListener:(type,handler)=>{if(type==='message')window.receiveFromHost=handler}
    }
  })
  await p.route('**/*',route=>route.request().url()===url
    ?route.fulfill({contentType:'text/html;charset=utf-8',body:html}):route.abort())
  await p.goto(url)
  await ready()
  await sourceIs(original)
  assert.equal(await p.evaluate(()=>window.cradleIDE.platform),'windows')
  await p.waitForFunction(()=>document.title.includes('Hello.cradle'))
  assert.ok(sent.some(m=>m.op==='title'&&m.args.title.includes('Hello.cradle')))
  assert.equal(await p.locator('.tabLabel svg').count(),1)
  for(const [name,mark] of Object.entries(marks)){
    const icon=p.locator('.treeEntry[data-doc="'+name+'"] .fileMark')
    assert.equal(await icon.getAttribute('data-file-icon'),mark,name)
    if(mark==='cradle')assert.equal(await icon.locator('g').count(),Number(name==='RelayTest.cradle'),name)
  }
  for(const [name,mark] of [['Helper.java','java'],['Hello.cradle','cradle']]){
    await p.locator('.treeEntry[data-doc="'+name+'"]').click()
    await p.locator('.tab.active[data-doc="'+name+'"] .fileMark[data-file-icon="'+mark+'"]').waitFor()
    assert.equal(await p.locator('.crumbPart .fileMark').first().getAttribute('data-file-icon'),mark)
    if(checkJvm&&name==='Helper.java'){
      for(const action of ['jvmSync','run']){
        await p.evaluate(action=>{window.seen=[];window.cradleWorkbench.dispatch(action)},action)
        await p.waitForFunction(()=>window.seen.some(e=>e.event==='end'),null,{timeout:30000})
        const seen=await p.evaluate(()=>window.seen)
        const spec=sent.filter(m=>m.op==='jvmStart').at(-1).args
        assert.equal(spec.engine,'javac')
        assert.equal(spec.action,action==='jvmSync'?'sync':'run')
        assert.equal(seen.at(-1).code,0,JSON.stringify(seen).slice(-700))
        if(action==='jvmSync')assert.ok(seen.some(e=>e.event==='symbols'))
        else await p.getByText(/Windows host score: 42/).first().waitFor()
      }
      console.log('Windows bridge editor sync, Java compiler symbol packets and Run output verified.')
    }
  }
  await sourceIs(original)
  await ink.focus()
  await K('Control+Shift+p')
  await p.locator('#dialog[open]').waitFor()
  await K('Escape')
  await ink.focus()
  await K('Control+Shift+Enter')
  await p.getByText('3 of 3 passed',{exact:false}).first().waitFor()
  await ink.evaluate(t=>{t.focus();t.selectionStart=t.selectionEnd=t.value.length})
  await p.keyboard.insertText('\nconst extra = dou')
  await K('Control+Space')
  await p.locator('#suggest').getByText('double',{exact:false}).first().waitFor()
  await K('Escape')
  await deliver({event:'close'})
  await p.waitForFunction(()=>document.title.startsWith('●'))
  assert.deepEqual(confirms,[false])
  const modified=original+'\n// Saved from Impulse — ✓\n'
  await ink.fill(modified)
  await K('Control+s')
  await p.waitForFunction(()=>!document.title.startsWith('●'))
  assert.equal(read(sample),modified.replace(/\n/g,'\r\n'))
  assert.equal(sent.filter(m=>m.op==='save').length,1)
  await deliver({event:'close'})
  assert.deepEqual(confirms,[false,true])
  const other=modified+'// External save\n'
  writeFileSync(sample,other)
  await deliver({event:'cradle-change',detail:{root:project,changes:['Hello.cradle']}})
  await sourceIs(other)
  await ink.fill(other+'// Local work\n')
  const newer=other+'// Another editor\n'
  writeFileSync(sample,newer)
  await K('Control+s')
  await p.getByText(/changed on disk|changed outside|different version|changed since|changed in another/i).first().waitFor()
  assert.equal(read(sample),newer)
  assert.equal(await ink.inputValue(),other+'// Local work\n')
  const request=(op,args)=>p.evaluate(([op,args])=>window.cradleIDE.request(op,args),[op,args])
  await assert.rejects(request('read',{root:project,path:'../private.cradle'}))
  await assert.rejects(request('read',{root:root,path:'Hello.cradle'}))
  await request('save',{root:project,path:'Temporary.cradle',text:original,version:null})
  const {version}=await request('stat',{root:project,path:'Temporary.cradle'})
  const removed=await request('trash',{root:project,path:'Temporary.cradle',version})
  assert.ok(removed.undoToken)
  await request('restore',{root:project,token:removed.undoToken})
  assert.equal(read(join(project,'Temporary.cradle')),original)
  failOpening=true
  await p.reload()
  await ready()
  const fallback=p.locator('#dialog[open]')
  await fallback.getByText('Could not open the requested project',{exact:true}).waitFor()
  assert.match(await fallback.innerText(),/selected folder has moved/)
  await fallback.getByRole('button',{name:'Choose a folder'}).click()
  await fallback.waitFor({state:'hidden'})
  assert.ok(sent.some(m=>m.op==='openFolder'))
  assert.deepEqual(errors,[])
  console.log('Windows transport passed with Chromium, real Cradle worker and Rust files. Verified path launch and recovery, file icons, shortcuts, tests, completion, CRLF, guards and refresh.')
}catch(e){
  console.error('Bridge operations:',[...new Set(sent.map(m=>m.op))].join(', '),errors.slice(0,3))
  console.error((await p.locator('body').innerText()).slice(-450))
  throw e
}finally{
  fixture.stdin.end()
  await browser.close()
  await ended
  rmSync(root,{force:true,recursive:true})
}
