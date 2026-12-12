/**
 * 诊断 ADOFAI 谱面为什么不是合法 JSON，并尝试宽松修复后提取 SetSpeed。
 *
 *   node tools/probe-adofai-parse.mjs "D:\下载\level.adofai"
 */
import fs from 'node:fs'

const file = process.argv[2] || 'D:\\下载\\level.adofai'
const raw = fs.readFileSync(file, 'utf8')

console.log('')
console.log('文件 ' + file + '，' + raw.length + ' 字符')

let obj = null
try {
  obj = JSON.parse(raw)
  console.log('直接解析成功')
} catch (error) {
  console.log('直接解析失败：' + error.message)
  const m = /position (\d+)/.exec(error.message)
  if (m !== null) {
    const p = Number(m[1])
    console.log('  出错位置附近：')
    console.log(JSON.stringify(raw.slice(Math.max(0, p - 120), p + 120)))
  }
}

// 尝试常见修复：去 BOM、去尾随逗号
if (obj === null) {
  let fixed = raw.replace(/^\uFEFF/, '')
  fixed = fixed.replace(/,\s*([}\]])/g, '$1')
  try {
    obj = JSON.parse(fixed)
    console.log('去 BOM + 去尾随逗号后解析成功')
  } catch (error) {
    console.log('修复后仍失败：' + error.message)
    const m = /position (\d+)/.exec(error.message)
    if (m !== null) {
      const p = Number(m[1])
      console.log('  出错位置附近：')
      console.log(JSON.stringify(fixed.slice(Math.max(0, p - 150), p + 150)))
    }
  }
}

if (obj === null) process.exit(0)

console.log('顶层字段：' + Object.keys(obj).join(', '))
if (obj.settings !== undefined) {
  console.log('settings.bpm = ' + obj.settings.bpm + '，settings.offset = ' + obj.settings.offset)
}
const actions = Array.isArray(obj.actions) ? obj.actions : []
const speed = actions.filter((a) => a !== null && typeof a === 'object' && a.eventType === 'SetSpeed')
console.log('actions 共 ' + actions.length + ' 条，其中 SetSpeed ' + speed.length + ' 条')
const byType = {}
for (const a of speed) {
  const k = String(a.speedType)
  byType[k] = (byType[k] || 0) + 1
}
console.log('speedType 分布：' + JSON.stringify(byType))
console.log('前 8 条 SetSpeed：')
for (const a of speed.slice(0, 8)) {
  console.log('  ' + JSON.stringify(a))
}
console.log('tiles 数：' + (Array.isArray(obj.pathData) ? obj.pathData.length : (Array.isArray(obj.angleData) ? obj.angleData.length : '?')))

// Bpm 类型才是音乐的真实速度；Multiplier 只改滚动速度
const bpmActions = speed.filter((a) => a.speedType === 'Bpm')
console.log('')
console.log('Bpm 类型前 10 条：')
for (const a of bpmActions.slice(0, 10)) console.log('  ' + JSON.stringify(a))

const valueCount = {}
for (const a of bpmActions) {
  const k = String(a.beatsPerMinute)
  valueCount[k] = (valueCount[k] || 0) + 1
}
const ranked = Object.entries(valueCount).sort((a, b) => b[1] - a[1])
console.log('')
console.log('beatsPerMinute 取值分布（共 ' + ranked.length + ' 种，列前 20）：')
for (const [k, v] of ranked.slice(0, 20)) console.log('  ' + k + '  ×' + v)
console.log('')
