/**
 * 对一首曲子跑高速引擎，打印完整的文本输出（就是工具实际返回给模型的那份）。
 *
 *   node tools/dump-highbpm.mjs <音频路径>
 */
import { analyzeHighBpm } from '../lib/highbpm.js'
import { buildHighBpmText } from '../index.js'

const file = process.argv[2]
if (!file) {
  console.error('用法: node tools/dump-highbpm.mjs <音频路径>')
  process.exit(1)
}

const result = await analyzeHighBpm(file)
console.log(buildHighBpmText(result))
