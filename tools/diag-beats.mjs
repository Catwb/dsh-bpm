/**
 * 诊断：一首歌到底有没有「可追踪的拍」。
 *
 * 截图那套方法（Beat This! -> 逐拍时间戳 -> 间隔统计）全部建立在
 * 「击打可被识别成拍」这个前提上。这里先量化这个前提：
 *   - onset 峰的密度与强度分布
 *   - 相邻峰间隔的直方图（真实的拍应该形成窄峰）
 *   - 局部间隔的稳定性
 *
 * 用法：node tools/diag-beats.mjs <audio>
 */
import fs from 'node:fs'
import { decodeAudio } from '../lib/decode.js'
import { toMono, analyzeFull, detrend, onsetPeaks } from '../lib/dsp.js'

const file = process.argv[2]
if (!file) {
  console.error('usage: node tools/diag-beats.mjs <audio>')
  process.exit(2)
}

const audio = await decodeAudio(new Uint8Array(fs.readFileSync(file)), file)
const mono = toMono(audio)
const a = analyzeFull(mono, audio.sampleRate, 256)
const det = detrend(a.env, a.hopHz)
const dur = mono.length / audio.sampleRate

const peaks = onsetPeaks(det, a.hopHz, { floor: 0.08, minGapSec: 0.02 })
console.log('时长 ' + dur.toFixed(1) + 's   检出峰 ' + peaks.length + ' 个   平均 ' + (peaks.length / dur).toFixed(2) + ' 个/秒')

const strengths = peaks.map((p) => p.v).sort((x, y) => x - y)
const q = (t) => strengths[Math.floor(strengths.length * t)]
console.log('强度分位: p50=' + q(0.5).toFixed(3) + '  p80=' + q(0.8).toFixed(3) + '  p95=' + q(0.95).toFixed(3))

for (const thr of [0.3, 0.5, 0.7]) {
  const strong = peaks.filter((p) => p.v >= q(thr))
  console.log('  强度 >= p' + Math.round(thr * 100) + ' 的峰: ' + strong.length + ' 个 (' + (strong.length / dur).toFixed(2) + '/秒)')
}

const gaps = []
for (let i = 1; i < peaks.length; i++) {
  const g = peaks[i].t - peaks[i - 1].t
  if (g > 0.05 && g < 1.5) gaps.push(g)
}
if (gaps.length > 0) {
  gaps.sort((x, y) => x - y)
  console.log('\n相邻峰间隔: n=' + gaps.length
    + '  p10=' + gaps[Math.floor(gaps.length * 0.1)].toFixed(3)
    + '  p50=' + gaps[Math.floor(gaps.length * 0.5)].toFixed(3)
    + '  p90=' + gaps[Math.floor(gaps.length * 0.9)].toFixed(3))

  const bins = new Map()
  for (const g of gaps) {
    const k = Math.round(g / 0.02) * 0.02
    bins.set(k, (bins.get(k) || 0) + 1)
  }
  const top = [...bins.entries()].sort((x, y) => y[1] - x[1]).slice(0, 12)
  console.log('\n最常见的间隔（说明拍间距的集中程度）:')
  for (const [g, n] of top) {
    console.log('  ' + g.toFixed(2) + 's  (' + (60 / g).toFixed(0) + ' BPM)  x' + n + '   ' + '#'.repeat(Math.min(40, Math.round(n / 3))))
  }
}

console.log('\n每 10 秒窗口内最强 30% 峰的间隔中位数:')
for (let t0 = 0; t0 + 10 <= dur; t0 += 10) {
  const seg = peaks.filter((p) => p.t >= t0 && p.t < t0 + 10)
  if (seg.length < 8) { console.log('  ' + t0.toFixed(0).padStart(3) + '-' + (t0 + 10).toFixed(0) + 's  (峰太少)'); continue }
  const sv = seg.map((p) => p.v).sort((x, y) => x - y)
  const thr = sv[Math.floor(sv.length * 0.7)]
  const strong = seg.filter((p) => p.v >= thr)
  const gs = []
  for (let i = 1; i < strong.length; i++) gs.push(strong[i].t - strong[i - 1].t)
  if (gs.length === 0) continue
  gs.sort((x, y) => x - y)
  const med = gs[Math.floor(gs.length / 2)]
  console.log('  ' + t0.toFixed(0).padStart(3) + '-' + (t0 + 10).toFixed(0) + 's  间隔 ' + med.toFixed(3) + 's  ≈ ' + (60 / med).toFixed(0) + ' BPM  (强峰 ' + strong.length + ' 个)')
}
