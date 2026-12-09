/**
 * 对照实验：显式传入工具那一组参数，看结果是否与 smoke 的默认调用不同。
 */
import { analyzeTrack } from '../lib/analyze.js'

const file = 'D:\\下载\\Trina Lydia - BPM = BPM + 1_to_wav.wav'

const cases = [
  ['默认（同 smoke）', { path: file }],
  ['显式全套（同工具）', { path: file }, { windowSec: 12, stepSec: 2, tolerance: 0.035, maxSeconds: 1200, phase: true }],
  ['显式含 undefined', { path: file }, { windowSec: undefined, stepSec: undefined, tolerance: undefined, maxSeconds: undefined, phase: true }],
]

for (const [label, opts, options] of cases) {
  const r = await analyzeTrack(opts, options)
  const d = r.tempo.drift
  console.log(label)
  console.log('  verdict=' + r.tempo.verdict
    + '  windowSec(用到的)=' + r.settings.windowSec
    + '  requested=' + r.settings.requestedWindowSec
    + '  adaptive=' + r.settings.adaptiveWindow
    + '  aligned=' + r.settings.rampAligned)
  console.log('  ' + (d ? d.startBpm + '→' + d.endBpm + '  rate=' + (r.chartReady && r.chartReady.drift ? r.chartReady.drift.changePerMin : '?') + '  R²=' + d.r2 : '无 drift'))
  console.log('')
}
