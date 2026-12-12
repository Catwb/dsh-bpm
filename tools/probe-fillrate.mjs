/**
 * 实验：从 dsh-timing 移植两个判据，看它们能否在候选层里选出正确的那一层。
 *
 * 移植自 song_analyzer/high_bpm.py 的 _refine_segment_bpm_long_baseline：
 *
 *   fill_rate     逐个槽位检查「这个拍上有没有峰」，容差 ±1/4 拍。
 *                 注意它是遍历槽、问有没有峰，而不是遍历峰、看落进哪个槽——
 *                 后面这种写法我上一轮试过，四首全判成 1/4 速。
 *
 *   comb_sharpness 相位直方图的峰高 / 平均值。相位直方图用高斯核平滑，
 *                 核宽 min(1.2ms, 周期的 6%)，环形卷积。
 *
 *   node tools/probe-fillrate.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { decodeAudio } from '../lib/decode.js'
import { toMono, makeFFT } from '../lib/dsp.js'

// ---------- 滤波与包络（与 lib/highbpm.js 一致） ----------

function lowpass(sr, fc) {
  const w0 = (2 * Math.PI * fc) / sr
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2)
  const cos0 = Math.cos(w0)
  const a0 = 1 + alpha
  return {
    b0: ((1 - cos0) / 2) / a0,
    b1: (1 - cos0) / a0,
    b2: ((1 - cos0) / 2) / a0,
    a1: (-2 * cos0) / a0,
    a2: (1 - alpha) / a0,
  }
}

function highpass(sr, fc) {
  const w0 = (2 * Math.PI * fc) / sr
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2)
  const cos0 = Math.cos(w0)
  const a0 = 1 + alpha
  return {
    b0: ((1 + cos0) / 2) / a0,
    b1: (-(1 + cos0)) / a0,
    b2: ((1 + cos0) / 2) / a0,
    a1: (-2 * cos0) / a0,
    a2: (1 - alpha) / a0,
  }
}

function applyBiquad(input, c) {
  const out = new Float64Array(input.length)
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0
  for (let i = 0; i < input.length; i++) {
    const x0 = input[i]
    const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2
    out[i] = y0
    x2 = x1; x1 = x0
    y2 = y1; y1 = y0
  }
  return out
}

function filtfilt(input, coeffs) {
  const forward = applyBiquad(input, coeffs)
  const reversed = new Float64Array(forward.length)
  for (let i = 0; i < forward.length; i++) reversed[i] = forward[forward.length - 1 - i]
  const backward = applyBiquad(reversed, coeffs)
  const out = new Float64Array(input.length)
  for (let i = 0; i < out.length; i++) out[i] = backward[backward.length - 1 - i]
  return out
}

function rmsEnvelope(samples, frameSize, hopSize) {
  const count = Math.max(0, Math.floor((samples.length - frameSize) / hopSize) + 1)
  const out = new Float64Array(count)
  for (let i = 0; i < count; i++) {
    const start = i * hopSize
    let sum = 0
    for (let j = 0; j < frameSize; j++) {
      const v = samples[start + j]
      sum += v * v
    }
    out[i] = Math.sqrt(sum / frameSize)
  }
  return out
}

// ---------- 两个判据 ----------

/** 峰值检测，只用来算「峰数」做对照 */
function countPeaks(env, envHz) {
  const sorted = Array.from(env).sort((a, b) => a - b)
  const p95 = sorted[Math.floor(sorted.length * 0.95)]
  const threshold = p95 * 0.3
  const minGap = Math.max(1, Math.round(0.008 * envHz))
  let count = 0
  let last = -1e9
  for (let i = 1; i < env.length - 1; i++) {
    if (env[i] < threshold) continue
    if (env[i] < env[i - 1] || env[i] < env[i + 1]) continue
    if (i - last < minGap) {
      if (env[i] > env[last]) last = i
      continue
    }
    last = i
    count++
  }
  return count
}

