// The native fixture operates only in temporary repositories. Local Git and
// network tests use file remotes in this same directory and no user credentials.
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdtempSync,readFileSync,mkdirSync,readdirSync,writeFileSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'
if(process.platform!=='darwin'){
  console.log('Native repository tests require macOS.')
  process.exit(0)
}

const temp=realpathSync(mkdtempSync(join(tmpdir(),'impulse-remotes-')))
const root=join(temp,'Project A')
const bridge=process.env.IMPULSE_GIT_FIXTURE||join(temp,'test-git')
const env={PATH:'/usr/bin:/bin',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',HOME:temp,
  GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'file',LC_ALL:'C'}
const file='App.cradle'
const write=(src,path=file)=>writeFileSync(join(root,path),src)
const read=(path=file)=>readFileSync(join(root,path),'utf8')
const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:root,env,encoding:'utf8',stdio:'pipe'}).trim()
const fixture=join(temp,'gh-fixture')
const run=(op,args={},folder=root)=>{
  const output=JSON.parse(execFileSync(bridge,op.startsWith('github')?[folder,fixture]:[folder],{input:JSON.stringify({op,args}),encoding:'utf8',maxBuffer:1024*1024*10}))
  if(output.failure)throw Error(output.failure)
  return output
}
const commit=name=>{git('add','--all');git('commit','-qm',name);return git('rev-parse','HEAD')}
const top=()=>git('rev-parse','HEAD')
try{
  mkdirSync(root)
  if(!process.env.IMPULSE_GIT_FIXTURE)execFileSync('/usr/bin/swiftc',['-swift-version','5','-parse-as-library',
    'native/ide/Workspace.swift','native/ide/LocalTools.swift',...readdirSync('native/ide')
      .filter(n=>/^Git.*\.swift$/.test(n)).map(n=>join('native/ide',n)),'native/ide/tests/GitBridge.swift','-o',bridge],{stdio:'inherit'})
  git('init','-q','-b','main')
  git('config','user.name','Impulse Tester')
  git('config','user.email','example@example.test')
  const program=n=>'const score = (value: number) -> number -> value * '+n+'\nexport { score }\ntest "score" { score(3) == 3 }\n'
  write(program(1))
  const base=commit('First change')
  const address=join(temp,'Origin Bare')
  git('init','-q','--bare','-b','main',address)
  const remoteList=()=>run('gitRemoteList').items
  const setRemote=(args,confirmation)=>{
    const {seal}=run('gitRemotePlan',args)
    return run('gitRemoteEdit',{...args,seal,confirmation})
  }
  for(const val of ['https://user:x@github.com/a/b.git','http://host/a','ssh://other@github.com/org/repo','ext::fake','github.com/o/r','--mirror','https://host/../path']){
    assert.throws(()=>setRemote({action:'add',name:'wrong',address:val}),/URL/)
  }
  assert.deepEqual(remoteList(),[])
  setRemote({action:'add',name:'origin',address})
  const item=remoteList()[0]
  assert.equal(item.address,address)
  const pushArgs={name:item.name,stamp:item.stamp,source:'main',destination:'main'}
  const preview=(extra={})=>run('gitPushPlan',{...pushArgs,...extra})
  const push=(plan,extra={})=>run('gitPush',{...pushArgs,...extra,seal:plan.seal})
  const start=preview()
  assert.equal(start.head,base)
  assert.equal(start.old,'')
  assert.equal(start.commits[0].title,'First change')
  assert.equal(start.count,1)
  assert.equal(push(start).updated,true)
  assert(preview().same)
  assert.equal(git('--git-dir',address,'rev-parse','main'),base)
  write(program(2))
  const second=commit('Next change')
  const outgoing=preview()
  assert.equal(outgoing.count,1)
  assert.match(outgoing.patch.stdout,/value \* 2/)
  write(program(3))
  const third=commit('Last change')
  assert.throws(()=>push(outgoing),/changed/)
  const stale=preview()
  git('push','-q',address,second+':refs/heads/main')
  assert.throws(()=>push(stale),/changed/)
  const fetched=run('gitFetch',item)
  assert.deepEqual(fetched.changed,['main'])
  assert.equal(git('rev-parse','origin/main'),second)
  push(preview())
  assert.equal(git('--git-dir',address,'rev-parse','main'),third)
  const other={destination:'feature/update'}
  push(preview(other),other)
  git('branch','feature/old',base)
  assert.equal(preview({source:'feature/old'}).allowed,false)
  const force={source:'feature/old',force:true}
  const rewrite=preview(force)
  assert.equal(rewrite.lost,2)
  assert.throws(()=>push(rewrite,force),/confirm/)
  push(rewrite,{...force,confirmation:'main'})
  assert.equal(git('--git-dir',address,'rev-parse','main'),base)
  const pullTarget={...item,prune:false,branch:other.destination}
  assert.equal(run('gitFetch',pullTarget).name,'origin')
  git('--git-dir',address,'update-ref','-d','refs/heads/feature/update')
  assert.throws(()=>run('gitFetch',pullTarget),/disappeared|could not reach/)
  assert.equal(git('rev-parse','origin/feature/update'),third)
  assert.deepEqual(run('gitFetch',{...item,prune:true}).changed,['feature/update'])
  git('remote','set-url','origin','https://example.test/other/repo.git')
  assert.throws(()=>run('gitFetch',item),/changed/)
  git('remote','set-url','origin',address)
  git('config','remote.origin.pushurl','https://example.test/other/repo.git')
  assert.throws(()=>run('gitFetch',item),/transport/)
  git('config','--unset','remote.origin.pushurl')
  setRemote({action:'add',name:'spare',address})
  const spare={...remoteList()[1],action:'remove'}
  assert.throws(()=>setRemote(spare,'wrong'),/confirm/)
  setRemote(spare,'spare')
  assert.equal(remoteList().length,1)
  console.log('Remote transport PASS • actual bare remote, add/remove, prune, lease, stale local/remote and URL checks')
  // The subprocess below stands in for the official CLI only in this fixture.
  // It accepts the same argv and stdin as the installed client. No network.
  setRemote({action:'add',name:'upstream',address:'git@github.com:example/project.git'})
  const github=remoteList().find(x=>x.name==='upstream')
  assert.equal(github.github,'example/project')
  writeFileSync(fixture,`#!/usr/bin/python3
import json,os,sys
argv=sys.argv[1:]
assert argv[:3]==['api','--hostname','github.com']
assert not any(k in os.environ for k in ['GH_TOKEN','GITHUB_TOKEN'])
verb,path=argv[6:8]
assert path.startswith('repos/example/project/')
payload=json.load(sys.stdin) if verb=='POST' else {}
if verb=='POST':
    with open(os.path.join(os.path.dirname(__file__),'posts'),'a') as fp:
        print(json.dumps(payload),file=fp)
pr={'number':42,'state':'open','user':{'login':'dev'},'title':'Improve search <img src=x>','head':{'sha':'1'*40,'label':'example:feature/update'},'base':{'ref':'main'},'body':'Review the ranking','changed_files':1,'additions':1,'deletions':1,'mergeable':True}
if '/files?' in path:
    out=[{'filename':'App.cradle','status':'modified','patch':'@@ -1 +1 @@\\n-const score = 1\\n+const score = 3','additions':1,'deletions':1}]
elif '/check-runs' in path:
    out={'check_runs':[{'name':'Unit tests','conclusion':'success'}]}
elif '/comments?' in path or '/reviews?' in path:
    out=[{'user':{'login':'reviewer'},'state':'COMMENTED','body':'Great improvement','line':1,'path':'App.cradle'}]
elif '/pulls?' in path:
    out=[pr]
elif path.endswith('/reviews'):
    assert payload['commit_id']==pr['head']['sha']
    out={'state':'APPROVED' if payload['event']=='APPROVE' else 'COMMENTED'}
else:
    out=pr
print(json.dumps(out))
`,{mode:0o700})
  const gh=(op,options={})=>run('github'+op,{...github,...options})
  const pr=gh('List').items[0]
  assert.equal(pr.number,42)
  const selected={number:pr.number,sha:pr.sha}
  assert.equal(gh('Detail',selected).files,1)
  assert.match(gh('Files',selected).items[0].patch,/score = 3/)
  for(const kind of ['checks','reviews','conversation','inline'])
    assert.equal(gh('Discussion',{...selected,kind}).items.length,1)
  assert.throws(()=>gh('Review',{...selected,sha:'2'.repeat(40),event:'APPROVE'}),/another commit/)
  assert.throws(()=>gh('Review',{...selected,event:'REQUEST_CHANGES'}),/blank/)
  assert.throws(()=>gh('Create',{title:'Hi',head:'main',base:'main'}),/different/)
  assert.throws(()=>run('githubList',item),/github.com/)
  gh('Review',{...selected,event:'COMMENT',path:file,line:1,side:'RIGHT',body:'Check this'})
  gh('Review',{...selected,event:'APPROVE'})
  gh('Review',{...selected,event:'REQUEST_CHANGES',body:'More tests'})
  gh('Create',{head:'feature/update',base:'main',title:'Please review',draft:true})
  const posts=()=>readFileSync(join(temp,'posts'),'utf8').trim().split('\n').map(x=>JSON.parse(x))
  assert.deepEqual(posts().map(p=>p.event||p.title),['COMMENT','APPROVE','REQUEST_CHANGES','Please review'])
  assert.equal(posts()[0].comments[0].side,'RIGHT')
  assert.equal(posts()[2].commit_id,pr.sha)
  assert.equal(posts()[3].draft,true)
  console.log('GitHub adapter PASS • local CLI fixture, read, draft, inline, review, moved head guard')
  if(!process.env.IMPULSE_NATIVE_ONLY){
    const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
    const p=await browser.newPage({offline:true,viewport:{width:1450,height:940}})
    const errors=[],out=process.env.IMPULSE_TEST_SCREENSHOTS
    p.on('pageerror',e=>errors.push(e.message))
    const dialog=p.locator('#dialog')
    const b=(name,area=dialog)=>area.getByRole('button',{name,exact:true})
    const click=async(name,area)=>{
      await b(name,area).click()
      await p.waitForFunction(()=>!document.querySelector('.gr-frame[aria-busy=true],.rl-frame[aria-busy=true]'))
    }
    const show=async name=>{if(out)await p.screenshot({path:join(out,'git-'+name+'.png')})}
    const start=id=>p.evaluate(x=>window.cradleWorkbench.dispatch(x),id)
    try{
      p.setDefaultTimeout(8000)
      const approved=new Set()
      const relay=(...args)=>JSON.parse(execFileSync(process.execPath,[
        '--disable-warning=ExperimentalWarning',resolve('tools/relay/relay.mjs'),'--store',join(temp,'store'),...args
      ],{encoding:'utf8'}))
      relay('connect','scoring',root,file)
      const consumer=join(temp,'queue')
      mkdirSync(consumer)
      const peer='use library scoring\nconst rank = () -> number -> scoring.score(10)\ntest "ranking" { rank() == 10 }\n'
      writeFileSync(join(consumer,file),peer)
      relay('connect','queue',consumer,file)
      const parallel=join(temp,'Agent folders')
      const results=['physics','screen','physics','screen']
      const combined=join(temp,'Reviewed folder')
      await p.exposeFunction('fixtureCall',(op,args)=>{
        if(['appearance','shortcuts','edited','dirty','title'].includes(op))return true
        if(op==='relay'){
          if(args.action==='view')return {...relay('view'),server:{}}
          if(args.action==='impact')return relay('impact',args.id)
          if(args.action==='worktrees')return relay('worktrees',args.revision,parallel,...args.agents)
          if(args.action==='record')return relay('record',args.revision,join(parallel,results.shift()),args.name)
          if(args.action==='merge'||args.action==='resolve'){
            const more=args.action==='merge'?['merge',args.left,args.right,args.name]:['resolve',args.name]
            const child=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',
              resolve('tools/relay/relay.mjs'),'--store',join(temp,'store'),...more],
              {encoding:'utf8',input:JSON.stringify(args.review)})
            assert([0,2].includes(child.status),child.stderr)
            return JSON.parse(child.stdout)
          }
          if(args.action==='export')return relay('export',args.revision,combined)
          if(args.action==='compare')return relay('compare',args.from,args.to)
          if(args.action==='outgoing')return relay('outgoing',root,args.base,args.head)
          if(args.action==='current')return relay('status','live')
          throw Error('Unexpected Relay operation.')
        }
        if(op==='gitRemoteTrust'){approved.add(args.stamp);return {trusted:true,automatic:false}}
        if(op==='gitRemoteRevoke'){approved.delete(args.stamp);return {}}
        if(op==='gitRemoteList'){
          const result=run(op,args)
          for(const r of result.items)r.trusted=approved.has(r.stamp)
          return result
        }
        if(op.startsWith('github')||['gitFetch','gitPushPlan','gitPush'].includes(op))
          assert(approved.has(args.stamp))
        return run(op,args)
      })
      await p.addInitScript(()=>{window.cradleIDE={request:(op,args)=>window.fixtureCall(op,args)}})
      await p.goto(pathToFileURL(resolve(process.env.CRADLE_IDE||'dist/IDE.html')).href)
      await p.waitForFunction(()=>window.cradleWorkbench?.ready)
      await start('connections')
      await click('Agents')
      await dialog.getByLabel('Agent names').fill('physics, Physics')
      await click('Create Git worktrees…')
      assert.match(await dialog.innerText(),/different name/)
      await dialog.getByLabel('Agent names').fill('physics, screen')
      await click('Create Git worktrees…')
      assert.match(await dialog.innerText(),/agent\/screen/)
      await show('worktrees')
      const initial=await dialog.getByLabel('Base version').inputValue()
      const before=read()
      writeFileSync(join(parallel,'physics','scoring',file),program(1))
      writeFileSync(join(parallel,'screen','queue',file),peer+'// new UI\n')
      for(const name of ['algorithm','view']){
        await dialog.getByLabel('Result name').fill(name)
        await click('Record folder…')
        assert.match(await dialog.innerText(),new RegExp('Recorded '+name))
      }
      await dialog.getByLabel('Merge name').fill('review')
      await click('Merge and check')
      assert.match(await dialog.innerText(),/2 changed files/)
      assert.equal(read(),before)
      assert.equal(readFileSync(join(consumer,file),'utf8'),peer)
      await show('review')
      await click('Agents')
      await dialog.getByLabel('Base version').selectOption(initial)
      writeFileSync(join(parallel,'physics','scoring',file),program(4))
      writeFileSync(join(parallel,'screen','scoring',file),program(5))
      for(const name of ['tune','panel']){
        await dialog.getByLabel('Result name').fill(name)
        await click('Record folder…')
        assert.match(await dialog.innerText(),new RegExp('Recorded '+name))
      }
      await dialog.getByLabel('Merge name').fill('fixed')
      await click('Merge and check')
      assert.match(await dialog.locator('.rl-example').innerText(),/scoring\.score\(1\)[\s\S]*Left → 4[\s\S]*Right → 5/)
      const editor=dialog.getByLabel('Region result')
      assert(await b('Save and recheck').isDisabled())
      await click('Use left')
      assert.match(await editor.inputValue(),/value \* 4/)
      await click('Use right')
      assert.match(await editor.inputValue(),/value \* 5/)
      await click('Clear choice')
      assert(await b('Save and recheck').isDisabled())
      await editor.fill(program(1).split('\n')[0]+'\n')
      await show('resolve')
      await click('Save and recheck')
      assert.match(await dialog.innerText(),/2 changed files/)
      await click('Export result…')
      assert.equal(readFileSync(join(combined,'scoring',file),'utf8'),program(1))
      assert.equal(readFileSync(join(combined,'queue',file),'utf8'),peer+'// new UI\n')
      assert.equal(read(),before)
      assert.equal(readFileSync(join(consumer,file),'utf8'),peer)
      await click('Close')
      console.log('Agent UI PASS • both conflict choices, manual resolution, combined tests and reviewed export')
      console.log('Agent UI PASS • branch a checkpoint, record each folder, combine, compare, leave live sources intact')
      await start('remotes')
      const scope=name=>dialog.locator('.rl-section').filter({hasText:name}).first()
      await click('Connect…',scope('Origin Bare'))
      await click('Fetch')
      await click('Push…')
      await click('Preview push')
      assert.match(await dialog.innerText(),/Next change/)
      assert.match(await dialog.innerText(),/Last change/)
      await click('Check connected projects')
      assert.match(await dialog.innerText(),/Passed → Failed/)
      assert.match(await dialog.innerText(),/Failing tests/)
      assert.match(await dialog.innerText(),/scoring → queue/)
      await show('push')
      writeFileSync(join(consumer,file),peer+'// changed in queue\n')
      await click('Push to origin')
      assert.equal(git('--git-dir',address,'rev-parse','main'),base)
      assert.match(await dialog.innerText(),/Workspace changed/)
      write(program(1))
      await click('Check connected projects')
      assert.match(await dialog.innerText(),/Saved edits differ/)
      assert.match(await dialog.innerText(),/Passed → Failed/)
      await click('Push to origin')
      write(program(3))
      assert.equal(git('--git-dir',address,'rev-parse','main'),third)
      await click('Pull…')
      await click('Fetch and review')
      assert.match(await dialog.innerText(),/Already up to date/)
      await click('Back')
      await click('Disconnect')
      await click('GitHub')
      await click('Connect…')
      await click('Pull requests')
      await click('Open pull request 42')
      assert.equal(await dialog.locator('img').count(),0)
      await click('Files changed')
      await dialog.locator('.gr-changed summary').click()
      await show('github')
      await click('Comment on App.cradle new line 1')
      await dialog.getByLabel('Review body').fill('Looks good')
      await click('Submit review')
      assert.equal(posts().at(-1).comments[0].body,'Looks good')
      await click('Checks')
      assert.match(await dialog.innerText(),/Unit tests/)
      await click('Back to request')
      await click('Review changes')
      await dialog.getByLabel('Review action').selectOption('APPROVE')
      await click('Submit review')
      assert.equal(posts().at(-1).event,'APPROVE')
      await click('All pull requests')
      await click('New pull request')
      await dialog.getByLabel('Pull request title').fill('Improve discovery')
      await dialog.getByLabel('Published head branch').fill('feature/update')
      await click('Create pull request')
      assert.equal(posts().at(-1).title,'Improve discovery')
      assert.deepEqual(errors,[])
      console.log('Remote UI PASS • pinned peer tests, stale peer block, local Git push, fetch, pull preview, trust, PR details, checks, inline comment, approve, create')
    }catch(error){
      console.error((await dialog.innerText({timeout:500}).catch(()=>p.locator('body').innerText())).slice(-540),errors.slice(0,3))
      await show('remotes-failure')
      throw error
    }finally{await browser.close()}
  }
} finally {
  rmSync(temp,{recursive:true,force:true})
}
