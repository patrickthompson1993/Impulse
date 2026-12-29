// Black-box browser tests against the actual no-server IDE artifact. All work
// uses ephemeral workspaces. Native bridge behavior has its own Swift fixtures.
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {execFileSync,spawn} from 'node:child_process'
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
    try {await p.waitForFunction(()=>window.cradleWorkbench?.ready)}
    catch(e) {throw Error((errors.join('\n')||await p.locator('body').innerText()).slice(0,800),{cause:e})}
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
            'CREATE INDEX display_names ON accounts(display DESC, lower(display)) WHERE id>0;'+
            'CREATE TABLE jobs(id INTEGER PRIMARY KEY, owner INTEGER REFERENCES accounts ON DELETE CASCADE);'+
            'CREATE TABLE teams(id INTEGER, zone TEXT, name TEXT, PRIMARY KEY(zone,id));'+
            'CREATE TABLE team_jobs(job INTEGER, zone TEXT, team INTEGER, FOREIGN KEY(zone,team) REFERENCES teams);'+
            "INSERT INTO teams VALUES (2,'east','One'), (2,'west','Two');"+
            "INSERT INTO team_jobs VALUES (7,'east',2);"+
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

async function repositoryQueries() {
  const {p,d,start,call,at,button,label,text,tab,item,show,grid,query}=await harness()
  try {
    await start('#java')
    const ink=p.locator('.ink').first()
    const source=[
      'package lab;',
      '@Entity @Table(name="requests") class Request {',
      '  @Id @Column(name="id") long pk;',
      '  int status;',
      '  @Column(name="duration_ms") BigDecimal latency;',
      '  String route;',
      '  @ManyToOne @JoinColumn(name="service_id") Service unit;',
      '}',
      '@Entity class Service { @Id long id; String name; }',
      'interface Requests extends JpaRepository<Request, Long> {',
      '  List<Request> findTop3ByStatusAndLatencyBetweenOrderByLatencyDesc(int status, BigDecimal lo, BigDecimal hi);',
      '  Optional<Request> findById(Long id);',
      '  List<Request> findByUnit_Id(Long owner, Pageable pageable);',
      '  Long countByUnitNameOrRoute(String name, String path);',
      '  @Query("from Request r where r.route = :path and r.status = ?2 and 1 = 1 and r.route <> \'never-show-this\'")',
      '  List<Request> lookup(@Param("path") String key, int state);',
      '  @Query("select r from Request r where r.throttled = :missing") List<Request> unresolved(String value);',
      '  @NativeQuery("select * from requests where id = ?4") Request wrongPosition(int id);',
      '  void deleteByRoute(String route);',
      '  boolean existsByRouteIsNotNullAndStatusGreaterThanEqual(int status);',
      '  List<Request> findDistinctByStatusOrderByRouteAscLatencyDesc(int status);',
      '  long countByLatencyLessThan(BigDecimal duration);',
      '  List<Request> findByLatencyBetween(BigDecimal start);',
      '  @Query("select r from Request r where r.status = :#{#derived}") List<Request> expression(String item);',
      '  default List<Request> findByNotAnOperation() { return List.of(); }',
      '}'
    ].join('\n')
    await ink.fill(source)
    const focus=source.indexOf('findTop3')
    await ink.evaluate((node,pos)=>node.setSelectionRange(pos,pos),focus)
    await call('services')
    const selector=label('Repository method')
    await selector.waitFor()
    assert.equal(await selector.inputValue(),'0')
    assert.equal(await selector.locator('option').count(),13)
    const select=i=>selector.selectOption(String(i))
    const derived=()=>d.locator('.svc-derived').innerText()
    const sql='SELECT *\nFROM "requests"\nWHERE "status" = :status AND "duration_ms" BETWEEN :lo AND :hi\nORDER BY "duration_ms" DESC\nLIMIT 3;'
    assert.equal(await derived(),sql)
    await show('repository')
    await button('Open SQL preview').click()
    assert.equal(await label('Project SQL').inputValue(),sql)
    await button('Try sample').click()
    await query.waitFor()
    assert.equal(await query.inputValue(),sql)
    assert.equal(await grid.count(),0)
    await button('Run query').click()
    assert.equal(await label('Type for :status').inputValue(),'integer')
    assert.equal(await label('Type for :lo').inputValue(),'decimal')
    await label('Value for :status').fill('200')
    await label('Value for :lo').fill('19')
    await label('Value for :hi').fill('45')
    await button('Run with values').click()
    await at('.svc-grid','41.2').waitFor()
    assert.equal(await grid.locator('tbody tr').count(),2)
    assert.deepEqual(await grid.locator('tbody tr td:last-child').allInnerTexts(),['41.2','19'])
    await button('Back to previous item').click()
    await select(1)
    assert.match(await derived(),/WHERE "id" = :id/)
    assert.match(await text(),/Request\.pk → id/)
    await select(2)
    assert.match(await derived(),/WHERE "service_id" = :owner/)
    assert.match(await text(),/Pageable is supplied at runtime/)
    await select(3)
    assert.match(await text(),/Service\.name/)
    assert.match(await text(),/requires a join/)
    await select(4)
    assert.match(await text(),/JPQL/)
    assert.match(await text(),/:path · String/)
    assert.doesNotMatch(await text(),/never-show-this|No parameter|No argument/)
    assert.equal(await button('Open SQL preview').count(),0)
    await select(5)
    assert.match(await text(),/No parameter named :missing/)
    assert.match(await text(),/No mapped property for Throttled/)
    await select(6)
    assert.match(await text(),/No argument for \?4/)
    await select(7)
    assert.match(await text(),/Modifying method/)
    assert.equal(await button('Open SQL preview').count(),0)
    await select(8)
    assert.match(await derived(),/"route" IS NOT NULL AND "status" >= :status\nLIMIT 1;/)
    await select(9)
    assert.match(await derived(),/SELECT DISTINCT \*[\s\S]*ORDER BY "route" ASC, "duration_ms" DESC/)
    await select(10)
    assert.match(await derived(),/COUNT\(\*\) AS total[\s\S]*"duration_ms" < :duration/)
    await select(11)
    assert.match(await text(),/Expected 2 query arguments, found 1/)
    await select(12)
    assert.match(await text(),/dynamic or complex query text/)
    await button('Method source').click()
    await d.waitFor({state:'hidden'})
    assert.equal(await ink.evaluate(n=>n.value.slice(n.selectionStart,n.selectionEnd)),'expression')
    await call('services')
    await selector.waitFor()
    assert.equal(await selector.inputValue(),'12')
    await label('Filter beans').fill('findByLatencyBetween')
    await item('requests')
    await select(2)
    await button('Service.id → id').click()
    await d.waitFor({state:'hidden'})
    assert.equal(await ink.evaluate(n=>n.value.slice(n.selectionStart,n.selectionEnd)),'id')
  } finally {await p.close()}
}

