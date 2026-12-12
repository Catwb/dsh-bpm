/**
 * 用 tests/run.mjs 里 makeMixed 的同一套生成逻辑，看 20 秒平台的样本到底切出了什么。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { analyzeTrack } from '../lib/analyze.js'
import { detectSections } from '../lib/dsp.js'

const SR = 44100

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

function makeMixed(steadyUntil, total) {
  const samples = new Float32Array(SR * total)
  let t = 1.0
  while (t < steadyUntil) {
    for (let b = 0; b < 4; b++) {
      const at = t + b * (60 / 140)
      if (at < steadyUntil) click(samples, at, b === 0 ? 0.95 : 0.62)
    }
    t += 4 * (60 / 140)
  }
  t = steadyUntil
  while (t < total - 1) {
    const progress = (t - steadyUntil) / (total - 1 - steadyUntil)
    click(samples, t, 0.7)
    t += 60 / (140 + 80 * progress)
  }
  return samples
}

function writeWav(file, samples) {
  const dataSize = samples.length * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataSize, 4); buf.write('WAVE', 8)
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34)
  buf.write('data', 36); buf.writeUInt32LE(dataSize, 40)
  for (let i = 0; i < samples.length; i++) {
    let v = samples[i]
    if (v > 1) v = 1; else if (v < -1) v = -1
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2)
  }
  fs.writeFileSync(file, buf)
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sp-'))
const file = path.join(dir, 'sp.wav')
writeWav(file, makeMixed(20, 70))

const r = await analyzeTrack({ path: file })
console.log('')
console.log('makeMixed(20, 70)：稳定 140（0-20s）+ 渐变 140→220')
console.log('  判决 ' + r.tempo.verdict + '   模式 ' + r.chartReady.mode)
console.log('')
console.log('  chartReady.sections：')
for (const s of r.chartReady.sections || []) {
  const speed = s.kind === 'steady' ? s.bpm + ' BPM' : s.startBpm + ' -> ' + s.endBpm
  console.log('    ' + s.kind + '  ' + speed + '  [' + s.startSec + ' - ' + s.endSec + ']')
}
console.log('')
console.log('  detectSections（不传 windowSec，即回退行为）：')
for (const s of (detectSections(r.series.curve) || { sections: [] }).sections) {
  const speed = s.kind === 'steady' ? s.bpm + ' BPM' : s.startBpm + ' -> ' + s.endBpm
  console.log('    ' + s.kind + '  ' + speed + '  [' + s.startSec + ' - ' + s.endSec + ']  ' + s.durationSec + 's')
}
console.log('')
console.log('  曲线前 14 个窗口：')
for (const p of r.series.curve.slice(0, 14)) {
  console.log('    t=' + String(p.t).padStart(6) + '  bpm=' + String(p.bpm).padStart(7) + '  folded=' + String(p.folded).padStart(7) + '  raw=' + String(p.rawBpm).padStart(7))
}
console.log('')
try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 无关 */ }
