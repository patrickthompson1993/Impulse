// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import {dirname,join,resolve} from 'node:path'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'
import {spawnSync} from 'node:child_process'
import {readFile,mkdtemp,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'

const path=resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))
const marker='window.cradleWorkbench=Object.freeze('
const html=(await readFile(path,'utf8')).replace(marker,
  'window.fixture={S,pluginLanguages,EditBuffer};'+marker)
assert.ok(html.includes('window.fixture='))
const python=await readFile(new URL('../examples/IDE/Plugins/PythonLens.cradle',import.meta.url),'utf8')
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
try{
  const p=await browser.newPage({viewport:{width:1460,height:925},reducedMotion:'reduce'})
  p.setDefaultTimeout(5500)
  const errors=[]
  p.on('pageerror',e=>errors.push(e.message))
  await p.route('**/*',r=>r.fulfill({contentType:'text/html',body:html}))
  const py='"""hidden\nclass Ignore:\n    def collide(): pass\n"""\nclass Pendulum:\n    def collide(speed: float) -> float:\n        return abs(speed)\n# collide\nprint("collide")\nprint(collide(2))\n'
  const rs="/* fn fake() {}\n/* nested */\nstruct Fake {}\n*/\nstruct Relay {}\nfn tune<'a>(x: &'a Relay) -> f32 { 1.0 }\nfn more() { tune(&Relay {}); }\n"
  await p.addInitScript(samples=>{
    const files=Object.entries(samples).map(([path,value])=>({path,size:value.length,diskStamp:'e1'}))
    const read=path=>({path,text:samples[path],version:'v1',diskStamp:'e1'})
    window.workerOps=[]
    window.Worker=class extends Worker{
      postMessage(x,...rest){
        if(x.op)workerOps.push({name:x.op,payload:x.args})
        return super.postMessage(x,...rest)
      }
    }
    window.cradleIDE={platform:'windows',capabilities:['files'],async request(op,args={}){
      if(op==='workspace')return {root:'C:\\Workspace',name:'Workspace',path:files[0].path,files,folders:[]}
      if(op==='read')return read(args.path)
      if(op==='readBatch')return {files:args.paths.map(read)}
      throw Error('Unexpected host operation '+op)
    }}
  },{'motion.py':py,'motion.rs':rs})
  const load=async()=>{
    await p.goto('http://localhost/IDE.html')
    await p.waitForFunction(()=>window.cradleWorkbench?.ready)
  }
  await load()
  const action=id=>p.evaluate(id=>cradleWorkbench.dispatch(id),id)
  const ink=p.locator('.pane.focused .ink')
  const tokens=p.locator('.pane.focused .sourceLine')
  const move=(a,b=a)=>ink.evaluate((e,[a,b])=>{e.focus();e.setSelectionRange(a,b)},[a,b])
  const selected=()=>ink.evaluate(e=>e.value.slice(e.selectionStart,e.selectionEnd))
  const key=k=>p.keyboard.press(k)
  const dialog=p.locator('#dialog')
  const button=name=>dialog.getByRole('button',{name,exact:true})
  const click=name=>button(name).click()
  const choose=name=>dialog.locator('.plLink').filter({hasText:name}).first().click()
  const current=()=>p.evaluate(()=>fixture.pluginLanguages.definitions(fixture.S.active.doc).map(d=>d.name))
  const install=async name=>{
    await action('plugins')
    await choose(name)
    await click('Review & install')
    await dialog.getByText(/receives no source text/).first().waitFor()
    await click('Try it')
    await dialog.locator('.plResult .tok-kw').first().waitFor()
    await dialog.locator('textarea').fill(name==='Python Lens'?'class Test:\n  pass':'struct Test {}')
    assert.equal(await dialog.locator('.plResult .tok-type').first().innerText(),'Test')
    await click('Install plugin')
    await button('Disable').waitFor()
    await key('Escape')
  }
  assert.deepEqual(await current(),[])
  await install('Python Lens')
  await tokens.locator('.tok-kw').filter({hasText:'return'}).first().waitFor()
  assert.deepEqual(await current(),['Pendulum','collide'])
  await move(py.indexOf('# collide')+9)
  await action('complete')
  assert.equal(await p.locator('#suggest').isVisible(),false)
  await move(py.lastIndexOf('collide')+2);await action('definition')
  assert.equal(await selected(),'collide')
  assert.equal(await ink.evaluate(e=>e.selectionStart),py.indexOf('collide(speed'))
  await action('references')
  assert.equal(await p.evaluate(()=>fixture.S.usages.length),2)
  await move(py.length)
  await p.keyboard.insertText('coll')
  await action('complete')
  await p.locator('#suggest .opt').filter({hasText:'collide'}).first().click()
  assert.equal(await ink.inputValue(),py+'collide')
  await ink.fill(py+'pydef')
  await key('Tab')
  await p.keyboard.insertText('toggle')
  await key('Tab')
  await p.keyboard.insertText('angle')
  await key('Tab')
  assert.equal(await ink.inputValue(),py+'def toggle(angle: float) -> float:\n    return angle')
  await action('structure')
  assert.match(await dialog.innerText(),/toggle/)
  await key('Escape')
  await ink.fill(py+'def collide(x): return x\ncollide(3)')
  await move(py.length+29);await action('definition')
  assert.equal(await dialog.locator('.symbolView button').count(),2)
  await key('Escape')
  assert.equal(await p.evaluate(()=>workerOps.some(x=>x.name==='hover'||x.name==='complete'||JSON.stringify(x.payload||'').includes('Pendulum'))),false)
  await action('plugins');await choose('Python Lens')
  const chooser=p.waitForEvent('filechooser')
  await click('Install from file…')
  await (await chooser).setFiles({name:'Another.cradle',mimeType:'text/plain',buffer:Buffer.from(python.replace('python-lens','alternate-lens'))})
  await click('Install plugin')
  await p.getByText(/Only one syntax provider/).first().waitFor()
  await key('Escape')
  assert.equal(await p.evaluate(()=>fixture.pluginLanguages.get('example.py').id),'python-lens')
  await action('plugins');await choose('Python Lens');await click('Disable');await button('Enable').waitFor()
  await key('Escape')
  assert.deepEqual(await current(),[])
  await tokens.locator('.tok-kw').first().waitFor({state:'hidden'})
  await p.locator('.treeEntry[data-doc="motion.rs"]').click()
  await install('Rust Lens')
  assert.deepEqual(await current(),['Relay','tune','more'])
  await move(0,2);await p.keyboard.insertText('//')
  assert.deepEqual(await current(),['Fake','Relay','tune','more'])
  await action('undo')
  assert.deepEqual(await current(),['Relay','tune','more'])
  await move(rs.lastIndexOf('tune')+2);await action('definition')
  assert.equal(await selected(),'tune')
  assert.equal(await ink.evaluate(e=>e.selectionStart),rs.indexOf("tune<'a>"))
  // Observe real buffer reads. A local edit before 24,000 lines must not
  // require re-tokenizing an untouched suffix on completion or outline.
  const result=await p.evaluate(()=>{
    const {pluginLanguages:lang,EditBuffer}=fixture
    const file=new EditBuffer('main.rs','fn first() {}\n'+'let value = 1;\n'.repeat(24000)+'fn tail() {}')
    const read=file.line.bind(file)
    let reads=0
    file.line=row=>{reads++;return read(row)}
    const count=()=>lang.definitions(file).length
    const start=performance.now(),initial=count(),built=performance.now()-start
    reads=0
    const t=performance.now()
    file.mutate(3,8,'next')
    const names=lang.definitions(file).map(x=>x.name),elapsed=performance.now()-t
    file.mutate(0,0,'// top\n')
    const tail=lang.definitions(file).at(-1)
    const offset=file.source.indexOf('tail')
    const fastReads=reads
    file.mutate(0,0,'/*')
    const hidden=count()
    file.mutate(0,2,'')
    const restored=count()
    return {initial,names,built,elapsed,fastReads,correct:tail.start===offset,hidden,restored}
  })
  assert.deepEqual(result.names,['next','tail'])
  assert.ok(result.fastReads<=6,JSON.stringify(result))
  assert.ok(result.correct&&result.initial===2&&result.hidden===0&&result.restored===2,JSON.stringify(result))
  // Differential check for stale state across multi-edit updates, undo,
  // non-ASCII offsets and an intervening render of just one line.
  const mismatch=await p.evaluate(()=>{
    const {pluginLanguages:l,EditBuffer:B}=fixture
    const path='rs/lib.rs',lang=l.get(path)
    const words=['\n','/*','\n*/','*/','//','fn sample() {}\n','\nstruct Relay;\n','é','🚀','"','\\',' ']
    let seed=9
    const rand=n=>(seed=(Math.imul(seed,1664525)+1013904223)>>>0)%n
    const doc=new B(path,'fn first() {}\n'+'struct Label;\n'.repeat(10))
    l.definitions(doc)
    for(let step=0;step<600;step++){
      const changes=1+rand(5)
      for(let j=0;j<changes;j++){
        const a=rand(doc.source.length+1),b=Math.min(doc.source.length,a+rand(11))
        doc.mutate(a,b,words[rand(words.length)])
        if(rand(3)===0){
          const row=rand(doc.starts.length)
          l.tokens(lang,doc,row,doc.line(row))
        }
      }
      const fresh=new B(path,doc.source)
      if(JSON.stringify(l.definitions(doc))!==JSON.stringify(l.definitions(fresh)))return {step,kind:'outline'}
      for(let n=0;n<doc.starts.length;n++){
        const t=d=>JSON.stringify(l.tokens(lang,d,n,d.line(n)))
        if(t(doc)!==t(fresh))return {step,n,kind:'tokens'}
      }
    }
    return null
  })
  assert.equal(mismatch,null,JSON.stringify(mismatch))
  assert.deepEqual(errors,[])
  console.log('PASS · Cradle syntax providers, Python and Rust, install conflict, outline, references, jump, completion, templates, disable · 24k lines '+result.built.toFixed(1)+' ms first, '+result.elapsed.toFixed(1)+' ms edit, '+result.fastReads+' touched lines')
}finally{await browser.close()}