async function browserLab() {
  const {p,d,start,call,at,click,button,label,text,tab,item,mode,show,grid,query,execute,open}=await harness()
  try {
    await start('#java')
    await call('httpClient')
    await label('Request method').selectOption('PATCH')
    await label('Local path').fill('/example')
    await label('JSON request body').fill('{"name":"Echo"}')
    assert.match(await d.locator('.svc-preview').innerText(),/PATCH http:\/\/127.0.0.1:8080\/example/)
    assert(await button('Send once').isDisabled())
    await p.keyboard.press('Escape')
    await call('services')
    await button('Open Relay Lab').click()
    await d.locator('.svc-http').waitFor()
    assert.equal(await d.locator('.svc-item').count(),3)
    assert.equal(await label('Local port').inputValue(),'8080')
    assert(await button('Send once').isDisabled())
    await tab('Requests')
    await item('Inspect one')
    assert.equal(await label('Local path').inputValue(),'/api/relays/2')
    assert.match(await text(),/RelayController\.one/)
    assert.match(await text(),/response checks · 3/i)
    await label('HTTP environment').selectOption('dev')
    assert.equal(await label('Local port').inputValue(),'8181')
    await button('Review collection').click()
    assert(await button('Run collection').isDisabled())
    assert.match(await text(),/2 selected · 0 may write/)
    await button('Back to request').click()
    await label('HTTP environment').selectOption('')
    await click('.svc-detail .svc-link','/{id}')
    await label('Path · id').waitFor()
    await button('Back to previous item').click()
    await item('Simulate a delay')
    assert.deepEqual(JSON.parse(await label('JSON request body').inputValue()),{id:2,name:'Echo',latency:42})
    await show('http')
    assert(await button('Copy HTTP').isEnabled())
    assert(await button('Send once').isDisabled())
    await tab('Endpoints')
    await label('Query · slow').fill('a+b & c')
    assert.match(await d.locator('.svc-preview').innerText(),/slow=a%2Bb\+%26\+c/)
    await item('/{id}')
    assert(await button('Copy HTTP').isDisabled())
    await label('Path · id').fill('a/b')
    assert.match(await d.locator('.svc-preview').innerText(),/relays\/a%2Fb/)
    await label('Preview profile').selectOption('dev')
    assert.equal(await label('Local port').inputValue(),'8181')
    await item('simulate')
    await button('Insert example').click()
    assert.deepEqual(JSON.parse(await label('JSON request body').inputValue()),{id:1,name:'Example',latency:41.2})
    assert(await button('Insert example').isDisabled())
    assert(await button('Open Relay').isEnabled())
    assert(await button('Copy HTTP').isEnabled())
    await label('JSON request body').fill('{')
    assert.match(await text(),/valid JSON/)
    await label('JSON request body').fill('{"name":"Test","latency":41.2}')
    assert(await button('Copy HTTP').isEnabled())
    await show('endpoint')
    await tab('Beans')
    await item('relayController')
    assert.match(await text(),/Type match/)
    await button('Dependency graph').click()
    await at('.svc-graph-node.focus','relayController').waitFor()
    await at('.svc-graph-node.left','relayService').click()
    assert(await button('Go to injection').isEnabled())
    await button('Focus relayService').click()
    await at('.svc-graph-node.right','relayController').waitFor()
    assert.equal(await d.locator('.svc-graph-body svg path.active').count(),1)
    await show('beans')
    await button('Back to previous item').click()
    await button('Bean details').click()
    await click('.svc-binding button','relayService')
    assert.match(await text(),/Injected into/i)
    await click('.svc-detail .svc-link','relay.threshold')
    assert.match(await text(),/@Value references/i)
    assert.match(await text(),/application-dev.properties/)
    await show('property')
    await at('.svc-detail','Has default').waitFor()
    await button('Compare profiles').click()
    await at('.svc-config-table tr','server.port').waitFor()
    assert.match(await at('.svc-config-table tr','server.port').textContent(),/8181.*8080.*Changed/)
    assert.match(await at('.svc-config-table tr','relay.threshold').textContent(),/Different source/)
    await button('Include inherited').click()
    await label('Filter compared keys').fill('application')
    await at('.svc-config-table tr','Inherited').waitFor()
    assert.equal(await d.locator('.svc-config-table tbody tr').count(),1)
    await button('Only differences').click()
    await label('Filter compared keys').fill('')
    await show('profiles')
    await button('Key details').click()
    await button('Back to previous item').click()
    assert.match(await text(),/Injected into/i)
    await tab('Database')
    await click('.svc-list button','requests')
    assert.match(await text(),/Declared columns/i)
    await button('Migration graph').click()
    await at('.svc-graph-node.left','services').waitFor()
    await button('Focus services').click()
    await at('.svc-graph-node.right','requests').waitFor()
    await button('Declaration details').click()
    assert.match(await text(),/Declared columns/i)
    await button('Try sample').click()
    await grid.waitFor()
    await click('.svc-grid-order','status')
    await d.locator('th[aria-sort=ascending]').waitFor()
    await grid.locator('td').first().focus()
    await p.keyboard.press('ArrowRight')
    await p.keyboard.press('Enter')
    await button('View related services').waitFor()
    await show('reference')
    await button('View related services').click()
    await at('.svc-result','1 row ·').waitFor()
    assert.equal(await label('Filter comparison').inputValue(),'exact')
    assert.equal(await label('Filter value').inputValue(),'1')
    assert.match(await grid.innerText(),/Gateway/)
    await button('Back to requests').click()
    await d.locator('th[aria-sort=ascending]').waitFor()
    assert.equal(await grid.locator('tbody tr').count(),6)
    await mode('Structure')
    await at('.svc-schema','service_id, status').waitFor()
    await at('.svc-schema','On update · NO ACTION').waitFor()
    await show('keys')
    await mode('Diagram')
    await at('.svc-graph-node.left','services').waitFor()
    assert.match(await text(),/requests\.service_id/)
    await button('Focus services').click()
    await at('.svc-graph-node.right','requests').waitFor()
    await show('diagram')
    await button('Compose JOIN').click()
    await query.waitFor()
    assert.match(await query.inputValue(),/LEFT JOIN "services" AS p ON c\."service_id" = p\."id"/)
    assert.equal(await grid.count(),0)
    await button('Run query').click()
    await at('.svc-grid','Gateway').waitFor()
    assert.equal(await grid.locator('tbody tr').count(),6)
    await button('Restore draft').click()
    await button('Clear query history').click()
    await mode('Diagram')
    await button('Focus requests').click()
    await at('.svc-graph-node.focus','requests').waitFor()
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
    await button('Pin plan').click()
    await at('.svc-plan-delta','Lookups').waitFor()
    await query.fill('SELECT * FROM requests ORDER BY status')
    await query.press('Control+Shift+Enter')
    await at('.svc-plan-delta tr.changed','Lookups').waitFor()
    await at('.svc-plan-step summary','Temp tree').first().click()
    await at('.svc-plan-step[open] small','matching index').waitFor()
    await show('plan-delta')
    await button('Unpin plan').click()
    assert.equal(await d.locator('.svc-plan-delta').count(),0)
    const migration=async()=>button('Review migration').click()
    await migration()
    await at('.svc-rehearsal','Unsupported statement').waitFor()
    assert(await button('Dry run').isDisabled())
    await button('Example migration').click()
    await query.fill(await query.inputValue()+"\n/*a ; b*/ CREATE TABLE IF NOT EXISTS alerts(n TEXT DEFAULT 'a;b') ; -- END\n")
    await migration()
    await button('Dry run').click()
    try {await at('.svc-rehearsal','3 changes · 1 skipped').waitFor()}
    catch(error){throw Error((await text()).slice(-1600),{cause:error})}
    await at('.svc-rehearsal','Add requests.priority').waitFor()
    await at('.svc-rehearsal','Index requests with by_priority').waitFor()
    await at('.svc-rehearsal','Create table alerts').waitFor()
    await at('.svc-rehearsal','Rolled back').waitFor()
    await at('.svc-diff-row.added','priority').first().waitFor()
    await at('.svc-diff-row.added','requests.id').waitFor()
    await at('.svc-diff-table','New table').waitFor()
    assert.equal(await d.locator('.svc-diff-row.unchanged').count(),0)
    await button('Include unchanged').click()
    await at('.svc-diff-row.unchanged','status').waitFor()
    await button('Only additions').click()
    await show('migration')
    await button('Stage migration').click()
    await at('.svc-transaction','Schema staged').waitFor()
    assert.equal(await button('Export copy').count(),0)
    assert.equal(await at('.svc-db-item','alerts').count(),0)
    await button('Roll back').click()
    await at('.svc-transaction','Rolled back').waitFor()
    await migration()
    assert.equal(await button('Stage migration').count(),0)
    await button('Dry run').click()
    await button('Stage migration').click()
    await at('.svc-transaction','Schema staged').waitFor()
    await button('Commit to copy').click()
    await at('.svc-transaction','Schema committed').waitFor()
    await at('.svc-db-item','alerts').waitFor()
    await query.fill('SELECT priority FROM requests')
    await button('Run query').click()
    await at('.svc-grid','10').waitFor()
    await button('Export copy').click()
    const savedSchema=p.waitForEvent('download')
    await button('Export new file').click()
    const migrated=new DatabaseSync(await (await savedSchema).path(),{readOnly:true})
    try {
      assert.equal(migrated.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
      assert.equal(migrated.prepare('PRAGMA foreign_key_check').all().length,0)
      assert.equal(migrated.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name IN ('by_priority','alerts')").get().n,2)
      assert.equal(migrated.prepare('SELECT SUM(priority) AS total FROM requests').get().total,60)
    } finally {migrated.close()}
    await button('Discard copy').click()
    await button('Discard changes').click()
    await at('.svc-db-head','Read only').waitFor()
    assert.equal(await at('.svc-db-item','alerts').count(),0)
    await query.fill('CREATE TABLE ok(id INT); CREATE UNIQUE INDEX by_status ON requests(status);')
    await migration()
    await button('Dry run').click()
    await at('.svc-rehearsal','Statement 2').waitFor()
    await at('.svc-ddl.flagged','Failed').waitFor()
    await button('Back to SQL').click()
    for(const [script,blocked] of [['CREATE TABLE a AS SELECT * FROM requests',false],
      ['ALTER TABLE requests RENAME TO another',true],['INSERT INTO requests(id) VALUES (1);',true],
      ['CREATE TABLE a(id INT); UPDATE requests SET status=201',true],['CREATE VIRTUAL TABLE a USING fts5(text)',true],
      ['CREATE TABLE a(id TEXT DEFAULT (random()))',false],['CREATE TABLE a(id TEXT DEFAULT \'bad)',true]]) {
      await query.fill(script)
      await migration()
      if(blocked)assert(await button('Dry run').isDisabled())
      else {await button('Dry run').click();await at('.svc-rehearsal','Preview discarded').waitFor()}
      await button('Back to SQL').click()
    }
    await query.fill('SELECT priority FROM requests')
    await query.press('Control+Enter')
    await at('.svc-note',/no such column/i).waitFor()
    const draft='SELECT r.du FROM requests r'
    await query.fill(draft)
    await query.evaluate(n=>{n.focus();n.setSelectionRange(11,11)})
    await query.press('Control+Space')
    await at('.svc-suggest','duration_ms').waitFor()
    await query.press('Tab')
    assert.equal(await query.inputValue(),'SELECT r.duration_ms FROM requests r')
    await query.press('Control+Enter')
    await label('Query history').locator('option').nth(4).waitFor({state:'attached'})
    assert.equal(await label('Query history').locator('option').count(),5)
    await grid.locator('td').first().click()
    await button('SQL · schema.sql').waitFor()
    await button('Structure · requests.duration_ms').click()
    await at('.svc-schema-row:focus','duration_ms').waitFor()
    await mode('SQL console')
    await label('Query history').selectOption('3')
    assert.match(await query.inputValue(),/JOIN services/)
    await button('Clear query history').click()
    assert(await label('Query history').isDisabled())
    await execute('SELECT 9223372036854775807 AS exact_id','9223372036854775807')
    await query.fill("SELECT :what AS note, :unit + :unit AS total, :event AS id, ':other' AS value /* :comment */")
    await query.press('Control+Enter')
    await label('Value for :what').waitFor()
    assert.equal(await d.locator('.svc-sql-slot').count(),3)
    await label('Value for :what').fill("L'écho :what")
    await label('Type for :unit').selectOption('decimal')
    await label('Value for :unit').fill('1.75')
    await label('Type for :event').selectOption('integer')
    await label('Value for :event').fill('9223372036854775808')
    assert(await button('Run with values').isDisabled())
    await label('Value for :event').fill('9223372036854775807')
    await button('Run with values').click()
    await at('.svc-grid',"L'écho :what").waitFor()
    assert.deepEqual(await grid.locator('td').allInnerTexts(),["L'écho :what",'3.5','9223372036854775807',':other'])
    assert.doesNotMatch(await label('Query history').innerText(),/écho/)
    await show('sql-parameters')
    await button('Explain').click()
    await d.locator('.svc-output.svc-compared').waitFor()
    await label('Value for :unit').fill('3.25')
    await button('Run query').click()
    await at('.svc-grid','6.5').waitFor()
    assert.equal(await d.locator('.svc-output.svc-compared').count(),0)
    await button('Clear values').click()
    assert.equal(await label('Value for :unit').count(),0)
    await query.fill('SELECT :access_token AS a')
    await button('Run query').click()
    await at('.svc-note','sensitive parameters').waitFor()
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
    // This is the real SQLite WASM engine and the same transaction UI as macOS.
    await button('New working copy').click()
    assert(await button('Export copy').isDisabled())
    assert(await button('Open SQLite').isDisabled())
    await click('.svc-db-item','requests')
    await at('.svc-grid','503').waitFor()
    await at('.svc-grid td','503').click()
    await button('Edit cell').click()
    const typed=label('New value for status')
    await typed.fill('abc')
    assert(await button('Stage edit').isDisabled())
    await typed.fill('9223372036854775808')
    assert(await button('Stage edit').isDisabled())
    await typed.fill('204')
    await at('.svc-edit-form','UPDATE "requests"').waitFor()
    await show('edit')
    await button('Stage edit').click()
    await at('.svc-transaction','UPDATE · requests · 1 row').waitFor()
    assert.deepEqual(await d.locator('.svc-diff .svc-changed').allTextContents(),['503','204'])
    await button('Roll back').click()
    await at('.svc-grid','503').waitFor()
    await button('Add row').click()
    await label('Value type for service_id').selectOption('integer')
    await label('New value for service_id').fill('2')
    for(const [name,value] of [['method','GET'],['route',"/O'Neil"],['status','201'],['duration_ms','12.5']]) {
      await label('Value type for '+name).selectOption('text')
      await label('New value for '+name).fill(value)
    }
    await at('.svc-edit-form',"/O''Neil").waitFor()
    await show('insert')
    await button('Stage insert').click()
    await at('.svc-transaction','INSERT · requests · 1 row').waitFor()
    await at('.svc-diff',"/O'Neil").waitFor()
    await button('Commit to copy').click()
    await at('.svc-grid td',"/O'Neil").click()
    await button('Delete row').click()
    await button('Stage deletion').click()
    await at('.svc-transaction','DELETE · requests · 1 row').waitFor()
    await button('Commit to copy').click()
    await at('.svc-result','6 rows').waitFor()
    await mode('SQL console')
    const update='UPDATE requests SET status = 200 WHERE status = 503;'
    await query.fill(update)
    await p.keyboard.press('Escape')
    await button('Keep working').click()
    await button('Close dialog').click()
    await button('Discard and close').waitFor()
    await p.keyboard.press('Escape')
    await button('Keep working').waitFor({state:'hidden'})
    assert.equal(await query.inputValue(),update)
    await button('Run query').click()
    await at('.svc-note',/Read-only/).waitFor()
    await button('Stage write').click()
    await at('.svc-transaction','UPDATE · requests · 1 row').waitFor()
    assert.deepEqual(await d.locator('.svc-diff .svc-changed').allTextContents(),['503','200'])
    await show('staged')
    await execute('SELECT count(*) AS errors FROM requests WHERE status >= 500','errors')
    assert.deepEqual(await d.locator('.svc-diff td').allTextContents(),['1','0'])
    await button('Roll back').click()
    await at('.svc-transaction','Rolled back').waitFor()
    assert.equal(await query.inputValue(),update)
    await execute('SELECT status FROM requests WHERE id=4','503')
    for(const [sql,message] of [
      ['DELETE FROM services WHERE id=1',/FOREIGN KEY/i],
      ['DROP TABLE requests',/Stage one/],
      ['UPDATE requests SET status=201; DELETE FROM requests',/only one SQL/],
      ['UPDATE requests SET status=201 RETURNING id',/Stage one/]
    ]) {
      await query.fill(sql)
      await button('Stage write').click()
      await at('.svc-console .svc-note',message).waitFor()
      assert.equal(await button('Commit to copy').count(),0)
      await execute('SELECT status FROM requests WHERE id=4','503')
    }
    await query.fill(update)
    await button('Stage write').click()
    await button('Commit to copy').click()
    await at('.svc-transaction','Committed in memory').waitFor()
    assert(await button('Export copy').isEnabled())
    await execute('SELECT status FROM requests WHERE id=4','200')
    await query.fill("INSERT INTO requests VALUES(9223372036854775807,1,'GET','/check',201,7.5);")
    await button('Stage write').click()
    await at('.svc-diff','9223372036854775807').waitFor()
    await button('Commit to copy').click()
    await at('.svc-db-head','4 commits').waitFor()
    await query.fill('DELETE FROM requests WHERE id=4')
    await button('Stage write').click()
    await at('.svc-transaction','DELETE · requests · 1 row').waitFor()
    assert.equal(await d.locator('.svc-diff .svc-query-result:last-child tr').count(),1)
    await button('Roll back').click()
    await button('Export copy').click()
    await at('.svc-transaction','all original sensitive values').waitFor()
    await button('Cancel').click()
    await button('Export copy').click()
    const saving=p.waitForEvent('download')
    await button('Export new file').click()
    const download=await saving
    assert.match(download.suggestedFilename(),/^Impulse-.*\.sqlite3$/)
    const copy=new DatabaseSync(await download.path(),{readOnly:true})
    try {
      assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
      assert.equal(copy.prepare('SELECT status FROM requests WHERE id=4').get().status,200)
      assert.equal(copy.prepare('SELECT status FROM requests WHERE id=9223372036854775807').get().status,201)
    } finally {copy.close()}
    await button('Discard copy').click()
    await button('Discard changes').click()
    await at('.svc-db-head','Read only').waitFor()
    await execute('SELECT status FROM requests WHERE id=4','503')
    assert.equal(await button('Stage write').count(),0)
    await grid.locator('td').first().click()
    await button('SQL · schema.sql').click()
    await d.waitFor({state:'hidden'})
    const ink=p.locator('.ink').first()
    assert.equal(await ink.evaluate(n=>n.value.slice(n.selectionStart,n.selectionEnd)),'status')
    await call('database')
    await at('.svc-db-item.selected','requests').waitFor()
    await button('Try sample').click()
    await grid.waitFor()
    await mode('SQL console')
    await button('Use selection').click()
    assert.equal(await query.inputValue(),'status')
    assert.equal(await grid.count(),0)
    await button('Disconnect snapshot').click()
    assert.doesNotMatch(await text(),/History|marker_SELECT|Forget schema hints/)
    // An explicit local draft survives a dialog close. A connection and
    // results do not. Project migrations still provide offline suggestions.
    await mode('SQL console')
    const offline=label('Project SQL')
    await offline.fill('SELECT r.dur')
    await offline.press('End')
    await offline.press('Control+Space')
    assert.equal(await d.locator('.svc-completions button').count(),0)
    await offline.fill('SELECT * FROM req')
    await offline.press('End')
    await offline.press('Control+Space')
    await at('.svc-completions button','requests').click()
    assert.match(await offline.inputValue(),/^SELECT \* FROM requests/i)
    await offline.fill("SELECT status FROM requests WHERE id = 4 /*private_draft_marker*/")
    assert.equal(await button('Run query').count(),0)
    await button('Save draft').click()
    await label('SQL draft name').fill('Status for support')
    await show('save-sql')
    await button('Keep draft').click()
    await at('.svc-draft.selected','Status for support').waitFor()
    await button('Close').click()
    await d.waitFor({state:'hidden'})
    await call('database')
    await click('.svc-draft','Status for support')
    assert.match(await offline.inputValue(),/private_draft_marker/)
    await button('Try sample').click()
    await query.waitFor()
    assert.match(await query.inputValue(),/private_draft_marker/)
    assert.equal(await grid.count(),0)
    await button('Run query').click()
    await at('.svc-grid','503').waitFor()
    await query.fill('SELECT status FROM requests WHERE id=1')
    await at('.svc-draft-name','Edited').waitFor()
    await button('Save draft').click()
    await label('SQL draft name').fill('First status')
    await button('Save a copy').click()
    await click('.svc-draft','Status for support')
    assert.match(await query.inputValue(),/private_draft_marker/)
    await show('kept-sql')
    await button('Save draft').click()
    await button('Forget').click()
    await button('Forget draft').click()
    assert.equal(await at('.svc-draft','Status for support').count(),0)
    assert.match(await query.inputValue(),/private_draft_marker/)
    await button('Disconnect snapshot').click()
    assert.equal(await at('.svc-draft','First status').count(),1)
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
    await mode('Structure')
    await at('.svc-schema','display DESC, (expression)').waitFor()
    await at('.svc-schema','Partial').waitFor()
    await click('.svc-db-item','jobs')
    await mode('Structure')
    await at('.svc-schema','On delete · CASCADE').waitFor()
    await mode('Diagram')
    await button('Compose JOIN').click()
    await query.waitFor()
    assert.match(await query.inputValue(),/ON c\."owner" = p\."id"/)
    assert.doesNotMatch(await query.inputValue(),/access_token/)
    await button('Restore draft').click()
    await mode('Diagram')
    await click('.svc-db-item','team_jobs')
    await at('.svc-graph-node.left','Composite key').waitFor()
    await button('Compose JOIN').click()
    await query.waitFor()
    assert.match(await query.inputValue(),/ON c\."zone" = p\."zone"\s+AND c\."team" = p\."id"/)
    await button('Run query').click()
    await at('.svc-grid','One').waitFor()
    assert.equal(await grid.locator('tbody tr').count(),1)
    await button('Restore draft').click()
    await mode('Diagram')
    await click('.svc-db-item','jobs')
    await at('.svc-graph-node.focus','jobs').waitFor()
    await mode('Data')
    await grid.locator('td').nth(1).click()
    await button('View related accounts').click()
    await at('.svc-grid','Person 251').waitFor()
    assert.equal(await label('Filter value').inputValue(),'251')
    await button('Clear table filter').click()
    await at('.svc-result','100 rows').waitFor()
    await label('Filter comparison').selectOption('contains')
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
    await button('Connections').click()
    await button('Forget schema hints').click()
    assert.equal(await button('Forget schema hints').count(),0)
    assert.doesNotMatch(await p.evaluate(()=>JSON.stringify(localStorage)),/marker_SELECT|synthetic-secret-|O'Hara_100%|private_draft_marker|Status for support|First status/)
    assert.deepEqual(readFileSync(file),bytes)
    await tab('Requests')
    await item('Simulate a delay')
    await button('Open source').click()
    await d.waitFor({state:'hidden'})
    await call('httpClient')
    await label('JSON request body').waitFor()
    assert.match(await d.locator('.svc-item.selected').innerText(),/Simulate a delay/)
    assert.equal(JSON.parse(await label('JSON request body').inputValue()).name,'Echo')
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
      'data class Event(@field:Id @GeneratedValue val id: Long,',
      '    @Column(nullable=false) val status: String,',
      '    @Column(name="cost", unique=true) val totalCost: BigDecimal,',
      '    @ManyToOne @JoinColumn(name="account_id") val account: Account,',
      '    val reporterName: String, @Transient val hidden: String) {',
      '    @OneToMany val related: List<Event>',
      '}',
      'interface Events : JpaRepository<Event, Long> {',
      '  fun findByStatusAndAccount_Id(status: String, accountId: Long): List<Event>',
      '  fun countByTotalCostBetween(low: BigDecimal, high: BigDecimal): Long',
      '  @Query("select e from Event e where e.status = :state")',
      '  fun byStatus(@Param("state") value: String): List<Event>',
      '  fun findByReporterNameIgnoreCase(name: String): List<Event>',
      '  fun findByMissing(): List<Event> = emptyList()',
      '}'
    ].join('\n'),
    'catalog/src/main/kotlin/demo/Input.kt':[
      'package demo',
      'data class Input(@field:NotBlank val name: String, @JsonProperty("rack_id") val rackId: Long?,',
      '    val details: List<Detail>, @JsonIgnore val debug: String = "never-show-this",',
      '    val token: String? = null, @JsonProperty(access=JsonProperty.Access.READ_ONLY) val ignored: String? = null)',
      'data class Detail(val value: Float, val ok: Boolean)'
    ].join('\n'),
    'catalog/src/main/java/demo/Account.java':[
      'package demo;',
      '@Entity @Table(name="accounts") class Account {',
      '  private int backingKey; private String backingName;',
      '  @Id public int getId() {return backingKey;}',
      '  @Column(name="alias",nullable=false,unique=true) public String getName() {return backingName;}',
      '  @Transient public String getHidden() {return "";}',
      '  public void setName(String name) { this.backingName = name; }',
      '}',
      '@Entity class JobSite {',
      ' @Id long id; private String bankName; private transient int skipped;',
      ' @ManyToOne @JoinColumn(name="owner_id", referencedColumnName="id") private Account owner;',
      ' @Column(name="region") private String regionCode = "never-show-this";',
      ' private static final int ignored = 0;',
      ' String getOther(){ return "hidden"; }',
      '}'
    ].join('\n'),
    'catalog/src/main/java/demo/Chains.java':[
      'package demo;',
      '@Component class Alpha { Alpha(Beta beta) {} }',
      '@Component class Beta { Beta(Alpha alpha) {} }',
      '@Component class Delayed { Delayed(@Lazy Late late) {} }',
      '@Component class Late { Late(Delayed delayed) {} }',
      '@Configuration class Factories {',
      '  @Bean(name={"waiting","alias"}) @Qualifier("fast") public Inbox inbox() { return new Inbox(); }',
      '  @Bean @Profile("dev & !test") public Inbox alternate() { return new Inbox(); }',
      '}',
      '@Component class Queue {',
      '  @Inject @Named("alias") Inbox first;',
      '  @Autowired @Qualifier("fast") private Inbox second;',
      '  @Autowired(required=false) private Gateway maybe;',
      '}'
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
    'catalog/src/main/java/demo/QueueLimits.java':[
      'package demo;',
      '@ConfigurationProperties(prefix="relay.queue") record QueueLimits(int retryLimit, @DefaultValue("never-show-this") String userLabel) {}',
      '@ConfigurationProperties("storage") class StorageOptions { private String baseName; private static String ignoreThis; }',
      '@Component class QueuePump { @Value("${relay.queue.retry-limit:never-show-this}") int count; }',
    ].join('\n'),
    'catalog/src/main/kotlin/demo/ProxySettings.kt':[
      'package demo',
      '@ConfigurationProperties("proxy") data class ProxySettings(val retryDelay: Int, val debugPort: Int = 1000)'
    ].join('\n'),
    'catalog/src/main/resources/application.properties':[
      'storage.baseName=never-show-this',
      'relay.queue.retryLimit=10',
      'relay.priority=${relay.queue.retry-limit:never-show-this}',
      'proxy.retry_delay=1', '#---', 'spring.config.activate.on-profile=dev',
      'relay.queue.retry-limit=8', 'relay.priority=${RELAY_PRIORITY:never-show-this}'
    ].join('\n'),
    'catalog/src/test/resources/application-dev.properties':'server.port=9988',
    'catalog/src/main/resources/application.yml':[
      'spring:', '  application:','    name: relay-queue','  profiles:','    active: dev',
      'server:', '  port: 9000', '  servlet:', '    context-path: /gateway',
      'database:','  password: never-show-this', '---', 'spring:', '  config:', '    activate:',
      '      on-profile: dev', 'server:', '  port: 9191'
    ].join('\n'),
    'catalog/http-client.env.json':JSON.stringify({local:{row:7,host:'http://127.0.0.1:9423',api_token:'never-show-this'}}),
    'catalog/http-client.private.env.json':JSON.stringify({local:{row:99,api_token:'never-show-this'}}),
    'catalog/requests.rest':[
      '@host = http://localhost:9191', '@row = 5', '@api_token = never-show-this',
      '### One row','# @expect status = 200','# @expect elapsed < 10','# @expect $.items.length = 2','# @expect $.items[0].id = 7', 'GET {{host}}/gateway/v1/items/{{row}}?q=hello HTTP/1.1','Accept: application/json',
      '### Create row', '# @expect status = 200','# @expect $.test exists','# @expect $.absent != 1', 'POST /gateway/v2/items', 'Content-Type: application/json; charset=utf-8','',
      '{"name":"Echo","rack_id":{{row}},"details":[{"value":10,"ok":true}]}',
      '### Account', 'GET /list', 'Authorization: Bearer never-show-this',
      '### Foreign','GET https://example.invalid/never-show-this',
      '### With query','GET /list?api_key=never-show-this',
      '### With body','POST /create','','{"password":"never-show-this"}',
      '### With variable','GET /{{api_token}}',
      '### With dynamic','GET /{{$uuid}}',
      '### With script','< {% throw Error("never-show-this") %}', 'GET /list',
      '### File upload','POST /list','','< never-show-this',
      '### With response','GET /list','> {% throw Error("never-show-this") %}',
      '### Hidden check','# @expect $.token = "never-show-this"','GET /list',
      '### Invalid check','# @expect $.constructor = true','GET /list',
      '### Script check','# @expect x()','GET /list'
    ].join('\r\n'),
    'catalog/src/main/resources/db/migration/V1__setup.sql':[
      "-- CREATE TABLE ignore(line BAD);",
      "CREATE TABLE requests(id INTEGER PRIMARY KEY, status INT, cost DECIMAL(10, 2), audit TEXT, account_id INT REFERENCES accounts(id));",
      "CREATE TABLE accounts(id INTEGER, alias TEXT NOT NULL, CONSTRAINT ident PRIMARY KEY(id), UNIQUE(alias));",
      "CREATE TABLE job_site (id INTEGER PRIMARY KEY, bank_name TEXT, region TEXT, owner_id INT, FOREIGN KEY(owner_id) REFERENCES accounts(alias));",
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
          if(args.action==='suite')return {results:[{status:200,ms:5.2,bytes:64,body:'{"items":[{"id":7},{"id":8}]}'},
            {status:201,ms:5.9,bytes:15,body:'{"test":true}'}].slice(0,args.requests.length)}
          if(args.action==='sample')return {id:'fixture',name:'Native snapshot',tables:[{name:'requests',type:'table'}],version:'fixture'}
          if(args.action==='inspect')return {columns:[{name:'id',type:'INTEGER',primary:1},{name:'status',type:'INTEGER'}],foreignKeys:[],indexes:[]}
          if(args.action==='sql')return {columns:['id','status'],rows:[[471,200]],ms:0.32}
          if(args.action==='pgOpen'||args.action==='pgRefresh')return {
            id:'pg-fixture',engine:'postgres',name:'Local PostgreSQL',version:'15.18',
            tables:[{name:'accounts',type:'table'},{name:'requests',type:'table'}]}
          if(args.action==='pgRelations')return {links:[
            {id:'3',from:'requests',table:'accounts',column:'id',target:'id',delete:'NO ACTION',update:'NO ACTION'}]}
          if(args.action==='pgInspect')return {
            columns:[{name:'id',type:'int8',primary:true},{name:'status',type:'int4'},
              {name:'access_token',type:'text',sensitive:true,canSort:false,canFilter:false}],
            foreignKeys:args.table==='requests'?[{column:'id',table:'accounts',target:'id',single:true}]:[],
            indexes:[{name:'index_key',origin:'primary',unique:true}]}
          if(args.action==='pgPage')return {
            columns:['id','status','access_token'],rows:[[args.value||'9223372036854775807',201,'••••']],ms:0.51,masked:true}
          if(args.action==='pgSQL') {
            if(!args.sql.startsWith('SELECT'))throw Error('Start with SELECT. PostgreSQL connections are read-only.')
            return {columns:['status','total'],origins:[{table:'requests',column:'status'},{}],rows:[['201','48'],['503','14']],ms:0.22}
          }
          if(args.action==='pgExplain'||args.action==='pgSQLPlan')return {plan:[{type:'Limit',rows:1,cost:1.02,depth:0},{type:'Seq Scan',rows:2,cost:2.02,depth:1,startup:0.05,width:24,parallel:true}]}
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
    await button('Insert example').click()
    assert.deepEqual(JSON.parse(await label('JSON request body').inputValue()),{name:'Example',rack_id:1,details:[{value:41.2,ok:true}]})
    await d.locator('.svc-shape summary').click()
    assert.match(await text(),/details\[\]\.value/)
    assert.doesNotMatch(await text(),/never-show-this/)
    await show('shape')
    for(const unsafe of ['{"nested":{"password":"never-show-this"}}','{"access_\\u0074oken":"example"}','[{"x":"Bearer example"}]']) {
      await label('JSON request body').fill(unsafe)
      assert(await button('Send once').isDisabled())
      assert(await button('Copy HTTP').isDisabled())
      assert.doesNotMatch(await d.locator('.svc-preview').first().innerText(),/never-show-this|Bearer/)
    }
    await label('JSON request body').fill('{"test":2}')
    assert.match(await text(),/Check the declared shape/)
    assert(await button('Send once').isEnabled())
    await tab('Requests')
    await item('One row')
    assert.equal(await label('Local port').inputValue(),'9191')
    assert.equal(await label('Local path').inputValue(),'/gateway/v1/items/5?q=hello')
    assert.match(await text(),/Api\.fetch/)
    assert.equal((await calls()).filter(x=>x.action==='request').length,1)
    await item('Create row')
    assert.equal(await label('Local port').inputValue(),'9191')
    assert.equal(await label('Local path').inputValue(),'/gateway/v2/items')
    await button('Send once').click()
    await at('.svc-response','trusted approval stub').waitFor()
    const http=(await calls()).filter(x=>x.action==='request')
    assert.equal(http.length,2)
    assert.equal(http[1].method,'POST')
    assert.equal(http[1].path,'/gateway/v2/items')
    assert.deepEqual(JSON.parse(http[1].body),{name:'Echo',rack_id:5,details:[{value:10,ok:true}]})
    assert.match(await text(),/Checks · 2 \/ 3/i)
    await label('HTTP environment').selectOption('local')
    assert.equal(JSON.parse(await label('JSON request body').inputValue()).rack_id,7)
    await button('Review collection').click()
    assert.match(await text(),/1 selected · 0 may write/)
    await button('Clear selection').click()
    assert(await button('Run collection').isDisabled())
    await button('Read only').click()
    assert(await label('Include One row').isChecked())
    assert(await label('Include Account').isDisabled())
    await label('Include Create row').check()
    await button('Run collection').click()
    await at('.svc-detail','5 of 7 checks passed').waitFor()
    assert.doesNotMatch(await d.innerHTML(),/never-show-this/)
    const suite=(await calls()).find(x=>x.action==='suite')
    assert.equal(suite.requests.length,2)
    assert.equal(suite.requests[0].port,9423)
    assert.equal(suite.requests[0].path,'/gateway/v1/items/7?q=hello')
    assert.equal(JSON.parse(suite.requests[1].body).rack_id,7)
    assert.doesNotMatch(JSON.stringify(suite),/never-show-this/)
    await show('suite')
    await button('Clear results').click()
    await button('Back to request').click()
    await label('HTTP environment').selectOption('')
    for(const title of ['Account','Foreign','With query','With body','With variable','With dynamic','With script','File upload','With response','Hidden check','Invalid check','Script check']) {
      await item(title)
      assert.match(await text(),/No request was sent/)
      assert.doesNotMatch(await d.innerHTML(),/never-show-this/)
      assert.equal(await button('Send once').count(),0)
    }
    assert.equal((await calls()).filter(x=>x.action==='request').length,2)
    await tab('Beans')
    await item('api')
    assert.match(await text(),/Multiple matching declarations/)
    assert.match(await text(),/External or unresolved/)
    assert.match(await text(),/@Qualifier/)
    await show('wiring')
    await item('queue')
    assert.equal(await d.locator('.svc-binding .svc-link').filter({hasText:'waiting'}).count(),2)
    assert.doesNotMatch(await text(),/Multiple matching declarations/)
    await click('.svc-binding .svc-link','waiting')
    assert.match(await text(),/Alias · alias/)
    assert.match(await text(),/@Qualifier · fast/)
    await button('Check wiring').click()
    await button('Show all beans').waitFor()
    const flagged=await d.locator('.svc-list').innerText()
    assert.match(flagged,/alpha/)
    assert.match(flagged,/beta/)
    assert.match(flagged,/api/)
    assert.doesNotMatch(flagged,/late|delayed|queue/)
    await item('alpha')
    assert.match(await text(),/Dependency cycle/i)
    assert.match(await text(),/Returns here/)
    await show('cycle')
    await click('.svc-link','beta')
    assert.match(await d.locator('.svc-heading').innerText(),/beta/)
    await button('Show all beans').click()
    await item('alternate')
    await label('Preview profile').selectOption('test')
    assert.match(await text(),/outside the selected profile/)
    await item('api')
    await label('Preview profile').selectOption('')
    assert.doesNotMatch(await text(),/Multiple matching declarations/)
    await item('login')
    assert.match(await text(),/@Primary/)
    await item('monitor')
    assert.match(await text(),/@Qualifier/)
    await item('events')
    assert.match(await text(),/Spring Data/)
    assert.equal(await label('Repository method').locator('option').count(),4)
    assert.match(await d.locator('.svc-derived').innerText(),/"status" = :status AND "account_id" = :accountId/)
    await label('Repository method').selectOption('1')
    assert.match(await d.locator('.svc-derived').innerText(),/COUNT\(\*\) AS total[\s\S]*"cost" BETWEEN :low AND :high/)
    await label('Repository method').selectOption('2')
    assert.match(await text(),/:state · String/)
    assert.doesNotMatch(await text(),/No parameter/)
    await label('Repository method').selectOption('3')
    assert.match(await text(),/IgnoreCase depends/)
    assert.equal(await button('Open SQL preview').count(),0)
    await button('@Entity · Event').click()
    await at('.svc-detail','Persistent fields · 5').waitFor()
    assert.match(await text(),/Type differs/)
    assert.match(await text(),/Allows null/)
    assert.match(await text(),/No unique key/)
    assert.match(await text(),/Missing column/)
    assert.match(await text(),/Only in this table · 1/i)
    assert.doesNotMatch(await text(),/No foreign key|hidden|never-show-this/)
    await show('mapping')
    await button('Entity graph').click()
    await at('.svc-graph-node.left','Account').waitFor()
    await button('Focus Account').click()
    await at('.svc-graph-node.right','Event').click()
    await button('Focus Event').click()
    await show('entities')
    await button('Mapping details').click()
    await button('Show issues only').click()
    assert.equal(await d.locator('.svc-mapping').count(),3)
    await button('All fields').click()
    await button('To Account').click()
    await at('.svc-detail','Property access').waitFor()
    assert.match(await text(),/No differences found/)
    assert.doesNotMatch(await text(),/backingName|backingKey|getHidden/)
    await click('.svc-list button','JobSite')
    await at('.svc-detail','Field access').waitFor()
    assert.match(await text(),/Target column differs/)
    assert.match(await text(),/bank_name/)
    assert.doesNotMatch(await text(),/skipped|ignored|getOther|never-show-this/)
    await tab('Configuration')
    await item('database.password')
    assert.match(await text(),/Masked/)
    assert.doesNotMatch(await text(),/never-show-this/)
    await item('relay.queue.retryLimit')
    await at('.svc-detail','@Value references').waitFor()
    await at('.svc-detail','Referenced by').waitFor()
    await at('.svc-detail','Bound fields').waitFor()
    await at('.svc-detail','retryLimit · int').waitFor()
    assert.doesNotMatch(await text(),/never-show-this/)
    await click('.svc-detail .svc-link','queueLimits')
    await at('.svc-detail','userLabel · String').waitFor()
    await at('.svc-detail','Has default').waitFor()
    assert.doesNotMatch(await text(),/never-show-this/)
    await item('proxySettings')
    await at('.svc-detail','debugPort · Int').waitFor()
    await click('.svc-detail .svc-link','proxy.retry_delay')
    await at('.svc-detail','retryDelay · Int').waitFor()
    await item('storage.baseName')
    await click('.svc-detail .svc-link','storageOptions')
    await at('.svc-detail','baseName · String').waitFor()
    assert.doesNotMatch(await text(),/ignoreThis/)
    await tab('Configuration')
    await label('Preview profile').selectOption('dev')
    await item('relay.priority')
    await at('.svc-detail','Placeholder sources').waitFor()
    await at('.svc-detail','Has default').waitFor()
    await button('Compare profiles').click()
    await at('.svc-config-table tr','server.port').waitFor()
    assert.match(await at('.svc-config-table tr','server.port').textContent(),/9191.*9000.*Changed/)
    assert.doesNotMatch(await text(),/never-show-this|9988/)
    await label('Compare profile').selectOption('test')
    await button('Include inherited').click()
    await at('.svc-config-table tr','database.password').waitFor()
    assert.match(await at('.svc-config-table tr','database.password').textContent(),/••••/)
    assert.doesNotMatch(await text(),/never-show-this|9988/)
    await button('Key details').click()
    await label('Preview profile').selectOption('')
    await tab('Database')
    await click('.svc-list button','Event')
    assert.match(await text(),/@Entity · Event/)
    await button('Try sample').click()
    await at('.svc-grid','471').waitFor()
    await mode('Structure')
    await button('Event.status').waitFor()
    await button('@Entity · Event').click()
    assert.equal(await label('Compare mapping with').inputValue(),'0')
    assert.equal(await d.locator('.svc-mapping.flagged').count(),4)
    await label('Compare mapping with').selectOption('1')
    assert.equal(await d.locator('.svc-mapping.flagged').count(),3)
    await button('Open migration').click()
    assert.match(await text(),/Missing in snapshot/)
    assert.match(await text(),/3 possible mismatches/)
    await button('Review migration').click()
    await at('.svc-rehearsal','Unsupported statement on line 5').waitFor()
    assert(await button('Dry run').isDisabled())
    await button('Back to declaration').click()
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
    await button('Connect PostgreSQL').click()
    await at('.svc-center','Choose a local table').waitFor()
    assert.equal((await calls()).filter(x=>x.action==='pgPage').length,0)
    assert.equal(await button('New working copy').count(),0)
    await d.locator('.svc-db-item').filter({hasText:'accounts'}).filter({hasText:'V1__setup.sql'}).first().click()
    await button('Compare schema').click()
    await at('.svc-detail','Missing in schema').waitFor()
    await at('.svc-detail','Additional database columns').waitFor()
    assert.equal(await button('Review migration').count(),0)
    assert.equal((await calls()).filter(x=>x.action==='pgPage').length,0)
    await mode('SQL console')
    const pgQuery=label('PostgreSQL query')
    assert.equal(await pgQuery.inputValue(),'SELECT *\nFROM "accounts"\nLIMIT 100;')
    assert.equal(await button('Stage write').count(),0)
    await pgQuery.fill('SELECT a.st FROM accounts a')
    await pgQuery.evaluate(editor=>editor.setSelectionRange(11,11))
    await pgQuery.press('Control+Space')
    await at('.svc-suggest','status').waitFor()
    await pgQuery.press('Enter')
    assert.equal(await pgQuery.inputValue(),'SELECT a.status FROM accounts a')
    await pgQuery.fill('UPDATE accounts SET id = 9')
    await pgQuery.press('Control+Enter')
    await at('.svc-note','read-only').waitFor()
    await click('.svc-db-item','accounts')
    await at('.svc-grid','9223372036854775807').waitFor()
    assert.equal(await button('access_token').count(),0)
    assert.equal(await label('Filter column').locator('option').count(),2)
    assert.equal(await button('Edit SQL').count(),0)
    await label('Filter value').fill("an'_example%")
    await button('Filter').click()
    await at('.svc-grid',"an'_example%").waitFor()
    await button('Explain page').click()
    await at('.svc-plan-step','Seq Scan').waitFor()
    await at('.svc-plan-step summary','Seq Scan').click()
    await at('.svc-plan-step[open] small','24 bytes per row').waitFor()
    await show('postgres')
    await button('Pin plan').click()
    await at('.svc-plan-delta','Total cost').waitFor()
    await click('.svc-list button','Event')
    await button('Compare live schema').click()
    await label('Compare mapping with').waitFor()
    assert.equal(await label('Compare mapping with').inputValue(),'0')
    await button('Inspect table').click()
    await button('accounts.id').click()
    await at('.svc-object','accounts').waitFor()
    await click('.svc-db-item','requests')
    await d.locator('td.svc-key').first().click()
    await button('View related accounts').click()
    await button('Back to requests').waitFor()
    const parent=(await calls()).filter(x=>x.action==='pgPage').at(-1)
    assert.equal(parent.table,'accounts')
    assert.equal(parent.exact,true)
    assert.equal(parent.value,'9223372036854775807')
    await button('Back to requests').click()
    const pagesBefore=(await calls()).filter(x=>x.action==='pgPage').length
    await mode('Diagram')
    await button('Focus accounts').click()
    await button('Focus requests').click()
    await button('Compose JOIN').click()
    await pgQuery.waitFor()
    assert.match(await pgQuery.inputValue(),/LEFT JOIN "accounts" AS p ON c\."id" = p\."id"/)
    assert.doesNotMatch(await pgQuery.inputValue(),/access_token/)
    assert.equal((await calls()).filter(x=>x.action==='pgPage').length,pagesBefore)
    assert.equal((await calls()).filter(x=>x.action==='pgRelations').length,1)
    await label('Count rows by field').selectOption('status')
    assert.equal(await label('Count rows by field').locator('option').count(),3)
    const report='SELECT "status", COUNT(*) AS total\nFROM "requests"\nGROUP BY "status"\nORDER BY total DESC\nLIMIT 100;'
    assert.equal(await pgQuery.inputValue(),report)
    await pgQuery.press('Control+Enter')
    await at('.svc-grid','503').waitFor()
    await button('Explain').click()
    await at('.svc-output.svc-compared','Seq Scan').waitFor()
    await at('.svc-plan-delta tr','Est. rows').waitFor()
    await button('Unpin plan').click()
    await at('.svc-grid td','503').click()
    await button('Event.status').waitFor()
    await button('SQL · V1__setup.sql').waitFor()
    await show('pg-console')
    await button('Refresh schema').click()
    await d.locator('.svc-grid').waitFor({state:'detached'})
    assert.equal(await pgQuery.inputValue(),report)
    assert.equal(await label('Query history').locator('option').count(),2)
    assert.equal(await d.locator('.svc-grid').count(),0)
    await pgQuery.fill('SELECT status FROM requests WHERE id = :id')
    await pgQuery.press('Control+Enter')
    await label('Type for :id').selectOption('integer')
    await label('Value for :id').fill('470')
    await button('Run with values').click()
    await at('.svc-grid','503').waitFor()
    const pg=(await calls()).filter(x=>x.action.startsWith('pg'))
    assert.deepEqual(pg.at(-1).bindings,[{name:'id',kind:'integer',value:'470'}])
    assert.doesNotMatch(pg.at(-1).sql,/470/)
    assert.deepEqual(Object.keys(pg[0]).sort(),['action','root','session'])
    assert(pg.slice(1).every(data=>data.id==='pg-fixture'&&!data.host&&!data.password))
    assert(pg.filter(data=>data.sql).every(data=>['pgSQL','pgSQLPlan'].includes(data.action)))
    assert.equal(pg.find(data=>data.action==='pgSQLPlan').sql,report)
    assert.equal(pg.find(data=>data.action==='pgExplain').value,"an'_example%")
    await button('Disconnect PostgreSQL').click()
    await button('Choose database').waitFor()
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
    assert.match(await d.locator('.svc-item.selected').innerText(),/renamed/)
    await label('Launch profile').selectOption('dev')
    for(const action of ['Run','Debug']) {
      assert.equal(await label('Launch profile').inputValue(),'dev')
      await button(action).click()
      await at('code,pre',':catalog:bootRun').waitFor()
      assert.equal((await text()).includes('--debug-jvm'),action==='Debug')
      assert.match(await text(),/SPRING_PROFILES_ACTIVE=.*dev/)
      await p.keyboard.press('Escape')
      await call('services')
    }
  } finally {await p.close()}
}


async function runtimeSnapshots() {
  const {p,d,start,call,at,click,button,label,text,tab,show}=await harness()
  try {
    await start('#java')
    await call('services')
    await button('Open Relay Lab').click()
    await d.locator('.svc-http').waitFor()
    await tab('Runtime')
    assert(await button('Inspect once').isDisabled())
    assert.equal(await label('Management port').inputValue(),'8080')
    const choose=async data=>{
      const picker=p.waitForEvent('filechooser')
      await button('Load JSON').click()
      await (await picker).setFiles({name:'response.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(data))})
      await at('.svc-badge','JSON file').waitFor()
    }
    await choose({status:'DOWN',components:{queue:{status:'OUT_OF_SERVICE',details:{secret:'do-not-display'}},token:{status:'UNKNOWN'}}})
    assert.match(await text(),/OUT_OF_SERVICE/)
    assert.doesNotMatch(await text(),/do-not-display|token|UNKNOWN/)
    await click('.svc-runtime-choice','Mappings')
    const item=(owner,path,method)=>({details:{handlerMethod:{name:method,className:owner},
      requestMappingConditions:{patterns:[path],methods:['GET']}}})
    await choose({contexts:{app:{mappings:{dispatcherServlets:{test:[
      item('lab.RelayController','/api/relays/{relayId}','one'),
      item('lab.Other','/api/relays','all'),
      item('lab.Other','/upload/{id}','upload'),
      item('lab.Other','/private?token=hidden','secretResponse')
    ]}}}}})
    assert.match(await text(),/Both/)
    assert.match(await text(),/Check type/)
    assert.doesNotMatch(await text(),/secretResponse|hidden/)
    await label('Runtime comparison').selectOption('runtime')
    assert.equal(await d.locator('.svc-runtime-item').count(),1)
    assert.match(await text(),/upload/)
    await label('Runtime comparison').selectOption('linked')
    await click('.svc-runtime-item button','RelayController.one')
    await label('Path · id').waitFor()
    await button('Back to previous item').click()
    assert.equal(await label('Runtime comparison').inputValue(),'linked')
    await click('.svc-runtime-choice','Beans')
    await choose({contexts:{app:{beans:{
      relayController:{type:'lab.RelayController',scope:'singleton',dependencies:['relayService','tokenService'],resource:'do-not-display'},
      relayService:{type:'lab.RelayService$$SpringCGLIB$$0'},
      another:{type:'other.Generated',aliases:['sample']},
      passwordStore:{type:'sensitive.Hidden'}
    }}}})
    assert.doesNotMatch(await text(),/do-not-display|tokenService|passwordStore|sensitive.Hidden/)
    assert.equal(await d.locator('.svc-runtime-item .svc-badge.ok').count(),2)
    await button('Runtime graph · relayController').click()
    await at('.svc-graph-node.focus','relayController').waitFor()
    await at('.svc-graph-node.left','relayService').waitFor()
    assert.match(await text(),/Possible injection sites/)
    assert.doesNotMatch(await text(),/do-not-display|tokenService|passwordStore|sensitive.Hidden/)
    await show('runtime-beans')
    await button('Focus relayService').click()
    await at('.svc-graph-node.right','relayController').waitFor()
    await button('Previous focus').click()
    await at('.svc-graph-node.focus','relayController').waitFor()
    await d.locator('.svc-runtime-graph').getByRole('button',{name:'relayController',exact:true}).click()
    await button('Runtime graph').click()
    await at('.svc-graph-node.left','relayService').waitFor()
    await button('Bean list').click()
    await click('.svc-runtime-item .svc-link','relayService')
    assert.equal(await label('Filter runtime entries').inputValue(),'relayService')
    await label('Filter runtime entries').fill('sample')
    assert.equal(await d.locator('.svc-runtime-item').count(),1)
    await label('Filter runtime entries').fill('')
    await p.setViewportSize({width:580,height:740})
    await show('runtime-compact')
    assert(await d.locator('.svc-runtime').evaluate(node=>node.scrollWidth<=node.clientWidth+1),'narrow runtime')
    await button('Clear snapshot').click()
    await choose({contexts:{
      appSecret:{beans:{rootProvider:{type:'demo.Provider',aliases:['reader','ambiguous']},shadow:{type:'demo.Wrong'}}},
      webCredential:{parentId:'appSecret',beans:{
        render:{type:'demo.Render',dependencies:['reader','shadow','missing','ambiguous','reader']},
        child:{type:'demo.Second',aliases:['shadow','ambiguous']},
        other:{type:'demo.Other',aliases:['ambiguous']}
      }},
      sibling:{beans:{siblingProvider:{type:'demo.Provider',aliases:['missing','reader']}}}
    }})
    await button('Runtime graph · render').click()
    assert.equal(await d.locator('.svc-graph-node.left').count(),4)
    await at('.svc-graph-node.left','rootProvider').waitFor()
    assert.match(await text(),/Parent alias/)
    assert.doesNotMatch(await text(),/appSecret|webCredential|siblingProvider|demo.Wrong/)
    assert(await d.locator('.svc-runtime').evaluate(node=>node.scrollWidth<=node.clientWidth+1),'narrow graph')
    await click('.svc-graph-node.left','child')
    assert.match(await text(),/Alias · shadow/)
    await click('.svc-graph-node.left','missing')
    assert.match(await text(),/No matching provider/)
    await click('.svc-graph-node.left','ambiguous')
    assert.match(await text(),/Several beans/)
    await button('Filter by ambiguous').click()
    assert.equal(await label('Filter runtime entries').inputValue(),'ambiguous')
    await label('Actuator base path').fill('//other')
    assert(await button('Copy URL').isDisabled())
    assert.equal(await d.locator('.svc-runtime-item').count(),0)
    assert.doesNotMatch(await p.evaluate(()=>JSON.stringify(localStorage)),/sensitive.Hidden|do-not-display|other.Generated/)
  } finally {await p.close()}
}

// Optional native integration. Compile the exact IDE starter in a disposable
// folder. Keep the browser offline. Only the fixture talks to the test port.
async function relayBoot(fixture) {
  const source=readFileSync(new URL('../examples/IDE/host/services.js',import.meta.url),'utf8')
  const sample=source.slice(source.indexOf('  const starter=()=>('),source.indexOf('  async function openLab'))
  const files={},root=join(dir,'relay-lab')
  for(const [,path,content] of sample.matchAll(/^    "([\w.-][\w./-]*)":\x60([^\x60]*)\x60,?$/gm)) {
    assert(!path.includes('..'))
    const pathInLab=join(root,path)
    mkdirSync(dirname(pathInLab),{recursive:true})
    files[path]=content.replaceAll('\\$','$')
    writeFileSync(pathInLab,files[path])
  }
  assert.equal(Object.keys(files).length,10)
  execFileSync('gradle',['--offline','--no-daemon','--console=plain','--max-workers','2','bootJar'],{cwd:root,timeout:120_000})
  const app=spawn('java',['-jar','build/libs/relay-lab.jar','--server.port=0','--server.address=127.0.0.1','--management.endpoints.web.exposure.include=health,beans,mappings'],
    {cwd:root,env:{...process.env,SPRING_PROFILES_ACTIVE:'dev'},stdio:['ignore','pipe','inherit']})
  const exited=new Promise(resolve=>app.once('close',resolve))
  let p
  try {
    const port=await new Promise((resolve,reject)=>{
      let stdout='',port
      const timer=setTimeout(()=>reject(Error('Timed out starting Spring Boot')),40_000)
      app.once('error',reject)
      app.stdout.on('data',chunk=>{
        stdout=(stdout+chunk).slice(-32768)
        port=port||Number(/Tomcat started on port (\d+)/.exec(stdout)?.[1])
        if(port&&stdout.includes('Started Main')){clearTimeout(timer);resolve(port)}
      })
      exited.then(()=>{clearTimeout(timer);reject(Error('Relay Lab exited before startup'))})
    })
    files['http-client.env.json']=JSON.stringify({live:{base:'http://127.0.0.1:'+port}})
    const h=await harness()
    p=h.p
    const inspected=[]
    await p.exposeFunction('nativeActuator',args=>{
      assert.equal(args.port,port)
      assert.equal(args.base,'/actuator')
      inspected.push(args.kind)
      return JSON.parse(execFileSync(resolve(fixture),[],{
        input:JSON.stringify(args),timeout:15_000,env:{...process.env,IMPULSE_RELAY_PORT:String(port)}
      }))
    })
    let calls=0
    await p.exposeFunction('nativeSuite',requests=>{
      assert.equal(++calls,1)
      assert(requests.every(r=>r.port===port))
      const reply=JSON.parse(execFileSync(resolve(fixture),[],{
        input:JSON.stringify({requests}),timeout:35_000,env:{...process.env,IMPULSE_RELAY_PORT:String(port)}
      }))
      assert.deepEqual(reply.results.map(r=>r.status),[200,200,200])
      assert.equal(JSON.parse(reply.results[0].body).length,2,'The dev profile was loaded')
      return reply
    })
    await p.addInitScript(({files,root})=>{
      const read=path=>({path,text:files[path],version:'1:'+files[path].length})
      window.cradleIDE={platform:'mac',capabilities:['services'],async request(op,args={}){
        if(op==='workspace')return {root,name:'Relay Lab',path:'Relay.http',files:Object.entries(files).map(([path,text])=>({path,size:text.length}))}
        if(op==='read')return read(args.path)
        if(op==='readBatch')return {files:args.paths.map(read)}
        if(op==='services'&&args.action==='suite')return window.nativeSuite(args.requests)
        if(op==='services'&&args.action==='actuator')return window.nativeActuator(args)
        if(op==='services'&&!['close','cancel'].includes(args.action))throw Error('Unexpected service action')
        if(/^(?:save|rename|delete|write|jvmStart)/i.test(op))throw Error('Unexpected write or launch')
        return true
      }}
    },{files,root})
    await h.start()
    await h.call('httpClient')
    await h.item('Slow relays')
    await h.label('HTTP environment').selectOption('live')
    assert.equal(await h.label('Local port').inputValue(),String(port))
    await h.button('Review collection').click()
    await h.label('Include Simulate a delay').check()
    await h.button('Run collection').click()
    await h.at('.svc-detail','9 of 9 checks passed').waitFor({timeout:35_000})
    assert.equal(calls,1)
    await h.show('live')
    await h.tab('Runtime')
    await h.label('Management port').fill(String(port))
    assert.deepEqual(inspected,[])
    await h.button('Inspect once').click()
    await h.at('.svc-runtime .svc-badge','UP').waitFor()
    await h.click('.svc-runtime-choice','Mappings')
    await h.button('Inspect once').click()
    await h.at('.svc-runtime-item','RelayController.one').waitFor()
    assert.equal(await h.d.locator('.svc-runtime-item .svc-badge.ok').count(),3)
    await h.show('runtime')
    await h.click('.svc-runtime-choice','Beans')
    await h.button('Inspect once').click()
    await h.at('.svc-runtime-item','relayController').waitFor()
    await h.label('Runtime comparison').selectOption('linked')
    assert.equal(await h.d.locator('.svc-runtime-item .svc-badge.ok').count(),3)
    assert.deepEqual(inspected,['health','mappings','beans'])
    await h.button('Runtime graph · relayController').click()
    await h.at('.svc-graph-node.left','relayService').waitFor()
    await h.button('Focus relayService').click()
    await h.at('.svc-graph-node.right','relayController').waitFor()
    await h.show('live-graph')
    await h.button('Bean list').click()
    await h.click('.svc-runtime-item button','relayController')
    await h.button('Check wiring').waitFor()
    assert.match(await h.text(),/Runtime · Both/)
    await h.button('Compare runtime').click()
    assert.equal(await h.label('Filter runtime entries').inputValue(),'relayController')
    assert.equal(inspected.length,3,'Reviewing snapshots does not fetch more data')
    console.log('Relay Lab • live Spring Boot dev, 9 HTTP checks and Actuator health, routes and beans passed.')
  }finally {
    app.kill('SIGTERM')
    const timer=setTimeout(()=>app.kill('SIGKILL'),7500)
    await exited
    clearTimeout(timer)
    await p?.close()
  }
}

try {
  if(process.env.IMPULSE_RELAY_FIXTURE)await relayBoot(process.env.IMPULSE_RELAY_FIXTURE)
  if(process.env.IMPULSE_SERVICE_STRESS)await desktopFixture({stress:10000})
  await repositoryQueries()
  await runtimeSnapshots()
  await desktopFixture()
  await browserLab()
  assert.deepEqual(errors,[])
  assert.deepEqual(network,[])
  console.log('Impulse Services • Spring Boot, SQLite and offline browser fixtures passed.')
}finally {
  await browser.close()
  rmSync(dir,{recursive:true,force:true})
}
