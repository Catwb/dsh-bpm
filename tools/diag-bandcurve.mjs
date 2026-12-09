/**
 * 实验：把分析信号从全频换成中频，看曲线是否立刻变干净。
 *
 * 实测中频 snare 的对齐比 7.7-8.1，而全频只有 1.06-1.21。
 * 若换成中频就能让现有流程给出接近真值(101->300)的结果，
 * 那完整的 Tempogram + DP 可能不是必需的。
 */
import fs from 'node:fs'
import { decodeAudio } from '../lib/decode.js'
import {
  toMono, analyzeFull, detrend, tempoCurve, harmonizeCurve,
  alignCurveToRamp, detectDrift,
} from '../lib/dsp.js'

const file = process.argv[2] || 'D:\\下载\\Compressed\\BPBE1.ogg'
const audio = await decodeAudio(new Uint8Array(fs.readFileSync(file)), file)
const mono = toMono(audio)
const a = analyzeFull(mono, audio.sampleRate, 256)
const hopHz = a.hopHz

const variants = [
  ['全频（现状）', a.env],
  ['中频 snare', a.midEnv],
  ['低频 kick', a.lowEnv],
  ['中+低', null],  // 单独处理
]

for (const [name, raw] of variants) {
  let env = raw
  if (raw === null) {
    env = new Float32Array(a.env.length)
    for (let i = 0; i < env.length; i++) env[i] = (a.midEnv[i] || 0) + (a.lowEnv[i] || 0) * 0.6
  }
  const det = detrend(env, hopHz)

  for (const [winSec, stepSec] of [[12, 2], [6, 1]]) {
    const coarse = tempoCurve(det, hopHz, { winSec, stepSec, minBpm: 60, maxBpm: 320 })
    const h = harmonizeCurve(coarse)
    const al = alignCurveToRamp(h)
    const curve = al !== null && al.applied ? al.curve : h
    const d = detectDrift(curve)
    const before = al !== null ? al.before.r2.toFixed(2) : '?'
    const after = al !== null ? al.after.r2.toFixed(2) : '?'
    console.log('  ' + name.padEnd(14) + ' win=' + String(winSec).padStart(2)
      + '  aligned=' + String(al !== null && al.applied).padEnd(5)
      + '  R2 ' + before + '->' + after
      + '  ' + (d.startBpm !== undefined ? d.startBpm + '→' + d.endBpm : '(无)')
      + '  continuous=' + d.continuous)
  }
  console.log('')
}
