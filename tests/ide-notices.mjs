import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {chromium} from 'playwright'

const browser=await chromium.launch({channel:process.env.CRADLE_CHROME||'chrome',headless:true})
try{
  const p=await browser.newPage({offline:true})
  const errors=[]
  p.setDefaultTimeout(6000)
  p.on('pageerror',err=>errors.push(err.message))
  await p.goto(pathToFileURL(resolve(process.env.CRADLE_IDE||'dist/IDE.html')).href)
  await p.waitForFunction(()=>window.cradleWorkbench?.ready)
  await p.evaluate(()=>window.cradleWorkbench.dispatch('help'))
  const button=name=>p.locator('#dialog').getByRole('button',{name,exact:true})
  await button('Licenses').click()
  const names=['NOTICE','LICENSE','compiler/LICENSE','compiler/SHA256SUMS','compiler/THIRD_PARTY_NOTICES.txt','web/fonts/OFL.txt', 'web/icons/LICENSE', 'web/sqlite/LICENSE.md', 'web/sqlite/NOTICE.md']
  const picker=p.getByLabel('Notice file')
  assert.deepEqual(await picker.locator('option').allTextContents(),names)
  for(const name of names){
    await picker.selectOption(name)
    const expected=readFileSync(name,'utf8')
    await p.waitForFunction(n=>document.querySelector('.ipNoticeText')?.textContent.length===n,expected.length)
    assert.equal(await p.locator('.ipNoticeText').textContent(),expected)
  }
  const [download]=await Promise.all([p.waitForEvent('download'),button('Save copy').click()])
  assert.equal(readFileSync(await download.path(),'utf8'),readFileSync(names.at(-1),'utf8'))
  await button('Back to guide').click()
  await button('Start with syntax').waitFor()
  assert.deepEqual(errors,[])
  console.log('Verified all seven embedded notices and an offline download.')
}finally{await browser.close()}
