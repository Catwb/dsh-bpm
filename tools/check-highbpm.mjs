/**
 * 高速引擎自检：跑 2021–2024 四首，看候选表里正确层的位置与数值精度。
 *
 *   node tools/check-highbpm.mjs
 */
import { analyzeHighBpm } from '../lib/highbpm.js'
import { buildHighBpmText } from '../index.js'

const cases = [
  { file: '高速曲/2021.mp3', truth: 2021 },
  { file: '高速曲/2022.mp3', truth: 2022 },
  { file: '高速曲/2023.mp3', truth: 2023 },
  { file: '高速曲/ZCR223 - Hello (BPM) 2024.mp3', truth: 2024 },
  { file: 'D:/下载/Seedbean - The Most Durable Electronic Machine Whose Name Is _IDPLMA_.mp3', truth: 1380 },
]

console.log('')
for (const item of cases) {
  let result
  try {
    result = await analyzeHighBpm(item.file)
  } catch (error) {
    console.log(item.file + '  失败：' + (error && error.message))
    continue
  }
  const index = result.tempo.candidates.findIndex(
    (c) => Math.abs(c.bpm - item.truth) / item.truth < 0.02,
  )
  const hit = index >= 0 ? result.tempo.candidates[index] : null
  console.log(result.file.name)
  console.log('  时长 ' + result.audio.durationSec + ' s，峰密度 ' + result.engine.peakDensityPerSec
    + '/s，候选 ' + result.tempo.candidates.length + ' 层')
  console.log('  判定 ' + result.tempo.verdict + '，主候选 ' + result.tempo.bpm
    + '，offset ' + result.tempo.offsetMs + ' ms')
  console.log('  正确层 ' + (hit === null
    ? '不在候选里'
    : '排第 ' + (index + 1) + '：' + hit.bpm + '（误差 '
      + (((hit.bpm - item.truth) / item.truth) * 100).toFixed(3) + '%）'))
  console.log('  候选前 4：' + result.tempo.candidates
    .slice(0, 4)
    .map((c) => c.bpm + '@' + c.phaseConcentration)
    .join('  '))
  console.log('')
}

// 完整文本输出预览（模型实际看到的那一份），用 Seedbean 那首——
// 它的正确层 1380 在候选表里排名靠后，正好检验新的分档表能不能露出来。
const sample = await analyzeHighBpm('D:/下载/Seedbean - The Most Durable Electronic Machine Whose Name Is _IDPLMA_.mp3')
console.log('══════ 文本输出预览 ══════')
console.log(buildHighBpmText(sample))
console.log('══════════════════════════')
