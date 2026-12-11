/**
 * 按 atlas_check 的两条建议做收敛：
 *   TYPO-08 字重 6 档 -> 3 档（650/750 合并到 600/700；800 留给结论数字）
 *   MOTION-09 每条 transition 显式写缓动
 */
import fs from 'node:fs'

const path = 'D:/文档/1工作站/dsh-plugins/dsh-bpm/lib/report.js'
let src = fs.readFileSync(path, 'utf8')
const before = src
const report = []

// --- 字重收敛 ---
const weight650 = (src.match(/font-weight: 650;/g) || []).length
const weight750 = (src.match(/font-weight: 750;/g) || []).length
src = src.replace(/font-weight: 650;/g, 'font-weight: 600;')
src = src.replace(/font-weight: 750;/g, 'font-weight: 700;')
report.push('字重 650 -> 600：' + weight650 + ' 处')
report.push('字重 750 -> 700：' + weight750 + ' 处')

// --- transition 显式缓动 ---
// 只处理没有 timing-function 的简写；已经带 ease/cubic-bezier 的不动。
const transitions = [...src.matchAll(/transition:\s*([^;]+);/g)]
let patched = 0
src = src.replace(/transition:\s*([^;]+);/g, (whole, body) => {
  const trimmed = body.trim()
  if (/\b(ease|linear|cubic-bezier|steps)\b/.test(trimmed)) return whole
  patched++
  return 'transition: ' + trimmed + ' ease;'
})
report.push('transition 补缓动：' + patched + ' 处（共 ' + transitions.length + ' 条）')

if (src !== before) fs.writeFileSync(path, src, 'utf8')
console.log(report.join('\n'))

// 统计剩余字重档位
const weights = [...new Set([...src.matchAll(/font-weight:\s*(\d+)/g)].map((m) => m[1]))].sort()
console.log('\n剩余字重：' + weights.join(' / '))
