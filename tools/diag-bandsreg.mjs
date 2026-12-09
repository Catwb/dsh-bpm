/**
 * 回归：全频 vs 中频分析信号，在已验收的曲目上对比。
 *
 * 只有在「中频不差于全频」的前提下，才考虑换信号；
 * 若某些曲子明显变差，说明需要按曲自动选带而不是写死中频。
 */
import fs from 'node:fs'
import { decodeAudio } from '../lib/decode.js'
import {
  toMono, analyzeFull, detrend, tempoCurve, harmonizeCurve,
  alignCurveToRamp, detectDrift, estimatePhase, alignmentScore,
} from '../lib/dsp.js'

const files = [
  ['Until Debut', 'D:\\下载\\Assertive _ Kasane Teto - Until Debut! (feat_ Kasane Teto).ogg'],
  ['Cheerio', 'D:\\下载\\SuggestedCopy7 - Cheerio!.ogg'],
  ['arche', 'D:\\下载\\arche by RinWinter\\arche.ogg'],
  ['Airborne', 'D:\\下载\\3d雪花\\F-777 - Airborne Robots.ogg'],
  ['BPM+1', 'D:\\下载\\Compressed\\BPBE1.ogg'],
]

function summarize(rawEnv, hopHz, dur) {
  const det = detrend(rawEnv, hopHz)
  const coarse = tempoCurve(det, hopHz, { winSec: 12, stepSec: 2, minBpm: 60, maxBpm: 320 })
  const h = harmonizeCurve(coarse)
  const al = alignCurveToRamp(h)
  const curve = al !== null && al.applied ? al.curve : h
  const d = detectDrift(curve)
  const vals = curve.filter((p) => p.bpm > 0).map((p) => p.bpm).sort((x, y) => x - y)
  const median = vals.length ? vals[Math.floor(vals.length / 2)] : null
  // 全局最佳对齐（在 60-320 内粗扫）
  let best = { bpm: 0, ratio: 0 }
  for (let b = 60; b <= 320; b += 2) {
    const ph = estimatePhase(det, hopHz, b, { window: 1 })
    const al2 = alignmentScore(det, hopHz, b, ph.phaseFr, { window: 1 })
    if (al2.ratio > best.ratio) best = { bpm: b, ratio: al2.ratio }
  }
  return {
    median: median === null ? null : Math.round(median * 10) / 10,
    drift: d.continuous ? d.startBpm + '→' + d.endBpm : '-',
    r2: d.r2,
    bestBpm: best.bpm,
    bestRatio: Math.round(best.ratio * 100) / 100,
  }
}

for (const [name, file] of files) {
  if (!fs.existsSync(file)) { console.log(name + ': 文件缺失'); continue }
  const audio = await decodeAudio(new Uint8Array(fs.readFileSync(file)), file)
  const mono = toMono(audio)
  const a = analyzeFull(mono, audio.sampleRate, 256)
  const dur = mono.length / audio.sampleRate

  const full = summarize(a.env, a.hopHz, dur)
  const mid = summarize(a.midEnv, a.hopHz, dur)

  console.log('\n' + name + '  (' + dur.toFixed(0) + 's)')
  console.log('  全频: 中位=' + full.median + '  drift=' + full.drift + '  R²=' + full.r2
    + '  最佳对齐=' + full.bestBpm + 'BPM/' + full.bestRatio)
  console.log('  中频: 中位=' + mid.median + '  drift=' + mid.drift + '  R²=' + mid.r2
    + '  最佳对齐=' + mid.bestBpm + 'BPM/' + mid.bestRatio)
}
