/**
 * 复合曲变点检测：BIC 分段 + 精确动态规划（**影子实现**）。
 *
 * 这不是生产代码。它跟 lib/dsp.js 里的 detectSections 并列存在，只被
 * tools/shadow-sections.mjs 调用，用来做新旧对比。验证通过之后再决定要不要搬。
 *
 * ## 为什么要换掉局部斜率
 *
 * 现行 detectSections 用"局部斜率是否超过 steadySlope = 0.0018"给每个窗口分类。
 * 这个阈值是绝对量，它不随采样噪声变，也不随曲长变。两个方向都会错：
 *
 *   - 噪声大的曲子，局部斜率光靠抖就能越过阈值 -> 整首判成 ramp
 *   - 干净但真的慢的渐变（120 在 200 秒里到 160，斜率 0.0017）-> 整首判 steady，
 *     报告直接说"稳定 120"
 *
 * 两个错都只跟一个和数据无关的常数有关。这就是它"启发式"的根源。
 *
 * ## 换成的框架
 *
 * 在 log2 BPM 空间里把分段当成模型选择：
 *
 *   段模型  = 常数（k=1）或直线（k=2），由这一段的 BIC 自己选
 *   段代价  = min(BIC_常数, BIC_直线)
 *   总目标  = Σ 段代价 + τ · 变点数
 *
 * 用 O(n^2) 动态规划求精确最优解。n 是窗口数（通常 60–300），
 * 不值得上 PELT 的剪枝，精确解更省心。
 *
 * 好处在于"这一段到底动不动"由残差决定，不是由拍出来的阈值决定。
 */

const LN_2 = Math.LN2
const MAD_TO_SIGMA = 1.4826