/**
 * 对给定 BPM 求 fill_rate、comb_sharpness、offset。
 * 全部在包络上算，不用峰列表——跟 dsh-timing 的做法一致。
 */
function evaluate(env, envHz, bpm, offsetFrame, segStats, threshAbs = 0) {
  const period = 60 / bpm
  const i0 = Math.max(0, offsetFrame)
  const seg = env.subarray(i0)
  if (seg.length < 8) return null

  // 相位直方图：按时间把能量累加进相位桶
  const nBins = Math.max(32, Math.min(512, Math.round(period * envHz * 2)))
  const hist = new Float64Array(nBins)
  const t0Sec = i0 / envHz
  let used = 0
  for (let i = 0; i < seg.length; i++) {
    const v = seg[i]
    if (v <= 0) continue
    if (v < threshAbs) continue
    used++
    const t = t0Sec + (i + 0.5) / envHz
    let frac = (t % period) / period
    if (frac < 0) frac += 1
    let b = Math.floor(frac * nBins)
    if (b >= nBins) b = nBins - 1
    hist[b] += v
  }

  // 高斯核环形平滑，核宽 = min(1.2ms, 周期的 6%)
  const sigmaSec = Math.min(0.0012, period * 0.06)
  const sigmaBins = Math.max(0.6, (sigmaSec / period) * nBins)
  const rad = Math.min(Math.floor(nBins / 4), Math.max(2, Math.ceil(3 * sigmaBins)))
  const kern = []
  let ksum = 0
  for (let k = -rad; k <= rad; k++) {
    const v = Math.exp(-0.5 * (k / sigmaBins) ** 2)
    kern.push(v)
    ksum += v
  }
  const smooth = new Float64Array(nBins)
  for (let b = 0; b < nBins; b++) {
    let s = 0
    for (let j = 0; j < kern.length; j++) {
      const idx = ((b + j - rad) % nBins + nBins) % nBins
      s += hist[idx] * kern[j]
    }
    smooth[b] = s / ksum
  }

  // 峰 + 抛物线插值
  let pk = 0
  for (let b = 1; b < nBins; b++) if (smooth[b] > smooth[pk]) pk = b
  const yl = smooth[(pk - 1 + nBins) % nBins]
  const yc = smooth[pk]
  const yr = smooth[(pk + 1) % nBins]
  const denom = yl - 2 * yc + yr
  let delta = Math.abs(denom) > 1e-12 ? (0.5 * (yl - yr)) / denom : 0
  delta = Math.max(-0.5, Math.min(0.5, delta))

  let meanH = 0
  for (let b = 0; b < nBins; b++) meanH += smooth[b]
  meanH /= nBins
  const combSharpness = meanH > 0 ? yc / meanH : 0

  const phaseFrac = (((pk + 0.5 + delta) % nBins) + nBins) % nBins / nBins
  const phaseSec = phaseFrac * period
  const k0 = Math.ceil((t0Sec - phaseSec) / period)
  const alignedStart = Math.max(0, k0 * period + phaseSec)

  // fill_rate：逐槽问「有没有峰」，容差 ±1/4 拍
  const totalSec = env.length / envHz
  const slotThresh = segStats.median + 0.35 * segStats.std
  const nSlots = Math.max(1, Math.floor((totalSec - alignedStart) / period) + 1)
  const halfTol = Math.max(1, Math.round(0.25 * period * envHz))
  let hits = 0
  for (let k = 0; k < nSlots; k++) {
    const tBeat = alignedStart + k * period
    if (tBeat > totalSec) break
    const c = Math.round(tBeat * envHz) - i0
    const a = Math.max(0, c - halfTol)
    const b = Math.min(seg.length, c + halfTol + 1)
    if (b <= a) continue
    let mx = 0
    for (let j = a; j < b; j++) if (seg[j] > mx) mx = seg[j]
    if (mx >= slotThresh) hits++
  }
  const fillRate = nSlots > 0 ? hits / nSlots : 0

  return {
    fillRate,
    combSharpness,
    offsetMs: alignedStart * 1000,
    nSlots,
    hits,
    nBins,
    used,
  }
}

