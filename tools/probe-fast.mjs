/**
 * 高速曲可行性实验：短帧谱通量 + 峰间隔统计。
 *
 * 常规曲用自相关（周期估计），但高速曲每拍 20–30ms，跟 STFT 帧长同量级，
 * 一帧装不下一拍，自相关就退化。这里换成「直接数峰」：检测瞬态峰值，
 * 看相邻峰的间隔怎么分布，再换算成 BPM。
 *
 * 只读实验，不进生产路径。
 *
 *   node tools/probe-fast.mjs "D:\下载\ZCR223 - Hello (BPM) 2024.mp3"
 */
import fs from 'node:fs'
import path from 'node:path'
import { decodeAudio } from '../lib/decode.js'
import { toMono, makeFFT, autocorr, collectPeaks, detrend } from '../lib/dsp.js'

const file = process.argv[2] || 'D:\\下载\\ZCR223 - Hello (BPM) 2024.mp3'
const SECONDS = Number(process.argv[3] || 60)
const TRUE_BPM = Number(process.argv[4] || 2024)

const bytes = new Uint8Array(fs.readFileSync(file))
const audio = await decodeAudio(bytes, path.basename(file))
const mono = toMono(audio)
const sr = audio.sampleRate
const limit = Math.min(mono.length, Math.round(SECONDS * sr))
const samples = mono.subarray(0, limit)
console.log('')
console.log(path.basename(file))
console.log('  采样率 ' + sr + ' Hz，分析前 ' + SECONDS + ' 秒，对照 ' + TRUE_BPM + ' BPM（每拍 ' + (60000 / TRUE_BPM).toFixed(1) + ' ms）')

/** 短帧谱通量 */
function spectralFlux(frameSize, hopSize) {
  const fft = makeFFT(frameSize)
  const bins = frameSize / 2 + 1
  const mag = new Float64Array(bins)
  const prev = new Float64Array(bins)
  const out = []
  const win = new Float64Array(frameSize)
  for (let i = 0; i < frameSize; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frameSize)
  const buf = new Float64Array(frameSize)
  let first = true
  for (let start = 0; start + frameSize <= samples.length; start += hopSize) {
    for (let i = 0; i < frameSize; i++) buf[i] = samples[start + i] * win[i]
    fft(buf, mag)
    let sum = 0
    if (!first) {
      for (let i = 1; i < bins; i++) {
        const d = mag[i] - prev[i]
        if (d > 0) sum += d
      }
    }
    first = false
    for (let i = 0; i < bins; i++) prev[i] = mag[i]
    out.push(sum)
  }
  return out
}

/** 局部极大 + 相对阈值 */
function pickPeaks(env, hopSec, { floorRatio = 0.25, minGapSec = 0.008 } = {}) {
  const sorted = env.slice().sort((a, b) => a - b)
  const p90 = sorted[Math.floor(sorted.length * 0.9)]
  const threshold = p90 * floorRatio
  const peaks = []
  const minGap = Math.max(1, Math.round(minGapSec / hopSec))
  for (let i = 1; i < env.length - 1; i++) {
    if (env[i] < threshold) continue
    if (env[i] < env[i - 1] || env[i] < env[i + 1]) continue
    if (peaks.length > 0 && i - peaks[peaks.length - 1] < minGap) {
      if (env[i] > env[peaks[peaks.length - 1]]) peaks[peaks.length - 1] = i
      continue
    }
    peaks.push(i)
  }
  return peaks
}

/** 间隔直方图，1ms 分箱 */
function intervalHistogram(peaks, hopSec) {
  const bins = new Map()
  for (let i = 1; i < peaks.length; i++) {
    const gapMs = Math.round((peaks[i] - peaks[i - 1]) * hopSec * 1000)
    if (gapMs <= 0) continue
    bins.set(gapMs, (bins.get(gapMs) || 0) + 1)
  }
  return [...bins.entries()].sort((a, b) => b[1] - a[1])
}

const configs = [
  { frame: 256, hop: 64 },
  { frame: 512, hop: 128 },
  { frame: 1024, hop: 256 },
]

for (const cfg of configs) {
  const hopSec = cfg.hop / sr
  const clock = Date.now()
  const env = spectralFlux(cfg.frame, cfg.hop)
  const fluxMs = Date.now() - clock

  const peaks = pickPeaks(env, hopSec)
  const hist = intervalHistogram(peaks, hopSec)
  const gaps = []
  for (let i = 1; i < peaks.length; i++) gaps.push((peaks[i] - peaks[i - 1]) * hopSec * 1000)
  gaps.sort((a, b) => a - b)
  const medianGap = gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)] : null

  console.log('')
  console.log('  帧 ' + cfg.frame + '（' + (cfg.frame / sr * 1000).toFixed(1) + ' ms），hop ' + cfg.hop + '（' + (hopSec * 1000).toFixed(2) + ' ms）')
  console.log('    峰值 ' + peaks.length + ' 个，间隔中位数 ' + (medianGap === null ? '-' : medianGap.toFixed(1) + ' ms')
    + '（≈ ' + (medianGap === null ? '-' : (60000 / medianGap).toFixed(0)) + ' BPM）')
  console.log('    谱通量耗时 ' + fluxMs + ' ms（' + (env.length / 1000).toFixed(1) + 'k 帧）')
  console.log('    间隔直方图（前 8）：')
  for (const [gapMs, count] of hist.slice(0, 8)) {
    const bpm = 60000 / gapMs
    const ratio = bpm / TRUE_BPM
    console.log('      ' + String(gapMs).padStart(4) + ' ms  ×' + String(count).padStart(4)
      + '  → ' + bpm.toFixed(0).padStart(6) + ' BPM   = 对照的 ' + ratio.toFixed(3) + ' 倍')
  }
}

console.log('')
console.log('  自相关：对短帧谱通量做周期估计（lag 单位 = 一个 hop）')
console.log('  2024 BPM 在各 hop 下落在哪个 lag：')
for (const cfg of configs) {
  const hopHz = sr / cfg.hop
  console.log('    hop ' + String(cfg.hop).padStart(4) + '（' + (cfg.hop / sr * 1000).toFixed(2).padStart(5)
    + ' ms，hopHz ' + hopHz.toFixed(1) + '）→ lag ' + (60 * hopHz / TRUE_BPM).toFixed(2))
}

for (const cfg of configs) {
  const hopHz = sr / cfg.hop
  const raw = spectralFlux(cfg.frame, cfg.hop)
  const env = detrend(Float32Array.from(raw), hopHz)
  const ac = autocorr(env, hopHz, 300, 5000)
  const peaks = collectPeaks(ac, hopHz, 0.02)
  console.log('')
  console.log('    帧 ' + cfg.frame + ' / hop ' + cfg.hop + '  → 搜索 lag ' + ac.minLag + '–' + ac.maxLag)
  for (const p of peaks.slice(0, 6)) {
    console.log('      lag ' + String(p.lag).padStart(4)
      + '   ' + p.bpm.toFixed(0).padStart(6) + ' BPM'
      + '   score ' + p.score.toFixed(3)
      + '   = 对照的 ' + (p.bpm / TRUE_BPM).toFixed(3) + ' 倍')
  }
}

console.log('')
