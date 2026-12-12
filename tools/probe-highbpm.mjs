/**
 * 高速曲阶段 1 验证：调制谱定候选，圆统计选层，直方图定 offset。
 *
 * 链条：
 *   1. 解码，保留 44.1k
 *   2. 带通 40–9000 Hz（biquad，正反向各滤一次，零相位）
 *   3. 短帧 RMS 包络，hop 0.73 ms
 *   4. 调制谱：1.5 s 窗 rFFT，找包络的调制频率 → BPM 候选
 *   5. 圆统计精修：扫 p 最大化 |mean(exp(i·2π·t/p))|
 *   6. offset 用相位直方图众数
 *
 * ## 各判据的分工是试出来的，别改回去
 *
 * 选层只用平均相位向量长度 vectorR。试过的其它判据全部偏袒大周期，
 * 因为它们都在问「峰在不在拍上」，而周期越大这个问题越容易满足：
 *
 *   - 相位直方图众数占比：2023 被判成一半（1011.49）
 *   - 覆盖率（有峰的拍 / 总拍数）：四首全判成 1/4 速（488/509/504/326）
 *   - 拍数≈峰数：前提是每拍恰好一个峰，峰检测做不到
 *     （2021 那首真实 4817 拍，检出 3731–4111，差 15–22%）
 *   - 自相关主峰：lag 82（一半）比正确的 lag 41 分数更高
 *
 * offset 不能沿用平均相位：它会被分散的峰拉向中心，四首给出 14–27 ms
 * 的抖动，而一拍只有 29.6 ms。直方图众数不受影响。
 *
 *   node tools/probe-highbpm.mjs "path\to\file.mp3" 2021
 */
import fs from 'node:fs'
import path from 'node:path'
import { decodeAudio } from '../lib/decode.js'
import { toMono, makeFFT } from '../lib/dsp.js'

// ---------- biquad ----------

