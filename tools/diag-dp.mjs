/**
 * 局部周期 + 动态规划节拍追踪（Ellis 2007 的纯 JS 版本）。
 *
 * 目标：从密集击打里捞出「拍」，而不是数峰值。
 *
 *   dp[i] = onset[i] + max_j ( dp[j] - tightness * log(lag / T(i))² )
 *
 * j 是上一个拍的位置，lag = i - j，T(i) 是该帧附近的局部拍周期。
 * 第一项奖励「把拍放在强击打上」，惩罚项让间隔贴着局部周期走，
 * 于是 hi-hat 与滚奏（间隔远小于 T）会被自动排除。
 *
 * 局部周期不重新算 Tempogram，直接复用已有的滑窗速度曲线（插值到帧），
 * 这样与主流程共用同一个「这首歌大概多快」的判断。
 */
import fs from 'node:fs'
import { decodeAudio } from '../lib/decode.js'
import { toMono, analyzeFull, detrend, tempoCurve, harmonizeCurve, alignCurveToRamp } from '../lib/dsp.js'

const file = process.argv[2] || 'D:\\下载\\Compressed\\BPBE1.ogg'
const TIGHT = Number(process.argv[3] || 100)

const audio = await decodeAudio(new Uint8Array(fs.readFileSync(file)), file)
const mono = toMono(audio)
const a = analyzeFull(mono, audio.sampleRate, 256)
const hopHz = a.hopHz
const dur = mono.length / audio.sampleRate

// ---- 观测信号：中频 ----
const env = detrend(a.midEnv, hopHz)

// ---- 局部周期 T(i) ----
const coarse = tempoCurve(env, hopHz, { winSec: 6, stepSec: 1, minBpm: 60, maxBpm: 320 })
const h = harmonizeCurve(coarse)
const al = alignCurveToRamp(h)
const curve = al !== null && al.applied ? al.curve : h
const pts = curve.filter((p) => p.bpm > 0)

// 线性插值到每一帧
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
  const bpm = p0.bpm + (p1.bpm - p0.bpm) * w
  T[i] = 60 / bpm
}

// ---- 归一化 onset（让 tightness 有稳定的量纲）----
let mx = 0
for (let i = 0; i < env.length; i++) if (env[i] > mx) mx = env[i]
const obs = new Float64Array(env.length)
for (let i = 0; i < env.length; i++) obs[i] = mx > 0 ? env[i] / mx : 0

// ---- DP ----
const n = env.length
const cum = new Float64Array(n).fill(-Infinity)
const back = new Int32Array(n).fill(-1)
const minLag = Math.max(2, Math.round((60 / 320) * hopHz))
const maxLag = Math.min(n - 1, Math.round((60 / 40) * hopHz))

for (let i = 0; i < n; i++) {
  let best = -Infinity
  let bestJ = -1
  const tFrames = T[i] * hopHz
  // 只在该帧局部周期的合理倍率范围内搜索，省掉大量无用循环
  const lo = Math.max(minLag, Math.round(tFrames * 0.6))
  const hi = Math.min(maxLag, Math.round(tFrames * 1.7), i)
  for (let lag = lo; lag <= hi; lag++) {
    const j = i - lag
    if (j < 0) break
    if (cum[j] === -Infinity) continue
    const penalty = TIGHT * Math.pow(Math.log(lag / tFrames), 2)
    const score = cum[j] - penalty
    if (score > best) { best = score; bestJ = j }
  }
  if (bestJ >= 0) {
    cum[i] = best + obs[i]
    back[i] = bestJ
  } else {
    // 允许在开头任意起拍
    cum[i] = obs[i]
  }
}

// ---- 回溯 ----
let end = 0
for (let i = 1; i < n; i++) if (cum[i] > cum[end]) end = i
const beats = []
let p = end
while (p >= 0) {
  beats.push(p)
  p = back[p]
}
beats.reverse()

console.log('文件 ' + file.split('\\').pop() + '   时长 ' + dur.toFixed(1) + 's   tightness=' + TIGHT)
console.log('提取拍点 ' + beats.length + ' 个  (' + (beats.length / dur).toFixed(2) + ' 拍/秒)')

// ---- 逐拍瞬时 BPM ----
const rows = []
for (let i = 1; i < beats.length; i++) {
  const dt = (beats[i] - beats[i - 1]) / hopHz
  if (dt <= 0) continue
  rows.push({ t: beats[i] / hopHz, bpm: 60 / dt })
}
console.log('\n逐拍瞬时 BPM（每 10 个抽一个）:')
for (let i = 0; i < rows.length; i += 10) {
  const r = rows[i]
  console.log('  ' + r.t.toFixed(1).padStart(6) + 's  ' + r.bpm.toFixed(1).padStart(6))
}

// 起止与趋势
if (rows.length > 10) {
  const first = rows.slice(0, 10).reduce((s, r) => s + r.bpm, 0) / 10
  const last = rows.slice(-10).reduce((s, r) => s + r.bpm, 0) / 10
  if (process.argv.includes('--brief')) {
    console.log(JSON.stringify({ beats: beats.length, head: +first.toFixed(1), tail: +last.toFixed(1) }))
  } else {
    console.log('\n首 10 拍均值 ' + first.toFixed(1) + ' BPM   末 10 拍均值 ' + last.toFixed(1) + ' BPM')
    console.log('（真值 101 → 300）')
  }
}
