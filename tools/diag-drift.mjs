/**
 * 诊断：直接复现 analyzeTrack 的内部流程，看 harmonize 和 drift 的中间结果。
 */
import fs from 'node:fs'
import { decodeAudio } from '../lib/decode.js'
import {
  toMono, analyzeFull, detrend, tempoCurve, harmonizeCurve, detectDrift, foldBpm,
} from '../lib/dsp.js'

const files = process.argv.slice(2)
const HOP = 256

for (const file of files) {
  const audio = await decodeAudio(new Uint8Array(fs.readFileSync(file)), file)
  const mono = toMono(audio)
  const analysis = analyzeFull(mono, audio.sampleRate, HOP)
  const { env, hopHz } = analysis
  const det = detrend(env, hopHz)

  for (const [winSec, stepSec] of [[12, 2], [6, 1]]) {
    const raw = tempoCurve(det, hopHz, { winSec, stepSec, minBpm: 60, maxBpm: 200 })
    const curve = harmonizeCurve(raw)
    const drift = detectDrift(curve)

    console.log('\n==== ' + file.split('\\').pop() + '  win=' + winSec + ' step=' + stepSec + ' ====')
    console.log('  窗口数: ' + curve.length)
    console.log('  drift: continuous=' + drift.continuous + '  reason=' + drift.reason
      + '  R²=' + drift.r2 + '  ' + drift.startBpm + ' → ' + drift.endBpm
      + '  changeRatio=' + drift.changeRatio + '  span=' + drift.spanSec + 's')

    // 打印降采样后的曲线（raw vs harmonized）
    const step = Math.max(1, Math.floor(curve.length / 24))
    console.log('    t(s)    raw    harmonized')
    for (let i = 0; i < curve.length; i += step) {
      const p = curve[i]
      const rawV = p.rawBpm !== undefined ? p.rawBpm : p.bpm
      const mark = rawV !== p.bpm ? '  <-修正' : ''
      console.log('  ' + String(p.t).padStart(6) + '  ' + String(Math.round(rawV)).padStart(5)
        + '  ' + String(Math.round(p.bpm)).padStart(8) + '   ' + mark)
    }
  }
}