// ---------- 主流程：阈值扫描 ----------
//
// 上一轮把包络的全部正值都累加进相位直方图，得到 comb_sharpness ≈ 1.0
// （完全平坦）。但 dsh-timing 那首 2024 报的 mean_nps 只有 12.12，而我这里的
// 峰检测捞了 66.3 个/秒——差了五倍。差的是弱音和噪声：它们把相位填平了。
//
// 所以这一轮只把超过阈值的包络点计入相位直方图，看真值层会不会浮上来。
// 如果提高阈值后真值层的 comb_sharpness 明显上升并超过其它层，说明拍是存在的，
// 上一轮「没有拍」的结论是我自己的阈值太松造成的。

const cases = [
  { file: '高速曲/2021.mp3', truth: 2021 },
  { file: '高速曲/2022.mp3', truth: 2022 },
  { file: '高速曲/2023.mp3', truth: 2023 },
  { file: '高速曲/ZCR223 - Hello (BPM) 2024.mp3', truth: 2024 },
]
const thresholds = [0, 0.3, 0.5, 0.7, 0.85, 0.95]

console.log('')
for (const item of cases) {
  const full = path.resolve(item.file)
  if (!fs.existsSync(full)) {
    console.log('缺文件：' + item.file)
    continue
  }
  const bytes = new Uint8Array(fs.readFileSync(full))
  const audio = await decodeAudio(bytes, path.basename(full))
  const mono = toMono(audio)
  const sr = audio.sampleRate
  const filtered = filtfilt(filtfilt(mono, highpass(sr, 40)), lowpass(sr, 9000))
  const FRAME = Math.max(32, Math.round(0.0029 * sr))
  const HOP = Math.max(8, Math.round(0.000726 * sr))
  const env = rmsEnvelope(filtered, FRAME, HOP)
  const envHz = sr / HOP

  const values = Array.from(env)
  const sorted = values.slice().sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  const p95 = sorted[Math.floor(sorted.length * 0.95)]
  let variance = 0
  for (const v of values) variance += (v - median) ** 2
  const std = Math.sqrt(variance / values.length)
  const segStats = { median, std }

  console.log(item.file + '   真值 ' + item.truth + ' BPM')
  console.log('  阈值        ×1 真值层            ×1/2                 ×2                  谁最高')
  console.log('             comb   覆盖%          comb   覆盖%          comb   覆盖%')

  for (const q of thresholds) {
    const threshAbs = q === 0 ? 0 : p95 * q
    const e1 = evaluate(env, envHz, item.truth, 0, segStats, threshAbs)
    const e05 = evaluate(env, envHz, item.truth / 2, 0, segStats, threshAbs)
    const e2 = evaluate(env, envHz, item.truth * 2, 0, segStats, threshAbs)
    const total = env.length
    const pct = (e) => (e === null ? '  -  ' : ((e.used / total) * 100).toFixed(1))
    const cell = (e) => (e === null ? '   -      -   ' : e.combSharpness.toFixed(2).padStart(6) + '   ' + pct(e).padStart(5))
    const scores = [
      { name: '×1', v: e1 === null ? -1 : e1.combSharpness },
      { name: '×1/2', v: e05 === null ? -1 : e05.combSharpness },
      { name: '×2', v: e2 === null ? -1 : e2.combSharpness },
    ]
    let best = scores[0]
    for (const s of scores) if (s.v > best.v) best = s
    console.log('  ' + String(q).padEnd(6) + cell(e1) + '   ' + cell(e05) + '   ' + cell(e2) + '   ' + best.name)
  }
  console.log('')
}

