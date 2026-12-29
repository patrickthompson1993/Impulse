// One renderer per mount. CRADLE owns the state and the host resolves color
// to --tone. A chart's inspection cursor is local to that chart.
function mountDisplay(host, kind, send, compact) {
  const life = new AbortController()
  const root = document.createElement('div')
  root.className = 'ud-display ud-' + kind.toLowerCase() + (compact ? ' ud-compact' : '')
  host.append(root)

  const find = selector => root.querySelector(selector)
  const listen = (node, type, fn) => node.addEventListener(type, fn, {signal: life.signal})
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n))
  const format = new Intl.NumberFormat('en', {maximumFractionDigits: 2})
  const number = n => format.format(n)
  const icon = path => `<svg viewBox="0 0 24 24" class="ud-icon" aria-hidden="true"><path d="${path}"/></svg>`

  // Pointer capture keeps a short drag usable beyond the edge of the widget.
  // A tap on a plot pins the reading. Hover can still preview nearby points.
  function range(node, read, change, locate, inspect = false) {
    node.setAttribute('role', 'slider')
    node.tabIndex = 0
    let pointer = null
    function move(event, commit) {
      const target = locate(event)
      if (Number.isFinite(target)) change(clamp(Math.round(target), 0, read().max), commit)
    }
    listen(node, 'pointerdown', event => {
      if (!event.isPrimary || event.button !== 0 || pointer !== null) return
      pointer = event.pointerId
      node.setPointerCapture(pointer)
      node.focus({preventScroll: true})
      move(event, true)
    })
    listen(node, 'pointermove', event => {
      if (pointer === event.pointerId) move(event, true)
      else if (pointer === null && inspect && event.pointerType === 'mouse') move(event, false)
    })
    listen(node, 'lostpointercapture', () => { pointer = null })
    if (inspect) listen(node, 'pointerleave', () => {
      if (pointer === null) change(read().pinned, false)
    })
    listen(node, 'keydown', event => {
      if (event.altKey || event.metaKey || event.ctrlKey) return
      const {value, max} = read()
      const step = event.shiftKey ? 10 : 1
      const next = {
        ArrowLeft: value - step, ArrowDown: value - step,
        ArrowRight: value + step, ArrowUp: value + step,
        PageUp: value + 10, PageDown: value - 10, Home: 0, End: max
      }[event.key]
      if (!Number.isFinite(next)) return
      event.preventDefault()
      event.stopPropagation()
      change(clamp(next, 0, max), true)
    })
  }

  function percentage() {
    const radial = kind === 'Meter'
    let value = 0
    let locate, draw
    if (radial) {
      root.innerHTML = `<div class="ud-dial ud-focus">
        <svg viewBox="0 0 196 134" aria-hidden="true">
          <path class="ud-orbit"/><path class="ud-ticks"/>
          <path class="ud-blades"/><path class="ud-lit"/>
          <circle class="ud-tip" r="3.2"/>
          <text class="ud-value" x="98" y="82"><tspan class="ud-num"/><tspan class="ud-percent" dx="1">%</tspan></text>
          <text class="ud-cap" x="98" y="102"/>
          <text class="ud-limit" x="51" y="126">0</text>
          <text class="ud-limit" x="145" y="126">100</text>
        </svg>
      </div>`
      const svg = find('svg'), active = find('.ud-lit'), tip = find('.ud-tip')
      const point = (v, r) => {
        const angle = (152 + v * 2.36) * Math.PI / 180
        return [98 + r * Math.cos(angle), 89 + r * Math.sin(angle)].map(x => x.toFixed(2))
      }
      const ray = (v, a, b) => 'M' + point(v, a) + 'L' + point(v, b)
      const blades = Array.from({length: 60}, (_, i) => ray((i + .5) * 100 / 60, 64, 76))
      find('.ud-blades').setAttribute('d', blades.join(''))
      find('.ud-ticks').setAttribute('d', Array.from({length: 11}, (_, i) => ray(i * 10, 81, 85)).join(''))
      find('.ud-orbit').setAttribute('d', 'M' + point(0, 81) + 'A81 81 0 1 1 ' + point(100, 81))
      locate = event => {
        const p = new DOMPoint(event.clientX, event.clientY).matrixTransform(svg.getScreenCTM().inverse())
        const x = p.x - 98, y = p.y - 89
        if (Math.hypot(x, y) < 16) return
        const angle = Math.atan2(y, x) * 180 / Math.PI
        return ((angle < 90 ? angle + 360 : angle) - 152) / 2.36
      }
      draw = v => {
        active.setAttribute('d', blades.slice(0, Math.round(v * .6)).join(''))
        const [x, y] = point(v, 81)
        tip.setAttribute('cx', x)
        tip.setAttribute('cy', y)
      }
    } else {
      root.innerHTML = `<div class="ud-upload ud-focus">
        <div class="ud-header">
          ${icon('M12 15V3m-5 5 5-5 5 5M4 14v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4')}
          <span class="ud-cap"></span><span class="ud-value"><span class="ud-num"></span>%</span>
        </div>
        <div class="ud-track"><div class="ud-fill"></div></div>
        <div class="ud-scale" aria-hidden="true"></div>
      </div>`
      const track = find('.ud-track'), fill = find('.ud-fill')
      locate = event => {
        const box = track.getBoundingClientRect()
        return (event.clientX - box.left) / box.width * 100
      }
      draw = v => { fill.style.width = v + '%' }
    }
    const control = find('.ud-focus'), label = find('.ud-cap'), output = find('.ud-num')
    range(control, () => ({value, max: 100}), next => {
      if (next !== value) send(next)
    }, locate)
    control.setAttribute('aria-valuemin', '0')
    control.setAttribute('aria-valuemax', '100')
    return model => {
      value = clamp(model.value, 0, 100)
      label.textContent = model.label
      output.textContent = number(value)
      control.setAttribute('aria-label', model.label || kind)
      control.setAttribute('aria-valuenow', value)
      control.setAttribute('aria-valuetext', number(value) + '%')
      if (radial) {
        const letters = [...model.label]
        if (letters.length > 19) label.textContent = letters.slice(0, 18).join('') + '…'
        label.setAttribute('font-size', clamp(158 / Math.max(1, letters.length), 8, 12))
        find('.ud-value').setAttribute('font-size', number(value).length > 4 ? 26 : 34)
      }
      draw(value)
    }
  }

  function plot() {
    const bars = kind === 'Bars'
    const id = 'udArea' + crypto.getRandomValues(new Uint32Array(2)).join('')
    root.innerHTML = bars
      ? `<div class="ud-columns ud-focus"><div class="ud-plot">
           <div class="ud-series"></div><span class="ud-reading"></span>
         </div></div>`
      : `<div class="ud-trend ud-focus">
          <div class="ud-header"><span class="ud-cap"></span><span class="ud-index"></span><span class="ud-value"></span></div>
          <div class="ud-plot">
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              <defs><linearGradient id="${id}" x1="0" x2="0" y1="0" y2="1">
                <stop offset="0" stop-color="currentColor" stop-opacity=".33"/>
                <stop offset="1" stop-color="currentColor" stop-opacity=".015"/>
              </linearGradient></defs>
              <path class="ud-grid" d="M0 8H100M0 36H100M0 64H100M0 92H100"/>
              <path class="ud-area" fill="url(#${id})"/><path class="ud-curve"/>
            </svg>
            <span class="ud-guide"></span><span class="ud-point"></span>
          </div>
        </div>`
    const control = find('.ud-focus'), field = find('.ud-plot')
    const output = find(bars ? '.ud-reading' : '.ud-value')
    const short = new Intl.NumberFormat('en', {notation: 'compact', maximumFractionDigits: 1})
    let values = [], labels = [], points = [], selected = -1, pinned = -1
    function select(i, commit) {
      if (!values.length) return
      if (commit) pinned = i
      if (selected === i) return
      if (bars) points[selected]?.node.classList.remove('ud-current')
      selected = i
      const point = points[i]
      field.style.setProperty('--ud-x', point.x + '%')
      field.style.setProperty('--ud-y', point.y + '%')
      if (bars) point.node.classList.add('ud-current')
      else find('.ud-index').textContent = i === values.length - 1 ? '' : '#' + (i + 1)
      const text = number(values[i])
      output.textContent = text.length > 6 ? short.format(values[i]) : text
      output.title = text
      control.setAttribute('aria-valuenow', i + 1)
      control.setAttribute('aria-valuetext', (labels[i] || 'Sample ' + (i + 1)) + ', ' + text)
    }
    range(control, () => ({value: selected, pinned, max: values.length - 1}), select, event => {
      const box = field.getBoundingClientRect()
      const fraction = (event.clientX - box.left) / box.width
      return bars ? fraction * values.length - .5 : fraction * (values.length - 1)
    }, true)

    return model => {
      const sameValues = model.values.length === values.length && values.every((v, i) => v === model.values[i])
      const sameLabels = !bars || model.labels.length === labels.length && labels.every((v, i) => v === model.labels[i])
      values = model.values
      labels = bars ? model.labels : []
      const n = values.length
      if (!bars) find('.ud-cap').textContent = model.label
      control.setAttribute('aria-label', bars ? 'Bar chart' : model.label || 'Chart')
      if (n && sameValues && sameLabels && selected >= 0) return
      control.setAttribute('aria-valuemin', n ? 1 : 0)
      control.setAttribute('aria-valuemax', n)
      control.tabIndex = n ? 0 : -1
      selected = -1
      if (!n) {
        field.classList.add('ud-empty')
        output.textContent = '—'
        if (!bars) find('.ud-index').textContent = ''
        control.setAttribute('aria-valuenow', 0)
        control.setAttribute('aria-valuetext', 'No values')
        return
      }
      field.classList.remove('ud-empty')
      let low = bars ? 0 : values[0], high = low, largest = 0
      values.forEach((v, i) => {
        low = Math.min(low, v)
        high = Math.max(high, v)
        if (v > values[largest]) largest = i
      })
      const y = v => high === low ? (bars ? 100 : 50) : (high - v) / (high - low) * 100
      if (bars) {
        const series = find('.ud-series')
        series.replaceChildren()
        const baseline = y(0)
        points = values.map((v, i) => {
          const column = document.createElement('span')
          column.className = 'ud-column'
          const bar = document.createElement('span'), name = document.createElement('span')
          bar.className = 'ud-bar'
          name.className = 'ud-day'
          name.textContent = labels[i] || String(i + 1)
          const top = Math.min(baseline, y(v))
          bar.style.top = top + '%'
          bar.style.height = Math.abs(baseline - y(v)) + '%'
          column.append(bar, name)
          series.append(column)
          return {x: (i + .5) / n * 100, y: top, node: column}
        })
      } else {
        points = values.map((v, i) => ({x: n === 1 ? 50 : i * 100 / (n - 1), y: 8 + .84 * y(v)}))
        let path = 'M' + points[0].x + ' ' + points[0].y
        for (let i = 1; i < n; i++) {
          const a = points[i - 1], b = points[i], inset = .32 * (b.x - a.x)
          path += `C${a.x + inset} ${a.y} ${b.x - inset} ${b.y} ${b.x} ${b.y}`
        }
        find('.ud-curve').setAttribute('d', path)
        find('.ud-area').setAttribute('d', n === 1 ? '' : path + 'V100H0Z')
      }
      if (!sameValues || pinned < 0 || pinned >= n) pinned = bars ? largest : n - 1
      select(pinned, true)
    }
  }

  function toast() {
    root.innerHTML = `<div class="ud-note">
        <div class="ud-check">${icon('m5 12 5 5 9-10')}</div>
        <div role="status"><strong></strong><span></span></div>
        <button type="button" class="ud-dismiss ud-focus" aria-label="Dismiss notification">${icon('M6 6l12 12M6 18 18 6')}</button>
      </div>
      <button type="button" class="ud-reopen ud-focus" hidden>
        ${icon('M4 17h16l-2-4V9a6 6 0 1 0-12 0v4l-2 4ZM10 20q2 3 4 0')}Show notification
      </button>`
    const card = find('.ud-note'), dismiss = find('.ud-dismiss'), reopen = find('.ud-reopen')
    listen(dismiss, 'click', () => send(false))
    listen(reopen, 'click', () => send(true))
    return model => {
      const restore = root.contains(document.activeElement) && card.hidden === model.open
      find('strong').textContent = model.title
      find('[role="status"] span').textContent = model.message
      card.hidden = !model.open
      reopen.hidden = model.open
      if (restore) (model.open ? dismiss : reopen).focus({preventScroll: true})
    }
  }

  function status() {
    root.innerHTML = `<button type="button" class="ud-badge ud-focus">
      <span class="ud-indicator" aria-hidden="true"></span><span class="ud-cap"></span>
      ${icon('M20 10a8 8 0 0 0-13-4L4 9m0-5v5h5M4 14a8 8 0 0 0 13 4l3-3m0 5v-5h-5')}
    </button>`
    const badge = find('.ud-badge')
    let index = 0
    listen(badge, 'click', () => send((index + 1) % 3))
    return (model, state) => {
      const inferred = ['Online', 'Deploying', 'Offline'].indexOf(model.label)
      index = Number.isInteger(state) ? state : Math.max(0, inferred)
      badge.dataset.status = String(index)
      badge.setAttribute('aria-label', model.label + '. Change status')
      find('.ud-cap').textContent = model.label
    }
  }

  const render = {Meter: percentage, Progress: percentage, Chart: plot, Bars: plot, Toast: toast, Status: status}
  return {paint: render[kind](), destroy() { life.abort(); root.remove() }}
}
