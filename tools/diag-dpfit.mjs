/**
 * DP 拍序列 -> 拍间隔 -> 时间-BPM 散点 -> 线性拟合起止值。
 *
 * 与 tempoCurve 同口径比较：两者都给出「拟合直线在首尾时刻的值」。
 * 差别在于 tempoCurve 每个窗口独立测一次周期，
 * 而这里每个 BPM 样本来自两个真实拍点之间的间隔。
 */
import fs from 'node:fs'
import { decodeAudio } from '../lib/decode.js'
import {
  toMono, analyzeFull, detrend, tempoCurve, harmonizeCurve,
  alignCurveToRamp,
} from '../lib/dsp.js'

const file = process.argv[2] || 'D:\\下载\\Compressed\\BPBE1.ogg'
const TIGHT = Number(process.argv[3] || 100)
const hopHzOverride = null

const audio = await decodeAudio(new Uint8Array(fs.readFileSync(file)), file)
const mono = toMono(audio)
const a = analyzeFull(mono, audio.sampleRate, 256)
const hopHz = a.hopHz
const dur = mono.length / audio.sampleRate

const env = detrend(a.midEnv, hopHz)

// ---- T(t)：局部周期，来自滑窗自相关（未经全局对齐，保持局部性）----
const coarse = tempoCurve(env, hopHz, { winSec: 6, stepSec: 1, minBpm: 60, maxBpm: 320 })
const h = harmonizeCurve(coarse)
const curve = h
const pts = curve.filter((p) => p.bpm > 0)

const T = new Float64Array(env.length)
for (let i = 0; i < env.length; i++) {
  const t = i / hopHz
  if (pts.length === 0) { T[i] = 0.5; continue }
  if (t <= pts[0].t) { T[i] = 60 / pts[0].bpm; continue }
  if (t >= pts[pts.length - 1].t) { T[i] = 60 / pts[pts.length - 1].bpm; continue }
  let lo = 0
  while (lo < pts.length - 1 && pts[lo + 1].t < t) lo++
  const p0 = pts[lo], p1 = pts[Math.min(pts.length - 1, lo + 1)]
  const w = p1.t > p0.t ? (t - p0.t) / (p1.t - p0.t) : 0
  T[i] = 60 / (p0.bpm + (p1.bpm - p0.bpm) * w)
}

// ---- 归一化 + DP ----
let mx = 0
for (let i = 0; i < env.length; i++) if (env[i] > mx) mx = env[i]
const obs = new Float64Array(env.length)
for (let i = 0; i < env.length; i++) obs[i] = mx > 0 ? env[i] / mx : 0

const n = env.length
const cum = new Float64Array(n).fill(-Infinity)
const back = new Int32Array(n).fill(-1)
const minLag = Math.max(2, Math.round((60 / 320) * hopHz))
const maxLag = Math.min(n - 1, Math.round((60 / 40) * hopHz))

for (let i = 0; i < n; i++) {
  let best = -Infinity, bestJ = -1
  const tf = T[i] * hopHz
  const lo = Math.max(minLag, Math.round(tf * 0.6))
  const hi = Math.min(maxLag, Math.round(tf * 1.7), i)
  for (let lag = lo; lag <= hi; lag++) {
    const j = i - lag
    if (j < 0) break
    if (cum[j] === -Infinity) continue
    const score = cum[j] - TIGHT * Math.pow(Math.log(lag / tf), 2)
    if (score > best) { best = score; bestJ = j }
  }
  if (bestJ >= 0) { cum[i] = best + obs[i]; back[i] = bestJ }
  else cum[i] = obs[i]
}

let end = 0
for (let i = 1; i < n; i++) if (cum[i] > cum[end]) end = i
const beats = []
let p = end
while (p >= 0) { beats.push(p); p = back[p] }
beats.reverse()

// ---- 拍间隔 -> (t, bpm) 散点 ----
const samples = []
for (let i = 1; i < beats.length; i++) {
  const dt = (beats[i] - beats[i - 1]) / hopHz
  if (dt <= 0 || dt > 1.2) continue
  samples.push({ t: (beats[i] + beats[i - 1]) / 2 / hopHz, bpm: 60 / dt })
}

// 去掉明显离群（十进制的三倍/三分之一类跳步）
samples.sort((x, y) => x.t - y.t)
const cleaned = []
for (let i = 0; i < samples.length; i++) {
  const near = samples.slice(Math.max(0, i - 4), Math.min(samples.length, i + 5))
  const med = near.map((s) => s.bpm).sort((x, y) => x - y)[Math.floor(near.length / 2)]
  if (Math.abs(Math.log(samples[i].bpm / med)) < 0.25) cleaned.push(samples[i])
}

// ---- 线性拟合 log2(bpm) vs t ----
function fit(list) {
  const xs = list.map((s) => s.t)
  const ys = list.map((s) => Math.log2(s.bpm))
  const nn = xs.length
  if (nn < 4) return null
  let sx = 0, sy = 0
  for (let i = 0; i < nn; i++) { sx += xs[i]; sy += ys[i] }
  const mx2 = sx / nn, my = sy / nn
  let sxy = 0, sxx = 0
  for (let i = 0; i < nn; i++) {
    const dx = xs[i] - mx2
    sxy += dx * (ys[i] - my)
    sxx += dx * dx
  }
  const slope = sxx > 0 ? sxy / sxx : 0
  const icpt = my - slope * mx2
  let res = 0, tot = 0
  for (let i = 0; i < nn; i++) {
    res += (ys[i] - (icpt + slope * xs[i])) ** 2
    tot += (ys[i] - my) ** 2
  }
  return {
    start: Math.pow(2, icpt + slope * xs[0]),
    end: Math.pow(2, icpt + slope * xs[nn - 1]),
    t0: xs[0], t1: xs[nn - 1],
    r2: tot > 0 ? 1 - res / tot : 0,
  }
}

const raw = fit(samples)
const cl = fit(cleaned)

console.log(JSON.stringify({
  tightness: TIGHT,
  beats: beats.length,
  samples: samples.length,
  kept: cleaned.length,
  raw: raw ? { start: +raw.start.toFixed(1), end: +raw.end.toFixed(1), r2: +raw.r2.toFixed(3) } : null,
  cleaned: cl ? { start: +cl.start.toFixed(1), end: +cl.end.toFixed(1), r2: +cl.r2.toFixed(3), span: [+cl.t0.toFixed(1), +cl.t1.toFixed(1)] } : null,
  truth: { start: 101, end: 300 },
}))
