/**
 * 分段判决：如果整曲是渐变，那么每个时间窗应该有自己的最佳 BPM。
 * 逐窗扫一遍，看最佳 BPM 随时间的走势。
 */
import fs from 'node:fs'
import { decodeAudio } from '../lib/decode.js'
import { toMono, analyzeFull, detrend, estimatePhase, alignmentScore } from '../lib/dsp.js'

const file = process.argv[2]
const audio = await decodeAudio(new Uint8Array(fs.readFileSync(file)), file)
const mono = toMono(audio)
const a = analyzeFull(mono, audio.sampleRate, 256)
const det = detrend(a.env, a.hopHz)
const hopHz = a.hopHz

const candidates = []
for (let b = 70; b <= 320; b += 2) candidates.push(b)

const WIN = 8   // 窗口秒数
const STEP = 4
const total = mono.length / audio.sampleRate

console.log('每窗 ' + WIN + 's，步长 ' + STEP + 's，候选 ' + candidates.length + ' 个 BPM\n')
console.log('  窗口       最佳BPM   对齐比   次佳')

const trend = []
for (let t0 = 0; t0 + WIN <= total; t0 += STEP) {
  const s = Math.max(0, Math.round(t0 * hopHz))
  const e = Math.min(det.length, Math.round((t0 + WIN) * hopHz))
  const seg = det.subarray(s, e)
  if (seg.length < hopHz * 2) continue

  const scored = []
  for (const bpm of candidates) {
    const phase = estimatePhase(seg, hopHz, bpm, { window: 1 })
    const align = alignmentScore(seg, hopHz, bpm, phase.phaseFr, { window: 1 })
    scored.push({ bpm, ratio: align.ratio })
  }
  scored.sort((x, y) => y.ratio - x.ratio)
  const best = scored[0]
  const second = scored[1]
  trend.push({ t: t0, bpm: best.bpm, ratio: best.ratio })

  console.log('  ' + t0.toFixed(0).padStart(4) + '-' + (t0 + WIN).toFixed(0).padStart(4) + 's  '
    + String(best.bpm).padStart(6) + '  ' + best.ratio.toFixed(2).padStart(7)
    + '   ' + second.bpm + ' (' + second.ratio.toFixed(2) + ')')
}

// 简单趋势
console.log('\n首窗 ' + trend[0].bpm + ' BPM → 末窗 ' + trend[trend.length - 1].bpm + ' BPM')
