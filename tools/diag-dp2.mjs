/**
 * DP 节拍追踪 v2：放宽搜索范围 + 跳步惩罚 + onset 平滑。
 *
 * v1 的两个缺陷：
 *   1. 搜索窗口写死 0.6T~1.7T，实际间隔落在外面时 DP 直接跳过该拍，
 *      于是「漏一拍 -> 间隔翻倍 -> 局部 BPM 减半」。实测只捞到 346 拍，
 *      而 101->300 的 137 秒应有约 457 拍。
 *   2. 奖励项只看单帧 onset，惩罚项又只约束「贴住 T」，当 T 滞后时
 *      两股力都推着它少选点。
 *
 * v2：
 *   - 搜索范围放宽到 0.35T ~ 2.8T
 *   - 对间隔超过 1.5T 的跳步额外线性惩罚
 *   - onset 做 ±2 帧最大值平滑，避免拍点落在峰旁边就漏掉
 */
import fs from 'node:fs'
import { decodeAudio } from '../lib/decode.js'
import { toMono, analyzeFull, detrend, tempoCurve, harmonizeCurve } from '../lib/dsp.js'

const file = process.argv[2] || 'D:\\下载\\Compressed\\BPBE1.ogg'
const TIGHT = Number(process.argv[3] || 100)
const EXTRA = Number(process.argv[4] || 3)
const SMOOTH = Number(process.argv[5] || 2)

const audio = await decodeAudio(new Uint8Array(fs.readFileSync(file)), file)
const mono = toMono(audio)
const a = analyzeFull(mono, audio.sampleRate, 256)
const hopHz = a.hopHz

const env = detrend(a.midEnv, hopHz)
const n = env.length

// ---- 局部周期 T(t) ----
const coarse = tempoCurve(env, hopHz, { winSec: 6, stepSec: 1, minBpm: 60, maxBpm: 320 })
const curve = harmonizeCurve(coarse)
const pts = curve.filter((p) => p.bpm > 0)
const T = new Float64Array(n)
for (let i = 0; i < n; i++) {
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

// ---- 归一化 + 平滑 ----
let mx = 0
for (let i = 0; i < n; i++) if (env[i] > mx) mx = env[i]
const raw = new Float64Array(n)
for (let i = 0; i < n; i++) raw[i] = mx > 0 ? env[i] / mx : 0
const obs = new Float64Array(n)
for (let i = 0; i < n; i++) {
  let best = 0
  for (let d = -SMOOTH; d <= SMOOTH; d++) {
    const j = i + d
    if (j >= 0 && j < n && raw[j] > best) best = raw[j]
  }
  obs[i] = best
}

// ---- 归约到局部峰：拍只能落在击打上 ----
// 少了这一步，DP 可以在任意帧落脚，选出的点数由参考周期而非击打决定，
// 于是「贴着 T 走」压过了「落在击打上」，拍数被压到 347（应为 ~457）。
const isPeak = new Uint8Array(n)
for (let i = 1; i < n - 1; i++) {
  if (obs[i] >= obs[i - 1] && obs[i] > obs[i + 1] && obs[i] > 0.12) isPeak[i] = 1
}
const accepted = new Float64Array(n)
for (let i = 0; i < n; i++) accepted[i] = isPeak[i] ? obs[i] : 0

// ---- DP ----
const cum = new Float64Array(n).fill(-Infinity)
const back = new Int32Array(n).fill(-1)
const minLag = Math.max(2, Math.round((60 / 320) * hopHz))
const maxLag = Math.min(n - 1, Math.round((60 / 40) * hopHz))

for (let i = 0; i < n; i++) {
  let best = -Infinity, bestJ = -1
  const tf = T[i] * hopHz
  const lo = Math.max(minLag, Math.round(tf * 0.35))
  const hi = Math.min(maxLag, Math.round(tf * 2.8), i)
  for (let lag = lo; lag <= hi; lag++) {
    const j = i - lag
    if (j < 0) break
    if (cum[j] === -Infinity) continue
    const ratio = lag / tf
    let penalty = TIGHT * Math.pow(Math.log(ratio), 2)
    if (ratio > 1.5) penalty += EXTRA * (ratio - 1.5)
    const score = cum[j] - penalty
    if (score > best) { best = score; bestJ = j }
  }
  if (bestJ >= 0) { cum[i] = best + accepted[i]; back[i] = bestJ }
  else cum[i] = accepted[i]
}

let end = 0
for (let i = 1; i < n; i++) if (cum[i] > cum[end]) end = i
const beats = []
let p = end
while (p >= 0) { beats.push(p); p = back[p] }
beats.reverse()

// ---- 拍间隔 -> (t, bpm) -> 拟合 ----
const samples = []
for (let i = 1; i < beats.length; i++) {
  const dt = (beats[i] - beats[i - 1]) / hopHz
  if (dt <= 0 || dt > 1.5) continue
  samples.push({ t: (beats[i] + beats[i - 1]) / 2 / hopHz, bpm: 60 / dt })
}
samples.sort((x, y) => x.t - y.t)
const cleaned = []
for (let i = 0; i < samples.length; i++) {
  const near = samples.slice(Math.max(0, i - 4), Math.min(samples.length, i + 5))
  const med = near.map((s) => s.bpm).sort((x, y) => x - y)[Math.floor(near.length / 2)]
  if (Math.abs(Math.log(samples[i].bpm / med)) < 0.2) cleaned.push(samples[i])
}

function fit(list) {
  if (list.length < 4) return null
  const xs = list.map((s) => s.t)
  const ys = list.map((s) => Math.log2(s.bpm))
  const nn = xs.length
  let sx = 0, sy = 0
  for (let i = 0; i < nn; i++) { sx += xs[i]; sy += ys[i] }
  const mxx = sx / nn, my = sy / nn
  let sxy = 0, sxx = 0
  for (let i = 0; i < nn; i++) {
    const dx = xs[i] - mxx
    sxy += dx * (ys[i] - my)
    sxx += dx * dx
  }
  const slope = sxx > 0 ? sxy / sxx : 0
  const icpt = my - slope * mxx
  let res = 0, tot = 0
  for (let i = 0; i < nn; i++) {
    res += (ys[i] - (icpt + slope * xs[i])) ** 2
    tot += (ys[i] - my) ** 2
  }
  return {
    start: +Math.pow(2, icpt + slope * xs[0]).toFixed(1),
    end: +Math.pow(2, icpt + slope * xs[nn - 1]).toFixed(1),
    r2: +(tot > 0 ? 1 - res / tot : 0).toFixed(3),
  }
}

console.log(JSON.stringify({
  tight: TIGHT, extra: EXTRA, smooth: SMOOTH,
  beats: beats.length,
  kept: cleaned.length,
  fit: fit(cleaned),
  truth: { start: 101, end: 300, expectedBeats: '~457' },
}))
