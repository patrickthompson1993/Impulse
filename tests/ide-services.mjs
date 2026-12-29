// Black-box browser tests against the actual no-server IDE artifact. All work
// uses ephemeral workspaces. Native bridge behavior has its own Swift fixtures.
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join,resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'
import {binary} from './helpers.mjs'

const url=pathToFileURL(resolve(process.env.CRADLE_IDE||join(dirname(binary),'IDE.html'))).href
const dir=mkdtempSync(join(tmpdir(),'impulse-services-'))
const file=join(dir,'profile.sqlite3')
const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
const errors=[],network=[]
async function harness() {
  const p=await browser.newPage({offline:true,viewport:{width:1440,height:940}})
  p.on('pageerror',e=>errors.push(e.stack))
  p.on('request',request=>{if(/^https?:/.test(request.url()))network.push(request.url())})
  p.setDefaultTimeout(9000)
  const d=p.locator('#dialog[open]')
  const start=async(hash='')=>{
    await p.goto(url+hash)
    await p.waitForFunction(()=>window.cradleWorkbench?.ready)
  }
  const call=id=>p.evaluate(x=>window.cradleWorkbench.dispatch(x),id)
  const at=(selector,label)=>d.locator(selector).filter({hasText:label}).first()
  const click=(selector,label)=>at(selector,label).click()
  const button=name=>d.getByRole('button',{name,exact:true}).first()
  const label=name=>d.getByLabel(name,{exact:true})
  const text=()=>d.innerText()
  const tab=name=>click('.svc-tab',name)
  const item=name=>click('.svc-item',name)
  const mode=name=>click('.svc-switch',name)
  const show=async name=>{
    if(process.env.IMPULSE_SHOTS)await p.screenshot({path:join(process.env.IMPULSE_SHOTS,'service-'+name+'.png')})
  }
  const grid=d.locator('.svc-grid')
  const query=label('SQLite query')
  const execute=async (sql,pattern)=>{
    await query.fill(sql)
    await query.press('Control+Enter')
    await at('.svc-output',pattern).waitFor()
  }
  const open=async fixture=>{
    const pick=p.waitForEvent('filechooser')
    await button('Open SQLite').click()
    await (await pick).setFiles(fixture)
  }
  return {p,d,start,call,at,click,button,label,text,tab,item,mode,show,grid,query,execute,open}
}

function makeDatabase() {
  const db=new DatabaseSync(file)
  try {
    db.exec('CREATE TABLE accounts(id INTEGER PRIMARY KEY, display TEXT NOT NULL, access_token TEXT, note TEXT);'+
            'CREATE INDEX display_names ON accounts(display);'+
            'CREATE TABLE jobs(id INTEGER PRIMARY KEY, owner INTEGER REFERENCES accounts(id));'+
            'CREATE VIEW queue AS SELECT jobs.id, accounts.display FROM jobs JOIN accounts ON owner=accounts.id;'+
            'CREATE TABLE "quote""table" ("order" TEXT);'+
            'INSERT INTO "quote""table" VALUES (\'ready\');')
    const row=db.prepare('INSERT INTO accounts VALUES(?,?,?,?)')
    db.exec('BEGIN')
    for(let i=1;i<=251;i++)row.run(i,i===250?"O'Hara_100%":'Person '+i,'synthetic-secret-'+i,i===1?'a'.repeat(9000):null)
    db.exec('INSERT INTO jobs VALUES (12, 251); COMMIT')
  }finally {db.close()}
  return readFileSync(file)
}

