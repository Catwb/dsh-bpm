/**
 * 实验：数相位直方图的峰。
 *
 * 上一轮发现，这些曲子在真值层的「峰/槽」约为 2.0——每拍两个瞬态。
 * 如果真是这样，相位折叠到不同周期时峰的数量应该不同：
 *
 *   周期 = X  （瞬态间隔）      → 1 个峰
 *   周期 = 2X （真值 2021）     → 2 个峰（正拍 + 反拍）
 *   周期 = 4X （半分速 1010）   → 4 个峰
 *
 * 判据就是「峰数恰为 2 的那一层」。它对绝对速度无偏：不管曲子多快，
 * 只要律动是强-弱交替，双峰层就是谱面那层。
 *
 *   node tools/probe-phasepeaks.mjs [阈值倍数]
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

/** 相位剖面：只把超过阈值的包络点计入，环形高斯平滑 */
function phaseProfile(env, envHz, bpm, threshAbs, bins = 180) {
  const period = 60 / bpm
  const hist = new Float64Array(bins)
  let used = 0
  for (let i = 0; i < env.length; i++) {
    const v = env[i]
    if (v <= 0 || v < threshAbs) continue
    used++
    const t = (i + 0.5) / envHz
    let frac = (t % period) / period
    if (frac < 0) frac += 1
    let b = Math.floor(frac * bins)
    if (b >= bins) b = bins - 1
    hist[b] += v
  }
  // 环形高斯平滑，核宽 1.5 bin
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
  return { smooth, used, bins }
}

/** 数环形直方图的显著峰 */
function countPeaks(smooth, { minRel = 0.3 } = {}) {
  const bins = smooth.length
  let max = 0
  let sum = 0
  for (let b = 0; b < bins; b++) {
    if (smooth[b] > max) max = smooth[b]
    sum += smooth[b]
  }
  const mean = sum / bins
  const thresh = mean + (max - mean) * minRel

  const candidates = []
  for (let b = 0; b < bins; b++) {
    const v = smooth[b]
    if (v < thresh) continue
    const prev = smooth[(b - 1 + bins) % bins]
    const next = smooth[(b + 1) % bins]
    if (v >= prev && v >= next) candidates.push({ bin: b, value: v })
  }

  // 合并相邻峰（环形）：相位差小于 6% 周期视为同一个
  const minGap = Math.max(2, Math.round(bins * 0.06))
  const merged = []
  for (const c of candidates) {
    let placed = false
    for (const m of merged) {
      let d = Math.abs(m.bin - c.bin)
      if (d > bins / 2) d = bins - d
      if (d < minGap) {
        if (c.value > m.value) { m.bin = c.bin; m.value = c.value }
        placed = true
        break
      }
    }
    if (!placed) merged.push({ bin: c.bin, value: c.value })
  }
  merged.sort((a, b) => b.value - a.value)
  return {
    peaks: merged.map((m) => ({
      frac: m.bin / bins,
      value: m.value,
      rel: max > 0 ? m.value / max : 0,
    })),
    max,
    mean,
  }
}

// ---------- 主流程 ----------

const threshQ = Number(process.argv[2] || 0.85)
const cases = [
  { file: '高速曲/2021.mp3', truth: 2021 },
  { file: '高速曲/2022.mp3', truth: 2022 },
  { file: '高速曲/2023.mp3', truth: 2023 },
  { file: '高速曲/ZCR223 - Hello (BPM) 2024.mp3', truth: 2024 },
]
const ratios = [0.25, 0.5, 1, 2, 4]

console.log('')
console.log('阈值 = p95 × ' + threshQ + '；峰数 = 显著局部极大（相对高度 > 最大值的 30%）')
console.log('')

for (const item of cases) {
  const full = path.resolve(item.file)
  if (!fs.existsSync(full)) { console.log('缺文件：' + item.file); continue }
  const bytes = new Uint8Array(fs.readFileSync(full))
  const audio = await decodeAudio(bytes, path.basename(full))
  const mono = toMono(audio)
  const sr = audio.sampleRate
  const filtered = filtfilt(filtfilt(mono, highpass(sr, 40)), lowpass(sr, 9000))
  const FRAME = Math.max(32, Math.round(0.0029 * sr))
  const HOP = Math.max(8, Math.round(0.000726 * sr))
  const env = rmsEnvelope(filtered, FRAME, HOP)
  const envHz = sr / HOP

  const sorted = Array.from(env).sort((a, b) => a - b)
  const p95 = sorted[Math.floor(sorted.length * 0.95)]
  const threshAbs = threshQ === 0 ? 0 : p95 * threshQ

  console.log(item.file + '   真值 ' + item.truth + ' BPM')
  console.log('  关系       BPM        峰数  峰位置（周期比例）与相对高度')
  for (const r of ratios) {
    const bpm = item.truth * r
    const prof = phaseProfile(env, envHz, bpm, threshAbs)
    const res = countPeaks(prof.smooth)
    const mark = r === 1 ? '  ←真值' : ''
    const desc = res.peaks.slice(0, 6).map((p) => p.frac.toFixed(2) + ':' + p.rel.toFixed(2)).join('  ')
    console.log(
      '  ×' + String(r).padEnd(6) + String(bpm.toFixed(1)).padStart(8) + '  '
      + String(res.peaks.length).padStart(4) + '  ' + desc + mark,
    )
  }
  console.log('')
}
