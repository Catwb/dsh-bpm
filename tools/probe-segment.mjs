/**
 * 在指定时间区间上测各候选层的判据，用于验证「鼓清晰时判据能不能选出正确层」。
 *
 *   node tools/probe-segment.mjs <音频> <起秒> <止秒> 1380,690,2760
 */
import fs from 'node:fs'
import path from 'node:path'
import { decodeAudio } from '../lib/decode.js'
import { toMono } from '../lib/dsp.js'

function lowpass(sr, fc) {
  const w0 = (2 * Math.PI * fc) / sr
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2)
  const cos0 = Math.cos(w0)
  const a0 = 1 + alpha
  return {
    b0: ((1 - cos0) / 2) / a0, b1: (1 - cos0) / a0, b2: ((1 - cos0) / 2) / a0,
    a1: (-2 * cos0) / a0, a2: (1 - alpha) / a0,
  }
}

function highpass(sr, fc) {
  const w0 = (2 * Math.PI * fc) / sr
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2)
  const cos0 = Math.cos(w0)
  const a0 = 1 + alpha
  return {
    b0: ((1 + cos0) / 2) / a0, b1: (-(1 + cos0)) / a0, b2: ((1 + cos0) / 2) / a0,
    a1: (-2 * cos0) / a0, a2: (1 - alpha) / a0,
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

function phaseProfile(env, envHz, t0Sec, bpm, threshAbs, bins = 180) {
  const period = 60 / bpm
  const hist = new Float64Array(bins)
  let used = 0
  for (let i = 0; i < env.length; i++) {
    const v = env[i]
    if (v <= 0 || v < threshAbs) continue
    used++
    const t = t0Sec + (i + 0.5) / envHz
    let frac = (t % period) / period
    if (frac < 0) frac += 1
    let b = Math.floor(frac * bins)
    if (b >= bins) b = bins - 1
    hist[b] += v
  }
  const sigma = 1.5
  const rad = 5
  const kern = []
  let ksum = 0
  for (let k = -rad; k <= rad; k++) {
    const v = Math.exp(-0.5 * (k / sigma) ** 2)
    kern.push(v)
    ksum += v
  }
  const smooth = new Float64Array(bins)
  for (let b = 0; b < bins; b++) {
    let s = 0
    for (let j = 0; j < kern.length; j++) {
      const idx = ((b + j - rad) % bins + bins) % bins
      s += hist[idx] * kern[j]
    }
    smooth[b] = s / ksum
  }
  let max = 0, sum = 0
  for (let b = 0; b < bins; b++) {
    if (smooth[b] > max) max = smooth[b]
    sum += smooth[b]
  }
  const mean = sum / bins
  return { smooth, used, comb: mean > 0 ? max / mean : 0, bins, max, mean }
}

const file = process.argv[2]
const t0 = Number(process.argv[3] || 0)
const t1 = Number(process.argv[4] || 20)
const bpms = (process.argv[5] || '').split(',').map(Number).filter((v) => v > 0)
if (!file || bpms.length === 0) {
  console.error('用法: node tools/probe-segment.mjs <音频> <起秒> <止秒> <bpm列表逗号分隔>')
  process.exit(1)
}

const bytes = new Uint8Array(fs.readFileSync(file))
const audio = await decodeAudio(bytes, path.basename(file))
const mono = toMono(audio)
const sr = audio.sampleRate
const slice = mono.subarray(Math.round(t0 * sr), Math.round(t1 * sr))
const filtered = filtfilt(filtfilt(slice, highpass(sr, 40)), lowpass(sr, 9000))
const FRAME = Math.max(32, Math.round(0.0029 * sr))
const HOP = Math.max(8, Math.round(0.000726 * sr))
const env = rmsEnvelope(filtered, FRAME, HOP)
const envHz = sr / HOP

const sorted = Array.from(env).sort((a, b) => a - b)
const p95 = sorted[Math.floor(sorted.length * 0.95)]
const median = sorted[Math.floor(sorted.length / 2)]
let variance = 0
for (let i = 0; i < sorted.length; i++) variance += (sorted[i] - median) ** 2
const std = Math.sqrt(variance / sorted.length)

console.log('')
console.log(path.basename(file))
console.log('  区间 ' + t0 + '–' + t1 + ' 秒（' + (t1 - t0) + ' 秒），包络 ' + env.length + ' 点 @ ' + envHz.toFixed(0) + ' Hz')
console.log('')
console.log('  BPM       高阈comb  中阈comb  低阈comb   峰数(高)  命中槽/总槽   fill')
for (const bpm of bpms) {
  const hi = phaseProfile(env, envHz, t0, bpm, p95 * 0.9)
  const mid = phaseProfile(env, envHz, t0, bpm, p95 * 0.6)
  const lo = phaseProfile(env, envHz, t0, bpm, 0)

  // fill_rate：逐槽检查 ±1/4 拍内有无超阈值的包络
  const period = 60 / bpm
  const slotThresh = median + 0.35 * std
  const nSlots = Math.max(1, Math.floor((t1 - t0) / period))
  const halfTol = Math.max(1, Math.round(0.25 * period * envHz))
  let hits = 0
  for (let k = 0; k < nSlots; k++) {
    const c = Math.round((k * period) * envHz)
    const a = Math.max(0, c - halfTol)
    const b = Math.min(env.length, c + halfTol + 1)
    if (b <= a) continue
    let mx = 0
    for (let j = a; j < b; j++) if (env[j] > mx) mx = env[j]
    if (mx >= slotThresh) hits++
  }
  const fill = nSlots > 0 ? hits / nSlots : 0

  // 峰数：中阈值剖面上的显著局部极大
  const bins = mid.bins
  const thresh = mid.mean + (mid.max - mid.mean) * 0.35
  let peaks = 0
  for (let b = 0; b < bins; b++) {
    const v = mid.smooth[b]
    if (v < thresh) continue
    if (v >= mid.smooth[(b - 1 + bins) % bins] && v >= mid.smooth[(b + 1) % bins]) peaks++
  }

  console.log(
    '  ' + String(bpm.toFixed(1)).padStart(8) + '  '
    + hi.comb.toFixed(2).padStart(9) + '  '
    + mid.comb.toFixed(2).padStart(9) + '  '
    + lo.comb.toFixed(2).padStart(9) + '  '
    + String(peaks).padStart(8) + '  '
    + (hits + '/' + nSlots).padStart(11) + '  '
    + fill.toFixed(2).padStart(5),
  )
}
console.log('')
