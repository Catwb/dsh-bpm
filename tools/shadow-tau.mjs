/**
 * τ 扫描：合成样本有真值，这是定标最直接的依据。
 *
 * 置换定标只回答「噪声数据不该切」，回答不了「真实结构必须切」。
 * 两个都要满足，所以这里按已知段数扫 τ，找出正确分段的窗口区间。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { analyzeTrack } from '../lib/analyze.js'
import { detectSectionsBIC } from './sections-bic.mjs'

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

function synthesize(profile, noiseDb = null) {
  const total = profile.reduce((a, p) => a + p.durSec, 0)
  const samples = new Float32Array(Math.ceil(SR * (total + 2)))
  let cursor = 1.0
  for (const part of profile) {
    const until = cursor + part.durSec
    if (typeof part.bpm === 'number') {
      const beatSec = 60 / part.bpm
      let t = cursor
      while (t < until - 1e-6) {
        click(samples, t, Math.round((t - cursor) / beatSec) % 4 === 0 ? 0.95 : 0.62)
        t += beatSec
      }
    } else {
      const { from, to } = part.bpm
      let t = cursor
      const span = Math.max(1e-6, until - cursor)
      while (t < until - 1e-6) {
        click(samples, t, 0.7)
        t += 60 / (from + (to - from) * ((t - cursor) / span))
      }
    }
    cursor = until
  }
  if (noiseDb !== null) {
    const amp = Math.pow(10, noiseDb / 20)
    for (let i = 0; i < samples.length; i++) samples[i] += (Math.random() * 2 - 1) * amp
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

const cases = [
  { name: 'S1', want: 1, profile: [{ bpm: 140, durSec: 60 }] },
  { name: 'S2', want: 1, profile: [{ bpm: { from: 140, to: 220 }, durSec: 60 }] },
  { name: 'S3', want: 2, profile: [{ bpm: 140, durSec: 40 }, { bpm: { from: 140, to: 220 }, durSec: 50 }] },
  { name: 'S4', want: 2, profile: [{ bpm: 140, durSec: 20 }, { bpm: { from: 140, to: 220 }, durSec: 50 }] },
  { name: 'S5', want: 2, profile: [{ bpm: { from: 140, to: 200 }, durSec: 40 }, { bpm: 200, durSec: 40 }] },
  { name: 'S6', want: 3, profile: [{ bpm: 140, durSec: 25 }, { bpm: { from: 140, to: 200 }, durSec: 25 }, { bpm: 200, durSec: 25 }] },
  { name: 'S7', want: 2, profile: [{ bpm: 140, durSec: 40 }, { bpm: { from: 140, to: 220 }, durSec: 50 }], noiseDb: -25 },
  { name: 'S8', want: 1, profile: [{ bpm: { from: 120, to: 160 }, durSec: 200 }] },
]

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tau-'))
const taus = [0, 5, 10, 15, 20, 25, 30, 35, 40, 50, 60, 70, 85, 100, 125, 150, 200]

console.log('')
console.log('τ 扫描：单元格是段数，[n] 表示点数。括号 = 正确')
console.log('')
let header = '样本  want  N   σ      ' + taus.map((t) => String(t).padStart(4)).join('')
console.log(header)

for (const item of cases) {
  const file = path.join(tmpDir, item.name + '.wav')
  writeWav(file, synthesize(item.profile, item.noiseDb ?? null))
  let curve
  let sigma = null
  try {
    const result = await analyzeTrack({ path: file })
    curve = result.series.curve.filter((p) => p.bpm > 0 && p.t != null)
  } catch (error) {
    console.log(item.name + '  分析失败：' + error.message)
    continue
  }
  const cells = []
  for (const tau of taus) {
    const r = detectSectionsBIC(curve, { penalty: tau, minPoints: 4 })
    if (r === null) { cells.push('  --'); continue }
    if (sigma === null) sigma = r.sigma
    const count = r.sections.length
    const mark = count === item.want ? '*' : ' '
    cells.push(String(count).padStart(3) + mark)
  }
  console.log(
    item.name.padEnd(5) +
    String(item.want).padStart(4) +
    String(curve.length).padStart(4) +
    (sigma === null ? '  -   ' : ('  ' + sigma.toFixed(4)).padEnd(7)) +
    cells.join('')
  )
}

console.log('')
console.log('* = 段数等于真值。')
try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* 无关 */ }