const dir=await mkdtemp(join(tmpdir(),'impulse-grammar-'))
try{
  const filename=join(dir,'Test.cradle')
  for(const [s,msg] of [
    [python,null],
    [python.replace('language: "Python"','language: "Java"'),/built-in analyzers/i],
    [python.replace('language: "Python"','language: "*"'),/built-in analyzers/i],
    [python.replace('"bool",','"class",'),/only once/],
    [python.replace('blockOpen: ""','blockOpen: "(*"'),/closing block/],
    [python.replace('blockOpen: "", blockClose: ""','blockOpen: "#(", blockClose: ")"'),/distinct opening/],
    [python.replace('blockOpen: ""','blockOpen: "words"'),/punctuation/],
    [python.replace('types: ["bool"','types: ["bad key"'),/identifier names/]
  ]){
    await writeFile(filename,s)
    const run=spawnSync(process.execPath,['tools/plugin.cjs','check',filename,'--json'],{encoding:'utf8',timeout:20000})
    assert.equal(run.status,msg?1:0,run.stdout+run.stderr)
    const out=JSON.parse(run.stdout)
    if(msg)assert.match(out.message,msg)
    else{
      assert.equal(out.plugins[0].access.syntax,true)
      assert.equal(out.plugins[0].access.completion,false)
    }
  }
  console.log('PASS · 600 incremental vs fresh comparisons, CLI syntax contracts and reserved analyzers')
}finally{await rm(dir,{force:true,recursive:true})}
