/**
 * 收尾 atlas_check 剩余命中：
 *   RU-CL-05 暗色下 warn-banner 给不透明底色（12% 半透明叠深底，扫描器算不出实际值）
 *   MOTION-09 多值 transition 逐项补缓动（上一版只处理了单值）
 *   ETS-04 13.5px 与 13px 合并
 * 不改 RU-CL-01（hex -> hsl）：这是风格偏好，hex 在本文件里更易核对。
 */
import fs from 'node:fs'

const path = 'D:/文档/1工作站/dsh-plugins/dsh-bpm/lib/report.js'
let src = fs.readFileSync(path, 'utf8')
const log = []

// --- transition 逐项补缓动 ---
let transitionPatched = 0
src = src.replace(/transition:\s*([^;]+);/g, (whole, body) => {
  const parts = body.split(',').map((p) => p.trim()).filter(Boolean)
  let touched = false
  const patched = parts.map((part) => {
    if (/\b(ease|linear|cubic-bezier|steps)\b/.test(part)) return part
    touched = true
    return part + ' ease'
  })
  if (!touched) return whole
  transitionPatched++
  return 'transition: ' + patched.join(', ') + ';'
})
log.push('transition 逐项补缓动：' + transitionPatched + ' 条声明')

// --- 字号 13.5 -> 13 ---
const size135 = (src.match(/font-size:\s*13\.5px;/g) || []).length
src = src.replace(/font-size:\s*13\.5px;/g, 'font-size: 13px;')
log.push('字号 13.5px -> 13px：' + size135 + ' 处')

// --- 暗色主题的 warn-banner 给不透明底 ---
const darkAnchor = '      --wave: #2563eb;\n      --shadow: none;'
if (src.includes(darkAnchor)) {
  src = src.replace(darkAnchor, darkAnchor + '\n      /* 12% 半透明黄叠在深底上，实际色值取决于父背景；给一个不透明值，\n         既能让对比度可验算，也避免在嵌套容器里被叠成另一种颜色。 */\n      --warn-surface: #2a2317;')
  log.push('暗色主题新增 --warn-surface')
} else {
  log.push('未找到暗色主题锚点，跳过 --warn-surface')
}

// --- warn-banner 在暗色下使用该底色 ---
const bannerAnchor = "    background: var(--warn-soft);\n    color: var(--fg);\n    font-size: 13px;"
if (src.includes(bannerAnchor)) {
  src = src.replace(bannerAnchor, "    background: var(--warn-surface, var(--warn-soft));\n    color: var(--fg);\n    font-size: 13px;")
  log.push('warn-banner 改用 --warn-surface（未定义时回退）')
} else {
  log.push('未找到 warn-banner 锚点，跳过')
}

fs.writeFileSync(path, src, 'utf8')
console.log(log.join('\n'))
