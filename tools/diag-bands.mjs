/**
 * 分频带判决：这首歌的鼓（低频 kick / 中频 snare）是否踩在某个稳定的拍上？
 *
 * Tempogram + DP 能忽略高频滚奏的前提，是中低频存在可对齐的周期性击打。
 * 若各频带在 60-240 BPM 区间内都找不到清晰峰，那再好的搜索也无从下手。
 */
import fs from 'node:fs'
import { decodeAudio } from '../lib/decode.js'
import { toMono, analyzeFull, detrend, estimatePhase, alignmentScore } from '../lib/dsp.js'

const file = process.argv[2] || 'D:\\下载\\Compressed\\BPBE1.ogg'
const audio = await decodeAudio(new Uint8Array(fs.readFileSync(file)), file)
const mono = toMono(audio)
const a = analyzeFull(mono, audio.sampleRate, 256)
const hopHz = a.hopHz

const bands = [
  ['低频 kick', detrend(a.lowEnv, hopHz)],
  ['中频 snare', detrend(a.midEnv, hopHz)],
  ['高频 hat', detrend(a.highEnv, hopHz)],
  ['全频', detrend(a.env, hopHz)],
]

const candidates = []
for (let b = 60; b <= 300; b += 2) candidates.push(b)

const WIN = 10
const STEP = 10
const total = mono.length / audio.sampleRate

for (const [name, env] of bands) {
  console.log('\n======== ' + name + ' ========')
  console.log('  窗口        最佳BPM  对齐比   前3候选')
  for (let t0 = 0; t0 + WIN <= total; t0 += STEP) {
    const s = Math.round(t0 * hopHz)
    const e = Math.min(env.length, Math.round((t0 + WIN) * hopHz))
    const seg = env.subarray(s, e)
    if (seg.length < hopHz * 4) continue
    const scored = []
    for (const bpm of candidates) {
      const ph = estimatePhase(seg, hopHz, bpm, { window: 1 })
      const al = alignmentScore(seg, hopHz, bpm, ph.phaseFr, { window: 1 })
      scored.push({ bpm, ratio: al.ratio })
    }
    scored.sort((x, y) => y.ratio - x.ratio)
    const top3 = scored.slice(0, 3).map((x) => x.bpm + ':' + x.ratio.toFixed(2)).join('  ')
    console.log('  ' + t0.toFixed(0).padStart(3) + '-' + (t0 + WIN).toFixed(0).padStart(3) + 's   '
      + String(scored[0].bpm).padStart(6) + '  ' + scored[0].ratio.toFixed(2).padStart(7) + '   ' + top3)
  }
}
