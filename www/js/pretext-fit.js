import { prepare, layout, setLocale } from '@chenglou/pretext'

const handles = new Map()
const referenceSizes = new Map()

function measure(locale, metrics) {
  const { element: { id }, width, size, fontWeight, tracking } = metrics
  const fontFamily = locale.fontStack.trim()
  if (!fontFamily || !Number.isFinite(size) || size <= 0 || !Number.isFinite(tracking)) return
  // Keep the original font key even when responsive type changes size.
  if (!referenceSizes.has(id)) referenceSizes.set(id, size)
  const reference = referenceSizes.get(id)
  const font = `${fontWeight} ${reference}px ${fontFamily}`
  if (!CSS.supports('font', font)) return
  const letterSpacing = locale.dir === 'rtl' ? 0 : tracking * reference
  const key = `${locale.code}:${id}:${font}:${letterSpacing}`
  let handle = handles.get(key)
  if (!handle) {
    handle = prepare(locale.texts[id], font, {
      wordBreak: locale.wordBreak === 'keep-all' ? 'keep-all' : 'normal', letterSpacing,
    })
    handles.set(key, handle)
  }
  const lh = locale.lineHeight
  const ratio = id === 't-hero' ? lh - .43 : elementIsHeading(id) ? lh - .22 : id === 't-sub' ? lh : Math.max(1.65, lh)
  // Scaling the available width inversely reuses the same prepared glyphs at every trial.
  return {
    ratio,
    height: (scale, ratio) => layout(handle, width * reference / (size * scale), size * ratio * scale).height,
  }
}

function elementIsHeading(id) {
  return id === 't-shift' || id === 't-how' || id === 't-proof'
}

function largestScale(target, budget, ratio) {
  if (target.height(1, ratio) <= budget) return 1
  let low = .45
  let high = 1
  for (let i = 0; i < 10; i++) {
    const mid = (low + high) / 2
    if (target.height(mid, ratio) <= budget) low = mid
    else high = mid
  }
  return low
}

export function fit(metrics, initialCode, locale) {
  setLocale(locale.code)
  let pending = []
  for (const metric of metrics) {
    const { style } = metric.element
    style.height = `${metric.boxHeight}px`
    if (locale.code === initialCode) {
      style.setProperty('--scale', '1')
      style.removeProperty('--lh')
      continue
    }
    // Resize creates new metrics, so confirmed browser fits expire with the box.
    metric.fits ??= new Map()
    const known = metric.fits.get(locale.code)
    if (known) {
      style.setProperty('--scale', known.scale.toFixed(4))
      style.setProperty('--lh', String(known.ratio))
      continue
    }
    const target = measure(locale, metric)
    if (!target) continue
    const budget = Math.max(16, metric.contentHeight - 2)
    let ratio = target.ratio
    let scale = largestScale(target, budget, ratio)
    if (scale < .8 && ratio > 1.55) {
      ratio = Math.max(1.35, ratio * .86)
      scale = largestScale(target, budget, ratio)
    }
    style.setProperty('--scale', scale.toFixed(4))
    style.setProperty('--lh', String(ratio))
    const fit = { scale, ratio }
    metric.fits.set(locale.code, fit)
    pending.push({ element: metric.element, fit })
  }

  // Canvas and DOM can disagree at a line break, especially with fallback fonts.
  // Batch reads before writes and correct only overflowing boxes before paint.
  for (let step = .02; pending.length; step *= 2) {
    pending = pending.filter(({ element, fit }) => fit.scale > .45 && element.scrollHeight > element.clientHeight)
    for (const { element, fit } of pending) {
      fit.scale = Math.max(.45, fit.scale - step)
      element.style.setProperty('--scale', fit.scale.toFixed(4))
    }
  }
}
