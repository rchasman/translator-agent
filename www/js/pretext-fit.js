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
    height: scale => layout(handle, width * reference / (size * scale), size * ratio * scale).height,
  }
}

function elementIsHeading(id) {
  return id === 't-shift' || id === 't-how' || id === 't-proof'
}

function batch(metrics, locale) {
  setLocale(locale.code)
  return metrics.map(metric => measure(locale, metric))
}

export function fit(metrics, baseline, locale) {
  const start = performance.now()
  const bases = batch(metrics, baseline)
  const targets = locale === baseline ? bases : batch(metrics, locale)
  for (const [index, metric] of metrics.entries()) {
    const { style } = metric.element
    const base = bases[index]
    const target = targets[index]
    if (!base || !target || locale === baseline) {
      style.minHeight = ''
      style.removeProperty('--scale')
      continue
    }
    const height = base.height(1)
    // Compare equivalent line counts, not the extra leading required by taller scripts.
    const budget = height * target.ratio / base.ratio
    const natural = target.height(1)
    let scale = 1
    if (natural > budget + 1 || natural < budget * .92) {
      let low = Math.max(13 / metric.size, .82)
      let high = 1.08
      for (let i = 0; i < 6; i++) {
        const mid = (low + high) / 2
        if (target.height(mid) <= budget + 1) low = mid
        else high = mid
      }
      scale = low
    }
    style.minHeight = `${height}px`
    style.setProperty('--scale', scale)
  }
  return performance.now() - start
}
