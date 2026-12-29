// SPDX-License-Identifier: Apache-2.0
// This is inserted into the trusted in-memory document, never a project preview.
;(() => {
  'use strict'
  if (window !== window.top || location.origin !== 'https://impulse.invalid') return
  const webview = window.chrome?.webview
  if (!webview) throw Error('The Windows WebView2 bridge is missing.')
  const pending = new Map()
  let serial = 0, activeRoot = ''
  const approved = new Set(['cradle-change', 'impulse-jvm', 'cradle-shell', 'cradle-command'])
  const request = (op, args = {}) => new Promise((resolve, reject) => {
    if (pending.size >= 256) return reject(Error('Too many pending requests. Try again in a moment.'))
    const id = ++serial
    pending.set(id, { op, resolve, reject })
    try { webview.postMessage({id, op, args}) }
    catch (e) { pending.delete(id); reject(e) }
  })
  webview.addEventListener('message', ({data}) => {
    if (!data || typeof data !== 'object') return
    if (data.event === 'close') {
      const clean = window.dispatchEvent(new Event('cradle-before-leave', {cancelable:true}))
      webview.postMessage({id:0, op:'confirmClose', args:{clean}})
      return
    }
    if (approved.has(data.event)) {
      if (data.event === 'cradle-change' && data.detail?.root !== activeRoot) return
      window.dispatchEvent(new CustomEvent(data.event, {detail:data.detail}))
      return
    }
    const current = pending.get(data.id)
    if (!current) return
    pending.delete(data.id)
    if (data.error) return current.reject(Error(String(data.error)))
    if (['openFolder','openFile','workspace'].includes(current.op) && data.value?.root)
      activeRoot = data.value.root
    if (current.op === 'forgetWorkspace') activeRoot = ''
    current.resolve(data.value)
  })
  window.addEventListener('impulse-ready', () => {
    let title = ''
    const update = () => {
      if (document.title === title) return
      title = document.title
      request('title', {title}).catch(() => {})
    }
    new MutationObserver(update).observe(document.querySelector('title'), {subtree:true, childList:true, characterData:true})
    update()
  }, {once:true})
  Object.defineProperty(window, 'cradleIDE', {value:Object.freeze({
    platform:'windows', capabilities:Object.freeze(['files','jvm','profile']), request
  })})
})()
