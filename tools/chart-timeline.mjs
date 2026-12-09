/**
 * 把 ADOFAI 谱面的速度事件换算到时间轴，用于和音频分析结果对照。
 *
 * 每格时长 = (60 / baseBpm) / 4（ADOFAI 的 tile 是 1/4 拍），
 * 速度倍率直接作用于每格时长。
 */
import fs from 'node:fs'

const file = process.argv[2]
let text = fs.readFileSync(file, 'utf8')
if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
const chart = JSON.parse(text)

const baseBpm = chart.settings.bpm
const offsetMs = chart.settings.offset || 0
const totalFloors = (chart.pathData ? chart.pathData.length : chart.angleData.length) + 1

const speeds = chart.actions
  .filter((a) => a.eventType === 'SetSpeed')
  .map((a) => ({ floor: a.floor || 0, mult: a.bpmMultiplier ?? 1 }))
  .sort((a, b) => a.floor - b.floor)

console.log('基础 BPM: ' + baseBpm + '   偏移: ' + offsetMs + 'ms   总格数: ' + totalFloors)
console.log('速度事件: ' + speeds.length + ' 个，倍率取值: ' + [...new Set(speeds.map((s) => s.mult))].join(', '))

let t = offsetMs / 1000
let cursor = 0
let mult = 1
const timeline = []
for (const ev of speeds) {
  const span = ev.floor - cursor
  if (span > 0) t += span * (60 / baseBpm) / 4 / mult
  cursor = ev.floor
  mult = ev.mult
  timeline.push({ floor: ev.floor, t, mult, bpm: baseBpm * mult })
}
// 收尾
t += (totalFloors - cursor) * (60 / baseBpm) / 4 / mult

console.log('谱面推算总时长: ' + t.toFixed(1) + 's')

console.log('\n=== 速度时间轴（每 6 个点抽一个）===')
console.log('   floor     时间(s)    倍率    等效BPM')
for (let i = 0; i < timeline.length; i += 6) {
  const e = timeline[i]
  console.log('  ' + String(e.floor).padStart(6) + '  ' + e.t.toFixed(2).padStart(9)
    + '    x' + e.mult + '      ' + String(e.bpm).padStart(4) + '  ' + '#'.repeat(Math.round(e.bpm / 10)))
}

// 统计每个倍率占用的时长
const byMult = {}
let prev = null
for (const e of timeline) {
  if (prev !== null) {
    const dur = e.t - prev.t
    byMult[prev.mult] = (byMult[prev.mult] || 0) + dur
  }
  prev = e
}
console.log('\n=== 各速度档占用时长 ===')
for (const [m, d] of Object.entries(byMult)) {
  console.log('  x' + m + ' (' + (baseBpm * Number(m)) + ' BPM): ' + d.toFixed(1) + 's')
}
