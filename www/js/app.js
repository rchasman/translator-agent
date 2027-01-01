const $ = selector => document.querySelector(selector)
const root = document.documentElement
const main = $('main')
const dialog = $('#locale-modal')
const search = $('input')
const results = $('#results')
const nav = $('#nav nav')
const texts = [...main.querySelectorAll('[id^="t-"]')]
const uiLabels = document.querySelectorAll('[data-ui]')
let current
let loading
let data
let historyTimer
const blocks = main.querySelectorAll('[id^="t-"], [data-ui]:not(.cm, [data-copy], [role=tab], .cta-primary, .cta-secondary, footer a)')
const controls = main.querySelectorAll('[role=tab], .cta-primary, .cta-secondary, footer a[data-ui]')
const initialCode = root.lang
const baselines = new Map()
let metrics

function fitControls() {
  for (const el of controls) el.style.fontSize = ''
  const changes = []
  for (const el of controls) {
    const { clientWidth, scrollWidth } = el
    if (scrollWidth > clientWidth) {
      const size = parseFloat(getComputedStyle(el).fontSize)
      changes.push(() => { el.style.fontSize = `${Math.max(10, size * clientWidth / scrollWidth * .96)}px` })
    }
  }
  for (const apply of changes) apply()
}

// Capture each panel in the page's original language, before painting the new selection.
function measure() {
  const panel = $('[role=tabpanel]:not([hidden])')
  metrics = baselines.get(panel)
  if (!metrics) {
    const initial = data?.locales.find(locale => locale.code === initialCode)
    if (current && current !== initial) setText(initial)
    for (const { style } of blocks) style.height = style.fontSize = style.lineHeight = ''
    metrics = []
    for (const element of blocks) {
      const boxHeight = element.getBoundingClientRect().height
      if (!boxHeight || !element.clientWidth) continue
      const style = getComputedStyle(element)
      const size = parseFloat(style.fontSize)
      const padBorderY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) +
        parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)
      metrics.push({ element, boxHeight, contentHeight: boxHeight - padBorderY,
        width: element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        size, baseRatio: parseFloat(style.lineHeight) / size,
        fontWeight: style.fontWeight, tracking: parseFloat(style.letterSpacing) || 0 })
    }
    baselines.set(panel, metrics)
    if (current && current !== initial) setText(current)
  }
  fitControls()
  if (current) data.fitter.fit(metrics, initialCode, current)
}

let width
const observer = new ResizeObserver(() => {
  const next = `${root.clientWidth}:${main.clientWidth}`
  if (width === next) return
  width = next
  baselines.clear()
  measure()
})
observer.observe(main)
observer.observe(root)

function load() {
  return loading ??= Promise.all([
    fetch($('meta[name="ta-locales"]').content).then(response => {
      if (!response.ok) throw new Error('Locales unavailable')
      return response.json()
    }),
    import('./pretext-fit.js'),
  ]).then(([locales, fitter]) => {
    data = { locales, fitter }
    return data
  }).catch(() => {
    loading = undefined
    $('#status').textContent = 'Languages unavailable. Try again.'
  })
}

for (const area of [$('#nav'), $('.strip')]) {
  area.addEventListener('pointerover', load)
  area.addEventListener('focusin', load)
  area.addEventListener('touchstart', load, { passive: true })
}

function updateURL(path) {
  const canonical = $('link[rel="canonical"]')
  canonical.href = new URL(path, canonical.href).href
  $('meta[property="og:url"]').content = canonical.href
  clearTimeout(historyTimer)
  historyTimer = setTimeout(() => {
    const url = new URL(location.href)
    url.pathname = path
    url.searchParams.delete('locale')
    try {
      history.replaceState(null, '', url)
    } catch {
      // Safari may rate-limit history changes. The current locale stays usable.
    }
  }, 150)
}

function setText(locale) {
  root.lang = locale.code
  root.dir = locale.dir
  main.style.setProperty('--locale-font', locale.fontStack)
  main.style.setProperty('--locale-lh', locale.lineHeight)
  main.style.setProperty('--locale-wb', locale.wordBreak || 'normal')
  for (const element of texts) element.textContent = locale.texts[element.id]
  if (locale.ui) {
    for (const el of uiLabels) {
      const value = locale.ui[el.dataset.ui]
      if (value != null) el.textContent = value
    }
    if (locale.ui.search_placeholder) search.placeholder = locale.ui.search_placeholder
  }
}

function showBrand({ brand, wm, code, dir }) {
  const link = $('.brand')
  link.setAttribute('aria-label', brand)
  link.lang = code
  let label
  if (wm.k === 'dot') {
    const svg = 'http://www.w3.org/2000/svg'
    label = document.createElementNS(svg, 'svg')
    label.setAttribute('class', 'wm-dot')
    label.setAttribute('viewBox', `0 0 ${wm.w} ${wm.h}`)
    const path = document.createElementNS(svg, 'path')
    path.setAttribute('d', wm.d)
    label.append(path)
  } else {
    label = document.createElement('span')
    label.className = 'wm-text'
    label.lang = code
    label.dir = dir
    label.textContent = brand
  }
  $('.wm').replaceChildren(label)
}

