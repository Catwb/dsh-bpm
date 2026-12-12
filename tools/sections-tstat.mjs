/**
 * 分段器变体：把「绝对斜率阈值」换成「效应量下限 + 统计显著性」。
 *
 * 结构跟 lib/dsp.js 的 detectSections 完全一样——同一个 halfWindow 局部拟合、
 * 同一套同类合并、同一套四道闸门。只改一处：窗口该判 steady 还是 ramp。
 *
 * 旧判据：
 *   |slope| < 0.0018  -> steady
 *
 * 新判据：
 *   |slope| * spanSec >= minDeltaLog2   且   |slope| > tCrit * se
 *
 * 两条各管一件事：
 *   - 效应量下限：这个窗口覆盖的时间里总共变了多少。够小就不值得说，
 *     跟噪声无关——这是物理判据，拍一个数是对的。
 *   - 统计显著性：这个斜率是不是能从残差里站出来。噪声大 -> se 大 -> 不判 ramp。
 *
 * 旧代码只有第一条，而且用的是「每秒斜率」而不是「窗口内总变化」，
 * 所以窗口长度一变，同一个 0.0018 的含义就变了。这是它真正的毛病。
 */

function medianOf(values) {
  if (values.length === 0) return 0
  const sorted = values.slice().sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export function detectSectionsTStat(curve, {
  halfWindow = 4,
  tCrit = 3,
  minDeltaLog2 = 0.005,
  minSec = 12,
} = {}) {
  const pts = curve.filter((p) => p.bpm > 0 && p.t != null)
  if (pts.length < 12) return null

  let octaveSteps = 0
  for (let i = 1; i < pts.length; i++) {
    const r = pts[i].bpm / pts[i - 1].bpm
    if (Math.abs(r - 2) < 0.35 || Math.abs(r - 0.5) < 0.2) octaveSteps++
  }
  if (octaveSteps / (pts.length - 1) > 0.14) return null

  // 局部拟合，同时给出斜率标准误
  const fitAt = (i) => {
    const lo = Math.max(0, i - halfWindow)
    const hi = Math.min(pts.length - 1, i + halfWindow)
    const n = hi - lo + 1
    if (n < 4) return null
    let sx = 0, sy = 0
    for (let j = lo; j <= hi; j++) { sx += pts[j].t; sy += Math.log2(pts[j].bpm) }
    const mx = sx / n, my = sy / n
    let sxy = 0, sxx = 0
    for (let j = lo; j <= hi; j++) {
      const dx = pts[j].t - mx
      sxy += dx * (Math.log2(pts[j].bpm) - my)
      sxx += dx * dx
    }
    if (!(sxx > 0)) return null
    const slope = sxy / sxx
    const intercept = my - slope * mx
    let rss = 0
    for (let j = lo; j <= hi; j++) {
      const r = Math.log2(pts[j].bpm) - (intercept + slope * pts[j].t)
      rss += r * r
    }
    // 残差自由度至少 1；完美拟合时 se 取 0，交给效应量那一条兜住
    const dof = Math.max(1, n - 2)
    const se = Math.sqrt(rss / dof / sxx)
    return { slope, se, spanSec: pts[hi].t - pts[lo].t }
  }

  const kinds = []
  for (let i = 0; i < pts.length; i++) {
    const fit = fitAt(i)
    if (fit === null) { kinds.push(null); continue }
    const delta = Math.abs(fit.slope) * fit.spanSec
    const meaningful = delta >= minDeltaLog2
    const significant = fit.se > 0 ? Math.abs(fit.slope) > tCrit * fit.se : Math.abs(fit.slope) > 0
    kinds.push(meaningful && significant ? 'ramp' : 'steady')
  }

  const runs = []
  let cur = null
  for (let i = 0; i < pts.length; i++) {
    const kind = kinds[i]
    if (kind === null) continue
    if (cur !== null && cur.kind === kind) {
      cur.end = i
      cur.idx.push(i)
    } else {
      if (cur !== null) runs.push(cur)
      cur = { kind, start: i, end: i, idx: [i] }
    }
  }
  if (cur !== null) runs.push(cur)

  const sections = []
  for (const run of runs) {
    const startSec = pts[run.start].t
    const endSec = pts[run.end].t
    const durationSec = endSec - startSec
    if (durationSec < minSec) continue

    const logs = run.idx.map((i) => Math.log2(pts[i].bpm))
    const medianLog = medianOf(logs)
    const bpms = logs.map((v) => Math.pow(2, v))
    const spread = Math.max(...bpms) / Math.min(...bpms)

    if (run.kind === 'steady') {
      sections.push({
        kind: 'steady',
        startSec: Math.round(startSec * 10) / 10,
        endSec: Math.round(endSec * 10) / 10,
        durationSec: Math.round(durationSec * 10) / 10,
        bpm: Math.round(Math.pow(2, medianLog) * 100) / 100,
        spread: Math.round(spread * 1000) / 1000,
      })
    } else {
      const subset = run.idx.map((i) => pts[i])
      const fit = theilSen(subset)
      if (fit === null) continue
      const first = subset[0].t
      const last = subset[subset.length - 1].t
      const startBpm = Math.pow(2, fit.intercept + fit.slope * first)
      const endBpm = Math.pow(2, fit.intercept + fit.slope * last)
      const ratio = endBpm / startBpm
      if (Math.abs(ratio - 1) < 0.12) continue
      if (Math.abs(ratio - 2) < 0.15 || Math.abs(ratio - 0.5) < 0.09) continue

      let maxStep = 1
      for (let i = 1; i < subset.length; i++) {
        const step = subset[i].bpm / subset[i - 1].bpm
        const jump = Math.max(step, 1 / step)
        if (jump > maxStep) maxStep = jump
      }
      if (maxStep > 1.35) continue

      sections.push({
        kind: 'ramp',
        startSec: Math.round(startSec * 10) / 10,
        endSec: Math.round(endSec * 10) / 10,
        durationSec: Math.round(durationSec * 10) / 10,
        startBpm: Math.round(startBpm * 100) / 100,
        endBpm: Math.round(endBpm * 100) / 100,
        direction: endBpm >= startBpm ? 'accelerando' : 'ritardando',
      })
    }
  }

  return {
    sections,
    hasSteady: sections.some((s) => s.kind === 'steady'),
    hasRamp: sections.some((s) => s.kind === 'ramp'),
  }
}

/** Theil-Sen：所有点对斜率的中位数。跟 dsp.js 里那个同一套算法。 */
function theilSen(points) {
  const n = points.length
  if (n < 3) return null
  const slopes = []
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dt = points[j].t - points[i].t
      if (dt <= 0) continue
      slopes.push((Math.log2(points[j].bpm) - Math.log2(points[i].bpm)) / dt)
    }
  }
  if (slopes.length === 0) return null
  const slope = medianOf(slopes)
  const intercepts = points.map((p) => Math.log2(p.bpm) - slope * p.t)
  return { slope, intercept: medianOf(intercepts) }
}
