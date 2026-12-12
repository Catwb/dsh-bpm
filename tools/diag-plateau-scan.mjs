/**
 * 找能稳定复现「短平台被丢弃」的样本。
 *
 * 触发条件推测：渐变幅度太小，粗曲线跨度不到中位数的 25%，于是不会减半窗口，
 * 保持 12 秒窗口 —— 20 秒的平台在中心距上只剩 10 秒，被 12 秒下限丢掉。
 *
 * 当前 lib/dsp.js 处于回退状态（闸门用中心距），所以这里凡是判成
 * continuous-change 的，就是能复现 bug 的样本。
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
    samples[idx] += Math.exp(-t * 55)
      * (Math.sin(2 * Math.PI * 150 * t) * 0.72 + Math.sin(2 * Math.PI * 900 * t) * 0.28) * amp
  }
}

function make(steadyUntil, total, endBpm) {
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
    t += 60 / (140 + (endBpm - 140) * progress)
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-scan-'))
console.log('')
console.log('稳定 140（0-20s）+ 渐变到 N（20-70s），当前闸门=中心距')
console.log('')
console.log('  终点   判决              模式             窗口  窗口宽  稳态段')

for (const endBpm of [160, 165, 170, 175, 180, 190, 200, 220]) {
  const file = path.join(dir, 'e' + endBpm + '.wav')
  writeWav(file, make(20, 70, endBpm))
  const r = await analyzeTrack({ path: file })
  const steady = (r.chartReady.sections || []).find((s) => s.kind === 'steady')
  const winSec = r.analysis ? r.analysis.windowSec : null
  console.log(
    '  ' + String(endBpm).padStart(4) +
    '   ' + String(r.tempo.verdict).padEnd(18) +
    ' ' + String(r.chartReady.mode).padEnd(16) +
    ' ' + String(r.series.curve.length).padStart(4) +
    '  ' + String(winSec === undefined || winSec === null ? '-' : winSec).padStart(5) +
    '  ' + (steady ? '有 ' + steady.bpm + ' [' + steady.startSec + '-' + steady.endSec + ']' : '无')
  )
}

console.log('')
try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 无关 */ }
