// The host supplies immutable view records and handles all playback actions.
// These controls render the supplied levels, time and gains without opening media.
function mountAudioControl(host, kind, send, compact) {
  const lifetime = new AbortController()
  const listen = (node, type, fn) => node.addEventListener(type, fn, {signal: lifetime.signal})
  const attr = (node, name, value) => {
    if (node.getAttribute(name) !== String(value)) node.setAttribute(name, value)
  }
  const text = (node, value) => {
    if (node.textContent !== value) node.textContent = value
  }
  const make = (parent, name, cls) => {
    const node = document.createElement(name)
    node.className = cls
    parent.append(node)
    return node
  }
  const svgNode = (parent, name) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name)
    parent.append(node)
    return node
  }
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v))
  const round = v => Math.round(v * 1000) / 1000
  const percent = ratio => round(100 * ratio) + '%'
  const root = make(host, 'div', 'ua-control' + (compact ? ' ua-compact' : ''))
  root.dataset.kind = kind
  const view = make(root, 'div', 'ua-wrap ua-' + kind.toLowerCase())
  const paths = {
    prev: 'M5 5v14M19 5.2 9.5 12l9.5 6.8Z',
    next: 'M19 5v14M5 5.2l9.5 6.8L5 18.8Z',
    play: 'M6.5 4.6a1 1 0 0 1 1.52-.86l12.1 7.4a1 1 0 0 1 0 1.72l-12.1 7.4a1 1 0 0 1-1.52-.86Z',
    pause: 'M6 5h3.5v14H6zM14.5 5H18v14h-3.5z',
    mute: 'M16 9l6 6m0-6-6 6',
    low: 'M15.6 9.2a4.1 4.1 0 0 1 0 5.6',
    high: 'M15.6 9.2a4.1 4.1 0 0 1 0 5.6M18.5 6a8.45 8.45 0 0 1 0 12'
  }
  function button(parent, action, label, click) {
    const node = make(parent, 'button', 'ua-' + action)
    node.type = 'button'
    node.dataset.action = action
    attr(node, 'aria-label', label)
    const svg = svgNode(node, 'svg')
    attr(svg, 'viewBox', '0 0 24 24')
    attr(svg, 'aria-hidden', 'true')
    if (action === 'mute') {
      attr(svgNode(svg, 'path'), 'd', 'M2.5 9H6l5-4.5v15L6 15H2.5Z')
    }
    const path = svgNode(svg, 'path')
    const draw = name => attr(path, 'd', paths[name])
    draw(action === 'toggle' ? 'play' : action)
    listen(node, 'click', click)
    return {node, draw}
  }

  function range(parent, cls, min, max, step) {
    const input = make(parent, 'input', cls)
    input.type = 'range'
    input.min = min
    input.max = max
    input.step = step
    return input
  }

  function waveform() {
    const field = make(view, 'div', 'ua-wave-track')
    const svg = svgNode(field, 'svg')
    attr(svg, 'class', 'ua-peaks')
    attr(svg, 'aria-hidden', 'true')
    attr(svg, 'preserveAspectRatio', 'none')
    const rest = svgNode(svg, 'path'), played = svgNode(svg, 'path')
    attr(played, 'class', 'ua-played')
    const input = range(field, 'ua-seek', 0, 1, 'any')
    attr(input, 'aria-label', 'Seek')
    const times = make(view, 'div', 'ua-times')
    const elapsed = make(times, 'span', 'ua-position'), total = make(times, 'span', 'ua-duration')
    let duration = 0, position = 0, levels = [], width = 0
    function clock(seconds) {
      const whole = Math.floor(seconds), minutes = Math.floor(whole / 60)
      const pad = v => String(v).padStart(2, '0')
      const leading = minutes >= 60 ? Math.floor(minutes / 60) + ':' + pad(minutes % 60) : minutes
      return leading + ':' + pad(whole % 60)
    }
    function peaks() {
      // Preserve the loudest peak in each pixel bucket on a narrow player.
      const count = Math.min(levels.length, Math.max(1, Math.floor(width / 3)))
      const scale = levels.some(v => Math.abs(v) > 1) ? 100 : 1
      let path = '', at = 0
      for (let i = 0; i < count; i++) {
        const end = Math.floor((i + 1) * levels.length / count)
        let peak = 0
        while (at < end) peak = Math.max(peak, Math.abs(levels[at++]))
        const height = round(Math.min(1, peak / scale) * 46 + 1)
        path += 'M' + (i * 5 + 2.5) + ' ' + round(50 - height) + 'V' + round(50 + height)
      }
      attr(svg, 'viewBox', '0 0 ' + Math.max(1, count * 5) + ' 100')
      attr(rest, 'd', path)
      attr(played, 'd', path)
    }
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.round(entry.contentRect.width)
      if (next !== width) { width = next; peaks() }
    })
    observer.observe(field)
    lifetime.signal.addEventListener('abort', () => observer.disconnect())
    listen(input, 'input', () => send(clamp(round(input.valueAsNumber), 0, duration)))
    // Continuous scrubbing, but precise one-second keyboard steps.
    listen(input, 'keydown', event => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const step = event.shiftKey ? 10 : 1
      const target = {ArrowRight: position + step, ArrowUp: position + step,
        ArrowLeft: position - step, ArrowDown: position - step, PageUp: position + 10,
        PageDown: position - 10, Home: 0, End: duration}[event.key]
      if (!Number.isFinite(target)) return
      event.preventDefault()
      event.stopPropagation()
      send(clamp(round(target), 0, duration))
    })
    return model => {
      duration = Math.max(0, model.duration)
      position = clamp(model.position, 0, duration)
      if (levels.length !== model.levels.length || levels.some((v, i) => v !== model.levels[i])) {
        levels = model.levels.slice()
        peaks()
      }
      if (input.disabled !== !duration) input.disabled = !duration
      attr(input, 'max', duration)
      if (input.valueAsNumber !== position) input.value = position
      field.style.setProperty('--ua-progress', percent(duration ? position / duration : 0))
      const current = clock(position), end = clock(duration)
      text(elapsed, current)
      text(total, end)
      attr(input, 'aria-valuetext', current + ' of ' + end)
    }
  }

  function transport() {
    const row = make(view, 'div', 'ua-buttons')
    attr(row, 'role', 'group')
    attr(row, 'aria-label', 'Playback controls')
    button(row, 'prev', 'Previous track', () => send('prev'))
    const toggle = button(row, 'toggle', 'Play', () => send('toggle'))
    button(row, 'next', 'Next track', () => send('next'))
    const title = make(view, 'div', 'ua-title')
    attr(title, 'aria-live', 'polite')
    return model => {
      text(title, model.title)
      attr(title, 'title', model.title)
      attr(toggle.node, 'aria-label', model.playing ? 'Pause' : 'Play')
      toggle.draw(model.playing ? 'pause' : 'play')
    }
  }

  function volume() {
    const caption = make(view, 'div', 'ua-caption')
    const label = make(caption, 'span', 'ua-label'), value = make(caption, 'span', 'ua-value')
    const row = make(view, 'div', 'ua-volume-row')
    let level = 0, previous = 75
    const speaker = button(row, 'mute', 'Mute', () => send(level > 0 ? 0 : previous))
    const input = range(row, 'ua-fader', 0, 100, 1)
    listen(input, 'input', () => send(input.valueAsNumber))
    return model => {
      level = clamp(model.value, 0, 100)
      if (level > 0) previous = level
      text(label, model.label)
      text(value, round(level) + '%')
      attr(input, 'aria-label', model.label || 'Volume')
      attr(input, 'aria-valuetext', value.textContent)
      if (input.valueAsNumber !== level) input.value = level
      input.style.setProperty('--ua-progress', percent(level / 100))
      input.style.setProperty('--ua-ratio', level / 100)
      attr(speaker.node, 'aria-label', level > 0 ? 'Mute' : 'Unmute')
      speaker.draw(level <= 0 ? 'mute' : level < 50 ? 'low' : 'high')
    }
  }

  function equalizer() {
    attr(view, 'role', 'group')
    attr(view, 'aria-label', 'Equalizer')
    const columns = []
    let bands = []
    function column(index) {
      const wrap = make(view, 'label', 'ua-band')
      const gain = make(wrap, 'span', 'ua-gain')
      const track = make(wrap, 'span', 'ua-eq-track')
      const rail = make(track, 'span', 'ua-eq-rail')
      make(rail, 'span', 'ua-eq-fill')
      make(rail, 'span', 'ua-eq-thumb')
      const input = range(track, 'ua-eq-input', -12, 12, 1)
      input.dataset.band = String(index)
      attr(input, 'aria-orientation', 'vertical')
      const label = make(wrap, 'span', 'ua-frequency')
      return {wrap, gain, input, label}
    }
    listen(view, 'input', event => {
      const input = event.target
      if (!input.matches('input.ua-eq-input')) return
      const next = bands.slice()
      next[Number(input.dataset.band)] = clamp(input.valueAsNumber, -12, 12)
      send(next)
    })
    return model => {
      bands = model.bands
      while (columns.length > bands.length) columns.pop().wrap.remove()
      while (columns.length < bands.length) columns.push(column(columns.length))
      bands.forEach((value, i) => {
        const {wrap, gain, input, label} = columns[i]
        const v = clamp(value, -12, 12), name = model.labels[i] || 'Band ' + (i + 1)
        const frequency = /^\d+(\.\d+)?k$/i.test(name) ? name.slice(0, -1) + ' kHz'
          : /^\d+(\.\d+)?$/.test(name) ? name + ' Hz' : name
        const db = (v > 0 ? '+' : '') + round(v)
        text(gain, db.replace('-', '−'))
        text(label, name)
        attr(input, 'aria-label', frequency)
        attr(input, 'aria-valuetext', db + ' dB')
        if (input.valueAsNumber !== v) input.value = v
        wrap.style.setProperty('--ua-gain', percent((v + 12) / 24))
      })
    }
  }

  const paint = {Waveform: waveform, Transport: transport, Volume: volume, Equalizer: equalizer}[kind]()
  return {paint, destroy() { lifetime.abort(); root.remove() }}
}
