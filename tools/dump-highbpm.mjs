/**
 * 对一首曲子跑高速引擎，打印完整的文本输出（就是工具实际返回给模型的那份）。
 *
 *   node tools/dump-highbpm.mjs <音频路径>
 */
import { analyzeHighBpm } from '../lib/highbpm.js'
import { buildHighBpmText } from '../index.js'

const file = process.argv[2]
const minBpm = process.argv[3] === undefined ? undefined : Number(process.argv[3])
if (!file) {
  console.error('用法: node tools/dump-highbpm.mjs <音频路径> [minBpm]')
  process.exit(1)
}

const result = await analyzeHighBpm(file, minBpm === undefined ? {} : { minBpm })
console.log(buildHighBpmText(result))
