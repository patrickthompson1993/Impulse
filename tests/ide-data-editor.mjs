import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

// No native permissions are granted. Synthetic desktop listings exercise the
// shipping editor, search filter and service file completions.
const input=resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))
const marker='window.cradleWorkbench=Object.freeze('
const html=(await readFile(input,'utf8')).replace(marker,
  'window.fixture={S,searchGrams,searchMask,canSkipText,serviceCompletions,EditBuffer};'+marker)
assert.ok(html.includes('window.fixture={'))
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
try{
  const p=await browser.newPage({viewport:{width:1490,height:931},reducedMotion:'reduce'})
  p.setDefaultTimeout(15000)
  const errors=[]
  p.on('pageerror',e=>errors.push(e.message))
  await p.route('**/*',r=>r.fulfill({contentType:'text/html',body:html}))
  await p.addInitScript(()=>{
    const samples={'orders.sql':'SELECT count(id) FROM orders WHERE state = \'Ready\' -- active',
      'browse.http':'### Browse books\nGET http://localhost:8080/books/{{id}}\nAccept: application/json',
      'lookup.rest':'POST http://127.0.0.1:8080/',
      'pom.xml':'<project><artifactId>demo</artifactId></project>',
      'application.yml':'server:\n  port: 8080',
      'application.properties':'spring.application.name=demo'}
    const files=Object.entries(samples).map(([path,text])=>({path,size:text.length,diskStamp:'e1'}))
    const read=path=>({path,text:samples[path],version:'v1',diskStamp:'e1'})
    window.cradleIDE={platform:'windows',capabilities:['files'],async request(op,args={}){
      if(op==='workspace')return {root:'C:\\Workspace',name:'Workspace',path:files[0].path,files,folders:[]}
      if(op==='read')return read(args.path)
      if(op==='readBatch')return {files:args.paths.map(read)}
      throw Error('Unexpected host operation '+op)
    }}
  })
  await p.goto('http://localhost/IDE.html')
  await p.waitForFunction(()=>window.cradleWorkbench?.ready)
  const dispatch=id=>p.evaluate(id=>cradleWorkbench.dispatch(id),id)
  const ink=p.locator('.pane.focused .ink')
  const open=async path=>{
    await p.locator('.treeEntry[data-doc="'+path+'"]').click()
    await p.waitForFunction(path=>fixture.S.active.doc.path===path,path)
  }
  const suggest=async (line,label,after)=>{
    await ink.fill(line);await dispatch('complete')
    const option=p.locator('#suggest .opt').filter({hasText:label}).first()
    await option.waitFor()
    await option.click()
    assert.equal(await ink.inputValue(),after)
  }
  const tokens=p.locator('.pane.focused .sourceLine')
  await tokens.locator('.tok-kw').filter({hasText:'SELECT'}).first().waitFor()
  assert.equal(await tokens.locator('.tok-comment').first().textContent(),'-- active')
  await dispatch('comment')
  assert.ok((await ink.inputValue()).startsWith('-- SELECT'))
  await dispatch('comment')
  await suggest('SEL','SELECT','SELECT')
  await dispatch('database')
  const dialog=p.locator('#dialog[open]')
  const button=name=>dialog.getByRole('button',{name,exact:true}).first()
  await button('Try sample').click()
  await dialog.locator('.svc-grid-order').filter({hasText:'status'}).waitFor()
  await button('Close').click()
  await suggest('SELECT * FROM req','requests','SELECT * FROM requests')
  await suggest('SELECT * FROM requests AS r WHERE r.sta','status','SELECT * FROM requests AS r WHERE r.status')
  await dispatch('database')
  await button('Forget schema hints').click()
  await p.keyboard.press('Escape')
  await ink.fill('SELECT * FROM req')
  await dispatch('complete')
  assert.equal(await p.locator('#suggest .opt').filter({hasText:'requests'}).count(),0)
  await open('browse.http')
  await tokens.locator('.tok-kw').filter({hasText:'GET'}).waitFor()
  assert.match(await tokens.locator('.tok-field').first().textContent(),/id/)
  assert.ok(await p.locator('[data-file-icon=http]').count()>=2)
  await suggest('GET http://localhost/\nContent-T','Content-Type','GET http://localhost/\nContent-Type: application/json')
  await open('lookup.rest')
  await suggest('PAT','PATCH','PATCH')
  await open('application.yml')
  await suggest('server:\n  po','port','server:\n  port: ')
  await open('application.properties')
  await suggest('spring.application.n','spring.application.name','spring.application.name=')
  await open('pom.xml')
  await tokens.locator('.tok-kw').filter({hasText:'<artifactId'}).waitFor()
  assert.ok(await p.locator('[data-file-icon=maven]').count()>=2)
  await dispatch('comment')
  assert.match(await ink.inputValue(),/^<!-- <project>.*<\/project> -->$/)
  await dispatch('comment')
  await suggest('<project><dependencies><dep','dependency','<project><dependencies><dependency></dependency>')
  assert.equal(await ink.evaluate(e=>e.selectionStart),'<project><dependencies><dependency>'.length)
  await suggest('<project><parent></pa','parent','<project><parent></parent>')
  await suggest('<project><properties><sdk.version>17</sdk.version></properties><version>${sdk.v',
    'sdk.version','<project><properties><sdk.version>17</sdk.version></properties><version>${sdk.version}')
  await suggest('<project><dependencies><dependency><scope>te','test','<project><dependencies><dependency><scope>test')
  const tested=await p.evaluate(()=>{
    const {searchGrams,searchMask,canSkipText}=fixture
    const samples=['a','', 'currentFee.Fee_ID', 'AlphaBeta', 'carriage\r\nline', 'ABC🙂ccdeΩ', 'ſomething KELVIN', 'needle'.repeat(640), '///$1...axZ']
    let checked=0
    for(const s of samples){
      for(const n of [1,50000]){
        const index=searchGrams(s,searchMask(n,s.length))
        for(let i=0;i<Math.min(60,s.length);i++)for(const len of [1,3,8,80,400]){
          const term=s.slice(i,i+len)
          if(canSkipText(index,searchGrams(term),true)||canSkipText(index,searchGrams(term.replace(/[a-z]/g,c=>c.toUpperCase())),false))
            throw Error('Excluded a valid match at '+i)
          checked++
        }
      }
    }
    if(canSkipText(searchGrams('ſomething Kelvin',1024),searchGrams('kELVIN'),false))throw Error('Unicode folding')
    if(canSkipText(searchGrams('Unrelated',64),null,true))throw Error('Pattern filtering')
    return checked
  })
  assert.ok(tested>1000)
  assert.deepEqual(errors,[])
  console.log('PASS · SQL, HTTP and Spring config editing, completions, icons, comments and '+tested+' search filter probes')
}finally{await browser.close()}
