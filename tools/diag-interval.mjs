/**
 * 独立交叉验证：不走自相关，直接测击打间隔。
 *
 * 自相关的毛病是会锁错倍频层；间隔法没有这个问题（但会被漏检/多检干扰），
 * 两种方法同时在某个值上，那个值才可信。
 */
import fs from 'node:fs'
import { decodeAudio } from '../lib/decode.js'
import { toMono, analyzeFull, detrend, onsetPeaks } from '../lib/dsp.js'

const file = process.argv[2]
const HOP = 256
const audio = await decodeAudio(new Uint8Array(fs.readFileSync(file)), file)
const mono = toMono(audio)
const analysis = analyzeFull(mono, audio.sampleRate, HOP)
const { env, hopHz } = analysis
const det = detrend(env, hopHz)

const peaks = onsetPeaks(det, hopHz, { floor: 0.1, minGapSec: 0.03 })
console.log('检出击打点: ' + peaks.length + ' 个，时长 ' + (mono.length / audio.sampleRate).toFixed(1) + 's')

// 每 4 秒一个窗口，取窗口内相邻间隔的中位数 → 局部 BPM
const WIN = 4
const total = mono.length / audio.sampleRate
console.log('\n   时间窗        间隔中位数    推定BPM   (间隔样本数)')
for (let t0 = 0; t0 < total - WIN; t0 += WIN) {
  const t1 = t0 + WIN
  const gaps = []
  for (let i = 1; i < peaks.length; i++) {
    if (peaks[i].t >= t0 && peaks[i].t < t1) {
      const g = peaks[i].t - peaks[i - 1].t
      if (g > 0.08 && g < 2.0) gaps.push(g)
    }
  }
  if (gaps.length < 3) { console.log('  ' + t0.toFixed(0).padStart(4) + '-' + t1.toFixed(0).padStart(4) + 's         (样本不足)'); continue }
  gaps.sort((a, b) => a - b)
  const med = gaps[Math.floor(gaps.length / 2)]
  const bpm = 60 / med
  const bar = '#'.repeat(Math.max(1, Math.round(bpm / 4)))
  console.log('  ' + t0.toFixed(0).padStart(4) + '-' + t1.toFixed(0).padStart(4) + 's   '
    + med.toFixed(3) + 's      ' + bpm.toFixed(1).padStart(6) + '  (' + String(gaps.length).padStart(3) + ')  ' + bar)
}
