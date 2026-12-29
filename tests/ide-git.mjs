// Run node tests/ide-git.mjs. Browser-only controls work on every platform.
// On macOS the test couples the actual sidebar to LocalTools.swift on a new,
// isolated, local repository. No shell or Git command is sent by the page.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {chromium} from 'playwright'

const base=mkdtempSync(join(tmpdir(),'impulse-git-'))
const root=join(base,'Clean Project'),fixture=join(base,'bridge')
const read=name=>readFileSync(join('examples/IDE/host',name),'utf8')
const env={PATH:'/usr/bin:/bin',HOME:base,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',
  GIT_CEILING_DIRECTORIES:base,GIT_ALLOW_PROTOCOL:'',GIT_TERMINAL_PROMPT:'0',LC_ALL:'C'}
const git=(...args)=>execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null',...args],{cwd:root,env,encoding:'utf8'})
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
const errors=[]
const calls=[]
async function sidebar(native=false){
  const page=await browser.newPage({offline:true,viewport:{width:860,height:570}})
  page.setDefaultTimeout(4800)
  page.on('pageerror',err=>errors.push(err.message))
  await page.setContent(`
    <aside id="side"></aside><footer id="status"></footer><div id="notice"></div>
    <div id="menus"></div><dialog id="dialog"></dialog>`)
  if(native)await page.exposeFunction('runLocal',(op,args)=>{
    assert.equal(args?.root,root,'native Git requests must match the selected project')
    calls.push(op)
    const data=execFileSync(fixture,[root,op,JSON.stringify(args??{})],{env,encoding:'utf8'})
    const payload=JSON.parse(data)
    if(payload.failure)throw Error(payload.failure)
    return payload
  })
  await page.addStyleTag({content:read('base.css').replace('__FONT__',readFileSync('web/fonts/SpaceGrotesk.ttf').toString('base64'))+
    read('version.css')+'#side{position:static;width:239px;height:492px}'})
  const setup=`
    const EMBED={fileIcons:${readFileSync('web/icons/files.json','utf8')}}
    window.actions=[]
    window.cradleIDE=window.runLocal && {request:runLocal}
    const dispatch=k=>actions.push(k)
    const cr=(key,dirty,clean,busy)=>key==='projects.fileIcon'?'cradle':key==='projects.branchBlock'?(dirty||!clean||busy?'Commit or save changes first.':''):'Version control'
    const checkDisk=(paths,rescan)=>{actions.push(['rescan',rescan])}
    const actionItem=()=>['','',()=>{}]
  `
  const start=`
    window.demo={S,refreshGit,renderSide}
    S.space={kind:window.cradleIDE?'native':'local',root:window.cradleIDE?${JSON.stringify(root)}:'',name:'Clean Project',docs:new Map()}
    S.layout={side:'git'}
    renderSide()
  `
  await page.addScriptTag({content:[setup,read('dom.js'),read('glyphs.js'),read('jvm-index.js'),read('navigation.js'),read('documents.js'),read('panels.js'),read('version.js'),start].join('\n;\n')})
  assert.deepEqual(errors,[])
  const control=name=>page.getByRole('button',{name,exact:true})
  const click=name=>control(name).click()
  const text=value=>page.getByText(value,{exact:true}).first().waitFor({state:'visible'})
  const idle=()=>page.waitForSelector('.vc[aria-busy="false"]')
  const shot=async name=>{if(process.env.IDE_GIT_SHOTS)await page.screenshot({path:join(process.env.IDE_GIT_SHOTS,name+'.png')})}
  return {page,control,click,text,idle,shot}
}

