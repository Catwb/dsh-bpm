/**
 * 开头未确认段的粗粒度 BPM 区间估计。
 *
 * 高速引擎的分段用的是 8 秒调制窗——对「开头 16 秒内从 200 升到 2022、后段
 * 每档只有 60–70 ms」的阶梯完全无能为力（一个窗横跨十几档）。但换一个更短、
 * 基于 onset 的尺度，能看见「脉冲在持续加速」这个趋势：
 *
 *   - STFT 1024 / hop 256（5.8 ms）上的谱通量作为 onset 包络；
 *   - 每 1.5 秒局部自相关，在 150–2300 BPM 的 lag 范围找周期峰；
 *   - 每个时刻只取最强峰，收相关系数 ≥0.4 的；取其中最低的速率作为区间下端，
 *     上端取稳态段速率；
 *   - 走势门：后半个开头段的最强峰中位数必须至少是前半段的 1.25 倍，
 *     否则不算「在加速」（恒定高速曲的自相关在整倍 lag 上几乎等强，
 *     偶尔会挑到 1/6 之类的分频；实测合成 1000 BPM 点击音因此返回 null）。
 *
 * 实测 2022.mp3：下端落在 199 BPM（6.25s 处），与谱面阶梯起点 200 吻合；
 * 同一方法在 2021.mp3 上给下端约 184、上端 2021。
 *
 * **这不是逐档测量，也不是绝对 BPM。** onset 自相关天然对倍频/分频不敏感
 * （400 可以是 200 的 2 倍层，也可以是 8 分音符律动），所以这里只把结果
 * 当作「开头可测得的速率范围」，区间宽、只用于报告里标出「这一段不是恒速」。
 * 如果找不到足够的强周期峰，或下端已经接近稳态速率，返回 null——宁可不标。
 */

import { makeFFT } from './dsp.js'

const FRAME = 1024
const HOP = 256
const WIN_SEC = 1.5
const MIN_R = 0.4
const LOW_BPM = 150
const HIGH_BPM = 2300

/**
 * @param {Float32Array|Float64Array} samples - mono
 * @param {number} sampleRate
 * @param {{endSec: number, steadyBpm: number}} options
 * @returns {{bpmLow:number,bpmHigh:number,observedFromSec:number,evidenceCount:number}|null}
 */