function show(locale) {
  if (!locale) return
  if (!metrics) measure()
  current = locale
  const { code, name, native, dir } = locale
  setText(locale)
  showBrand(locale)
  fitControls()
  data.fitter.fit(metrics, initialCode, locale)
  document.title = locale.title
  for (const field of ['title', 'description']) {
    $(`meta[property="og:${field}"]`).content = $(`meta[name="twitter:${field}"]`).content = locale[field]
  }
  $('meta[name="description"]').content = locale.description
  $('meta[property="og:locale"]').content = locale.ogLocale
  $('#language bdi').lang = code
  $('#language bdi').textContent = native
  $('#language span').textContent = [name === native ? null : name, dir === 'rtl' ? 'RTL' : null]
    .filter(Boolean).map(part => ` · ${part}`).join('')
  const path = code === 'en' ? '/' : `/${code}`
  $('#active-code').textContent = code
  for (const pill of nav.children) {
    if (pill.dataset.code === code) pill.setAttribute('aria-current', 'page')
    else pill.removeAttribute('aria-current')
  }
  $('#status').textContent = `Language changed to ${name}`
  updateURL(path)
}

async function switchTo(code) {
  const loaded = await load()
  show(loaded?.locales.find(locale => locale.code === code))
}

async function cycle(step) {
  const loaded = await load()
  if (!loaded) return
  const { locales } = loaded
  const index = locales.findIndex(locale => locale.code === root.lang)
  show(locales[(index + step + locales.length) % locales.length])
}

function filter() {
  const query = search.value.trim().toLowerCase()
  for (const row of results.children) row.hidden = !row.dataset.search.includes(query)
  $('#empty').hidden = !!results.querySelector('button:not([hidden])')
}

async function openPicker() {
  const loaded = await load()
  if (!loaded) return
  const { locales } = loaded
  if (!results.children.length) {
    for (const { code, native, name, script, dir } of locales) {
      const row = document.createElement('button')
      row.dataset.code = code
      row.dataset.search = [code, native, name, script, dir].join(' ').toLowerCase()
      row.innerHTML = '<small></small><div><bdi></bdi><span></span></div><small></small>'
      row.firstElementChild.textContent = code
      row.querySelector('bdi').lang = code
      row.querySelector('bdi').textContent = native
      row.querySelector('span').textContent = name
      row.lastElementChild.textContent = script + (dir === 'rtl' ? ' · RTL' : '')
      results.append(row)
    }
  }
  for (const row of results.children) row.setAttribute('aria-pressed', row.dataset.code === root.lang)
  search.value = ''
  filter()
  dialog.showModal()
  if (matchMedia('(pointer: fine)').matches) search.focus()
  results.scrollTop = 0
}

search.oninput = filter
search.onkeydown = event => {
  if (event.isComposing || event.key !== 'Enter') return
  event.preventDefault()
  results.querySelector('button:not([hidden])')?.click()
}
dialog.onclick = event => {
  if (event.target === dialog) dialog.close()
}
$('#all').onclick = openPicker
$('#prev').onclick = () => cycle(-1)
$('#next').onclick = () => cycle(1)
document.addEventListener('click', event => {
  const button = event.target.closest('[data-code]')
  if (!button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  dialog.close()
  const code = button.dataset.code
  const href = button.getAttribute('href')
  load().then(loaded => {
    const locale = loaded?.locales.find(item => item.code === code)
    if (locale) show(locale)
    else if (href) location.href = href
  })
})

document.addEventListener('keydown', event => {
  if (dialog.open || event.metaKey || event.ctrlKey || event.altKey || event.isComposing ||
      event.target.closest('button, a, input, textarea, select, summary, [role=tab], [role=tabpanel], [contenteditable]')) return
  if ([' ', 'ArrowRight', 'l', 'j'].includes(event.key)) cycle(1)
  else if (['ArrowLeft', 'h', 'k'].includes(event.key)) cycle(-1)
  else if (['Escape', 'q'].includes(event.key)) switchTo('en')
  else if (event.key === '/') openPicker()
  else return
  event.preventDefault()
})

const tabs = [...document.querySelectorAll('[role="tab"]')]
for (const tab of tabs) {
  tab.onclick = () => {
    for (const item of tabs) {
      const active = item === tab
      item.tabIndex = active ? 0 : -1
      item.setAttribute('aria-selected', active)
      document.getElementById(item.getAttribute('aria-controls')).hidden = !active
    }
    measure()
  }
  tab.onkeydown = event => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (!step) return
    event.preventDefault()
    const next = tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length]
    next.click()
    next.focus()
  }
}

for (const trigger of document.querySelectorAll('[data-select-tab]')) {
  trigger.onclick = () => {
    const tab = document.getElementById(trigger.dataset.selectTab)
    if (!tab) return
    tab.click()
    tab.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }
}

for (const button of document.querySelectorAll('[data-copy]')) {
  let timer
  button.onclick = async () => {
    clearTimeout(timer)
    button.classList.remove('copied')
    try {
      await navigator.clipboard.writeText(button.previousElementSibling.textContent)
      button.textContent = current?.ui?.copied || 'Copied'
      button.classList.add('copied')
    } catch {
      button.textContent = 'Failed'
    }
    $('#status').textContent = button.textContent
    timer = setTimeout(() => {
      button.textContent = current?.ui?.copy || 'Copy'
      button.classList.remove('copied')
    }, 1600)
  }
}

const requested = new URL(location.href).searchParams.get('locale')
if (requested) switchTo(requested)
