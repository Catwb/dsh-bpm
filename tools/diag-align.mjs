/**
 * 判决实验：把若干候选 BPM 拿去和音频对，看哪个真的踩在拍点上。
 *
 * 不依赖自相关的选择——直接测「在这个网格上，拍点位置的平均能量 / 全局平均能量」。
 * 值越高说明该网格越贴合音频的真实击打位置。
 */
import fs from 'node:fs'
import { decodeAudio } from '../lib/decode.js'
import { toMono, analyzeFull, detrend, estimatePhase, alignmentScore } from '../lib/dsp.js'

const file = process.argv[2]
const candidates = process.argv.slice(3).map(Number)

const audio = await decodeAudio(new Uint8Array(fs.readFileSync(file)), file)
const mono = toMono(audio)
const a = analyzeFull(mono, audio.sampleRate, 256)
const det = detrend(a.env, a.hopHz)

console.log('候选数: ' + candidates.length + '   音频长度: ' + (mono.length / audio.sampleRate).toFixed(1) + 's\n')
console.log('  BPM   相位(ms)   对齐比   命中偏差p85')

const rows = []
for (const bpm of candidates) {
  const phase = estimatePhase(det, a.hopHz, bpm, { window: 2 })
  const align = alignmentScore(det, a.hopHz, bpm, phase.phaseFr, { window: 1 })
  rows.push({ bpm, phaseMs: Math.round(phase.phaseSec * 1000), ratio: align.ratio })
}
rows.sort((x, y) => y.ratio - x.ratio)
for (const r of rows) {
  const bar = '#'.repeat(Math.max(1, Math.round(r.ratio * 6)))
  console.log('  ' + String(r.bpm).padStart(5) + '  ' + String(r.phaseMs).padStart(8)
    + '  ' + r.ratio.toFixed(2).padStart(7) + '   ' + bar)
}
