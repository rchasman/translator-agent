import { prepare, layout, setLocale } from '@chenglou/pretext'

const handles = new Map()

function measure(locale, metric) {
  const { element, width, size, fontWeight, tracking, baseRatio, contentHeight } = metric
  const key = element.id || element.dataset.ui
  const text = element.id ? locale.texts[key] : locale.ui?.[key]
  const font = `${fontWeight} ${size}px ${locale.fontStack}`
  if (!text || !CSS.supports('font', font)) return { scale: 1, ratio: baseRatio }
  const cacheKey = `${locale.code}:${key}:${font}`
  let handle = handles.get(cacheKey)
  if (!handle) {
    handle = prepare(text, font, {
      wordBreak: locale.wordBreak === 'keep-all' ? 'keep-all' : 'normal',
      letterSpacing: locale.dir === 'rtl' ? 0 : tracking,
    })
    handles.set(cacheKey, handle)
  }
  // Scale the available width inversely so every trial reuses the same glyphs.
  function largestScale(ratio) {
    const fits = scale => layout(handle, width / scale, size * ratio * scale).height <= contentHeight + .01
    if (fits(1)) return 1
    let low = .38
    let high = 1
    for (let i = 0; i < 10; i++) {
      const mid = (low + high) / 2
      if (fits(mid)) low = mid
      else high = mid
    }
    return low
  }
  let ratio = baseRatio + Math.max(0, locale.lineHeight - 1.5)
  let scale = largestScale(ratio)
  if (scale < .8 && ratio > 1.55) {
    ratio = Math.max(1.35, ratio * .86)
    scale = largestScale(ratio)
  }
  return { scale, ratio }
}

export function fit(metrics, initialCode, locale) {
  setLocale(locale.code)
  for (const metric of metrics) {
    const { style } = metric.element
    style.height = `${metric.boxHeight}px`
    if (locale.code === initialCode) {
      style.fontSize = style.lineHeight = ''
      continue
    }
    metric.fits ??= new Map()
    if (!metric.fits.has(locale.code)) metric.fits.set(locale.code, measure(locale, metric))
    const { scale, ratio } = metric.fits.get(locale.code)
    style.fontSize = `${(metric.size * scale).toFixed(2)}px`
    style.lineHeight = String(ratio)
  }
  // Fallback fonts and browser line rounding can disagree with canvas metrics.
  let pending = metrics
  for (let step = 0; step < 4 && pending.length; step++) {
    const changes = []
    for (const metric of pending) {
      const { scrollHeight, clientHeight, scrollWidth, clientWidth, style } = metric.element
      if (scrollHeight <= clientHeight && scrollWidth <= clientWidth) continue
      // One extra wrapped word can double scrollHeight. Try small reductions before
      // proportional correction so that a near-fit heading does not halve in size.
      const scale = step === 0 ? .96 : step === 1 ? .9 :
        Math.min(clientHeight / scrollHeight, clientWidth / scrollWidth) * .94
      changes.push(() => {
        if (step === 0 && scrollHeight === clientHeight + 1 && scrollWidth <= clientWidth) {
          style.lineHeight = String((Number(style.lineHeight) || metric.baseRatio) - .05)
        } else {
          style.fontSize = `${((parseFloat(style.fontSize) || metric.size) * scale).toFixed(2)}px`
        }
        return metric
      })
    }
    pending = changes.map(apply => apply())
  }
}
