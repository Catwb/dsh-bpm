import fs from 'node:fs'

const files = process.argv.slice(2)
for (const f of files) {
  if (!fs.existsSync(f)) { console.log(f + ': 不存在'); continue }
  const h = fs.readFileSync(f, 'utf8')
  const hasChartDiv = h.includes('id="chart"')
  const svgCount = (h.match(/<svg/g) || []).length
  const secIds = [...h.matchAll(/id="(sec-[a-z-]+)"/g)].map((m) => m[1])
  const payloadMatch = /<script id="payload" type="application\/json">([\s\S]*?)<\/script>/.exec(h)
  let curveInfo = '(无 payload)'
  if (payloadMatch) {
    try {
      const p = JSON.parse(payloadMatch[1])
      const c = p.series && p.series.curve ? p.series.curve : null
      if (c) {
        const valid = c.filter((x) => x.bpm != null && Number.isFinite(x.bpm))
        curveInfo = '点数=' + c.length + ' 有效=' + valid.length
        if (valid.length > 0) curveInfo += ' 范围=' + Math.round(Math.min(...valid.map(v => v.bpm))) + '..' + Math.round(Math.max(...valid.map(v => v.bpm)))
      } else curveInfo = 'curve 缺失'
    } catch (e) { curveInfo = 'payload 解析失败: ' + e.message }
  }
  console.log(f.split('\\').pop())
  console.log('  chart容器=' + hasChartDiv + '  svg=' + svgCount + '  大小=' + Math.round(h.length / 1024) + 'KB')
  console.log('  章节: ' + secIds.join(', '))
  console.log('  曲线: ' + curveInfo)
  console.log('')
}
