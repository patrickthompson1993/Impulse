import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'
import {binary,run} from './helpers.mjs'
const file=resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))
const url=pathToFileURL(file).href
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',args:['--mute-audio']})
const p=await browser.newPage({offline:true,reducedMotion:'reduce',viewport:{width:1520,height:940}})
p.setDefaultTimeout(4000)
const errors=[],requests=[]
p.on('pageerror',e=>errors.push(e.stack))
p.on('console',m=>{if(m.type()==='error'||m.type()==='warning')errors.push(m.text().slice(0,270))})
p.on('request',r=>{if(!r.url().startsWith('blob:')&&!r.url().startsWith('data:')&&r.url()!==url)requests.push(r.url().slice(0,250))})
p.on('dialog',async d=>{errors.push(d.message());await d.dismiss()})
p.on('popup',async q=>{errors.push('Unexpected popup');await q.close()})
const $=q=>p.locator(q)
const input=$('.ink').first()
const source=async path=>p.getByRole('button',{name:'Edit '+path,exact:true}).click()
const call=id=>p.evaluate(x=>cradleWorkbench.dispatch(x),id)
const frame=p.frameLocator('.siteFrame')
const inside=q=>frame.locator(q)
const mode=state=>$('.siteSurface[data-model="'+state+'"]').waitFor()
const choose=label=>$('.siteModes').getByRole('button',{name:label,exact:true}).click()
async function newFile(path,contents=''){
  await p.evaluate(()=>{cradleWorkbench.dispatch('new')})
  await $('#dialog[open] input').first().fill(path)
  await p.evaluate(()=>{
    window.previewDialogClosed=new Promise(done=>document.querySelector('#dialog').addEventListener('close',()=>done(),{once:true}))
  })
  await $('#dialog[open] .primary').last().click()
  await p.evaluate(()=>window.previewDialogClosed)
  await p.getByLabel('Edit '+path,{exact:true}).filter({visible:true}).first().waitFor()
  if(contents)await input.fill(contents)
}
const tab=name=>p.getByRole('tab',{name,exact:true}).click()
// Measure from the outer window and send actual mouse events. Evaluating
// scripts in the child frame would violate its sandbox, even in a test.
async function center(selector){
  await inside(selector).waitFor()
  return $('.siteFrame').evaluate((f,q)=>{
    const item=f.contentDocument.querySelector(q)
    item.scrollIntoView({block:'nearest',behavior:'instant'})
    const host=f.getBoundingClientRect(),r=item.getBoundingClientRect()
    const scale=host.width/f.clientWidth
    return [host.left+(r.x+r.width/2)*scale,host.top+(r.y+r.height/2)*scale]
  },selector)
}
const clickInside=async selector=>p.mouse.click(...await center(selector))
const style=(selector,prop)=>$('.siteFrame').evaluate((f,[q,name])=>f.contentWindow.getComputedStyle(f.contentDocument.querySelector(q))[name],[selector,prop])
try{
  await p.goto(url+'#website')
  await p.waitForFunction(()=>window.cradleWorkbench?.ready)

  await inside('h1').waitFor()
  const starter='examples/IDE/Website'
  const html=await input.inputValue()
  assert.equal(html,readFileSync(join(starter,'views/index.html'),'utf8'))
  const data=JSON.parse(readFileSync(join(starter,'views/index.preview.json')))
  assert.deepEqual(data,run('run',join(starter,'Health.cradle'),'main').value)
  assert.equal(run('test',join(starter,'Health.cradle')).report.passed,4)
  await mode('live')
  assert.equal(await $('.siteNote').innerText(),'main() · 4 tests')
  await source('Health.cradle')
  await p.waitForFunction(()=>{
    const d=document.querySelector('.ink')
    return d.value.slice(d.selectionStart,d.selectionEnd)==='main'
  })
  const model=await input.inputValue()
  assert.equal(model,readFileSync(join(starter,'Health.cradle'),'utf8'))
  assert.match(model,/const main = \(\) -> Dashboard ->/)
  assert.match(model,/\.filter\(row -> row\.over\)/)
  await call('test')
  await $('#dockBody').filter({hasText:'4 of 4 passed'}).waitFor()
  await call('run')
  assert.deepEqual(JSON.parse(await $('#dockBody .runResult').first().innerText()),data)
  // The starter's budget exercise updates without running, saving or
  // replacing the developer's independent JSON snapshot.
  const increased=model.replace('132, 120','132, 140')
  await input.fill(increased)
  await inside('.subtitle').filter({hasText:'All services within budget'}).waitFor()
  assert.equal(await inside('.slow').count(),0)
  assert.match(await inside('details .value').nth(1).innerText(),/140 ms/)
  assert.equal(await $('#dockBody .runResult').count(),1)
  await choose('Snapshot')
  await mode('snapshot')
  assert.equal(await inside('.slow b').innerText(),'Catalog')
  await choose('Live')
  await mode('live')
  assert.equal(await inside('.slow').count(),0)
  await call('run')
  const revised=JSON.parse(await $('#dockBody .runResult').first().innerText())
  assert.equal(revised.hot,0)
  assert.equal(revised.services[1].over,false)
  // Checked failures must hold the latest verified fields, even when HTML
  // or style edits trigger a repaint in the middle of a broken edit.
  await input.fill(model.replace('p95 > budget','p95 >= budget'))
  await mode('held')
  await $('.siteProblem').filter({hasText:'meeting a budget exactly'}).waitFor()
  assert.equal(await inside('.slow').count(),0)
  await source('views/index.html')
  await input.fill(html.replace('Sample traffic','Local traffic'))
  await inside('.sample').filter({hasText:'Local traffic'}).waitFor()
  assert.equal(await inside('.slow').count(),0)
  await input.fill(html)
  await inside('.sample').filter({hasText:'Sample traffic'}).waitFor()
  await $('.siteJump').click()
  await p.waitForFunction(()=>{
    const d=document.querySelector('.ink')
    return d.value.slice(d.selectionStart).startsWith('test "meeting a budget')
  })
  await input.fill(model.replace('Dashboard -> overview','Dashboard -> false'))
  await $('.siteProblem').filter({hasNotText:'Test failed'}).waitFor()
  await mode('held')
  assert.equal(await inside('.slow').count(),0)
  await input.fill(model.replace('export { main,','export {'))
  await $('.siteProblem').filter({hasText:'Export a pure main()'}).waitFor()
  assert.equal(await inside('.slow').count(),0)
  await input.fill(model.replace('measure("Gateway", 48','measure("Gateway", 1 / 0'))
  await $('.siteProblem').filter({hasText:'finite number'}).waitFor()
  assert.equal(await inside('.slow').count(),0)
  await input.fill(model.replace('title: "Service health"','title: "<b>Catalog</b>"'))
  await inside('h1').filter({hasText:'<b>Catalog</b>'}).waitFor()
  assert.equal(await inside('h1 b').count(),0)
  // A migration may leave some existing bindings in the old spelling.
  await input.fill(model.replace('() -> Dashboard ->','(): Dashboard =>').replace('row -> row.over','row => row.over'))
  await inside('h1').filter({hasText:data.title}).waitFor()
  assert.equal(await inside('.slow b').innerText(),'Catalog')
  assert.equal(await $('.siteProblem').isVisible(),false)
  await input.fill(model)
  await source('views/index.html')
  assert.equal(await inside('h1').innerText(),data.title)
  assert.equal(await inside('.bars span').count(),data.history.length)
  assert.equal(await inside('.slow b').innerText(),'Catalog')
  assert.equal(await inside('.subtitle').innerText(),'Over budget on 1 of 3 services')
  await p.waitForFunction(()=>document.querySelector('.siteFrame').contentDocument.querySelector('img')?.naturalWidth>0)
  assert.ok(parseFloat(await style('.bars span','height'))>0)
  assert.equal(await $('.siteNote').innerText(),'main() · 4 tests')
  await clickInside('.slow summary')
  await inside('.slow[open] p').waitFor()

  // CSS edits should keep this disclosure open. Picking a repeated element
  // selects its opening tag in the unexpanded template, not its loop index.
  await source('assets/style.css')
  const css=await input.inputValue()
  assert.match(css,/--accent:/)
  await input.fill(css+'\nh1 { color: #af85ec; background-image:url("mark.svg") }\n')
  await p.waitForFunction(()=>{
    const d=document.querySelector('.siteFrame')?.contentDocument,h=d?.querySelector('h1')
    return h&&d.defaultView.getComputedStyle(h).color==='rgb(175, 133, 236)'
  })
  assert.match(await style('h1','backgroundImage'),/^url\("data:image\/svg\+xml;base64,/)
  assert.equal(await inside('.slow[open]').count(),1)
  await p.getByLabel('Inspect element in source').click()
  await clickInside('.slow b')
  await p.waitForFunction(()=>{
    const d=document.querySelector('.ink')
    return d.value.slice(d.selectionStart,d.selectionEnd)==='<b>'
  })
  assert.equal(await input.inputValue(),html)
  assert.equal(await p.getByLabel('Inspect element in source').getAttribute('aria-pressed'),'false')
  await $('.siteWidth').selectOption('768')
  assert.equal(await $('.siteFrame').evaluate(f=>f.contentWindow.innerWidth),768)
  assert.equal(await style('main','display'),'grid')
  await p.getByLabel('Inspect element in source').click()
  await p.mouse.move(...await center('.bars span:nth-child(10)'))
  const line=html.slice(0,html.indexOf('<span style="--ms:')).split('\n').length
  await $('.siteHint').filter({hasText:'Open <span> · line '+line}).waitFor()
  await p.keyboard.press('Escape')
  assert.equal(await $('.sitePicker').isVisible(),false)
  await p.getByLabel('Expand website preview').click()
  assert.equal((await $('.siteSurface').boundingBox()).width,p.viewportSize().width)
  await p.keyboard.press('Escape')
  assert.equal(await $('.siteLarge').count(),0)
  await $('.siteWidth').selectOption('0')

  await source('views/index.preview.json')
  await mode('snapshot')
  await input.fill('{')
  await $('.siteEmpty').filter({hasText:'Fix the JSON syntax'}).waitFor()
  assert.equal(await $('.siteFrame').count(),0)
  await choose('Live')
  await mode('live')
  assert.equal(await inside('.slow b').innerText(),'Catalog')
  assert.equal(await input.inputValue(),'{')
  await choose('Snapshot')
  await $('.siteEmpty').filter({hasText:'Fix the JSON syntax'}).waitFor()
  await input.fill(JSON.stringify({...data,title:'<b>Literal & safe</b>',hot:0}))
  await inside('h1').filter({hasText:'<b>Literal & safe</b>'}).waitFor()
  assert.equal(await inside('h1 b').count(),0)
  assert.equal(await inside('.subtitle').innerText(),'All services within budget')
  await choose('Live')
  await mode('live')
  assert.equal(await inside('h1').innerText(),data.title)
  await choose('Snapshot')
  await mode('snapshot')
  assert.equal(await inside('h1').innerText(),'<b>Literal & safe</b>')
  await input.fill(JSON.stringify({profile:'demo',identity:true,signed_in:true,faults:true,services:['api','catalog']}))
  await source('views/index.html')
  await input.fill('<!-- cradle-preview: ../Missing.cradle --><h1>{{ profile }}</h1>')
  await inside('h1').filter({hasText:'demo'}).waitFor()
  await choose('Live')
  await mode('fallback')
  await $('.siteProblem').filter({hasText:'Using snapshot'}).waitFor()
  assert.equal(await inside('h1').innerText(),'demo')
  await input.fill(readFileSync('tests/dashboard.html','utf8'))
  await inside('#launch').waitFor()
  await mode('static')
  assert.equal(await inside('#online').innerText(),'demo')
  assert.equal(await inside('#fault option').last().innerText(),'Catalog')
  assert.equal(await inside('#launch svg path').count(),1)
  assert.equal(await inside('#launch').getAttribute('type'),'button')
  assert.equal(await inside('script,[action],[href]').count(),0)
  await clickInside('#launch')

  // The active project may contain arbitrary, non-Cradle documents.
  // Reading them must not grant access to scripts, requests, file pickers,
  // form submission, downloads, the host bridge, or parent navigation.
  await source('assets/mark.svg')
  await input.fill([
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 22" onload="window.changed=true">',
    '<script>window.changed=true</script><image href="https://example.invalid/a.png"/>',
    '<foreignObject><div>Not part of an icon</div></foreignObject>',
    '<circle cx="11" cy="11" r="8" fill="#0f0"/></svg>'
  ].join(''))
  await source('views/index.html')
  await input.fill([
    '<meta http-equiv="refresh" content="0;url=https://example.invalid/refresh">',
    '<base href="https://example.invalid/">',
    '<link rel="stylesheet" href="//example.invalid/app.css">',
    '<link rel="preload" as="font" href="https://example.invalid/a.woff">',
    '<style>@import "https://example.invalid/b.css";',
    'h1 { color: #1273c1; background:url(https://example.invalid/css) }',
    'div{background-image:image-set("https://example.invalid/bg" 1x)}</style>',
    '<script>parent.document.body.dataset.changed="yes"</script>',
    '<script src="https://example.invalid/app.js"></script>',
    '<h1 onclick="window.changed=true">Local only</h1>',
    '<object data="../static.data"></object><iframe src="https://example.invalid/"></iframe>',
    '<div style="cursor:url(https://example.invalid/cursor),auto">',
    '<img src="file:///not-a-preview-resource.svg"><img src="https://example.invalid/asset">',
    '<img src="../../outside.svg"><img src="../assets/mark.svg" class="mark" onload="window.changed=true">',
    '<a target="_top" href="https://example.invalid/" download>External</a>',
    '<form action="https://example.invalid/submit" method="post">',
    '<input type="file"><button type="submit">Send</button></form></div>'
  ].join('\n'))
  await inside('h1').filter({hasText:'Local only'}).waitFor()
  assert.equal(await $('.siteFrame').getAttribute('sandbox'),'allow-same-origin')
  const policy=await inside('head meta[http-equiv]').getAttribute('content')
  assert.match(policy,/script-src 'none'/)
  assert.match(policy,/connect-src 'none'/)
  assert.match(policy,/form-action 'none'/)
  assert.equal(await inside('script,iframe,object,base,link,body meta,[action],[download],[target],[onload],[onclick],[href],input[type=file]').count(),0)
  assert.equal(await inside('img[src]').count(),1)
  const picture=await inside('.mark').getAttribute('src')
  assert.match(picture,/^data:image\/svg\+xml;base64,/)
  const vector=Buffer.from(picture.split(',')[1],'base64').toString()
  assert.match(vector,/<circle /)
  assert.doesNotMatch(vector,/script|foreignObject|onload|href|example\.invalid/i)
  assert.equal(await style('h1','color'),'rgb(18, 115, 193)')
  assert.equal(await style('h1','backgroundImage'),'none')
  assert.equal(await style('div','backgroundImage'),'none')
  await clickInside('h1')
  await clickInside('a')
  await clickInside('button')
  assert.equal(await p.evaluate(()=>!!document.body.dataset.changed||!!document.querySelector('.siteFrame').contentWindow.changed),false)
  assert.equal(p.frames().length,2)
  assert.equal(p.frames()[1].url(),'about:blank')
  assert.equal(p.url(),url+'#website')
  await $('.siteNote').click()
  await $('.siteNotes').filter({hasText:'Scripts'}).waitFor()
  await $('.siteNote').click()

  await newFile('views/help.html','<!-- cradle-preview: https://example.invalid/Model.cradle --><h2>{{ title }}</h2>')
  await mode('error')
  await $('.siteEmpty').filter({hasText:'Fix the model'}).waitFor()
  await input.fill('<!-- cradle-preview: ../Health.cradle --><h2>{{ title }}</h2>')
  await mode('live')
  await inside('h2').filter({hasText:data.title}).waitFor()
  assert.ok(await $('.siteModes').getByRole('button',{name:'Snapshot'}).isDisabled())
  await input.fill('<h2>Help</h2><a href="./index.html">Start</a>')
  await inside('h2').filter({hasText:'Help'}).waitFor()
  assert.equal(await $('.siteChoice').inputValue(),'views/help.html')
  await clickInside('a')
  await inside('h1').filter({hasText:'Local only'}).waitFor()
  assert.equal(await $('.siteChoice').inputValue(),'views/index.html')
  assert.match(await input.inputValue(),/<h2>Help/)
  await $('.siteChoice').selectOption('views/help.html')
  await inside('h2').filter({hasText:'Help'}).waitFor()
  await p.getByLabel('Open local link').selectOption('views/index.html')
  await inside('h1').filter({hasText:'Local only'}).waitFor()
  await $('.siteChoice').selectOption('views/help.html')
  await input.fill('{% if unfinished %}')
  await $('.siteEmpty').filter({hasText:'Close the template block'}).waitFor()
  await input.fill('<h1>Restored</h1>')
  await inside('h1').filter({hasText:'Restored'}).waitFor()

  // A connected model should follow changes in its library, tests and
  // manifest even when the selected HTML has not changed.
  const helper='const title = () -> text -> "North"\nexport { title }'
  const manifest=JSON.stringify({projects:{report:'Report.cradle',labels:'Labels.cradle'}})
  await newFile('Labels.cradle',helper)
  await newFile('Report.cradle',[
    'use library labels',
    'record Report { title: text }',
    'const main = () -> Report -> Report { title: labels.title() }',
    'export { main }'
  ].join('\n'))
  await newFile('cradle.json',manifest)
  await source('views/help.html')
  await input.fill('<!-- cradle-preview: ../Report.cradle --><h2>{{ title }}</h2>')
  await inside('h2').filter({hasText:'North'}).waitFor()
  await tab('Labels.cradle')
  const revisedLabel=helper.replace('North','South')
  await input.fill(revisedLabel)
  await inside('h2').filter({hasText:'South'}).waitFor()
  await input.fill(helper+'\ntest "check label" { title() == "South" }')
  await mode('held')
  assert.equal(await inside('h2').innerText(),'South')
  await $('.siteJump').click()
  await p.waitForFunction(()=>{
    const d=document.querySelector('.ink')
    return d.value.slice(d.selectionStart).startsWith('test "check label"')
  })
  await input.fill(helper)
  await inside('h2').filter({hasText:'North'}).waitFor()
  await tab('cradle.json')
  await input.fill('{')
  await mode('held')
  assert.equal(await inside('h2').innerText(),'North')
  await input.fill(manifest)
  await mode('live')
  await call('trace')
  assert.equal(await $('.siteSurface').count(),0)
  assert.equal(p.frames().length,1)

  assert.deepEqual(requests,[])
  assert.deepEqual(errors,[])
  console.log('Impulse website preview • checked Cradle models, fallback, live HTML, CSS, SVG, independent snapshots, source picking, local links and isolation passed')
}catch(error){
  console.error({errors,requests,editor:await input.getAttribute('aria-label'),notice:await $('#notice').textContent().catch(()=>''),
    preview:(await $('#right').innerText().catch(()=>''))?.slice(-480)})
  throw error
}finally{await browser.close()}
