/**
 * 从 ADOFAI 谱面提取 SetSpeed 事件，作为验证算法用的真值。
 *
 * 时间位置需要沿路径累积（每格时长 = 60/bpm/tileCount），
 * 这里按 ADOFAI 的做法逐格推进。
 */
import fs from 'node:fs'

const file = process.argv[2]
let text = fs.readFileSync(file, 'utf8')
if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
const chart = JSON.parse(text)

console.log('文件: ' + file.split('\\').pop())
console.log('版本: ' + chart.version)
console.log('初始 BPM: ' + chart.settings.bpm)
console.log('轨道格数: ' + (chart.pathData ? chart.pathData.length : (chart.angleData ? chart.angleData.length : 0)))
console.log('事件总数: ' + chart.actions.length)

const speeds = chart.actions.filter((a) => a.eventType === 'SetSpeed')
console.log('SetSpeed 事件数: ' + speeds.length)

// 按 floor 排序
speeds.sort((a, b) => (a.floor || 0) - (b.floor || 0))

console.log('\n=== SetSpeed 序列（前 60 条）===')
for (const s of speeds.slice(0, 60)) {
  console.log('  floor ' + String(s.floor).padStart(5)
    + '  bpm=' + String(s.bpm).padStart(4)
    + '  bpmMultiplier=' + String(s.bpmMultiplier ?? 1)
    + '  relative=' + String(s.relativeToCurrentSpeed ?? false))
}

// 统计出现过的目标速度
const mult = speeds.filter((s) => s.bpm === undefined || s.bpm === null).map((s) => s.bpmMultiplier)
if (mult.length > 0) {
  const uniq = [...new Set(mult)].sort((a, b) => a - b)
  console.log('\n（相对速度倍率出现 ' + mult.length + ' 次，不同值 ' + uniq.length + ' 个）')
  console.log('  ' + uniq.slice(0, 40).join(', '))
}