async function browserLab() {
  const {p,d,start,call,at,click,button,label,text,tab,item,mode,show,grid,query,execute,open}=await harness()
  try {
    await start('#java')
    await call('services')
    await button('Open Relay Lab').click()
    await d.locator('.svc-http').waitFor()
    assert.equal(await d.locator('.svc-item').count(),3)
    assert.equal(await label('Local port').inputValue(),'8080')
    assert(await button('Send once').isDisabled())
    await label('Query · slow').fill('a+b & c')
    assert.match(await d.locator('.svc-preview').innerText(),/slow=a%2Bb\+%26\+c/)
    await item('/{id}')
    assert(await button('Copy HTTP').isDisabled())
    await label('Path · id').fill('a/b')
    assert.match(await d.locator('.svc-preview').innerText(),/relays\/a%2Fb/)
    await label('Preview profile').selectOption('dev')
    assert.equal(await label('Local port').inputValue(),'8181')
    await item('simulate')
    await label('JSON request body').fill('{')
    assert.match(await text(),/valid JSON/)
    await label('JSON request body').fill('{"name":"Test","latency":41.2}')
    assert(await button('Copy HTTP').isEnabled())
    await show('endpoint')
    await tab('Beans')
    await item('relayController')
    assert.match(await text(),/Type match/)
    await click('.svc-binding button','relayService')
    assert.match(await text(),/Injected into/i)
    await click('.svc-detail .svc-link','relay.threshold')
    assert.match(await text(),/@Value references/i)
    assert.match(await text(),/application-dev.properties/)
    await show('property')
    await button('Back to previous item').click()
    assert.match(await text(),/Injected into/i)
    await tab('Database')
    await click('.svc-list button','requests')
    assert.match(await text(),/Declared columns/i)
    await button('Try sample').click()
    await grid.waitFor()
    await mode('Structure')
    await click('button','services.id')
    await at('.svc-object','services').waitFor()
    await mode('SQL console')
    await button('Run query').click()
    await at('.svc-grid','Catalog').waitFor()
    await query.press('Control+Shift+Enter')
    await d.locator('.svc-plan-step').first().waitFor()
    assert.match(await text(),/INTEGER PRIMARY KEY/)
    await show('plan')
    const draft='SELECT r.du FROM requests r'
    await query.fill(draft)
    await query.evaluate(n=>{n.focus();n.setSelectionRange(11,11)})
    await query.press('Control+Space')
    await at('.svc-suggest','duration_ms').waitFor()
    await query.press('Tab')
    assert.equal(await query.inputValue(),'SELECT r.duration_ms FROM requests r')
    await query.press('Control+Enter')
    await label('Query history').locator('option').nth(2).waitFor({state:'attached'})
    assert.equal(await label('Query history').locator('option').count(),3)
    await label('Query history').selectOption('1')
    assert.match(await query.inputValue(),/JOIN services/)
    await button('Clear query history').click()
    assert(await label('Query history').isDisabled())
    await execute('SELECT 9223372036854775807 AS exact_id','9223372036854775807')
    await query.fill('SELECT 41 AS first; SELECT 37 AS second')
    await query.evaluate(n=>n.setSelectionRange(n.value.indexOf('SELECT 37'),n.value.length))
    await query.press('Control+Enter')
    await at('.svc-grid','second').waitFor()
    assert.equal(await grid.locator('td').innerText(),'37')
    for(const [sql,message] of [
      ['DELETE FROM requests',/Read-only/],
      ['PRAGMA user_version',/Read-only/],
      ["ATTACH 'other' AS side",/Read-only/],
      ['SELECT 1; SELECT 2',/only one SQL/]
    ]) {
      await query.fill(sql)
      await button('Run query').click()
      await at('.svc-console .svc-note',message).waitFor()
      assert.match(await text(),/Previous results/)
      await execute('SELECT 1 AS marker_'+sql.split(' ')[0],'marker_'+sql.split(' ')[0])
    }
    await button('Disconnect snapshot').click()
    assert.doesNotMatch(await text(),/History|marker_SELECT/)
    const bytes=makeDatabase()
    const wal=Buffer.from(bytes);wal[18]=wal[19]=2
    const sqlite=(name,buffer)=>({name,buffer,mimeType:'application/vnd.sqlite3'})
    await open(sqlite('wrong.db',Buffer.alloc(256)))
    await at('.svc-note','SQLite 3 snapshot').waitFor()
    await open(sqlite('live.db',wal))
    await at('.svc-note','uses WAL').waitFor()
    await open(file)
    await grid.waitFor()
    assert.equal(await grid.locator('tbody tr').count(),100)
    assert.match(await text(),/Sensitive values masked/)
    assert.match(await text(),/Long cells shortened/)
    assert.doesNotMatch(await text(),/synthetic-secret-/)
    await button('Next').click()
    await at('.svc-rows','Page 2').waitFor()
    assert.equal(await grid.locator('td').first().innerText(),'101')
    await button('Previous').click()
    await at('.svc-rows','Page 1').waitFor()
    await click('.svc-grid-order','id')
    await d.locator('th[aria-sort=ascending]').waitFor()
    await click('.svc-grid-order','id')
    await d.locator('th[aria-sort=descending]').waitFor()
    assert.equal(await grid.locator('td').first().innerText(),'251')
    await label('Filter column').selectOption('display')
    await label('Filter value').fill("O'Hara_100%")
    await label('Filter value').press('Enter')
    await at('.svc-result','1 row ·').waitFor()
    assert.match(await grid.innerText(),/O'Hara/)
    assert.equal(await grid.locator('tbody tr').count(),1)
    await grid.locator('td').nth(1).click()
    await show('data')
    await button('Edit SQL').click()
    assert.match(await query.inputValue(),/O''Hara_100%/)
    await execute('SELECT access_token AS raw, length(access_token) AS size, id FROM accounts LIMIT 2','raw')
    assert.doesNotMatch(await text(),/synthetic-secret-/)
    await execute('SELECT * FROM queue','Person 251')
    await execute('SELECT id FROM accounts UNION ALL SELECT id FROM jobs UNION ALL SELECT id FROM accounts','Result limit reached')
    await click('.svc-list button','quote"table')
    await at('.svc-grid','ready').waitFor()
    await mode('SQL console')
    await button('Use table').click()
    assert.match(await query.inputValue(),/"quote""table"/)
    await query.fill('WITH RECURSIVE slow(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM slow) SELECT count(*) FROM slow')
    await button('Run query').click()
    await button('Cancel').click()
    await at('.svc-note','worker closed').waitFor()
    await button('Try sample').click()
    await grid.waitFor()
    await p.setViewportSize({width:620,height:760})
    await show('compact')
    assert(await d.evaluate(el=>el.scrollWidth<=el.clientWidth+2))
    await p.keyboard.press('Escape')
    await call('database')
    assert.doesNotMatch(await text(),/History|synthetic-secret|profile.sqlite3/)
    assert.doesNotMatch(await p.evaluate(()=>JSON.stringify(localStorage)),/marker_SELECT|synthetic-secret-|O'Hara_100%/)
    assert.deepEqual(readFileSync(file),bytes)
  }finally {await p.close()}
}


// A narrow native bridge fixture exercises real IDE document loading, rendering,
// request validation, navigation, task selection and session cleanup. It never
// launches a build, opens a socket or sends workspace data out of this page.
async function desktopFixture({stress=0}={}) {
  const {p,d,start,call,at,button,click,label,text,tab,item,mode,grid,query,show}=await harness()
  const root='/virtual/Impulse Spring'
  const main='catalog/src/main/kotlin/demo/Api.kt'
  const files={
    [main]:[
      'package demo',
      '// @RestController class Fake { @GetMapping("/nope") fun nope() = 2 }',
      '@RestController',
      '@RequestMapping(path = ["/v1", "/v2"])',
      'class Api(private val store: Store, @Qualifier("disk") val preferred: Store, val clock: Clock) {',
      '    @GetMapping("/items/{id:[0-9]{1,4}}")',
      '    fun fetch(@PathVariable("id") id: Long, @RequestParam("q") term: String) = store.fetch(id, term)',
      '    @PostMapping("/items")',
      '    fun create(@RequestBody body: Input) = store.create(body)',
      '    @GetMapping("/privileged")',
      '    fun check(@RequestHeader("Authorization") auth: String) = auth.isNotEmpty()',
      '}',
      '@Entity @Table(name = "requests")',
      'data class Event(val id: Long)',
      'interface Events : JpaRepository<Event, Long>'
    ].join('\n'),
    'catalog/src/main/java/demo/Main.java':'package demo;\n@SpringBootApplication class Main { public static void main(String[] args) {} }',
    'catalog/src/main/java/demo/Storage.java':[
      'package demo;',
      'interface Store {}',
      '@Service("disk") class Disk implements Store {}',
      '@Service("ram") @Profile("dev") class Ram implements Store {}',
      '@Configuration class Storage {',
      '  @Bean public Monitor monitor(@Qualifier("disk") Store storage) { return new Monitor(storage); }',
      '  @Bean @Primary public Flags featureFlags() { return new Flags(); }',
      '  @Bean public Flags flags() { return new Flags(); }',
      '}',
      '@Component class Login { @Autowired private Flags current; }',
      '@Controller @RequestMapping("/v1") class Other {',
      '  @RequestMapping(value="/items",method={RequestMethod.POST,RequestMethod.PUT})',
      '  public String other() { return "GET /ignored"; }',
      '}'
    ].join('\n'),
    'catalog/src/main/resources/application.yml':[
      'spring:', '  application:','    name: relay-queue','  profiles:','    active: dev',
      'server:', '  port: 9000', '  servlet:', '    context-path: /gateway',
      'database:','  password: never-show-this', '---', 'spring:', '  config:', '    activate:',
      '      on-profile: dev', 'server:', '  port: 9191'
    ].join('\n'),
    'catalog/src/main/resources/db/migration/V1__setup.sql':[
      "-- CREATE TABLE ignore(line BAD);",
      "CREATE TABLE requests(id INTEGER PRIMARY KEY, status INT, cost DECIMAL(10, 2), audit TEXT);",
      "INSERT INTO requests VALUES(1, 200, 20.20, 'never-show-this');"
    ].join('\n'),
    'settings.gradle.kts':'include("catalog")\n',
    'catalog/build.gradle.kts':'plugins { id("org.springframework.boot") version "4.2.1" }'
  }
  try {
    await p.addInitScript(({files,root,main,stress})=>{
      for(let i=0;i<stress;i++)files['catalog/src/main/java/demo/units/Unit'+i+'.java']=
        'package demo.units;\n@Service public class Unit'+i+' { public long add(long a, long b){ return a+b; } }\n'
      const read=path=>({path,text:files[path],version:'1:'+files[path].length})
      window.mock=[]
      window.cradleIDE={platform:'mac',capabilities:['services'],async request(op,args={}){
        if(op==='workspace')return {root,name:'Catalog',path:main,files:Object.entries(files).map(([path,text])=>({path,size:text.length}))}
        if(op==='read')return read(args.path)
        if(op==='readBatch')return {files:args.paths.map(read)}
        if(op==='services') {
          window.mock.push(args)
          if(args.action==='request')return {status:200,ms:4.1,bytes:33,body:'{"test":"trusted approval stub"}'}
          if(args.action==='sample')return {id:'fixture',name:'Native snapshot',tables:[{name:'requests',type:'table'}],version:'fixture'}
          if(args.action==='inspect')return {columns:[{name:'id',type:'INTEGER',primary:1},{name:'status',type:'INTEGER'}],foreignKeys:[],indexes:[]}
          if(args.action==='sql')return {columns:['id','status'],rows:[[471,200]],ms:0.32}
          if(args.action==='attach')return {cancelled:true}
          if(args.action==='close'||args.action==='cancel')return {}
          throw Error('Unexpected service bridge operation')
        }
        if(/^(?:save|rename|delete|write|jvmStart)/i.test(op))throw Error('Unexpected write or launch')
        return true
      }}
    },{files,root,main,stress})
    await start()
    if(stress) {
      const measure=()=>p.evaluate(async()=>{
        let ticks=0,gap=0,then=performance.now(),start=then
        const timer=setInterval(()=>{let now=performance.now();gap=Math.max(gap,now-then);then=now;ticks++},20)
        await window.cradleWorkbench.dispatch('services')
        clearInterval(timer)
        return {ms:Math.round(performance.now()-start),maxGapMs:Math.round(gap),ticks}
      })
      const cold=await measure()
      await tab('Beans')
      await label('Filter beans').fill('Unit'+(stress-1))
      await item('unit'+(stress-1))
      assert.match(await text(),/Service/)
      await p.keyboard.press('Escape')
      const warm=await measure()
      console.log('Spring source index, '+stress+' Java components + fixture',JSON.stringify({cold,warm}))
      assert(cold.ticks>0,'Source indexing should yield to the UI')
      return
    }
    await call('services')
    assert.equal(await d.locator('.svc-item').count(),8)
    assert.doesNotMatch(await text(),/nope|never-show-this/)
    await item('fetch')
    assert.match(await text(),/relay-queue/)
    assert.equal(await label('Local port').inputValue(),'9191')
    assert(await button('Send once').isDisabled())
    await label('Path · id').fill('101')
    await label('Query · q').fill('two words')
    const request='/gateway/v1/items/101?q=two+words'
    assert((await text()).includes(request))
    assert(await button('Send once').isEnabled())
    await button('Send once').click()
    await at('.svc-response','trusted approval stub').waitFor()
    const calls=()=>p.evaluate(()=>window.mock)
    const sent=(await calls()).filter(x=>x.action==='request')
    assert.equal(sent.length,1)
    assert.equal(sent[0].path,request)
    assert.equal(sent[0].root,root)
    assert.equal(sent[0].method,'GET')
    assert.equal(sent[0].port,9191)
    await label('Query · q').fill('other')
    assert.match(await text(),/Previous request/)
    await label('Local port').fill('22')
    assert(await button('Send once').isDisabled())
    await label('Local port').fill('8181')
    for(const path of ['https://example.invalid','//other','/%2fhost','/p?access_token=value','/p#f','/%zz']) {
      await label('Local path').fill(path)
      assert(await button('Send once').isDisabled(),path)
    }
    await item('/privileged')
    assert.match(await text(),/requires a header/)
    assert(await button('Send once').isDisabled())
    await item('create')
    assert.match(await text(),/overlapping paths/i)
    await label('JSON request body').fill('{"test":2}')
    assert(await button('Send once').isEnabled())
    await tab('Beans')
    await item('api')
    assert.match(await text(),/Multiple matching declarations/)
    assert.match(await text(),/External or unresolved/)
    assert.match(await text(),/@Qualifier/)
    await show('wiring')
    await label('Preview profile').selectOption('')
    assert.doesNotMatch(await text(),/Multiple matching declarations/)
    await item('login')
    assert.match(await text(),/@Primary/)
    await item('monitor')
    assert.match(await text(),/@Qualifier/)
    await item('events')
    assert.match(await text(),/Spring Data/)
    await tab('Configuration')
    await item('database.password')
    assert.match(await text(),/Masked/)
    assert.doesNotMatch(await text(),/never-show-this/)
    await tab('Database')
    await click('.svc-list button','Event')
    assert.match(await text(),/@Entity · Event/)
    await button('Try sample').click()
    await at('.svc-grid','471').waitFor()
    await mode('Structure')
    await click('.svc-list button','V1__setup.sql')
    assert.match(await text(),/Missing in snapshot/)
    assert.doesNotMatch(await text(),/never-show-this/)
    await button('Inspect snapshot').click()
    await at('.svc-schema-row','INTEGER').waitFor()
    await button('Open SQLite').click()
    assert.match(await text(),/Native snapshot/)
    await mode('SQL console')
    await query.fill('SELECT 471')
    await button('Run query').click()
    await at('.svc-grid','471').waitFor()
    const sql=(await calls()).filter(x=>x.action==='sql')
    assert.equal(sql.at(-1).sql,'SELECT 471')
    assert(sql.every(x=>x.id==='fixture'))
    await tab('Endpoints')
    await item('fetch')
    await button('Open source').click()
    await d.waitFor({state:'hidden'})
    const ink=p.locator('.ink').first()
    const selected=()=>ink.evaluate(n=>n.value.slice(n.selectionStart,n.selectionEnd))
    assert.equal(await selected(),'fetch')
    const history=await calls()
    assert.equal(history.at(-1).action,'close')
    assert.equal(new Set(history.map(item=>item.session)).size,1)
    await ink.pressSequentially('renamed')
    await call('services')
    await at('.svc-item','renamed').waitFor()
    assert.doesNotMatch(await text(),/\.fetch\(/)
    for(const action of ['Run','Debug']) {
      await button(action).click()
      await at('code,pre',':catalog:bootRun').waitFor()
      assert.equal((await text()).includes('--debug-jvm'),action==='Debug')
      await p.keyboard.press('Escape')
      await call('services')
    }
  } finally {await p.close()}
}

try {
  if(process.env.IMPULSE_SERVICE_STRESS)await desktopFixture({stress:10000})
  await desktopFixture()
  await browserLab()
  assert.deepEqual(errors,[])
  assert.deepEqual(network,[])
  console.log('Impulse Services • Spring Boot, SQLite and offline browser fixtures passed.')
}finally {
  await browser.close()
  rmSync(dir,{recursive:true,force:true})
}
