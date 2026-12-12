/**
 * 2024 那首的变速段验证：滑窗调制谱，看能不能画出 130 → 2024 的曲线。
 *
 * 已知真值（用户提供）：1:20 = 130 BPM，2:20 = 2024 BPM，中间持续加快，
 * 且不是均匀加 BPM —— 也就是 log(BPM) 对时间不是直线。
 *
 *   node tools/probe-ramp2024.mjs "高速曲\ZCR223 - Hello (BPM) 2024.mp3"
 */
import fs from 'node:fs'
import path from 'node:path'
import { decodeAudio } from '../lib/decode.js'
import { toMono, makeFFT } from '../lib/dsp.js'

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

/** 对一段包络做调制谱，返回前 n 个峰 */
function spectrum(seg, envHz, { loHz = 1.5, hiHz = 60, top = 4 } = {}) {
  const win = seg.length
  if (win < 256) return []
  let nfft = 1024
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

const file = process.argv[2] || 'D:\\文档\\1工作站\\dsh-plugins\\dsh-bpm\\高速曲\\ZCR223 - Hello (BPM) 2024.mp3'
const WIN_SEC = Number(process.argv[3] || 4)
const STEP_SEC = Number(process.argv[4] || 1)

const clock = Date.now()
const bytes = new Uint8Array(fs.readFileSync(file))
const audio = await decodeAudio(bytes, path.basename(file))
const mono = toMono(audio)
const sr = audio.sampleRate
const filtered = filtfilt(filtfilt(mono, highpassCoeffs(sr, 40)), lowpassCoeffs(sr, 9000))
const FRAME = Math.round(0.0029 * sr)
const HOP = Math.round(0.000726 * sr)
const env = rmsEnvelope(filtered, FRAME, HOP)
const envHz = sr / HOP
const durationSec = mono.length / sr
console.log('')
console.log(path.basename(file))
console.log('  时长 ' + durationSec.toFixed(1) + ' 秒，窗 ' + WIN_SEC + ' 秒，步进 ' + STEP_SEC + ' 秒（准备耗时 ' + (Date.now() - clock) + ' ms）')
console.log('  已知：1:20 (80 s) = 130 BPM，2:20 (140 s) = 2024 BPM，中间持续加快')
console.log('')
console.log('   时间     主峰 BPM   权重      次峰       三峰       四峰')
console.log('   -------  ---------  --------  ---------  ---------  ---------')

const winSamples = Math.round(WIN_SEC * envHz)
const stepSamples = Math.round(STEP_SEC * envHz)
for (let start = 0; start + winSamples <= env.length; start += stepSamples) {
  const seg = env.subarray(start, start + winSamples)
  const peaks = spectrum(seg, envHz)
  const tSec = (start + winSamples / 2) / envHz
  if (peaks.length === 0) continue
  const fmt = (p) => (p === undefined ? '        -' : p.bpm.toFixed(0).padStart(8))
  // 只打印整秒，避免刷屏
  const mark = Math.abs(tSec - Math.round(tSec)) < STEP_SEC / 2 + 0.01
  if (!mark) continue
  const half = ['', '1:', '2:'][Math.floor(tSec / 60)] + String(Math.round(tSec % 60)).padStart(2, '0')
  console.log('   ' + half.padStart(7) + '  ' + fmt(peaks[0]) + '   ' + peaks[0].weight.toFixed(1).padStart(6)
    + '   ' + fmt(peaks[1]) + '   ' + fmt(peaks[2]) + '   ' + fmt(peaks[3]))
}
console.log('')
