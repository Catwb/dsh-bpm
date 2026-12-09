/**
 * 确定性检查：同一份代码、同一份音频，连跑多次结果必须一致。
 * 不一致说明算法里有依赖时间、随机数或缓存顺序的地方。
 */
import { analyzeTrack } from '../lib/analyze.js'

const file = 'D:\\下载\\Trina Lydia - BPM = BPM + 1_to_wav.wav'

for (let i = 1; i <= 3; i++) {
  const r = await analyzeTrack({ path: file })
  const d = r.tempo.drift
  console.log('第 ' + i + ' 次: verdict=' + r.tempo.verdict
    + '  window=' + r.settings.windowSec + '  adaptive=' + r.settings.adaptiveWindow
    + '  aligned=' + r.settings.rampAligned
    + (d ? '  ' + d.startBpm + '→' + d.endBpm + '  rate=' + (r.chartReady && r.chartReady.drift ? r.chartReady.drift.changePerMin : '?') + '  R²=' + d.r2 : ''))
}
