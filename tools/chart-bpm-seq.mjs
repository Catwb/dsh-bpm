/**
 * 从谱面提取「显示用的真实 BPM」序列。
 *
 * 这类谱面把真实 BPM 写在 SetText 里，同时用 SetSpeed 的
 * beatsPerMinute / bpmMultiplier 来实现它。两者应当互为印证。
 */
import fs from 'node:fs'

const file = process.argv[2]
let text = fs.readFileSync(file, 'utf8')
if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
const chart = JSON.parse(text)

const events = chart.actions
const texts = new Map()   // floor -> decText
const speeds = new Map()  // floor -> SetSpeed

for (const e of events) {
  if (e.eventType === 'SetText' && e.tag === 'bpm') texts.set(e.floor, e.decText)
  if (e.eventType === 'SetSpeed') speeds.set(e.floor, e)
}

const floors = [...new Set([...texts.keys(), ...speeds.keys()])].sort((a, b) => a - b)

console.log('settings.bpm = ' + chart.settings.bpm + '（初始值）')
console.log('SetText(bpm) 事件: ' + texts.size + '    SetSpeed 事件: ' + speeds.size)
console.log('')
console.log('  floor   SetText    beatsPerMinute  multiplier   有效BPM(÷mult)  吻合?')

let mismatches = 0
const seq = []
for (const f of floors) {
  const txt = texts.get(f)
  const sp = speeds.get(f)
  if (txt === undefined && sp === undefined) continue
  const bpm = sp && typeof sp.beatsPerMinute === 'number' ? sp.beatsPerMinute : null
  const mult = sp && typeof sp.bpmMultiplier === 'number' ? sp.bpmMultiplier : 1
  const eff = bpm !== null && mult > 0 ? bpm / mult : null
  const ok = txt !== undefined && eff !== null && Math.abs(Number(txt) - eff) < 0.01
  if (txt !== undefined && eff !== null && !ok) mismatches++
  if (txt !== undefined && eff !== null) seq.push({ floor: f, text: Number(txt), eff })
  if (seq.length <= 14 || floors.indexOf(f) > floors.length - 12) {
    console.log('  ' + String(f).padStart(5) + '  ' + String(txt ?? '-').padStart(8)
      + '  ' + String(bpm ?? '-').padStart(13) + '  ' + String(mult).padStart(10)
      + '  ' + String(eff ?? '-').padStart(13) + '   ' + (ok ? 'OK' : 'X'))
  }
}

console.log('')
console.log('SetText 与 beatsPerMinute/multiplier 不吻合的条数: ' + mismatches)
if (seq.length > 0) {
  console.log('序列首值: ' + seq[0].text + ' BPM (floor ' + seq[0].floor + ')')
  console.log('序列末值: ' + seq[seq.length - 1].text + ' BPM (floor ' + seq[seq.length - 1].floor + ')')
  const values = seq.map((s) => s.text)
  const isMono = values.every((v, i) => i === 0 || v >= values[i - 1])
  console.log('单调递增: ' + isMono)

  // 检查是否每次 +1
  const diffs = []
  for (let i = 1; i < values.length; i++) diffs.push(values[i] - values[i - 1])
  const uniq = [...new Set(diffs)]
  console.log('相邻差值种类: ' + uniq.slice(0, 10).join(', ') + (uniq.length > 10 ? ' ...' : ''))
}
