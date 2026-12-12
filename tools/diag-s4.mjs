/**
 * 一次性：S4（稳定 20 秒 + 渐变）现在切出了什么。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { analyzeTrack } from '../lib/analyze.js'

const SR = 44100
const samples = new Float32Array(SR * 72)
let t = 1.0
while (t < 20) { addClick(samples, t, Math.round(t) % 4 === 0 ? 0.95 : 0.62); t += 60 / 140 }
t = 20
while (t < 70) {
  const p = (t - 20) / 50
  addClick(samples, t, 0.7)
  t += 60 / (140 + 80 * p)
}

function addClick(buf, atSec, amp) {
  const n = Math.floor(0.045 * SR)
  const start = Math.round(atSec * SR)
  for (let i = 0; i < n; i++) {
    const idx = start + i
    if (idx < 0 || idx >= buf.length) break
    const x = i / SR
    buf[idx] += Math.exp(-x * 55) * (Math.sin(2 * Math.PI * 150 * x) * 0.72 + Math.sin(2 * Math.PI * 900 * x) * 0.28) * amp
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-s4-'))
const file = path.join(dir, 's4.wav')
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

const r = await analyzeTrack({ path: file })
console.log('')
console.log('S4：稳定 140（0-20s）+ 渐变 140→220（20-70s）')
console.log('  判决   ' + r.tempo.verdict)
console.log('  模式   ' + r.chartReady.mode)
console.log('  窗口   ' + r.series.curve.length + '，实际窗口宽 ' + r.tempo.windowSec + 's，步进 ' + r.tempo.stepSec + 's')
console.log('')
for (const s of r.chartReady.sections || []) {
  const speed = s.kind === 'steady'
    ? s.bpm + ' BPM'
    : s.startBpm + ' -> ' + s.endBpm + ' BPM'
  console.log('  ' + s.kind + '  ' + speed + '  [' + s.startSec + ' - ' + s.endSec + ']  ' + s.durationSec + 's')
}
console.log('')
try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 无关 */ }
