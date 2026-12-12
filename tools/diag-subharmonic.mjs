/**
 * 次谐波诊断：纯稳定 BPM 会不会被读成 1/2、1/3、1/4 的周期。
 *
 * S5/S6 里 200 BPM 的稳定段被读成 66.67（= 200/3），说明窗口锁到了三倍周期。
 * 这里拿一串纯稳定速度逐一扫，看哪些会中招、以及候选层的分数分布长什么样。
 *
 *   node tools/diag-subharmonic.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { analyzeTrack } from '../lib/analyze.js'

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

const targets = [100, 120, 140, 160, 175, 180, 190, 200, 210, 220, 240, 260, 280, 300]
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sub-'))

console.log('')
console.log('纯稳定 BPM 的读数（40 秒，每 4 拍一个重音）')
console.log('')

for (const bpm of targets) {
  const file = path.join(tmpDir, 's' + bpm + '.wav')
  writeWav(file, steady(bpm, 40))
  let result
  try {
    result = await analyzeTrack({ path: file })
  } catch (error) {
    console.log(String(bpm).padStart(4) + '  分析失败：' + error.message)
    continue
  }
  const got = result.chartReady.bpm
  const off = got === null ? null : got / bpm
  const flag = off === null ? '?' : (Math.abs(off - 1) < 0.03 ? 'ok' : 'BAD')
  const cands = (result.candidates || [])
    .slice(0, 4)
    .map((c) => c.bpm.toFixed(1) + '@' + c.score.toFixed(2))
    .join('  ')
  console.log(
    String(bpm).padStart(4) + '  ->  ' +
    String(got === null ? '-' : got.toFixed(2)).padStart(7) +
    (off === null ? '' : '  ×' + off.toFixed(3)) +
    '  ' + flag.padEnd(4) +
    '  ' + result.tempo.verdict.padEnd(18) +
    '  ' + cands
  )
}

console.log('')
console.log('候选格式：BPM@分数')
try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* 无关 */ }
