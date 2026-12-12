/**
 * 一次性诊断：纯稳定的 220 BPM 为什么被判成 continuous-change。
 *
 * 纯稳定曲判成渐变是很重的错——谱面作者会以为这曲子没有单速可写。
 * 这里把曲线逐窗口打出来，看它在哪一层之间跳。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { analyzeTrack } from '../lib/analyze.js'

const SR = 44100
const BPM = Number(process.argv[2] || 220)
const SECONDS = Number(process.argv[3] || 40)

function click(samples, atSec, amp) {
  const n = Math.floor(0.045 * SR)
  const start = Math.round(atSec * SR)
  for (let i = 0; i < n; i++) {
    const idx = start + i
    if (idx < 0 || idx >= samples.length) break
    const t = i / SR
    const env = Math.exp(-t * 55)
    const tone = Math.sin(2 * Math.PI * 150 * t) * 0.72 + Math.sin(2 * Math.PI * 900 * t) * 0.28
    samples[idx] += env * tone * amp
  }
}

function steady(bpm, seconds) {
  const samples = new Float32Array(Math.ceil(SR * (seconds + 2)))
  const beatSec = 60 / bpm
  let t = 1.0
  let beat = 0
  while (t < seconds) {
    click(samples, t, beat % 4 === 0 ? 0.95 : 0.62)
    t += beatSec
    beat++
  }
  return samples
}

function writeWav(file, samples) {
  const dataSize = samples.length * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(SR, 24)
  buf.writeUInt32LE(SR * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  for (let i = 0; i < samples.length; i++) {
    let v = samples[i]
    if (v > 1) v = 1
    else if (v < -1) v = -1
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2)
  }
  fs.writeFileSync(file, buf)
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-d220-'))
const file = path.join(tmpDir, 's.wav')
writeWav(file, steady(BPM, SECONDS))

const result = await analyzeTrack({ path: file })

console.log('')
console.log('合成纯稳定 ' + BPM + ' BPM，' + SECONDS + ' 秒')
console.log('  推荐 BPM    ' + result.chartReady.bpm)
console.log('  模式        ' + result.chartReady.mode)
console.log('  判决        ' + result.tempo.verdict + '（raw ' + result.tempo.rawVerdict + '）')
console.log('  八度抖动    ' + result.tempo.octaveJitter)
console.log('  中位折叠    ' + result.tempo.medianFoldedBpm)
console.log('  rampAligned ' + JSON.stringify(result.tempo.rampAligned))
if (result.tempo.drift) {
  const d = result.tempo.drift
  console.log('  drift       R² ' + d.r2 + '  ' + d.startBpm + ' -> ' + d.endBpm + '  ratio ' + d.changeRatio)
}
console.log('')
console.log('  候选层：')
for (const c of result.candidates || []) {
  console.log('    ' + String(c.bpm).padStart(8) + '  folded ' + String(c.foldedBpm).padStart(7) + '  score ' + c.score)
}
console.log('')
console.log('  曲线（前 40 个窗口）：  t / bpm / folded / raw')
const curve = result.series.curve || []
for (const p of curve.slice(0, 40)) {
  console.log(
    '    ' + String(p.t).padStart(7) +
    '  ' + String(p.bpm).padStart(7) +
    '  ' + String(p.folded).padStart(7) +
    '  ' + String(p.rawBpm).padStart(7) +
    '  score ' + p.score
  )
}
console.log('')
console.log('  曲线共 ' + curve.length + ' 个窗口')

try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* 无关 */ }
