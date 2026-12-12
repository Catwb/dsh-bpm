/**
 * 前置探针自检：八首已知曲目，看建议的工具对不对。
 *
 *   node tools/check-probe.mjs
 */
import { probeTempo } from '../lib/probe.js'

const cases = [
  { file: 'D:/下载/Assertive _ Kasane Teto - Until Debut! (feat_ Kasane Teto).ogg', truth: 175, expect: 'bpm_analyze' },
  { file: 'D:/下载/SuggestedCopy7 - Cheerio!.ogg', truth: 128, expect: 'bpm_analyze' },
  { file: 'D:/下载/Compressed/BPBE1.ogg', truth: 300, expect: 'bpm_analyze' },
  { file: '高速曲/2021.mp3', truth: 2021, expect: 'bpm_analyze_highbpm' },
  { file: '高速曲/2022.mp3', truth: 2022, expect: 'bpm_analyze_highbpm' },
  { file: '高速曲/2023.mp3', truth: 2023, expect: 'bpm_analyze_highbpm' },
  { file: '高速曲/ZCR223 - Hello (BPM) 2024.mp3', truth: 2024, expect: 'bpm_analyze_highbpm' },
  { file: 'D:/下载/Seedbean - The Most Durable Electronic Machine Whose Name Is _IDPLMA_.mp3', truth: 1380, expect: 'bpm_analyze_highbpm' },
]

console.log('')
let pass = 0
let fail = 0
for (const item of cases) {
  let r
  try {
    r = await probeTempo(item.file)
  } catch (error) {
    console.log('FAIL ' + item.file + '：' + (error && error.message))
    fail++
    continue
  }
  const ok = r.advice.tool === item.expect
  if (ok) pass++
  else fail++
  console.log(
    (ok ? 'ok   ' : 'FAIL ') + r.file.name.slice(0, 40)
    + '   真值 ' + item.truth
    + '   中频第一 ' + r.probe.midTopBpm
    + '   → ' + r.advice.tool
    + '（' + r.advice.confidence + '，' + r.timings.totalMs + ' ms）',
  )
  if (!ok) console.log('       期望 ' + item.expect + '：' + r.advice.reason)
}
console.log('')
console.log('通过 ' + pass + '，失败 ' + fail)
if (fail > 0) process.exit(1)
