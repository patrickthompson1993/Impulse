// SPDX-License-Identifier: Apache-2.0
// Exercise screen semantics and the full UI with a recording transport. The
// companion Swift and WKWebView fixtures use a real PTY on macOS.
import assert from 'node:assert/strict'
import {dirname,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createRequire} from 'node:module'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'
const require=createRequire(import.meta.url)
const TerminalBuffer=require('../examples/IDE/host/terminal-buffer.js')
const b=new TerminalBuffer(20,3)
b.write('abc\rX\x1b[2C \x1b[38;2;4;5;6mλ\x1b[0m')
assert.equal(b.text().trim(),'Xbc λ')
assert.equal(b.at(0).cells[4].style.fg,'rgb(4,5,6)')
b.write('\x1b[?1049h\x1b[2;5HX\x1b[1D\x1b[1@a')
assert.equal(b.text().trim(),'aX')
b.write('\x1b[?1049l')
assert.equal(b.text().trim(),'Xbc λ')
b.write('\r\n\x1b]52;c;ignore\x07e\u0301界\x1bPignored\x1b\\!\x1b[?2004h')
assert.ok(b.text().includes('é界!'))
assert.ok(b.bracketed)
b.write('\x1b[2J\x1b[Hone\r\ntwo\r\nthree\r\nfour')
assert.equal(b.text(),'one\ntwo\nthree\nfour')
b.write('\x1b[3J')
assert.equal(b.text(),'two\nthree\nfour')
b.write('\x1b[2;3r\x1b[3;1H\n')
assert.equal(b.text(),'two\nfour\n')
b.write('\x1b[r\x1b[1;1H\x1b[2K')
assert.equal(b.text(),'\nfour\n')
b.resize(100,40)
for(let i=0;i<5000;i++)b.write(i+'\r\n')
assert.ok(b.history.length<=2400)
assert.ok(b.text().includes('4999'))
b.write('\x1b['+'5'.repeat(2000)+'mOK')
assert.ok(b.text().includes('OK'))
const url=pathToFileURL(resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))).href
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
try{
  const p=await browser.newPage({offline:true,viewport:{width:1400,height:900}})
  const errors=[]
  p.on('pageerror',e=>errors.push(e.message))
  p.setDefaultTimeout(5000)
  const call=id=>p.evaluate(x=>cradleWorkbench.dispatch(x),id)
  const boot=async()=>{await p.goto(url);await p.waitForFunction(()=>window.cradleWorkbench?.ready)}
  await boot()
  await call('newShell')
  assert.match(await p.locator('#notice').innerText(),/folder in Impulse for Mac/)
  await p.addInitScript(()=>{
    window.sent=[]
    window.cradleIDE={request:async(op,args)=>{
      if(op==='workspace')return {name:'Local',root:'/fixture',path:'Test.cradle',files:[{path:'Test.cradle',size:49}]}
      if(op==='read')return {text:'const id = (x: number) -> number -> x\n',version:'A'}
      if(op.startsWith('shell'))sent.push({op,...args})
      return true
    }}
  })
  await p.goto('about:blank')
  await boot()
  const log=()=>p.evaluate(()=>sent)
  const launch=()=>p.getByRole('button',{name:'New shell',exact:true}).first().click()
  const bytes=(id,data)=>p.evaluate(d=>dispatchEvent(new CustomEvent('impulse-shell',{detail:d})),{event:'data',id,bytes:Buffer.from(data).toString('base64')})
  const paste=text=>p.evaluate(text=>{
    const clipboardData=new DataTransfer()
    clipboardData.setData('text/plain',text)
    document.querySelector('.ptyInput').dispatchEvent(new ClipboardEvent('paste',{clipboardData,cancelable:true,bubbles:true}))
  },text)
  await call('terminal')
  assert.deepEqual(await log(),[])
  await launch()
  const [s]=await log()
  assert.equal(s.op,'shellStart');assert.equal(s.root,'/fixture');assert.ok(s.rows>2)
  const input=p.getByLabel('Shell input'),out=p.getByRole('log',{name:'Terminal output',exact:true})
  await bytes(s.id,'\x1b[32mLocal \x1b[0m% \x1b[?2004h')
  await out.filter({hasText:'Local %'}).waitFor()
  await input.pressSequentially('echo')
  await input.press('Enter')
  await input.press('ArrowUp')
  await input.press('Control+c')
  await paste('ok')
  const writes=async()=>(await log()).filter(e=>e.command==='input').map(e=>e.text).join('')
  assert.equal(await writes(),'echo\r\x1b[A\x03\x1b[200~ok\x1b[201~')
  await paste('a\nb')
  await p.getByRole('button',{name:'Cancel',exact:true}).click()
  assert.doesNotMatch(await writes(),/a\rb/)
  await paste('c\nd')
  await p.getByRole('button',{name:'Paste',exact:true}).click()
  assert.ok((await writes()).endsWith('\x1b[200~c\rd\x1b[201~'))
  await bytes(s.id,'\r\n<img src="ignored">\x1b]52;c;ignored\x07')
  await out.filter({hasText:'<img src="ignored">'}).waitFor()
  assert.equal(await out.locator('img').count(),0)
  await launch()
  const s2=(await log()).filter(e=>e.op==='shellStart')[1]
  // Background WKWebView windows can suspend animation frames indefinitely.
  await p.evaluate(()=>{window.realFrame=window.requestAnimationFrame;window.requestAnimationFrame=()=>0})
  await bytes(s2.id,'second')
  await out.filter({hasText:'second'}).waitFor({timeout:2500})
  await p.evaluate(()=>{window.requestAnimationFrame=window.realFrame;delete window.realFrame})
  assert.doesNotMatch(await out.innerText(),/Local/)
  await p.getByRole('button',{name:'zsh 1',exact:true}).click()
  await bytes(s.id,'\r\n'+'row\r\n'.repeat(5000)+'last line')
  await out.filter({hasText:'last line'}).waitFor()
  assert.ok(await p.locator('.ptyLine').count()<100)
  await p.getByRole('button',{name:'Close shell',exact:true}).click()
  await p.locator('#dialog .primary').click()
  await out.filter({hasText:'second'}).waitFor()
  assert.ok((await log()).some(e=>e.command==='close'&&e.id===s.id))
  assert.deepEqual(errors,[])
  console.log('Terminal passed · CSI, Unicode, escape filtering, bounded scrollback, isolation, paste review and keys.')
}finally{await browser.close()}
