/**
 * 实验：逐窗候选里是否存在「稳定的拍层」。
 *
 * 这是「固定拍层跟踪」方案成败的关键。整曲候选表里有 1380，不代表逐窗
 * 也有——如果每个窗口的候选集合都不同，那就没有一条可以跟下去的路径。
 *
 *   node tools/probe-layers.mjs <音频> [窗秒] [步秒] [topK]
 */
import fs from 'node:fs'
import path from 'node:path'
import { decodeAudio } from '../lib/decode.js'
import { toMono } from '../lib/dsp.js'
import { modulationPeaks } from '../lib/highbpm.js'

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

/** 这条路径的对数标准差（log2 单位）。0.05 ≈ 5% */
function pathSpread(values) {
  const logs = values.map((v) => Math.log2(v))
  const mean = logs.reduce((a, b) => a + b, 0) / logs.length
  const variance = logs.reduce((a, b) => a + (b - mean) ** 2, 0) / logs.length
  return Math.sqrt(variance)
}

const file = process.argv[2] || 'D:/下载/Seedbean - The Most Durable Electronic Machine Whose Name Is _IDPLMA_.mp3'
const winSec = Number(process.argv[3] || 4)
const stepSec = Number(process.argv[4] || 1)
const TOP_K = Number(process.argv[5] || 20)

const bytes = new Uint8Array(fs.readFileSync(file))
const audio = await decodeAudio(bytes, path.basename(file))
const mono = toMono(audio)
const sr = audio.sampleRate
const filtered = filtfilt(filtfilt(mono, highpass(sr, 40)), lowpass(sr, 9000))
const FRAME = Math.max(32, Math.round(0.0029 * sr))
const HOP = Math.max(8, Math.round(0.000726 * sr))
const env = rmsEnvelope(filtered, FRAME, HOP)
const envHz = sr / HOP
const durationSec = env.length / envHz

const winSamples = Math.round(winSec * envHz)
const stepSamples = Math.round(Math.max(1, stepSec * envHz))

const clock = Date.now()
const windows = []
for (let s = 0; s + winSamples <= env.length; s += stepSamples) {
  const seg = env.subarray(s, s + winSamples)
  const peaks = modulationPeaks(seg, envHz, { loHz: 1, hiHz: 70, top: TOP_K })
  if (peaks.length === 0) continue
  windows.push(peaks)
}
const analysisMs = Date.now() - clock

console.log('')
console.log(path.basename(file))
console.log('  ' + durationSec.toFixed(1) + ' 秒，窗 ' + winSec + ' 秒 / 步进 ' + stepSec + ' 秒 → '
  + windows.length + ' 个窗口，每窗 top-' + TOP_K + '，分析 ' + analysisMs + ' ms')
console.log('')

// 从首窗每个候选出发，各走一条路径。
//
// 用「固定参考」而不是「链式跟踪」：链式会把每窗的微小误差累积，850 个窗口
// 足够漂成任何形状。第一版就是这样，所有路径抖动都是 100%+，跟真实情况无关。
//
// 固定参考不漂移，但也没有选错的余地——所以每窗记匹配距离，超过 7%
// （log2 0.1）算缺测，不强行填。
const MATCH_TOLERANCE = 0.03
const paths = []
for (const start of windows[0]) {
  const ref = start.bpm
  const values = []
  let hits = 0
  for (let i = 0; i < windows.length; i++) {
    let best = null
    let bestDist = Infinity
    for (const c of windows[i]) {
      const d = Math.abs(Math.log2(c.bpm / ref))
      if (d < bestDist) { bestDist = d; best = c }
    }
    if (best !== null && bestDist <= MATCH_TOLERANCE) {
      hits++
      values.push(best.bpm)
    }
  }
  if (values.length < 20) continue
  const meanBpm = Math.pow(2, values.reduce((a, b) => a + Math.log2(b), 0) / values.length)
  paths.push({ start: ref, meanBpm, spread: pathSpread(values), hitRate: hits / windows.length })
}

paths.sort((a, b) => a.spread - b.spread)

console.log('  最平的 10 条路径（抖动 = 命中窗口内读数的对数标准差）：')
console.log('    参考 BPM   均值 BPM   抖动%    命中率')
for (const p of paths.slice(0, 10)) {
  console.log(
    '    ' + p.start.toFixed(0).padStart(8)
    + '   ' + p.meanBpm.toFixed(0).padStart(8)
    + '   ' + ((Math.pow(2, p.spread) - 1) * 100).toFixed(1).padStart(6) + '%'
    + '   ' + (p.hitRate * 100).toFixed(1).padStart(5) + '%',
  )
}

const flat = paths.filter((p) => p.spread < 0.05 && p.hitRate > 0.8)
console.log('')
console.log('  抖动 < 5% 且命中率 > 80%：' + flat.length + ' 条'
  + (flat.length > 0 ? ' —— 存在贯穿全曲的稳定层' : ' —— 没有贯穿全曲的层'))

// 对多段曲，「贯穿全曲」本来就不可能：6 段里任何一层最多占 1/6。
// 真正该问的是「某一层在哪几段时间里连续稳定」。
console.log('')
console.log('  几条关键参考值的命中区间（连续 ≥ 5 秒才算）：')
for (const ref of [1380, 2096, 1548, 992, 862, 1232]) {
  const hitFlags = []
  for (let i = 0; i < windows.length; i++) {
    let bestDist = Infinity
    for (const c of windows[i]) {
      const d = Math.abs(Math.log2(c.bpm / ref))
      if (d < bestDist) bestDist = d
    }
    hitFlags.push(bestDist <= MATCH_TOLERANCE)
  }
  const runs = []
  let start = null
  for (let i = 0; i < hitFlags.length; i++) {
    if (hitFlags[i] && start === null) start = i
    if ((!hitFlags[i] || i === hitFlags.length - 1) && start !== null) {
      const end = hitFlags[i] ? i : i - 1
      const durSec = (end - start + 1) * stepSec
      if (durSec >= 5) runs.push([start * stepSec, end * stepSec])
      start = null
    }
  }
  const total = runs.reduce((a, r) => a + (r[1] - r[0]), 0)
  const mmss = (sec) => Math.floor(sec / 60) + ':' + String(Math.round(sec % 60)).padStart(2, '0')
  console.log('    ' + String(ref).padStart(5) + ' BPM：覆盖 ' + total.toFixed(0) + ' 秒，'
    + (runs.length === 0 ? '无连续区间' : runs.slice(0, 6).map((r) => mmss(r[0]) + '–' + mmss(r[1])).join('  ')
      + (runs.length > 6 ? ' …共 ' + runs.length + ' 段' : '')))
}
console.log('')
