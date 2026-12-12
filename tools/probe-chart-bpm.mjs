/**
 * 读 ADOFAI 谱面里的 BPM 变化点，转成时间表，用于给高速曲的真值。
 *
 *   node tools/probe-chart-bpm.mjs "D:\下载\level.adofai"
 */
import { readChart } from '../lib/chart.js'

const file = process.argv[2] || 'D:\\下载\\level.adofai'
const chart = readChart(file)

console.log('')
console.log('谱面：' + file)
if (chart === null || chart === undefined) {
  console.log('  解析返回空')
  process.exit(0)
}

const keys = Object.keys(chart)
console.log('  字段：' + keys.join(', '))
console.log('')

for (const key of keys) {
  const value = chart[key]
  if (Array.isArray(value)) {
    console.log('  ' + key + '：' + value.length + ' 项')
    const shown = value.slice(0, 12)
    for (const item of shown) {
      console.log('    ' + JSON.stringify(item))
    }
    if (value.length > shown.length) console.log('    …')
  } else if (value !== null && typeof value === 'object') {
    console.log('  ' + key + '：' + JSON.stringify(value))
  } else {
    console.log('  ' + key + '：' + JSON.stringify(value))
  }
}
console.log('')
