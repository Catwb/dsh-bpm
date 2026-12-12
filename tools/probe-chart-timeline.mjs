/**
 * 把 ADOFAI 谱面的 SetSpeed 事件算成时间轴，用于给音频测量提供真值。
 *
 * ADOFAI 的时间模型：每个 tile 占一拍；SetSpeed 在该 tile 开始时生效。
 *   speedType "Bpm"        → 当前 BPM 直接设为 beatsPerMinute
 *   speedType "Multiplier" → 当前 BPM 乘以 bpmMultiplier
 *
 * 关键校验：算出来的总时长应该接近音频时长（853 秒）。如果差很远，
 * 说明模型错了，读出来的时间表不能用。
 *
 *   node tools/probe-chart-timeline.mjs "D:\下载\level.adofai" [音频秒数]
 */
import fs from 'node:fs'

const file = process.argv[2] || 'D:\\下载\\level.adofai'
const audioSec = Number(process.argv[3] || 853.4)

const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/,\s*([}\]])/g, '$1')
const obj = JSON.parse(raw)
const settings = obj.settings || {}
const baseBpm = Number(settings.bpm) || 300
const offsetMs = Number(settings.offset) || 0

const tiles = Array.isArray(obj.angleData) ? obj.angleData.length : 0
const actions = Array.isArray(obj.actions) ? obj.actions : []
const speed = actions.filter((a) => a !== null && typeof a === 'object' && a.eventType === 'SetSpeed')

const byFloor = new Map()
for (const a of speed) {
  const f = Number(a.floor)
  if (!Number.isFinite(f)) continue
  if (!byFloor.has(f)) byFloor.set(f, [])
  byFloor.get(f).push(a)
}

let currentBpm = baseBpm
let tSec = offsetMs / 1000
const segments = [{ startSec: 0, bpm: currentBpm, floor: 0 }]

for (let f = 1; f <= tiles; f++) {
  const events = byFloor.get(f)
  if (events !== undefined) {
    for (const e of events) {
      if (e.speedType === 'Bpm') {
        currentBpm = Number(e.beatsPerMinute)
      } else {
        currentBpm = currentBpm * Number(e.bpmMultiplier)
      }
    }
    const last = segments[segments.length - 1]
    if (Math.abs(last.bpm - currentBpm) > 1e-6) {
      last.endSec = tSec
      segments.push({ startSec: tSec, bpm: currentBpm, floor: f })
    }
  }
  tSec += 60 / currentBpm
}
segments[segments.length - 1].endSec = tSec

console.log('')
console.log('谱面 ' + file)
console.log('  基准 BPM ' + baseBpm + '，offset ' + offsetMs + ' ms，tile ' + tiles + ' 个，SetSpeed ' + speed.length + ' 条')
console.log('  算出总时长 ' + tSec.toFixed(1) + ' 秒，音频 ' + audioSec.toFixed(1) + ' 秒，比值 ' + (tSec / audioSec).toFixed(3))
console.log('  不同 BPM 段 ' + segments.length + ' 个')
console.log('')

// 合并：把持续时间很短的段滤掉，只看真正站得住的平台
const MIN_SEC = 2
const solid = []
for (const s of segments) {
  const dur = (s.endSec ?? 0) - s.startSec
  if (dur < MIN_SEC) continue
  const prev = solid[solid.length - 1]
  if (prev !== undefined && Math.abs(prev.bpm - s.bpm) / s.bpm < 0.01) {
    prev.endSec = s.endSec
  } else {
    solid.push({ ...s })
  }
}
console.log('  持续 ≥ ' + MIN_SEC + ' 秒的段（' + solid.length + ' 个）：')
console.log('    起      止      时长     BPM        每拍 ms   占位')
for (const s of solid) {
  const dur = (s.endSec ?? 0) - s.startSec
  const mm = Math.floor(s.startSec / 60)
  const ss = Math.round(s.startSec % 60)
  console.log(
    '    ' + String(mm + ':' + String(ss).padStart(2, '0')).padStart(7)
    + '  ' + String(Math.floor((s.endSec ?? 0) / 60) + ':' + String(Math.round((s.endSec ?? 0) % 60)).padStart(2, '0')).padStart(7)
    + '  ' + dur.toFixed(1).padStart(7) + 's'
    + '  ' + String(s.bpm.toFixed(1)).padStart(9)
    + '  ' + (60000 / s.bpm).toFixed(1).padStart(8)
    + '  ' + (dur / audioSec * 100).toFixed(1) + '%',
  )
}
console.log('')
