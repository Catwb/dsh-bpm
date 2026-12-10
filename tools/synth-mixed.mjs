/**
 * 合成复合曲：前半恒速、后半加速。
 *
 * 0-40s   140 BPM 恒定
 * 40-90s  140 -> 220 BPM 线性加速
 *
 * 这是音游里最常见的复合结构，用来验证分段检测是否能正确切开。
 */
import fs from 'node:fs'

const SR = 44100
const DURATION = 90
const BEATS_PER_BAR = 4
const STEADY_SEC = 40
const STEADY_BPM = 140
const RAMP_START_BPM = 140
const RAMP_END_BPM = 220

function click(samples, atSec, amp) {
  const dur = 0.045
  const n = Math.floor(dur * SR)
  const start = Math.round(atSec * SR)
  for (let i = 0; i < n; i++) {
    const idx = start + i
    if (idx < 0 || idx >= samples.length) break
    const t = i / SR
    const env = Math.exp(-t * 55)
    const tone = Math.sin(2 * Math.PI * 150 * t) * 0.72
      + Math.sin(2 * Math.PI * 900 * t) * 0.28
    samples[idx] += env * tone * amp
  }
}

const samples = new Float32Array(SR * DURATION)

// 前半：恒速
let t = 1.0
while (t < STEADY_SEC) {
  const beatSec = 60 / STEADY_BPM
  for (let b = 0; b < BEATS_PER_BAR; b++) {
    const at = t + b * beatSec
    if (at >= STEADY_SEC) break
    click(samples, at, b === 0 ? 0.95 : 0.62)
  }
  t += BEATS_PER_BAR * beatSec
}

// 后半：线性加速（按秒推进，BPM 随时间线性上升）
t = STEADY_SEC
const rampDur = DURATION - 1 - STEADY_SEC
while (t < DURATION - 1) {
  const progress = (t - STEADY_SEC) / rampDur
  const bpm = RAMP_START_BPM + (RAMP_END_BPM - RAMP_START_BPM) * progress
  const beatSec = 60 / bpm
  // 每次只前进一拍，让 BPM 能连续跟随
  click(samples, t, 0.7)
  t += beatSec
}

function writeWav(path, data) {
  const dataSize = data.length * 2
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
  for (let i = 0; i < data.length; i++) {
    let v = data[i]
    if (v > 1) v = 1
    else if (v < -1) v = -1
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2)
  }
  fs.writeFileSync(path, buf)
  return buf.length
}

const out = 'D:\\文档\\1工作站\\dsh-plugins\\_npmcheck\\synth-mixed.wav'
const bytes = writeWav(out, samples)
console.log('已生成 ' + out)
console.log('  ' + Math.round(bytes / 1024) + ' KB')
console.log('  0-' + STEADY_SEC + 's  恒速 ' + STEADY_BPM + ' BPM')
console.log('  ' + STEADY_SEC + '-' + (DURATION - 1) + 's  ' + RAMP_START_BPM + ' -> ' + RAMP_END_BPM + ' BPM 线性加速')
