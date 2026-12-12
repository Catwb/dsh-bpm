/**
 * 找「适合做路由判断」的信号。
 *
 * 全频调制谱被 hi-hat 主导：Until Debut 真值 175，候选全是 700–1751。
 * 这个脚本分别用低/中/高频段做调制谱，看哪个频段既能给常规曲低 BPM、
 * 又能给高速曲高 BPM。
 *
 *   node tools/probe-band-router.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { decodeAudio } from '../lib/decode.js'
import { toMono, makeFFT, analyzeFull } from '../lib/dsp.js'

const files = [
  { file: 'D:\\下载\\Assertive _ Kasane Teto - Until Debut! (feat_ Kasane Teto).ogg', truth: 175 },
  { file: 'D:\\下载\\SuggestedCopy7 - Cheerio!.ogg', truth: 128 },
  { file: 'D:\\下载\\Seedbean - The Most Durable Electronic Machine Whose Name Is _IDPLMA_.mp3', truth: 1380 },
  { file: '高速曲/2021.mp3', truth: 2021 },
  { file: '高速曲/2022.mp3', truth: 2022 },
  { file: '高速曲/2023.mp3', truth: 2023 },
  { file: '高速曲/ZCR223 - Hello (BPM) 2024.mp3', truth: 2024 },
  { file: 'D:\\下载\\Compressed\\BPBE1.ogg', truth: 300 },
  { file: 'D:\\下载\\Stray.ogg', truth: 115 },
]

const SECONDS = 40
const SEG_SEC = 20
const SEG_POSITIONS = [0, 0.4, 0.75]
const HOP = 128

function spectrumPeaks(seg, envHz, { loHz = 1, hiHz = 70, top = 5 } = {}) {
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

console.log('')
for (const item of files) {
  if (!fs.existsSync(item.file)) { console.log('缺文件：' + item.file); continue }
  const bytes = new Uint8Array(fs.readFileSync(item.file))
  const audio = await decodeAudio(bytes, path.basename(item.file))
  const mono = toMono(audio)
  const sr = audio.sampleRate
  const durationSec = mono.length / sr

  const clock = Date.now()
  // 全曲一次。抽样的教训：2022 前 40 秒是前奏，没有鼓点，那次据此判错了。
  // hop 用 256（172 Hz）——2022 BPM 是 33.7 Hz，远低于奈奎斯特，够用且点数减半。
  const full = analyzeFull(mono, sr, 256)
  const envHz = sr / 256
  const mid = spectrumPeaks(full.midEnv, envHz, { top: 5 })
  const high = spectrumPeaks(full.highEnv, envHz, { top: 3 })
  const ms = Date.now() - clock

  console.log(path.basename(item.file).slice(0, 44) + '   真值 ' + item.truth + ' BPM，' + durationSec.toFixed(0) + ' 秒，分析 ' + ms + ' ms')
  console.log('  中频：' + mid.map((p) => p.bpm.toFixed(0) + '@' + p.weight.toFixed(0)).join('  '))
  console.log('  高频：' + high.map((p) => p.bpm.toFixed(0) + '@' + p.weight.toFixed(0)).join('  '))
  const top = mid.length > 0 ? mid[0].bpm : null
  console.log('  → 中频第一 ' + (top === null ? '-' : top.toFixed(0))
    + '  ⇒ 建议 ' + (top === null ? '?' : (top >= 700 ? '高速' : '常规'))
    + (top === null ? '' : (Math.abs(top - item.truth) / item.truth < 0.05 || Math.abs(top * 2 - item.truth) / item.truth < 0.05 ? '   （层与真值相符）' : '   （层与真值不符）')))
  console.log('')
}

