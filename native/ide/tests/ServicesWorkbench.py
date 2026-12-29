"""Exercise the shipping WebKit bridge with a disposable, untrusted workspace."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


FILES = {
    'Main.java': '''package lab;

@SpringBootApplication public class Main {}
@RestController @RequestMapping("/api")
class RequestController {
    private final Queue queue;
    RequestController(Queue queue) { this.queue = queue; }
    @PostMapping("/requests") Result create(@RequestBody Data data) { return queue.submit(data); }
}
record Data(String name, int status) {}
record Result(long id) {}
@Entity @Table(name="requests")
class Request {
    @Id long id;
    int status;
    @Column(name="duration_ms") BigDecimal latency;
}
interface Requests extends JpaRepository<Request, Long> {
    List<Request> findTop3ByStatusAndLatencyBetweenOrderByLatencyDesc(int status, BigDecimal lo, BigDecimal hi);
}
''',
    'Queue.kt': '''package lab

@Service
class Queue(private val records: Requests) {
    fun submit(data: Data): Result = Result(1)
}
''',
    'application.yml': '''server:
  port: 9123
spring:
  datasource:
    password: do-not-copy
''',
    'application-dev.properties': 'server.port=9234\n',
    'Requests.http': '''### Find recent requests
# @expect status = 200
GET http://127.0.0.1:9123/api/requests
''',
    'V1__requests.sql': '''CREATE TABLE requests(
    id INTEGER PRIMARY KEY,
    status INTEGER,
    duration_ms REAL
);
'''
}

DRIVER = r'''
;(async()=>{
  const demand=(ok,label)=>{if(!ok)throw Error(label)}
  const all=selector=>[...dialog.querySelectorAll(selector)]
  const query=(selector,part='')=>all(selector).find(node=>node.textContent.includes(part))
  const get=label=>all('[aria-label]').find(node=>node.getAttribute('aria-label')===label)
  const button=label=>all('button').find(node=>(node.getAttribute('aria-label')||node.textContent).trim()===label)
  const until=async(fn,label)=>{
    const start=performance.now()
    for(;;) {
      const result=fn()
      if(result)return result
      if(performance.now()-start>3200)throw Error(label+' · '+(query('.svc-note.bad')?.textContent||dialog.innerText.slice(-170)))
      await new Promise(resolve=>setTimeout(resolve,25))
    }
  }
  const visible=(selector,part)=>until(()=>query(selector,part),part||selector)
  const click=async label=>(await until(()=>{const b=button(label);return b&&!b.disabled&&b},label)).click()
  const fill=(name,value)=>{
    const field=get(name)
    demand(field,'Missing '+name)
    field.value=value
    field.dispatchEvent(new Event('input',{bubbles:true}))
  }
  const item=async name=>(await visible('.svc-item',name)).click()
  const tab=async name=>(await visible('.svc-tab',name)).click()
  const mode=async name=>(await visible('.svc-switch',name)).click()
  try {
    demand(S.space.kind==='native','workspace')
    await services.open('services')
    await item('RequestController.create')
    demand(get('Local port')?.value==='9123','Spring profile')
    await click('Insert example')
    const data=JSON.parse(get('JSON request body').value)
    demand(data.name==='Example'&&data.status===1,'record example')
    await tab('Configuration')
    demand(!dialog.innerHTML.includes('do-not-copy'),'sensitive property')
    await item('server.port')
    await tab('Requests')
    await item('Find recent requests')
    await click('Review collection')
    await visible('.svc-detail','1 selected')
    await click('Run collection')
    await visible('.svc-note','trust its local project')
    await tab('Beans')
    await item('Queue')
    await click('Dependency graph')
    await visible('.svc-graph-node.right','requestController')
    await visible('.svc-graph-node.left','requests')
    await click('Focus requests')
    await click('Bean details')
    await visible('.svc-derived','ORDER BY "duration_ms" DESC')
    await click('Open SQL preview')
    const sql=get('Project SQL')?.value
    demand(sql?.includes('WHERE "status" = :status'),'repository SQL')
    await click('Try sample')
    await until(()=>get('SQLite query')?.value===sql,'preserve SQL')
    await click('Run query')
    demand(get('Type for :status')?.value==='integer','status parameter')
    demand(get('Type for :lo')?.value==='decimal','latency parameter')
    fill('Value for :status','200');fill('Value for :lo','19');fill('Value for :hi','45')
    await click('Run with values')
    await visible('.svc-grid','41.2')
    demand(all('.svc-grid tbody tr td:last-child').map(cell=>cell.innerText).join()==='41.2,19','native query')
    await click('Explain')
    await visible('.svc-plan-step')
    await item('requests')
    await visible('.svc-result','6 rows')
    await mode('Diagram')
    await visible('.svc-graph-node.left','services')
    await click('Compose JOIN')
    await until(()=>get('SQLite query')?.value.includes('LEFT JOIN "services"'),'join SQL')
    await click('Run query')
    await visible('.svc-grid','Gateway')
    demand(all('.svc-grid tbody tr').length===6,'join rows')
    await click('Review migration')
    await click('Example migration')
    await click('Review migration')
    await click('Dry run')
    await visible('.svc-rehearsal','Rolled back')
    await visible('.svc-rehearsal','Add requests.priority')
    await click('Back to SQL')
    await click('New working copy')
    fill('SQLite query','UPDATE requests SET status=200 WHERE status=503')
    await click('Stage write')
    await visible('.svc-diff','503')
    demand(all('.svc-diff .svc-changed').map(cell=>cell.textContent).join()==='503,200','write diff')
    await click('Roll back')
    await visible('.svc-transaction','Rolled back')
    await click('Stage write')
    await visible('.svc-diff','503')
    await click('Commit to copy')
    await visible('.svc-transaction','Committed in memory')
    await click('Close dialog')
    await click('Keep working')
    await click('Discard copy')
    await click('Discard changes')
    await until(()=>button('New working copy'),'discarded')
    fill('SQLite query','SELECT status FROM requests WHERE id=4')
    await click('Run query')
    await visible('.svc-grid','503')
    await click('Close dialog')
    await until(()=>!dialog.open,'close')
    demand(services.schemaHints().some(i=>i.kind==='table'&&i.label==='requests'),'schema hints')
    document.title='SERVICES PASS · Spring & HTTP · bean graph · repository bindings · SQLite plan & JOIN · migration · stage/undo/commit/discard'
  }catch(e){document.title='SERVICES FAIL '+e.message+' '+(e.stack||'').split('\n')[0].slice(-90)}
  window.cradleWorkbench=Object.freeze({ready:true})
})()
'''


def check(app, source=None):
    with tempfile.TemporaryDirectory(prefix='impulse-services-') as temp:
        root = Path(temp)
        bundle = root / 'Services.app'
        shutil.copytree(app, bundle, copy_function=shutil.copy)
        shell = bundle / 'Contents/Resources/IDE.html'
        html = (source or shell).read_text()
        marker = 'window.cradleWorkbench=Object.freeze('
        if html.count(marker) != 1:
            raise RuntimeError('Build the current IDE before testing Spring and SQL.')
        shell.write_text(html.replace(marker, DRIVER + '\n;window.fixtureWorkbench=Object.freeze('))
        subprocess.run(['/usr/bin/xattr', '-cr', bundle], check=True)
        subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', bundle], check=True)
        folder = root / 'Services'
        folder.mkdir()
        for name, body in FILES.items():
            (folder / name).write_text(body)
        result = subprocess.run([bundle / 'Contents/MacOS/Impulse', '--check-window', folder / 'Main.java'],
                                capture_output=True, text=True, timeout=45)
        if result.returncode or 'SERVICES PASS' not in result.stdout:
            sys.exit('Mac services workbench failed\n' + result.stdout[:700] + result.stderr[-600:])
        for name, body in FILES.items():
            if (folder / name).read_text() != body:
                sys.exit(f'Unexpected change in {name}.')
        if set(folder.glob('*.sqlite*')):
            sys.exit('Unexpected database file in project.')
        print(result.stdout.strip())


if __name__ == '__main__':
    check(Path(sys.argv[1]), Path(sys.argv[2]) if len(sys.argv) > 2 else None)
