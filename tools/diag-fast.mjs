/**
 * 极快曲目（2024 BPM）可行性验证。
 *
 * 2024 BPM 的拍间隔是 60/2024 = 29.6 ms。在 hop=256 @ 44.1kHz 下
 * 一帧 5.8 ms，也就是约 5.1 帧——而当前的 minLag 是 32 帧（对应 320 BPM）。
 * 这里分别测试：抬高上限是否够，以及 hop 分辨率是否足够。
 */
import fs from 'node:fs'
import { decodeAudio } from '../lib/decode.js'
import { toMono, analyzeFull, detrend, tempoCurve, autocorr, collectPeaks, estimatePhase, alignmentScore } from '../lib/dsp.js'

const file = process.argv[2]
const audio = await decodeAudio(new Uint8Array(fs.readFileSync(file)), file)
const mono = toMono(audio)
const analysis = analyzeFull(mono, audio.sampleRate, 256)
const { env, midEnv, hopHz } = analysis
const det = detrend(midEnv, hopHz)

console.log('时长 ' + (mono.length / audio.sampleRate).toFixed(1) + 's   hop=256  一帧 ' + (1000 / hopHz).toFixed(2) + 'ms')
console.log('2024 BPM 的周期 = ' + (60000 / 2024).toFixed(1) + 'ms = ' + ((60000 / 2024) * hopHz / 1000).toFixed(2) + ' 帧')
console.log('')

for (const maxBpm of [320, 500, 1000, 1500, 2200, 3000]) {
  const minLag = Math.max(2, Math.floor((60 * hopHz) / maxBpm))
  const ac = autocorr(det, hopHz, 60, maxBpm)
  const peaks = collectPeaks(ac, hopHz, 0.1)
  const top = peaks.slice(0, 3).map((p) => p.bpm.toFixed(1) + '(' + p.score.toFixed(2) + ')').join('  ')
  console.log('  maxBpm=' + String(maxBpm).padStart(4)
    + '  minLag=' + String(minLag).padStart(3) + '帧'
    + '  候选: ' + (top || '(无)'))
}

console.log('')

// 直接测试 2024 BPM 的网格对齐
for (const bpm of [1012, 2024, 506, 253]) {
  const ph = estimatePhase(det, hopHz, bpm, { window: 1 })
  const al = alignmentScore(det, hopHz, bpm, ph.phaseFr, { window: 1 })
  console.log('  ' + String(bpm).padStart(5) + ' BPM  相位 ' + (ph.phaseSec * 1000).toFixed(1) + 'ms'
    + '  对齐比 ' + al.ratio.toFixed(2) + '  拍数 ' + al.beats)
}
