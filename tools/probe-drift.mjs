/**
 * 在指定区间内用短窗滑过，看「真实速度」是否在段内漂移。
 *
 * 背景：TBPM 是谱面固定值，CBPM 是真实速度且会变化。如果一段内部的 CBPM
 * 真的在漂移，那么任何「假设段内恒定、找单一周期」的判据都会失败——
 * 相位会线性漂移，锐度上不去。这个脚本就是来量漂移幅度的。
 *
 *   node tools/probe-drift.mjs <音频> <起秒> <止秒> [窗秒] [步秒]
 */
import fs from 'node:fs'
import path from 'node:path'
import { decodeAudio } from '../lib/decode.js'
import { toMono, makeFFT } from '../lib/dsp.js'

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

/** 对一段包络做调制谱，返回前几个峰（BPM） */
function spectrumPeaks(seg, envHz, { loHz = 5, hiHz = 60, top = 3 } = {}) {
  const win = seg.length
  if (win < 128) return []
  let nfft = 512
  while (nfft < win * 2) nfft *= 2
  const fft = makeFFT(nfft)
  const bins = nfft / 2 + 1
  const mag = new Float64Array(bins)
  const buf = new Float64Array(nfft)
  let mean = 0
  for (let i = 0; i < win; i++) mean += seg[i]
  mean /= win
  for (let i = 0; i < win; i++) {
    buf[i] = (seg[i] - mean) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / win))
  }
  fft(buf, mag)

  const loBin = Math.max(1, Math.floor((loHz * nfft) / envHz))
  const hiBin = Math.min(bins - 2, Math.ceil((hiHz * nfft) / envHz))
  const peaks = []
  for (let b = loBin; b <= hiBin; b++) {
    if (mag[b] < mag[b - 1] || mag[b] < mag[b + 1]) continue
    const denom = mag[b - 1] - 2 * mag[b] + mag[b + 1]
    const delta = Math.abs(denom) > 1e-12 ? (0.5 * (mag[b - 1] - mag[b + 1])) / denom : 0
    const hz = ((b + delta) * envHz) / nfft
    peaks.push({ bpm: hz * 60, weight: mag[b] })
  }
  peaks.sort((a, b) => b.weight - a.weight)
  return peaks.slice(0, top)
}

const file = process.argv[2]
const t0 = Number(process.argv[3] || 144)
const t1 = Number(process.argv[4] || 152)
const winSec = Number(process.argv[5] || 1.5)
const stepSec = Number(process.argv[6] || 0.25)
if (!file) {
  console.error('用法: node tools/probe-drift.mjs <音频> <起秒> <止秒> [窗秒] [步秒]')
  process.exit(1)
}

const bytes = new Uint8Array(fs.readFileSync(file))
const audio = await decodeAudio(bytes, path.basename(file))
const mono = toMono(audio)
const sr = audio.sampleRate
const filtered = filtfilt(filtfilt(mono, highpass(sr, 40)), lowpass(sr, 9000))
const FRAME = Math.max(32, Math.round(0.0029 * sr))
const HOP = Math.max(8, Math.round(0.000726 * sr))
const env = rmsEnvelope(filtered, FRAME, HOP)
const envHz = sr / HOP

const winSamples = Math.round(winSec * envHz)
const stepSamples = Math.round(stepSec * envHz)
const startFrame = Math.round(t0 * envHz)
const endFrame = Math.round(t1 * envHz)

console.log('')
console.log(path.basename(file))
console.log('  区间 ' + t0 + '–' + t1 + ' 秒，窗 ' + winSec + ' 秒，步进 ' + stepSec + ' 秒')
console.log('')
console.log('   中心s    主峰 BPM   权重     次峰     三峰     主峰/首窗')
const first = []
for (let s = startFrame; s + winSamples <= endFrame; s += stepSamples) {
  const seg = env.subarray(s, s + winSamples)
  const peaks = spectrumPeaks(seg, envHz)
  if (peaks.length === 0) continue
  const centre = (s + winSamples / 2) / envHz
  first.push(peaks[0].bpm)
  const base = first[0]
  const drift = base > 0 ? ((peaks[0].bpm / base - 1) * 100).toFixed(1) + '%' : '-'
  console.log(
    '  ' + centre.toFixed(2).padStart(8) + '  '
    + peaks[0].bpm.toFixed(0).padStart(9) + '  '
    + peaks[0].weight.toFixed(1).padStart(6) + '  '
    + (peaks[1] === undefined ? '     -' : peaks[1].bpm.toFixed(0).padStart(7)) + '  '
    + (peaks[2] === undefined ? '     -' : peaks[2].bpm.toFixed(0).padStart(7)) + '  '
    + drift.padStart(8),
  )
}
if (first.length > 1) {
  const mn = Math.min(...first)
  const mx = Math.max(...first)
  console.log('')
  console.log('  主峰范围 ' + mn.toFixed(0) + ' – ' + mx.toFixed(0) + ' BPM，跨度 ' + ((mx / mn - 1) * 100).toFixed(1) + '%')
}
console.log('')