function lowpassCoeffs(sr, fc, q = Math.SQRT1_2) {
  const w0 = (2 * Math.PI * fc) / sr
  const alpha = Math.sin(w0) / (2 * q)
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

function highpassCoeffs(sr, fc, q = Math.SQRT1_2) {
  const w0 = (2 * Math.PI * fc) / sr
  const alpha = Math.sin(w0) / (2 * q)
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

// ---------- 包络 ----------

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

// ---------- 峰检测 ----------

function pickPeaks(env, envHz, { floorRatio = 0.3, minGapSec = 0.008 } = {}) {
  const sorted = Array.from(env).sort((a, b) => a - b)
  const p95 = sorted[Math.floor(sorted.length * 0.95)]
  const threshold = p95 * floorRatio
  const minGap = Math.max(1, Math.round(minGapSec * envHz))
  const peaks = []
  for (let i = 1; i < env.length - 1; i++) {
    if (env[i] < threshold) continue
    if (env[i] < env[i - 1] || env[i] < env[i + 1]) continue
    if (peaks.length > 0 && i - peaks[peaks.length - 1] < minGap) {
      if (env[i] > env[peaks[peaks.length - 1]]) peaks[peaks.length - 1] = i
      continue
    }
    peaks.push(i)
  }
  return {
    times: peaks.map((i) => i / envHz),
    weights: peaks.map((i) => env[i]),
  }
}

// ---------- 相位 ----------

function alignment(peakTimes, period, weights, { bins = 360 } = {}) {
  let re = 0, im = 0, wsum = 0
  const hist = new Float64Array(bins)
  for (let i = 0; i < peakTimes.length; i++) {
    const w = weights === undefined ? 1 : weights[i]
    let frac = (peakTimes[i] / period) % 1
    if (frac < 0) frac += 1
    const angle = 2 * Math.PI * frac
    re += w * Math.cos(angle)
    im += w * Math.sin(angle)
    wsum += w
    let b = Math.floor(frac * bins)
    if (b >= bins) b = bins - 1
    hist[b] += w
  }
  const denom0 = wsum || 1
  const vectorR = Math.hypot(re / denom0, im / denom0)

  let bestBin = 0
  let bestVal = -1
  for (let b = 0; b < bins; b++) {
    const v = hist[(b - 1 + bins) % bins] * 0.5 + hist[b] + hist[(b + 1) % bins] * 0.5
    if (v > bestVal) { bestVal = v; bestBin = b }
  }
  const prev = hist[(bestBin - 1 + bins) % bins]
  const cur = hist[bestBin]
  const next = hist[(bestBin + 1) % bins]
  const denom = prev - 2 * cur + next
  const delta = Math.abs(denom) > 1e-12 ? (0.5 * (prev - next)) / denom : 0
  const offsetSec = ((bestBin + delta) / bins) * period

  let near = 0
  for (let d = -2; d <= 2; d++) near += hist[(bestBin + d + bins) % bins]

  return { r: vectorR, offsetSec, histR: wsum > 0 ? near / wsum : 0 }
}

function refinePeriod(peakTimes, period0, weights, { spanRatio = 0.03, steps = 241 } = {}) {
  let best = { r: -1, period: period0, offsetSec: 0, histR: 0 }
  const lo = Math.log(period0 * (1 - spanRatio))
  const hi = Math.log(period0 * (1 + spanRatio))
  for (let i = 0; i <= steps; i++) {
    const period = Math.exp(lo + ((hi - lo) * i) / steps)
    const a = alignment(peakTimes, period, weights)
    if (a.r > best.r) best = { r: a.r, period, offsetSec: a.offsetSec, histR: a.histR }
  }
  return best
}

// ---------- 调制谱 ----------

function modulationCandidates(env, envHz, { winSec = 1.5, stepSec = 1.5, loHz = 10, hiHz = 60, top = 6 } = {}) {
  const win = Math.round(winSec * envHz)
  const step = Math.round(stepSec * envHz)
  if (env.length < win) return []
  const nfft = 4096
  const fft = makeFFT(nfft)
  const bins = nfft / 2 + 1
  const mag = new Float64Array(bins)
  const buf = new Float64Array(nfft)
  const winBuf = new Float64Array(win)
  for (let i = 0; i < win; i++) winBuf[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / win)

  const votes = new Map()
  const loBin = Math.max(1, Math.floor((loHz * nfft) / envHz))
  const hiBin = Math.min(bins - 2, Math.ceil((hiHz * nfft) / envHz))

  for (let start = 0; start + win <= env.length; start += step) {
    let mean = 0
    for (let i = 0; i < win; i++) mean += env[start + i]
    mean /= win
    buf.fill(0)
    for (let i = 0; i < win; i++) buf[i] = (env[start + i] - mean) * winBuf[i]
    fft(buf, mag)
    for (let b = loBin; b <= hiBin; b++) {
      if (mag[b] < mag[b - 1] || mag[b] < mag[b + 1]) continue
      const denom = mag[b - 1] - 2 * mag[b] + mag[b + 1]
      const delta = Math.abs(denom) > 1e-12 ? (0.5 * (mag[b - 1] - mag[b + 1])) / denom : 0
      const hz = ((b + delta) * envHz) / nfft
      const bpm = Math.round(hz * 60)
      votes.set(bpm, (votes.get(bpm) || 0) + mag[b])
    }
  }

  return [...votes.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([bpm, weight]) => ({ bpm, weight }))
}

// ---------- 主流程 ----------

const file = process.argv[2]
const truth = Number(process.argv[3] || 0)
if (!file) {
  console.error('用法: node tools/probe-highbpm.mjs <音频文件> [真值 BPM]')
  process.exit(1)
}

const clock = Date.now()
const bytes = new Uint8Array(fs.readFileSync(file))
const audio = await decodeAudio(bytes, path.basename(file))
const mono = toMono(audio)
const sr = audio.sampleRate
const decodeMs = Date.now() - clock

const filterClock = Date.now()
const filtered = filtfilt(filtfilt(mono, highpassCoeffs(sr, 40)), lowpassCoeffs(sr, 9000))
const filterMs = Date.now() - filterClock

const FRAME = Math.round(0.0029 * sr)
const HOP = Math.round(0.000726 * sr)
const envClock = Date.now()
const env = rmsEnvelope(filtered, FRAME, HOP)
const envHz = sr / HOP
const detected = pickPeaks(env, envHz)
const peakTimes = detected.times
const peakWeights = detected.weights
const envMs = Date.now() - envClock
const durationSec = mono.length / sr

console.log('')
console.log(path.basename(file) + (truth > 0 ? '   真值 ' + truth + ' BPM' : ''))
console.log('  解码 ' + decodeMs + ' ms，滤波 ' + filterMs + ' ms，包络+峰 ' + envMs + ' ms')
console.log('  包络 ' + env.length + ' 点（' + envHz.toFixed(0) + ' Hz，hop ' + (HOP / sr * 1000).toFixed(3) + ' ms），峰 ' + peakTimes.length + ' 个')
console.log('  时长 ' + durationSec.toFixed(1) + ' 秒，峰密度 ' + (peakTimes.length / durationSec).toFixed(1) + ' 个/秒')

const candidates = modulationCandidates(env, envHz)
console.log('')
console.log('  调制谱候选：')
for (const c of candidates) {
  console.log('    ' + String(c.bpm).padStart(6) + ' BPM   权重 ' + c.weight.toFixed(2))
}

const rows = []
const seen = new Set()
for (const cand of candidates) {
  for (const mult of [0.5, 2 / 3, 1, 1.5, 2]) {
    const bpm0 = cand.bpm * mult
    if (bpm0 < 200 || bpm0 > 6000) continue
    const key = Math.round(bpm0 / 5)
    if (seen.has(key)) continue
    seen.add(key)
    const best = refinePeriod(peakTimes, 60 / bpm0, undefined)
    if (!(best.period > 0)) continue
    rows.push({ bpm: 60 / best.period, r: best.r, histR: best.histR, offsetMs: best.offsetSec * 1000 })
  }
}
rows.sort((a, b) => b.r - a.r)

console.log('')
console.log('  精修（按相位向量长度排序）：')
for (const row of rows.slice(0, 8)) {
  const err = truth > 0 ? ((row.bpm - truth) / truth) * 100 : null
  console.log('    ' + row.bpm.toFixed(2).padStart(8) + ' BPM'
    + '   vectorR ' + row.r.toFixed(3)
    + '   直方图 ' + row.histR.toFixed(3)
    + '   offset ' + row.offsetMs.toFixed(1).padStart(6) + ' ms'
    + (err === null ? '' : '   误差 ' + (err >= 0 ? '+' : '') + err.toFixed(3) + '%'))
}
console.log('')