export function estimateLeadInRange(samples, sampleRate, { endSec, steadyBpm } = {}) {
  if (!(sampleRate > 0) || !(endSec > 0) || !(steadyBpm > 0)) return null
  const total = Math.min(samples.length, Math.round(endSec * sampleRate))
  if (total < FRAME + HOP * 8) return null
  const fft = makeFFT(FRAME)
  const bins = FRAME / 2 + 1
  const mag = new Float64Array(bins)
  const prev = new Float64Array(bins)
  const frame = new Float64Array(FRAME)
  const win = new Float64Array(FRAME)
  for (let i = 0; i < FRAME; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1))
  const binHz = sampleRate / FRAME
  const loBin = Math.max(1, Math.round(40 / binHz))
  const hiBin = Math.min(bins - 1, Math.round(12000 / binHz))

  const frames = 1 + Math.floor((total - FRAME) / HOP)
  const flux = new Float64Array(frames)
  for (let f = 0; f < frames; f++) {
    const off = f * HOP
    for (let i = 0; i < FRAME; i++) frame[i] = samples[off + i] * win[i]
    fft(frame, mag)
    let sum = 0
    if (f > 0) {
      for (let k = loBin; k <= hiBin; k++) {
        const d = mag[k] - prev[k]
        if (d > 0) sum += d
      }
    }
    flux[f] = sum
    for (let k = 0; k < bins; k++) prev[k] = mag[k]
  }
  // 3 点平滑
  const smooth = new Float64Array(frames)
  for (let i = 0; i < frames; i++) {
    smooth[i] = ((i > 0 ? flux[i - 1] : 0) + flux[i] + (i + 1 < frames ? flux[i + 1] : 0)) / 3
  }

  const hopSec = HOP / sampleRate
  const winFrames = Math.round(WIN_SEC / hopSec)
  const minLag = Math.max(2, Math.round(60 / HIGH_BPM / hopSec))
  const maxLagCap = Math.round(60 / LOW_BPM / hopSec)
  const peaksAt = (centerSec) => {
    let a = Math.round((centerSec - WIN_SEC / 2) / hopSec)
    let b = a + winFrames
    if (a < 0) a = 0
    if (b > frames) b = frames
    const len = b - a
    if (len < 40) return []
    let mean = 0
    for (let i = 0; i < len; i++) mean += smooth[a + i]
    mean /= len
    const seg = new Float64Array(len)
    let r0 = 0
    for (let i = 0; i < len; i++) { seg[i] = smooth[a + i] - mean; r0 += seg[i] * seg[i] }
    if (!(r0 > 0)) return []
    const maxLag = Math.min(Math.floor(len / 2), maxLagCap)
    if (maxLag <= minLag + 1) return []
    const ac = new Float64Array(maxLag + 1)
    for (let lag = minLag; lag <= maxLag; lag++) {
      let s = 0
      for (let i = 0; i + lag < len; i++) s += seg[i] * seg[i + lag]
      ac[lag] = s / (r0 * (1 - lag / len))
    }
    const out = []
    for (let lag = minLag + 1; lag < maxLag; lag++) {
      if (!(ac[lag] > ac[lag - 1] && ac[lag] >= ac[lag + 1] && ac[lag] > 0.03)) continue
      const denom = ac[lag - 1] - 2 * ac[lag] + ac[lag + 1]
      const delta = Math.abs(denom) > 1e-12 ? (0.5 * (ac[lag - 1] - ac[lag + 1])) / denom : 0
      out.push({ r: ac[lag], bpm: 60 / ((lag + delta) * hopSec) })
    }
    out.sort((x, y) => y.r - x.r)
    return out.slice(0, 6)
  }

  let minObserved = Infinity
  let observedFromSec = null
  let evidenceCount = 0
  const series = []
  const firstCenter = 4.5
  const lastCenter = endSec - 0.5
  for (let c = firstCenter; c <= endSec - 0.5 + 1e-9; c += 0.25) {
    const peaks = peaksAt(c)
    if (peaks.length === 0) continue
    const top = peaks[0]
    // 只取每个时刻的「最强周期」——若把次强峰也算进来，高 BPM 的 1/2、1/3
    // 分频会以 0.4+ 的相关系数出现（合成 1000 BPM 点击音实测能给出 170 BPM
    // 的伪低端），区间会被凭空拉宽。最强峰代表这个窗口实际呈现的脉冲速率。
    if (top.r < MIN_R) continue
    evidenceCount += 1
    series.push({ c, bpm: top.bpm })
    if (observedFromSec === null) observedFromSec = Math.round(c * 100) / 100
    if (top.bpm < minObserved) minObserved = top.bpm
  }
  if (evidenceCount < 8 || !Number.isFinite(minObserved)) return null
  // 走势门：只收「后半段的最强脉冲明显高于前半段」的轨迹。恒定高速曲的
  // 自相关在整倍 lag 上几乎等强，偶尔会挑到 1/6 之类的分频形成伪低端；
  // 那种曲线前后半段没有上升趋势，不能叫「开头在加速」。
  const midCenter = (firstCenter + lastCenter) / 2
  const median = (list) => {
    if (list.length === 0) return null
    const sorted = [...list].sort((x, y) => x - y)
    return sorted[Math.floor(sorted.length / 2)]
  }
  const earlyMedian = median(series.filter((s) => s.c < midCenter).map((s) => s.bpm))
  const lateMedian = median(series.filter((s) => s.c >= midCenter).map((s) => s.bpm))
  if (earlyMedian === null || lateMedian === null || !(lateMedian > earlyMedian * 1.25)) return null
  if (!(minObserved < steadyBpm * 0.7)) return null
  const bpmLow = Math.max(1, Math.round(minObserved / 10) * 10)
  const bpmHigh = Math.round(steadyBpm)
  if (!(bpmLow < bpmHigh)) return null
  return {
    bpmLow,
    bpmHigh,
    observedFromSec: Math.round(observedFromSec * 100) / 100,
    evidenceCount,
    trend: { earlyMedian: Math.round(earlyMedian), lateMedian: Math.round(lateMedian) },
  }
}
