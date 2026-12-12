/**
 * 常规引擎面对高速曲时会给出什么。
 *
 * 目的：验证「分数能不能跨 api 比较」这个前提。如果常规引擎对一首 2021 BPM
 * 的曲子给出一个错答案、而它自己的置信度并不低，那说明分数衡量的是内部自洽，
 * 不是与真值相符——逐段路由在这种情况下会把错的分到高分，越路由越错。
 *
 *   node tools/probe-regular-on-fast.mjs
 */
import { analyzeTrack } from '../lib/analyze.js'

const files = [
  '高速曲/2021.mp3',
  '高速曲/2022.mp3',
  '高速曲/2023.mp3',
  '高速曲/ZCR223 - Hello (BPM) 2024.mp3',
]

console.log('')
for (const file of files) {
  let r
  try {
    r = await analyzeTrack({ path: file })
  } catch (error) {
    console.log(file + '  失败：' + (error && error.message))
    continue
  }
  const ready = r.chartReady
  console.log(r.file.name)
  console.log('  推荐 BPM   ' + (ready === null || ready === undefined ? '-' : ready.bpm)
    + '   模式 ' + (ready === null || ready === undefined ? '-' : ready.mode))
  console.log('  判定       ' + r.tempo.verdict + '   置信度 ' + r.confidence.level + '（' + r.confidence.score + '）')
  console.log('  候选       ' + (r.candidates || []).slice(0, 4).map((c) => c.bpm).join(', '))
  if (r.resolution !== null && r.resolution !== undefined) {
    console.log('  分辨率判定 命中（' + (r.resolution.note || '') + '）')
  }
  console.log('')
}