try{
  const web=await sidebar()
  await web.click('Local history')
  await web.click('Export project')
  assert.deepEqual(await web.page.evaluate(()=>actions),['history','export'])
  assert.equal(await web.page.locator('.vc-change').count(),0)
  assert.deepEqual(errors,[])
  await web.page.close()
  console.log('Git sidebar • offline local history and export passed.')
  if(process.platform==='darwin'){
    mkdirSync(root)
    const source=join(base,'Fixture.swift')
    writeFileSync(source,String.raw`
      import Foundation
      @main struct Fixture {
        static func main() throws {
          let argv=CommandLine.arguments
          let workspace=try Workspace(selection:URL(fileURLWithPath:argv[1]))
          let unused=URL(fileURLWithPath:"/dev/null")
          let tools=LocalTools(workspace:workspace,compiler:unused,products:unused)
          let args=try JSONSerialization.jsonObject(with:Data(argv[3].utf8)) as! Payload
          var payload:Payload
          do { payload=try tools.execute(argv[2],args) }
          catch { payload=["failure":error.localizedDescription] }
          FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject:payload))
        }
      }`)
    execFileSync('/usr/bin/swiftc',['-swift-version','5','-parse-as-library','native/ide/Workspace.swift',
      'native/ide/LocalTools.swift',...readdirSync('native/ide').filter(name=>/^Git.*\.swift$/.test(name)).map(name=>join('native/ide',name)),source,'-o',fixture],{stdio:'inherit'})
    const {page,control,click,text,idle,shot}=await sidebar(true)
    await text('Git unavailable')
    git('init','--template=','-q','-b','demo')
    git('config','--local','user.name','Local Fixture')
    git('config','--local','user.email','fixture@example.invalid')
    const path='app/Impulse.cradle',second='app/Queue decay crossover components.cradle'
    const body=value=>'const impulse = (x: number): number => x * '+value+'\n'
    const write=(p,v)=>writeFileSync(join(root,p),v)
    mkdirSync(join(root,'app'))
    write(path,body(1)+'// <img src=x onerror="window.executed=true">\n')
    write(second,body(2))
    write('.env','EXAMPLE=must-stay-hidden\n')
    await click('Refresh Git status')
    await text('demo')
    await idle()
    assert.equal(await page.locator('.vc-change').count(),2)
    assert.doesNotMatch(await page.locator('.vc').innerText(),/\.env|must-stay-hidden/)
    await page.locator('.vc').focus()
    await page.keyboard.press('Home')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowRight')
    await text('No commits yet')
    assert.equal(await page.evaluate(()=>document.activeElement.textContent),'Branch log')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('End')
    assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'Working tree diff for '+second)
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Enter')
    await text('+// <img src=x onerror="window.executed=true">')
    assert.equal(await page.locator('.vc-patch:focus').count(),1)
    assert.equal(await page.locator('.vc-patch img').count(),0)
    await click('Stage file')
    await idle()
    assert.equal(git('diff','--name-only','--cached').trim(),path)
    await click('Unstage '+path)
    await idle()
    assert.equal(git('diff','--name-only','--cached'),'')
    await click('Stage '+path)
    await idle()
    await click('Stage '+second)
    await idle()
    await shot('changes')
    for(const width of [174,239]){
      const overflow=await page.evaluate(width=>{
        const side=document.querySelector('#side')
        side.style.width=width+'px'
        return [...side.querySelectorAll('.vc,.vc-list,.vc-change,.vc-nav,.vc-foot')].some(n=>n.scrollWidth>n.clientWidth+1)
      },width)
      assert.equal(overflow,false)
    }
    await click('Review commit')
    await text('2 staged files')
    await page.getByLabel('Staged file',{exact:true}).selectOption(second)
    await text('+'+body(2).trim())
    assert.ok(await control('Commit locally').isDisabled())
    await page.getByLabel('Commit message').fill('Initial <u>fixture</u>')
    await shot('review')
    await click('Cancel')
    assert.equal(calls.filter(n=>n==='commit').length,0)
    await click('Review commit')
    assert.equal(await page.getByLabel('Commit message').inputValue(),'Initial <u>fixture</u>')
    write(path,body(3))
    git('add','--',path)
    await click('Commit locally')
    await page.locator('.vc-feedback').getByText(/Staged changes have moved/).waitFor()
    await idle()
    assert.equal(calls.filter(n=>n==='commit').length,0)
    await click('Cancel')
    await click('Review commit')
    await text('+'+body(3).trim())
    await click('Commit locally')
    await idle()
    await text('No editable changes')
    assert.equal(git('log','-1','--format=%s').trim(),'Initial <u>fixture</u>')
    assert.equal(calls.filter(n=>n==='commit').length,1)
    await click('Branch log')
    await text('Initial <u>fixture</u>')
    assert.equal(await page.locator('.vc-commit u').count(),0)
    await page.locator('.vc-commit').first().click()
    await text('+'+body(3).trim())
    await text('2 editable files')
    assert.equal(await page.locator('.vc-reviewhead u').count(),0)
    await click('Close')
    // Hidden untracked files also stop a checkout. History remains readable.
    await click('Manage local branches')
    await page.getByLabel('New local branch').fill('feature/slider')
    assert.ok(await control('Create and switch').isDisabled())
    await click('Close')
    // The fixture ignores a private value which must never appear in Git views.
    mkdirSync(join(root,'.git','info'),{recursive:true})
    write('.git/info/exclude','.env\n')
    await click('Refresh Git status')
    await idle()
    await page.evaluate(path=>{
      demo.S.active={doc:{path}}
      demo.renderSide()
    },path)
    await click('Line authors · Impulse.cradle')
    await page.evaluate(()=>{demo.S.active=null})
    await page.locator('.vc-credit').first().click()
    await text('+'+body(3).trim())
    await click('Close')
    await click('Manage local branches')
    await page.getByLabel('New local branch').fill('-force')
    await click('Create and switch')
    await page.locator('.vc-feedback').getByText(/Use a valid/).waitFor()
    await page.getByLabel('New local branch').fill('feature/slider')
    await click('Create and switch')
    await text('feature/slider')
    await idle()
    assert.equal(git('branch','--show-current').trim(),'feature/slider')
    write(path,body(7))
    git('add','--',path)
    git('commit','-qm','Scale input')
    await click('Manage local branches')
    await text('+'+body(3).trim())
    await text('-'+body(7).trim())
    await shot('branches')
    // Refuse a checkout if either tip changes following review.
    git('branch','-f','demo','HEAD')
    await click('Switch branch')
    await page.locator('.vc-feedback').getByText(/target branch changed/).waitFor()
    await click('Close')
    git('branch','-f','demo','HEAD^')
    await click('Manage local branches')
    await text('+'+body(3).trim())
    write('untracked.txt','do not overwrite')
    await click('Switch branch')
    await page.locator('.vc-feedback').getByText(/Commit your changes/).waitFor()
    assert.equal(git('branch','--show-current').trim(),'feature/slider')
    rmSync(join(root,'untracked.txt'))
    await click('Switch branch')
    await text('demo')
    await idle()
    assert.equal(git('branch','--show-current').trim(),'demo')
    assert.deepEqual(await page.evaluate(()=>actions),[['rescan',true],['rescan',true]])
    assert.equal(readFileSync(join(root,'.env'),'utf8'),'EXAMPLE=must-stay-hidden\n')
    await click('Changes')
    write(path,body(4))
    git('add','--',path)
    write(path,body(5))
    await click('Refresh Git status')
    await idle()
    await click('Staged diff for '+path)
    await text('+'+body(4).trim())
    await text('-'+body(3).trim())
    await click('Cancel')
    await click('Working tree diff for '+path)
    await text('+'+body(5).trim())
    await text('-'+body(4).trim())
    await click('Cancel')
    await page.evaluate(path=>{
      demo.S.space.docs.set(path,{loaded:true,dirty:true})
      demo.renderSide()
    },path)
    assert.ok(await control('Stage '+path).isDisabled())
    assert.ok(await control('Unstage '+path).isEnabled())
    const before=calls.filter(op=>op==='gitStatus').length
    write(path,body(4))
    await page.evaluate(path=>{
      Object.assign(demo.S.space.docs.get(path),{dirty:false,version:'saved'})
      demo.renderSide()
      demo.renderSide()
    },path)
    await idle()
    assert.equal(calls.filter(op=>op==='gitStatus').length,before+1)
    assert.equal(await control('Working tree diff for '+path).count(),0)
    assert.ok(await control('Unstage '+path).isEnabled())
    assert.equal(git('show','HEAD:'+path),body(3))
    assert.deepEqual(errors,[])
    await page.close()
    console.log('Git sidebar • Chrome and native Swift on an isolated Git repository passed. Stage, unstage, diff, stale review, local commit, switch/create, branch comparison, blame, details, unsaved buffers and saved versions verified.')
  }
}finally{
  await browser.close()
  rmSync(base,{recursive:true,force:true})
}