function medianOf(values) {
  if (values.length === 0) return 0
  const sorted = values.slice().sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function madOf(values) {
  if (values.length === 0) return 0
  const med = medianOf(values)
  return medianOf(values.map((v) => Math.abs(v - med)))
}

/**
 * 从相邻窗口的差分里估计单点噪声。
 *
 * 用 MAD 而不是标准差：真实的曲线里有平台和跳变，标准差会被那个跳变单点拉爆，
 * MAD 不会。差分噪声是单点噪声的 sqrt(2) 倍，所以除回来。
 */
export function estimateNoise(logValues) {
  if (logValues.length < 3) return 0
  const diffs = []
  for (let i = 1; i < logValues.length; i++) diffs.push(logValues[i] - logValues[i - 1])
  return (madOf(diffs) * MAD_TO_SIGMA) / Math.SQRT2
}

/**
 * 前缀和，让任意区间的回归统计量变成 O(1)。
 *
 * 时间先减去首点再存：t 本身可以到几百秒，t^2 到 1e5，
 * 直接做 stt - n*mx*mx 是两个大量相减，精度会掉。相对化之后量级可控。
 */
function buildPrefix(times, logs) {
  const n = logs.length
  const t0 = times[0]
  const sy = new Float64Array(n + 1)
  const syy = new Float64Array(n + 1)
  const st = new Float64Array(n + 1)
  const stt = new Float64Array(n + 1)
  const sty = new Float64Array(n + 1)
  for (let i = 0; i < n; i++) {
    const dt = times[i] - t0
    sy[i + 1] = sy[i] + logs[i]
    syy[i + 1] = syy[i] + logs[i] * logs[i]
    st[i + 1] = st[i] + dt
    stt[i + 1] = stt[i] + dt * dt
    sty[i + 1] = sty[i] + dt * logs[i]
  }
  return { n, sy, syy, st, stt, sty }
}

/**
 * 区间 [a, b) 在两种模型下的 BIC，取较小者。
 *
 * BIC = n·ln(RSS/n) + k·ln(n)，高斯似然丢掉常数项后的近似。
 * 常数项对同一区间内两模型的比较无影响，对跨区间求和也只是全局常数，可以省。
 */
function segmentCost(P, a, b, rssFloor) {
  const n = b - a
  if (n <= 0) return { cost: Infinity, model: null, n: 0 }
  const sy = P.sy[b] - P.sy[a]
  const syy = P.syy[b] - P.syy[a]
  const st = P.st[b] - P.st[a]
  const stt = P.stt[b] - P.stt[a]
  const sty = P.sty[b] - P.sty[a]

  // 常数模型
  let rss0 = syy - (sy * sy) / n
  if (!(rss0 > 0)) rss0 = 0
  const floor = n * rssFloor
  const bic0 = n * Math.log(Math.max(rss0, floor) / n) + 1 * Math.log(n)

  // 一个点撑不起斜率，两个点必然完美拟合——都直接走常数。
  if (n < 3) return { cost: bic0, model: 'steady', n }

  // 直线模型
  const mx = st / n
  const my = sy / n
  const sxx = stt - n * mx * mx
  if (!(sxx > 1e-9)) return { cost: bic0, model: 'steady', n }
  const sxy = sty - n * mx * my
  const slope = sxy / sxx
  let rss1 = (syy - n * my * my) - slope * sxy
  if (!(rss1 > 0)) rss1 = 0
  const bic1 = n * Math.log(Math.max(rss1, floor) / n) + 2 * Math.log(n)

  return bic1 < bic0
    ? { cost: bic1, model: 'ramp', n, slope }
    : { cost: bic0, model: 'steady', n, slope: 0 }
}

/**
 * 在曲线上求最优分段。
 *
 * @param {Array<{t:number,bpm:number}>} curve
 * @param {object} opts
 * @param {number} opts.penalty   每个变点的代价 τ（BIC 单位）。0 表示纯 BIC。
 * @param {number} opts.minPoints 允许切出的最短段（窗口数）
 * @returns {{sections:Array, hasSteady:boolean, hasRamp:boolean, sigma:number,
 *            penalty:number, totalCost:number}|null}
 */
export function detectSectionsBIC(curve, { penalty = 0, minPoints = 4 } = {}) {
  const pts = curve.filter((p) => p.bpm > 0 && p.t != null)
  if (pts.length < 12) return null

  // 入口卫生：曲线还在翻八度的话，分段无从谈起。
  // 旧实现用的是同一个判据，这里保留——它不是阈值问题，是前提问题。
  let octaveSteps = 0
  for (let i = 1; i < pts.length; i++) {
    const r = pts[i].bpm / pts[i - 1].bpm
    if (Math.abs(r - 2) < 0.35 || Math.abs(r - 0.5) < 0.2) octaveSteps++
  }
  if (octaveSteps / (pts.length - 1) > 0.14) return null

  const times = pts.map((p) => p.t)
  const logs = pts.map((p) => Math.log2(p.bpm))
  const sigma = estimateNoise(logs)
  // RSS 下限：没有它，n=3 的段能被直线拟合到零残差，BIC 变成负无穷，
  // 分段器会疯狂切碎。下限取噪声的量级。
  const rssFloor = Math.max(sigma * sigma * 1e-4, 1e-12)

  const P = buildPrefix(times, logs)
  const n = pts.length

  // 预计算代价矩阵。n <= 300 时是 45000 个条目，几毫秒。
  const cost = []
  for (let a = 0; a < n; a++) {
    cost.push(new Array(n + 1).fill(null))
    for (let b = a + 1; b <= n; b++) cost[a][b] = segmentCost(P, a, b, rssFloor)
  }

  // 精确 DP：F[i] 是前 i 个点切成若干段的最小总代价。
  const F = new Float64Array(n + 1).fill(Infinity)
  const prev = new Int32Array(n + 1).fill(-1)
  F[0] = 0
  for (let i = 1; i <= n; i++) {
    for (let j = 0; j < i; j++) {
      if (F[j] === Infinity) continue
      if (i - j < minPoints) continue
      if (j > 0 && j < minPoints) continue
      const seg = cost[j][i]
      if (seg === null || !Number.isFinite(seg.cost)) continue
      const total = F[j] + seg.cost + (j > 0 ? penalty : 0)
      if (total < F[i]) {
        F[i] = total
        prev[i] = j
      }
    }
  }

  if (F[n] === Infinity) return null

  // 回溯
  const bounds = []
  let cursor = n
  while (cursor > 0) {
    bounds.push([prev[cursor], cursor])
    cursor = prev[cursor]
  }
  bounds.reverse()

  const sections = []
  for (const [a, b] of bounds) {
    const seg = cost[a][b]
    const startSec = times[a]
    const endSec = times[b - 1]
    const durationSec = endSec - startSec
    const bpms = logs.slice(a, b).map((v) => Math.pow(2, v))
    const medBpm = Math.pow(2, medianOf(logs.slice(a, b)))

    if (seg.model === 'ramp') {
      const startBpm = Math.pow(2, logs[a])
      // 用段内拟合值收尾，比直接取最后一点稳（最后一点可能被污染）
      const slope = seg.slope
      const fitAtEnd = Math.pow(2, logs[a] + slope * (endSec - startSec))
      sections.push({
        kind: 'ramp',
        startSec: round1(startSec),
        endSec: round1(endSec),
        durationSec: round1(durationSec),
        startBpm: round2(startBpm),
        endBpm: round2(fitAtEnd),
        direction: fitAtEnd >= startBpm ? 'accelerando' : 'ritardando',
        points: b - a,
      })
    } else {
      const spread = Math.max(...bpms) / Math.min(...bpms)
      sections.push({
        kind: 'steady',
        startSec: round1(startSec),
        endSec: round1(endSec),
        durationSec: round1(durationSec),
        bpm: round2(medBpm),
        spread: Math.round(spread * 1000) / 1000,
        points: b - a,
      })
    }
  }

  return {
    sections,
    hasSteady: sections.some((s) => s.kind === 'steady'),
    hasRamp: sections.some((s) => s.kind === 'ramp'),
    sigma,
    penalty,
    totalCost: Math.round(F[n] * 100) / 100,
  }
}

/**
 * 用置换定标 τ。
 *
 * 把 log BPM 序列随机重排——保留分布、毁掉时间结构。这时任何"变点"都是噪声，
 * 一个诚实的分段器应该什么都不切。反复若干次，取假变点数的分位数，
 * 找出能让它归零的最小 τ。
 *
 * 这个值离线跑一次，把结果当常数写进代码，并注明它是怎么来的——
 * 总比再拍一个 0.0018 强。
 */
export function calibratePenalty(curve, { trials = 120, quantile = 0.95, maxPenalty = 200, minPoints = 4 } = {}) {
  const pts = curve.filter((p) => p.bpm > 0 && p.t != null)
  if (pts.length < 12) return null
  const times = pts.map((p) => p.t)
  const logs = pts.map((p) => Math.log2(p.bpm))

  const shuffle = () => {
    const out = logs.slice()
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      const tmp = out[i]; out[i] = out[j]; out[j] = tmp
    }
    return out
  }

  const falseSegments = (tau) => {
    const counts = []
    for (let k = 0; k < trials; k++) {
      const shuffled = shuffle()
      const fakeCurve = shuffled.map((v, i) => ({ t: times[i], bpm: Math.pow(2, v) }))
      const result = detectSectionsBIC(fakeCurve, { penalty: tau, minPoints })
      counts.push(result === null ? 1 : result.sections.length)
    }
    counts.sort((a, b) => a - b)
    return counts[Math.min(counts.length - 1, Math.floor(counts.length * quantile))]
  }

  // 从 0 开始倍增，直到噪声重排也切不出多于 1 段（1 段 = 不切）
  let lo = 0
  let hi = maxPenalty
  let probe = 1
  while (probe <= maxPenalty && falseSegments(probe) > 1) probe *= 2
  hi = Math.min(probe, maxPenalty)
  if (falseSegments(0) <= 1) return { penalty: 0, falseSegmentsAtZero: 1 }

  // 二分到 0.5 的精度
  while (hi - lo > 0.5) {
    const mid = (lo + hi) / 2
    if (falseSegments(mid) > 1) lo = mid
    else hi = mid
  }
  return { penalty: Math.round(hi * 10) / 10, falseSegmentsAtZero: falseSegments(0) }
}

function round1(v) { return Math.round(v * 10) / 10 }
function round2(v) { return Math.round(v * 100) / 100 }

export { LN_2 }
