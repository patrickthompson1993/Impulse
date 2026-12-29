// SPDX-License-Identifier: Apache-2.0
// Exercise the actual packaged JavaScript bridge, Cradle compiler and Rust file
// engine in Chromium. Only the WebView2 transport and native dialogs are stand-ins.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {chromium} from 'playwright'

const read=path=>readFileSync(path,'utf8')
const root=mkdtempSync(join(tmpdir(),'impulse-windows-test-'))
const project=join(root,'Project Space')
mkdirSync(project)
const sample=join(project,'Hello.cradle')
const original=read('examples/Arrows.cradle').replace(/\r\n?/g,'\n')
writeFileSync(sample,original.replace(/\n/g,'\r\n'))
writeFileSync(join(project,'Helper.java'),'class Helper {}')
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
const deliver=data=>p.evaluate(data=>window.receiveFromHost({data}),data)
createInterface({input:fixture.stdout}).on('line',line=>{
  const msg=JSON.parse(line)
  const reply=pending.get(msg.id)
  if(!reply)return errors.push('Unknown request id '+msg.id)
  pending.delete(msg.id)
  reply(msg)
})
const ask=async input=>{
  sent.push(input)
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
  assert.deepEqual(errors,[])
  console.log('Windows transport passed with Chromium, real Cradle worker and Rust files. Verified shortcuts, tests, completion, CRLF, guards, refresh and recovery.')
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
