"""Use the shipping WKWebView bridge and an isolated in-memory website store."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

DRIVER = r'''
;(async()=>{
  const count=COUNT
  const demand=(ok,message)=>{if(!ok)throw Error(message)}
  const reopen=async()=>{
    const listing=await host.request('workspace')
    await mountWorkspace(nativeSpace(listing))
    return jvm.indexStats
  }
  try{
    const cold=jvm.indexStats
    demand(cold?.files===count&&!cold.restored,'cold '+JSON.stringify(cold))
    demand(jvmCache.info(S.space).available,'Local storage unavailable')
    await jvm.action('jvmCache')
    const buttonWith=txt=>[...dialog.querySelectorAll('button')].find(b=>b.textContent.includes(txt))
    const enable=buttonWith('Enable for this folder')
    demand(enable,'missing consent')
    enable.click()
    for(let i=0;i<300&&dialog.open;i++)await new Promise(resolve=>setTimeout(resolve,20))
    demand(!dialog.open,'enable failed '+dialog.textContent)
    const first=jvmCache.info(S.space)
    demand(first.count===count,'cache incomplete '+JSON.stringify(first))
    const path='Relay0001.java'
    const original=await host.request('read',{path})
    const replacement=original.text.replace('42','17')
    demand(replacement!==original.text&&original.diskStamp,'missing source stamp')
    const saved=await host.request('save',{path,root:S.space.root,text:replacement,version:original.version})
    demand(saved.diskStamp&&saved.diskStamp!==original.diskStamp,'save stamp')
    const warm=await reopen()
    demand(warm.restored===count-2&&warm.files===count,'warm '+JSON.stringify(warm))
    const changed=S.space.docs.get(path)
    demand(changed.loaded&&changed.source===replacement&&changed.diskStamp===saved.diskStamp,'stale on reopen')
    demand([...S.space.docs.values()].filter(d=>d.loaded).length===2,'eager reads')
    await jvmCache.flush(S.space)
    const again=await reopen()
    demand(again.restored===count-1,'second reopen '+JSON.stringify(again))
    const search=projectSearchState()
    await search.storage.ready
    demand(search.storage.db&&!search.storage.epoch,'search index must start off')
    await textCache.configure(search,true)
    const start=performance.now()
    await textCache.build(search)
    const built=performance.now()-start
    demand(search.grams.size===count&&!search.storage.error,'index masks '+search.grams.size+' '+search.storage.error)
    const nextPath='Relay0002.java',two=await host.request('read',{path:nextPath})
    const edited=two.text.replace('42','12345')
    await host.request('save',{path:nextPath,root:S.space.root,text:edited,version:two.version})
    await reopen()
    const launch=performance.now()
    const reloaded=projectSearchState()
    await reloaded.storage.ready
    const duration=performance.now()-launch
    demand(reloaded.storage.restored===count-2,'search masks '+reloaded.storage.restored+' '+reloaded.storage.error)
    demand(!reloaded.grams.has(S.space.docs.get(nextPath)),'kept a stale text index')
    await dispatch('search')
    const query=document.querySelector('.searchProject [aria-label="Find in files"]')
    query.value='12345';query.dispatchEvent(new Event('input'))
    for(let i=0;i<250&&!document.querySelector('.searchProject .hitFile .hit');i++)await new Promise(resolve=>setTimeout(resolve,20))
    demand(document.querySelector('.searchProject .hitFile .hit')?.title===nextPath+':1','incorrect warm search')
    await textCache.configure(reloaded,false)
    demand(!reloaded.storage.epoch&&!reloaded.grams.size,'search cache clear')
    document.title='INDEX PASS · '+count+' files · cold '+Math.round(cold.ms)+' ms · warm '+Math.round(warm.ms)+' ms · '+warm.restored+' restored · write detected · search build '+Math.round(built)+' ms · restore '+Math.round(duration)+' ms'
  }catch(e){document.title='INDEX FAIL '+e.message}
  window.cradleWorkbench=Object.freeze({ready:true})
})()
'''


def check(app, source=None):
    with tempfile.TemporaryDirectory(prefix='impulse-index-') as temp:
        root = Path(temp)
        bundle = root / 'Cache.app'
        shutil.copytree(app, bundle, copy_function=shutil.copy)
        shell = bundle / 'Contents/Resources/IDE.html'
        html = (source or shell).read_text()
        marker = 'window.cradleWorkbench=Object.freeze('
        if html.count(marker) != 1:
            raise RuntimeError('Build the current IDE before testing the index.')
        count = 10000 if os.getenv('IMPULSE_HUGE') == '1' else 1500
        shell.write_text(html.replace(marker, DRIVER.replace('COUNT', str(count)) + '\n;window.fixtureWorkbench=Object.freeze('))
        subprocess.run(['/usr/bin/xattr', '-cr', bundle], check=True)
        subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', bundle], check=True)
        folder = root / 'Index'
        folder.mkdir()
        for index in range(count):
            name = f'Relay{index:04}'
            (folder / f'{name}.java').write_text('class ' + name + ' { static int mass() { return 42; } }\n')
        result = subprocess.run([bundle / 'Contents/MacOS/Impulse', '--check-window', folder / 'Relay0000.java'],
                                capture_output=True, text=True, timeout=45)
        if result.returncode or 'INDEX PASS' not in result.stdout:
            sys.exit('Mac index cache failed\n' + result.stdout[:700] + result.stderr[-600:])
        print(result.stdout.strip())


if __name__ == '__main__':
    check(Path(sys.argv[1]), Path(sys.argv[2]) if len(sys.argv) > 2 else None)
