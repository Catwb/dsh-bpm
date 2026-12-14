/**
 * 对一首曲子跑前置探针，打印建议。
 *
 *   node tools/probe-one.mjs <音频路径>
 */
import { probeTempo } from '../lib/probe.js'
import { buildProbeText } from '../index.js'

const file = process.argv[2]
const wantJson = process.argv.includes('--json')
if (!file) {
  console.error('用法: node tools/probe-one.mjs <音频路径> [--json]')
  process.exit(1)
}

const result = await probeTempo(file)
if (wantJson) {
  console.log(JSON.stringify(result, null, 2))
} else {
  console.log(buildProbeText(result))
}
